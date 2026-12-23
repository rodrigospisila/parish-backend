import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { ScheduleStatus, UserRole } from '@prisma/client';
import { SchedulesService } from './schedules.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PdfService } from '../pdf/pdf.service';
import { AuditService } from '../../common/audit.service';
import { ScheduleConflictsService } from '../../common/schedule-conflicts.service';

describe('SchedulesService', () => {
  let service: SchedulesService;
  let prisma: {
    member: { findFirst: jest.Mock; findUnique: jest.Mock };
    scheduleAssignment: { findUnique: jest.Mock; update: jest.Mock; findMany: jest.Mock; count: jest.Mock };
    schedulePastoral: { findFirst: jest.Mock };
    communityPastoral: { findUnique: jest.Mock };
    schedule: { findUnique: jest.Mock; update: jest.Mock };
    pastoralCoordinator: { findMany: jest.Mock };
    user: { findMany: jest.Mock };
  };
  let hierarchyService: { hasAccessToSchedule: jest.Mock };
  let notificationsService: {
    notifyUser: jest.Mock;
    notifyUsers: jest.Mock;
    notifyMemberWithoutAccountBySms: jest.Mock;
  };

  beforeEach(async () => {
    prisma = {
      member: { findFirst: jest.fn(), findUnique: jest.fn() },
      scheduleAssignment: { findUnique: jest.fn(), update: jest.fn(), findMany: jest.fn(), count: jest.fn() },
      schedulePastoral: { findFirst: jest.fn() },
      communityPastoral: { findUnique: jest.fn() },
      schedule: { findUnique: jest.fn(), update: jest.fn() },
      pastoralCoordinator: { findMany: jest.fn() },
      user: { findMany: jest.fn() },
    };
    hierarchyService = { hasAccessToSchedule: jest.fn().mockResolvedValue(true) };
    notificationsService = {
      notifyUser: jest.fn(),
      notifyUsers: jest.fn(),
      notifyMemberWithoutAccountBySms: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SchedulesService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchyService },
        { provide: NotificationsService, useValue: notificationsService },
        { provide: PdfService, useValue: { renderTableDocument: jest.fn().mockResolvedValue(Buffer.from('pdf')) } },
        { provide: AuditService, useValue: { log: jest.fn() } },
        {
          provide: ScheduleConflictsService,
          useValue: { findConflicts: jest.fn().mockResolvedValue([]), summarize: jest.fn().mockReturnValue('') },
        },
      ],
    }).compile();

    service = module.get<SchedulesService>(SchedulesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('declineAssignment', () => {
    const ownerUser = { id: 'user-member-1', role: UserRole.VOLUNTEER } as any;

    const baseAssignment = {
      id: 'assignment-1',
      memberId: 'member-1',
      scheduleId: 'schedule-1',
      role: 'Leitor',
      communityPastoralId: 'cp-1',
      member: { id: 'member-1', userId: 'user-member-1', fullName: 'Joao Silva' },
      schedule: { date: new Date('2099-06-20T00:00:00Z'), startTime: '19:00', endTime: null, event: null },
    };

    const updatedAssignment = {
      ...baseAssignment,
      status: 'DECLINED',
      schedule: {
        id: 'schedule-1',
        title: 'Missa das 19h',
        date: new Date('2026-06-20T19:00:00Z'),
        event: { communityId: 'community-1' },
      },
    };

    beforeEach(() => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(baseAssignment);
      prisma.scheduleAssignment.update.mockResolvedValue(updatedAssignment);
    });

    it('notifica o coordenador atual da pastoral quando existe um', async () => {
      prisma.pastoralCoordinator.findMany.mockResolvedValue([
        { member: { userId: 'coordinator-user-1' } },
      ]);

      await service.declineAssignment('assignment-1', ownerUser);

      expect(prisma.pastoralCoordinator.findMany).toHaveBeenCalledWith({
        where: { communityPastoralId: 'cp-1', isCurrent: true },
        include: { member: { select: { userId: true } } },
      });
      expect(notificationsService.notifyUsers).toHaveBeenCalledWith(
        ['coordinator-user-1'],
        'ASSIGNMENT_DECLINED',
        expect.any(String),
        expect.stringContaining('Joao Silva'),
        { type: 'ASSIGNMENT_DECLINED', kind: 'assignment-declined', scheduleId: 'schedule-1', assignmentId: 'assignment-1' },
      );
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });

    it('cai para os COMMUNITY_COORDINATOR da comunidade quando a pastoral nao tem coordenador atual', async () => {
      prisma.pastoralCoordinator.findMany.mockResolvedValue([]);
      prisma.user.findMany.mockResolvedValue([{ id: 'community-coordinator-1' }]);

      await service.declineAssignment('assignment-1', ownerUser);

      expect(prisma.user.findMany).toHaveBeenCalledWith({
        where: { communityId: 'community-1', role: 'COMMUNITY_COORDINATOR', isActive: true },
        select: { id: true },
      });
      expect(notificationsService.notifyUsers).toHaveBeenCalledWith(
        ['community-coordinator-1'],
        'ASSIGNMENT_DECLINED',
        expect.any(String),
        expect.any(String),
        expect.any(Object),
      );
    });

    it('nao chama notifyUsers quando nao ha nenhum responsavel para avisar', async () => {
      prisma.pastoralCoordinator.findMany.mockResolvedValue([]);
      prisma.user.findMany.mockResolvedValue([]);

      await service.declineAssignment('assignment-1', ownerUser);

      expect(notificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it('registra a resposta do proprio membro sem respondedByUserId', async () => {
      prisma.pastoralCoordinator.findMany.mockResolvedValue([]);
      prisma.user.findMany.mockResolvedValue([]);

      await service.declineAssignment('assignment-1', ownerUser);

      expect(prisma.scheduleAssignment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'DECLINED',
            respondedAt: expect.any(Date),
            respondedByUserId: null,
          }),
        }),
      );
    });
  });

  describe('confirmAssignment (confirmacao assistida)', () => {
    const baseAssignment = {
      id: 'assignment-1',
      memberId: 'member-1',
      scheduleId: 'schedule-1',
      role: 'Leitor',
      communityPastoralId: 'cp-1',
      member: { id: 'member-1', userId: 'user-member-1', fullName: 'Joao Silva' },
      schedule: { date: new Date('2099-06-20T00:00:00Z'), startTime: '19:00', endTime: null, event: null },
    };

    beforeEach(() => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(baseAssignment);
      prisma.scheduleAssignment.update.mockResolvedValue({ ...baseAssignment, status: 'CONFIRMED' });
    });

    it('proprio membro confirma sem respondedByUserId', async () => {
      await service.confirmAssignment('assignment-1', {
        id: 'user-member-1',
        role: UserRole.VOLUNTEER,
      } as any);

      expect(hierarchyService.hasAccessToSchedule).not.toHaveBeenCalled();
      expect(prisma.scheduleAssignment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'CONFIRMED',
            respondedByUserId: null,
          }),
        }),
      );
    });

    it('coordenador com acesso confirma em nome do membro e a auditoria registra quem respondeu', async () => {
      hierarchyService.hasAccessToSchedule.mockResolvedValue(true);

      await service.confirmAssignment('assignment-1', {
        id: 'coordinator-user-1',
        role: UserRole.PASTORAL_COORDINATOR,
        coordinatedPastoralIds: ['cp-1'],
      } as any);

      expect(hierarchyService.hasAccessToSchedule).toHaveBeenCalledWith('coordinator-user-1', 'schedule-1');
      expect(prisma.scheduleAssignment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'CONFIRMED',
            respondedAt: expect.any(Date),
            respondedByUserId: 'coordinator-user-1',
          }),
        }),
      );
    });

    it('BESC-05: coordenador de pastoral não responde por membro de outra pastoral', async () => {
      await expect(
        service.confirmAssignment('assignment-1', {
          id: 'coordinator-user-1',
          role: UserRole.PASTORAL_COORDINATOR,
          coordinatedPastoralIds: ['cp-outra'],
        } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
    });

    it('AESC-08 / BESC-07: escala cancelada não recebe confirmação', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue({
        ...baseAssignment,
        schedule: { ...baseAssignment.schedule, status: ScheduleStatus.CANCELLED, deletedAt: null },
      });

      await expect(
        service.confirmAssignment('assignment-1', { id: 'user-member-1', role: UserRole.VOLUNTEER } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
    });

    it('usuario comum nao pode confirmar a escala de outro membro', async () => {
      await expect(
        service.confirmAssignment('assignment-1', {
          id: 'outro-user',
          role: UserRole.FAITHFUL,
        } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
    });

    it('AAGE-09: o proprio membro nao responde escala de dia que ja passou (fila offline antiga)', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue({
        ...baseAssignment,
        schedule: { date: new Date('2020-06-20T00:00:00Z'), startTime: '19:00', endTime: null, event: null },
      });

      await expect(
        service.confirmAssignment('assignment-1', { id: 'user-member-1', role: UserRole.VOLUNTEER } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
    });

    it('AAGE-09: a coordenacao ainda confirma escala passada (para dar presenca)', async () => {
      hierarchyService.hasAccessToSchedule.mockResolvedValue(true);
      prisma.scheduleAssignment.findUnique.mockResolvedValue({
        ...baseAssignment,
        schedule: { date: new Date('2020-06-20T00:00:00Z'), startTime: '19:00', endTime: null, event: null },
      });

      await service.confirmAssignment('assignment-1', { id: 'coordinator-user-1', role: UserRole.PARISH_ADMIN } as any);

      expect(prisma.scheduleAssignment.update).toHaveBeenCalled();
    });

    it('coordenador sem acesso a escala e bloqueado', async () => {
      hierarchyService.hasAccessToSchedule.mockResolvedValue(false);

      await expect(
        service.confirmAssignment('assignment-1', {
          id: 'coordinator-user-2',
          role: UserRole.COMMUNITY_COORDINATOR,
        } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
    });

    describe('AESC-23: voltar atrás numa recusa', () => {
      const declined = { ...baseAssignment, status: 'DECLINED' };
      const owner = { id: 'user-member-1', role: UserRole.VOLUNTEER } as any;

      beforeEach(() => {
        prisma.scheduleAssignment.findUnique.mockResolvedValue(declined);
        prisma.scheduleAssignment.update.mockResolvedValue({
          ...declined,
          status: 'CONFIRMED',
          schedule: { id: 'schedule-1', title: 'Missa das 19h', community: { id: 'community-1' }, event: null },
        });
        prisma.schedulePastoral.findFirst.mockResolvedValue({ requiredPeople: 2 });
        prisma.communityPastoral.findUnique.mockResolvedValue({ scheduleByGroup: false });
        prisma.pastoralCoordinator.findMany.mockResolvedValue([{ member: { userId: 'coordinator-user-1' } }]);
      });

      it('confirma de novo com vaga livre, limpa o motivo e avisa a coordenação', async () => {
        prisma.scheduleAssignment.count.mockResolvedValue(1);

        await service.confirmAssignment('assignment-1', owner);

        expect(prisma.scheduleAssignment.count).toHaveBeenCalledWith({
          where: expect.objectContaining({ scheduleId: 'schedule-1', communityPastoralId: 'cp-1', id: { not: 'assignment-1' } }),
        });
        expect(prisma.scheduleAssignment.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: 'CONFIRMED', declineReason: null }) }),
        );
        expect(notificationsService.notifyUsers).toHaveBeenCalledWith(
          ['coordinator-user-1'],
          'TEAM_BROADCAST',
          'Presença confirmada de novo',
          expect.stringContaining('Joao Silva'),
          expect.objectContaining({ kind: 'assignment-reconfirmed', scheduleId: 'schedule-1' }),
        );
      });

      it('recusa com 409 quando a vaga liberada já foi preenchida', async () => {
        prisma.scheduleAssignment.count.mockResolvedValue(2);

        await expect(service.confirmAssignment('assignment-1', owner)).rejects.toThrow(ConflictException);
        expect(prisma.scheduleAssignment.update).not.toHaveBeenCalled();
      });

      it('pastoral sem limite de vagas não conta ocupação', async () => {
        prisma.schedulePastoral.findFirst.mockResolvedValue({ requiredPeople: 0 });

        await service.confirmAssignment('assignment-1', owner);

        expect(prisma.scheduleAssignment.count).not.toHaveBeenCalled();
        expect(prisma.scheduleAssignment.update).toHaveBeenCalled();
      });
    });
  });

  describe('updateScheduleStatus', () => {
    beforeEach(() => {
      prisma.schedule.findUnique.mockResolvedValue({
        id: 'schedule-1',
        title: 'Missa das 19h',
        date: new Date('2026-06-20T19:00:00Z'),
      });
      prisma.schedule.update.mockResolvedValue({ id: 'schedule-1', status: ScheduleStatus.CANCELLED });
    });

    it('notifica todos os membros escalados (com userId, sem duplicar) quando a escala e cancelada', async () => {
      prisma.scheduleAssignment.findMany.mockResolvedValue([
        { member: { userId: 'user-1' } },
        { member: { userId: 'user-2' } },
        { member: { userId: 'user-1' } },
        { member: { userId: null } },
      ]);

      await service.updateScheduleStatus('schedule-1', ScheduleStatus.CANCELLED);

      expect(notificationsService.notifyUsers).toHaveBeenCalledWith(
        ['user-1', 'user-2'],
        'SCHEDULE_CANCELLED',
        expect.any(String),
        expect.stringContaining('Missa das 19h'),
        { type: 'SCHEDULE_CANCELLED', kind: 'schedule-cancelled', scheduleId: 'schedule-1' },
      );
    });

    it('nao notifica quando o novo status nao e CANCELLED', async () => {
      prisma.schedule.update.mockResolvedValue({ id: 'schedule-1', status: ScheduleStatus.CLOSED });

      await service.updateScheduleStatus('schedule-1', ScheduleStatus.CLOSED);

      expect(prisma.scheduleAssignment.findMany).not.toHaveBeenCalled();
      expect(notificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it('escala ja cancelada: cancelar de novo nao repete o aviso', async () => {
      prisma.schedule.findUnique.mockResolvedValue({
        id: 'schedule-1',
        title: 'Missa das 19h',
        status: ScheduleStatus.CANCELLED,
        date: new Date('2026-06-20T19:00:00Z'),
      });

      await service.updateScheduleStatus('schedule-1', ScheduleStatus.CANCELLED);

      expect(notificationsService.notifyUsers).not.toHaveBeenCalled();
    });

    it('desfazer o cancelamento avisa a equipe de que a escala foi reaberta', async () => {
      prisma.schedule.findUnique.mockResolvedValue({
        id: 'schedule-1',
        title: 'Missa das 19h',
        status: ScheduleStatus.CANCELLED,
        date: new Date('2026-06-20T19:00:00Z'),
      });
      prisma.scheduleAssignment.findMany.mockResolvedValue([{ member: { userId: 'user-1' } }]);

      await service.updateScheduleStatus('schedule-1', ScheduleStatus.OPEN);

      expect(notificationsService.notifyUsers).toHaveBeenCalledWith(
        ['user-1'],
        'TEAM_BROADCAST',
        'Escala reaberta',
        expect.stringContaining('Desconsidere o aviso de cancelamento'),
        { type: 'TEAM_BROADCAST', kind: 'schedule-reopened', scheduleId: 'schedule-1' },
      );
    });
  });

  describe('notifyMember (helper usado em createAssignment/replaceAssignment)', () => {
    it('membro sem usuário: não chama notifyUser e tenta SMS direto (roadmap 2.3)', async () => {
      prisma.member.findUnique.mockResolvedValue({ userId: null });

      await (service as any).notifyMember('member-1', 'ASSIGNMENT_CREATED', 'Titulo', 'Corpo');

      expect(notificationsService.notifyUser).not.toHaveBeenCalled();
      expect(notificationsService.notifyMemberWithoutAccountBySms).toHaveBeenCalledWith(
        'member-1',
        'Titulo',
        'Corpo',
      );
    });

    it('atribuição nova: push com type, kind, scheduleId e assignmentId (contrato 8)', async () => {
      prisma.member.findUnique.mockResolvedValue({ userId: 'user-9' });
      await (service as any).notifyAssignmentCreated({
        id: 'as-1',
        memberId: 'member-1',
        scheduleId: 'schedule-1',
        schedule: { title: 'Missa', date: new Date('2026-11-01T00:00:00Z'), startTime: '10:00', event: null, community: { id: 'c1', name: 'Matriz' } },
      });
      expect(notificationsService.notifyUser).toHaveBeenCalledWith(
        'user-9',
        'ASSIGNMENT_CREATED',
        expect.any(String),
        expect.any(String),
        { type: 'ASSIGNMENT_CREATED', kind: 'assignment-created', scheduleId: 'schedule-1', assignmentId: 'as-1', communityId: 'c1' },
      );
    });

    it('chama notificationsService.notifyUser quando o membro tem usuario vinculado', async () => {
      prisma.member.findUnique.mockResolvedValue({ userId: 'user-9' });

      await (service as any).notifyMember('member-1', 'ASSIGNMENT_CREATED', 'Titulo', 'Corpo', {
        scheduleId: 'schedule-1',
      });

      expect(notificationsService.notifyUser).toHaveBeenCalledWith(
        'user-9',
        'ASSIGNMENT_CREATED',
        'Titulo',
        'Corpo',
        { type: 'ASSIGNMENT_CREATED', scheduleId: 'schedule-1' },
      );
    });
  });
});
