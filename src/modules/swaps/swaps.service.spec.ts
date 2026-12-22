import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { SwapsService } from './swaps.service';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../../common/audit.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ScheduleConflictsService } from '../../common/schedule-conflicts.service';

describe('SwapsService (4.6)', () => {
  let service: SwapsService;
  let prisma: any;
  let hierarchy: { hasAccessToSchedule: jest.Mock };

  const user = { id: 'u1', role: UserRole.VOLUNTEER } as any;

  // Escala futura e aberta (a troca só vale antes do início)
  const openSchedule = (over: any = {}) => ({
    date: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    startTime: null,
    endTime: null,
    status: 'OPEN',
    deletedAt: null,
    title: 'Missa 18:00',
    communityId: 'c1',
    eventId: null,
    event: null,
    ...over,
  });
  let tx: any;

  beforeEach(async () => {
    tx = {
      scheduleAssignment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      assignmentSwapRequest: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'sw1', status: 'ACCEPTED' }),
      },
    };
    prisma = {
      member: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      scheduleAssignment: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
      assignmentSwapRequest: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      pastoralMember: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      pastoralCoordinator: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      event: { findUnique: jest.fn() },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    hierarchy = { hasAccessToSchedule: jest.fn().mockResolvedValue(true) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SwapsService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: NotificationsService, useValue: { notifyUser: jest.fn(), notifyUsers: jest.fn() } },
        {
          provide: ScheduleConflictsService,
          useValue: { findConflicts: jest.fn().mockResolvedValue([]), summarize: jest.fn().mockReturnValue('') },
        },
      ],
    }).compile();
    service = module.get<SwapsService>(SwapsService);
  });

  it('push ao convidado leva kind, scheduleId e assignmentId (contrato 8)', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.member.findUnique.mockResolvedValue({ userId: 'u-convidado' });
    prisma.scheduleAssignment.findUnique.mockResolvedValue({
      id: 'a1',
      scheduleId: 's1',
      memberId: 'meu-member',
      checkedIn: false,
      communityPastoralId: 'cp-musica',
      pastoralGroupId: null,
      schedule: openSchedule(),
    });
    prisma.pastoralMember.findFirst.mockResolvedValue({ id: 'pm-colega' });
    prisma.assignmentSwapRequest.create.mockResolvedValue({ id: 'sw1' });
    const notifications = (service as any).notificationsService;

    await service.requestSwap({ assignmentId: 'a1', targetMemberId: 'colega' }, user);

    expect(notifications.notifyUser).toHaveBeenCalledWith('u-convidado', 'TEAM_BROADCAST', expect.any(String), expect.any(String), {
      type: 'TEAM_BROADCAST',
      kind: 'swap-requested',
      swapId: 'sw1',
      assignmentId: 'a1',
    });
    // R15: sem scheduleId — o app instalado levaria o voluntário à tela de coordenação
    expect(notifications.notifyUser.mock.calls[0][4]).not.toHaveProperty('scheduleId');
  });

  it('AESC-03: troca ABERTA avisa os colegas da pastoral (sem scheduleId)', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.scheduleAssignment.findUnique.mockResolvedValue({
      id: 'a1',
      scheduleId: 's1',
      memberId: 'meu-member',
      checkedIn: false,
      communityPastoralId: 'cp-musica',
      pastoralGroupId: null,
      schedule: openSchedule(),
    });
    prisma.assignmentSwapRequest.create.mockResolvedValue({ id: 'sw1' });
    prisma.pastoralMember.findMany.mockResolvedValue([
      { member: { userId: 'u-ana' } },
      { member: { userId: null } },
      { member: { userId: 'u-ana' } },
    ]);
    const notifications = (service as any).notificationsService;

    await service.requestSwap({ assignmentId: 'a1' }, user);

    const where = prisma.pastoralMember.findMany.mock.calls[0][0].where;
    expect(where.communityPastoralId).toBe('cp-musica');
    expect(where.member.id).toEqual({ not: 'meu-member' });
    expect(notifications.notifyUsers).toHaveBeenCalledWith(
      ['u-ana'],
      'TEAM_BROADCAST',
      'Pedido de troca de escala',
      expect.stringContaining('Missa 18:00'),
      { type: 'TEAM_BROADCAST', kind: 'swap-requested', swapId: 'sw1', assignmentId: 'a1' },
    );
  });

  // Pedido pendente com a atribuição ainda do solicitante e escala futura
  const pendingSwap = (over: any = {}, assignmentOver: any = {}) => ({
    id: 'sw1',
    status: 'PENDING',
    targetId: 'target',
    requesterId: 'req',
    assignmentId: 'a1',
    assignment: {
      scheduleId: 's1',
      memberId: 'req',
      checkedIn: false,
      communityPastoralId: null,
      schedule: openSchedule({ communityId: null }),
      ...assignmentOver,
    },
    ...over,
  });

  it('AESC-03: aceite avisa quem pediu a troca (sem scheduleId)', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target', fullName: 'Bia' });
    prisma.member.findUnique.mockResolvedValue({ userId: 'u-req' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(pendingSwap());
    prisma.scheduleAssignment.findFirst.mockResolvedValue(null);
    const notifications = (service as any).notificationsService;

    await service.accept('sw1', user);

    expect(prisma.member.findUnique).toHaveBeenCalledWith({ where: { id: 'req' }, select: { userId: true } });
    expect(notifications.notifyUser).toHaveBeenCalledWith(
      'u-req',
      'TEAM_BROADCAST',
      'Sua troca de escala foi aceita',
      expect.stringContaining('Bia assumiu a escala "Missa 18:00"'),
      { type: 'TEAM_BROADCAST', kind: 'swap-accepted', swapId: 'sw1', assignmentId: 'a1' },
    );
  });

  it('só o dono da atribuição pode pedir troca', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.scheduleAssignment.findUnique.mockResolvedValue({
      id: 'a1',
      memberId: 'outro-member',
      checkedIn: false,
      schedule: openSchedule(),
    });

    await expect(
      service.requestSwap({ assignmentId: 'a1' }, user),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('AESC-10: segundo pedido aberto para a mesma escala → 409', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.scheduleAssignment.findUnique.mockResolvedValue({
      id: 'a1',
      memberId: 'meu-member',
      checkedIn: false,
      communityPastoralId: 'cp-musica',
      pastoralGroupId: null,
      schedule: openSchedule(),
    });
    prisma.assignmentSwapRequest.findFirst.mockResolvedValue({ id: 'sw-antigo' });

    await expect(service.requestSwap({ assignmentId: 'a1' }, user)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.assignmentSwapRequest.create).not.toHaveBeenCalled();
  });

  it('BESC-07: escala cancelada ou já iniciada não aceita pedido de troca → 400', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.scheduleAssignment.findUnique.mockResolvedValueOnce({
      id: 'a1',
      memberId: 'meu-member',
      checkedIn: false,
      schedule: openSchedule({ status: 'CANCELLED' }),
    });
    await expect(service.requestSwap({ assignmentId: 'a1' }, user)).rejects.toBeInstanceOf(BadRequestException);

    prisma.scheduleAssignment.findUnique.mockResolvedValueOnce({
      id: 'a1',
      memberId: 'meu-member',
      checkedIn: false,
      schedule: openSchedule({ date: new Date(Date.now() - 24 * 3600 * 1000) }),
    });
    await expect(service.requestSwap({ assignmentId: 'a1' }, user)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.assignmentSwapRequest.create).not.toHaveBeenCalled();
  });

  it('BESC-13: convite direcionado só para colega da mesma pastoral → 400', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'meu-member' });
    prisma.scheduleAssignment.findUnique.mockResolvedValue({
      id: 'a1',
      memberId: 'meu-member',
      checkedIn: false,
      communityPastoralId: 'cp-musica',
      pastoralGroupId: null,
      schedule: openSchedule(),
    });
    prisma.pastoralMember.findFirst.mockResolvedValue(null);

    await expect(
      service.requestSwap({ assignmentId: 'a1', targetMemberId: 'estranho' }, user),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.assignmentSwapRequest.create).not.toHaveBeenCalled();
  });

  it('aceitar troca com conflito (já escalado) é bloqueado', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(pendingSwap());
    prisma.scheduleAssignment.findFirst.mockResolvedValue({ id: 'ja-escalado' });

    await expect(service.accept('sw1', user)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('aceitar troca válida transfere a atribuição (compare-and-set)', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(pendingSwap());
    prisma.scheduleAssignment.findFirst.mockResolvedValue(null); // sem conflito

    const res: any = await service.accept('sw1', user);
    expect(res.status).toBe('ACCEPTED');
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(tx.assignmentSwapRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'sw1', status: 'PENDING' } }),
    );
    expect(tx.scheduleAssignment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'a1', memberId: 'req', checkedIn: false },
        data: expect.objectContaining({ memberId: 'target' }),
      }),
    );
  });

  it('BESC-03: aceite concorrente (pedido já fechado) → 409 sem mover a escala', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(pendingSwap());
    prisma.scheduleAssignment.findFirst.mockResolvedValue(null);
    tx.assignmentSwapRequest.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(service.accept('sw1', user)).rejects.toBeInstanceOf(ConflictException);
    expect(tx.scheduleAssignment.updateMany).not.toHaveBeenCalled();
  });

  it('BESC-03: escala que já mudou de dono → 409', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(pendingSwap({}, { memberId: 'outra-pessoa' }));

    await expect(service.accept('sw1', user)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('BESC-09: aceite avisa o coordenador da pastoral (sem quem pediu nem quem assumiu)', async () => {
    prisma.member.findFirst.mockResolvedValue({ id: 'target', fullName: 'Bia' });
    prisma.member.findUnique.mockResolvedValue({ userId: 'u-req' });
    prisma.assignmentSwapRequest.findUnique.mockResolvedValue(
      pendingSwap({}, { communityPastoralId: 'cp-musica' }),
    );
    prisma.scheduleAssignment.findFirst.mockResolvedValue(null);
    prisma.pastoralMember.findFirst.mockResolvedValue({ id: 'pm-bia' });
    prisma.pastoralCoordinator.findMany.mockResolvedValue([
      { member: { userId: 'u-coord' } },
      { member: { userId: 'u-target' } },
    ]);
    prisma.member.findMany.mockResolvedValue([
      { id: 'req', userId: 'u-req', fullName: 'Ana' },
      { id: 'target', userId: 'u-target', fullName: 'Bia' },
    ]);
    const notifications = (service as any).notificationsService;

    await service.accept('sw1', user);

    expect(notifications.notifyUsers).toHaveBeenCalledWith(
      ['u-coord'],
      'TEAM_BROADCAST',
      'Troca de escala',
      expect.stringContaining('no lugar de Ana'),
      { type: 'TEAM_BROADCAST', kind: 'swap-accepted', swapId: 'sw1' },
    );
  });

  // ===== Onda 2: recusa/cancelamento só de pedido PENDENTE e por quem pode =====
  describe('reject / cancel', () => {
    const swap = (over: any = {}) => ({
      id: 'sw1',
      status: 'PENDING',
      targetId: null,
      requesterId: 'm-req',
      assignmentId: 'a1',
      assignment: { scheduleId: 's1', communityPastoralId: 'cp-musica' },
      ...over,
    });

    it('troca ABERTA: fiel/voluntário NÃO recusa (antes, sumia para todos) → 403', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-colega' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());

      await expect(service.reject('sw1', user)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.assignmentSwapRequest.updateMany).not.toHaveBeenCalled();
    });

    it('troca direcionada: só o convidado recusa; outro membro → 403', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-intruso' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ targetId: 'm-convidado' }));

      await expect(service.reject('sw1', user)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.assignmentSwapRequest.updateMany).not.toHaveBeenCalled();
    });

    it('o convidado recusa um pedido pendente (compare-and-set em PENDING)', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-convidado' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ targetId: 'm-convidado' }));

      await service.reject('sw1', user);

      expect(prisma.assignmentSwapRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'sw1', status: 'PENDING' }, data: expect.objectContaining({ status: 'REJECTED' }) }),
      );
      expect(hierarchy.hasAccessToSchedule).not.toHaveBeenCalled();
    });

    it('pedido já resolvido (aceito) não volta a ser recusado → 400', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-convidado' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ targetId: 'm-convidado', status: 'ACCEPTED' }));

      await expect(service.reject('sw1', user)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.assignmentSwapRequest.updateMany).not.toHaveBeenCalled();
    });

    it('corrida com um aceite (CAS não casa) → 400', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-convidado' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ targetId: 'm-convidado' }));
      prisma.assignmentSwapRequest.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.reject('sw1', user)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('coordenação com escopo encerra troca aberta', async () => {
      prisma.member.findFirst.mockResolvedValue(null);
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());
      const coord = { id: 'u-coord', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' } as any;

      await service.reject('sw1', coord);

      expect(hierarchy.hasAccessToSchedule).toHaveBeenCalledWith('u-coord', 's1');
      expect(prisma.assignmentSwapRequest.updateMany).toHaveBeenCalled();
    });

    it('coordenação SEM escopo sobre a escala (outra paróquia) → 403', async () => {
      prisma.member.findFirst.mockResolvedValue(null);
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());
      hierarchy.hasAccessToSchedule.mockResolvedValue(false);
      const coord = { id: 'u-coord', role: UserRole.PARISH_ADMIN, parishId: 'p-outra' } as any;

      await expect(service.reject('sw1', coord)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('coordenador de pastoral que só PARTICIPA da pastoral da atribuição → 403', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-pc' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());
      const pc = {
        id: 'u-pc',
        role: UserRole.PASTORAL_COORDINATOR,
        pastoralIds: ['cp-musica'],
        coordinatedPastoralIds: ['cp-liturgia'],
      } as any;

      await expect(service.reject('sw1', pc)).rejects.toBeInstanceOf(ForbiddenException);
      expect(hierarchy.hasAccessToSchedule).not.toHaveBeenCalled();
    });

    it('cancel: pedido já resolvido não é cancelado → 400', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-req' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ status: 'REJECTED' }));

      await expect(service.cancel('sw1', user)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.assignmentSwapRequest.updateMany).not.toHaveBeenCalled();
    });

    it('cancel: só o solicitante → 403 para os demais', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-outro' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());

      await expect(service.cancel('sw1', user)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('cancel: o solicitante cancela o pedido pendente', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-req' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap());

      await service.cancel('sw1', user);

      expect(prisma.assignmentSwapRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'sw1', status: 'PENDING' }, data: expect.objectContaining({ status: 'CANCELLED' }) }),
      );
    });

    it('BESC-09: cancel de troca direcionada avisa o convidado', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-req', fullName: 'Ana' });
      prisma.member.findUnique.mockResolvedValue({ userId: 'u-convidado' });
      prisma.assignmentSwapRequest.findUnique.mockResolvedValue(swap({ targetId: 'm-convidado' }));
      const notifications = (service as any).notificationsService;

      await service.cancel('sw1', user);

      expect(prisma.member.findUnique).toHaveBeenCalledWith({ where: { id: 'm-convidado' }, select: { userId: true } });
      expect(notifications.notifyUser).toHaveBeenCalledWith(
        'u-convidado',
        'TEAM_BROADCAST',
        'Pedido de troca cancelado',
        expect.stringContaining('Ana cancelou'),
        { type: 'TEAM_BROADCAST', kind: 'swap-cancelled', swapId: 'sw1', assignmentId: 'a1' },
      );
    });
  });

  // ===== GET /swaps/candidates (convite do painel sem depender de GET /members) =====
  describe('listCandidates', () => {
    const assignment = (over: any = {}) => ({
      id: 'a1',
      memberId: 'm-dono',
      scheduleId: 's1',
      communityPastoralId: 'cp-musica',
      pastoralGroupId: null,
      schedule: { communityId: null, deletedAt: null, event: { communityId: 'c1' } },
      ...over,
    });

    it('dono da atribuição: colegas ativos da mesma pastoral na comunidade da escala, só nome', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(assignment());
      prisma.member.findFirst.mockResolvedValue({ id: 'm-dono' });
      prisma.pastoralMember.findMany.mockResolvedValue([
        { member: { id: 'm-ana', fullName: 'Ana' } },
        { member: { id: 'm-ana', fullName: 'Ana' } },
        { member: { id: 'm-bia', fullName: 'Bia' } },
      ]);

      const result = await service.listCandidates('a1', user);

      expect(result).toEqual([
        { memberId: 'm-ana', fullName: 'Ana' },
        { memberId: 'm-bia', fullName: 'Bia' },
      ]);
      const query = prisma.pastoralMember.findMany.mock.calls[0][0];
      expect(query.where.communityPastoralId).toBe('cp-musica');
      expect(query.where.member.id).toEqual({ not: 'm-dono' });
      expect(query.where.member.OR).toEqual([
        { communityId: 'c1' },
        { communityLinks: { some: { communityId: 'c1', isActive: true } } },
      ]);
      expect(query.select).toEqual({ member: { select: { id: true, fullName: true } } });
    });

    it('pastoral por grupos: os colegas do mesmo grupo', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(assignment({ pastoralGroupId: 'g1' }));
      prisma.member.findFirst.mockResolvedValue({ id: 'm-dono' });

      await service.listCandidates('a1', user);

      const where = prisma.pastoralMember.findMany.mock.calls[0][0].where;
      expect(where.pastoralGroupId).toBe('g1');
      expect(where.communityPastoralId).toBeUndefined();
    });

    it('terceiro (fiel que não é o dono) → 403, sem consultar membros', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(assignment());
      prisma.member.findFirst.mockResolvedValue({ id: 'm-curioso' });

      await expect(service.listCandidates('a1', user)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.pastoralMember.findMany).not.toHaveBeenCalled();
    });

    it('coordenação com escopo consulta pelo membro', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(assignment());
      prisma.member.findFirst.mockResolvedValue(null);
      const coord = { id: 'u-coord', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' } as any;

      await service.listCandidates('a1', coord);

      expect(hierarchy.hasAccessToSchedule).toHaveBeenCalledWith('u-coord', 's1');
      expect(prisma.pastoralMember.findMany).toHaveBeenCalled();
    });

    it('atribuição sem pastoral nem grupo: lista vazia (negar por padrão)', async () => {
      prisma.scheduleAssignment.findUnique.mockResolvedValue(assignment({ communityPastoralId: null }));
      prisma.member.findFirst.mockResolvedValue({ id: 'm-dono' });

      await expect(service.listCandidates('a1', user)).resolves.toEqual([]);
      expect(prisma.pastoralMember.findMany).not.toHaveBeenCalled();
    });
  });
});
