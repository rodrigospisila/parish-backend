import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PlanningService } from './planning.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePlanDto, UpdateActionDto, UpdatePlanStatusDto, CreateObjectiveDto } from './dto/planning.dto';

describe('PlanningService (3.2)', () => {
  let service: PlanningService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock; canManageEvent: jest.Mock };

  const coord = { id: 'u1', role: UserRole.PASTORAL_COORDINATOR, parishId: 'p1' } as any;

  beforeEach(async () => {
    prisma = {
      pastoralPlan: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      pastoralObjective: { create: jest.fn(), findUnique: jest.fn() },
      pastoralAction: { create: jest.fn().mockResolvedValue({ id: 'ac1' }) },
      community: { findUnique: jest.fn().mockResolvedValue({ parishId: 'p1' }) },
      member: { findFirst: jest.fn() },
      event: { findFirst: jest.fn(), update: jest.fn() },
    };
    hierarchy = { isCommunityInScope: jest.fn().mockResolvedValue(true), canManageEvent: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlanningService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get<PlanningService>(PlanningService);
  });

  it('FAITHFUL não cria plano pastoral', async () => {
    await expect(
      service.createPlan({ title: 'Plano', year: 2026 }, { id: 'u', role: UserRole.FAITHFUL, parishId: 'p1' } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('coordenador cria plano na sua paróquia', async () => {
    prisma.pastoralPlan.create.mockResolvedValue({ id: 'pl1' });
    await service.createPlan({ title: 'Plano 2026', year: 2026 }, coord);
    const arg = prisma.pastoralPlan.create.mock.calls[0][0];
    expect(arg.data.parishId).toBe('p1');
  });

  describe('linkEventToObjective (elo atividade→objetivo)', () => {
    it('vincula evento a objetivo do escopo', async () => {
      prisma.event.findFirst.mockResolvedValue({ id: 'e1' });
      hierarchy.canManageEvent.mockResolvedValue(true);
      prisma.pastoralObjective.findUnique.mockResolvedValue({ id: 'o1', plan: { parishId: 'p1' } });
      prisma.event.update.mockResolvedValue({ id: 'e1', objectiveId: 'o1' });

      await service.linkEventToObjective('e1', 'o1', coord);
      expect(prisma.event.update).toHaveBeenCalledWith({ where: { id: 'e1' }, data: { objectiveId: 'o1' } });
    });

    it('nega quando o usuário não pode gerenciar o evento', async () => {
      prisma.event.findFirst.mockResolvedValue({ id: 'e1' });
      hierarchy.canManageEvent.mockResolvedValue(false);

      await expect(service.linkEventToObjective('e1', 'o1', coord)).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
  describe('GET /planning/plans — escopo (negar por padrão)', () => {
    it('sem paróquia: lista vazia, sem consulta (antes: planos do país)', async () => {
      await expect(
        service.listPlans({ id: 'd', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any),
      ).resolves.toEqual([]);
      await expect(
        service.listPlans({ id: 'c', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' } as any),
      ).resolves.toEqual([]);
      expect(prisma.pastoralPlan.findMany).not.toHaveBeenCalled();
    });

    it('com paróquia: só os planos dela; SYSTEM_ADMIN sem filtro', async () => {
      await service.listPlans(coord);
      expect(prisma.pastoralPlan.findMany.mock.calls[0][0].where).toEqual({ deletedAt: null, parishId: 'p1' });
      await service.listPlans({ id: 's', role: UserRole.SYSTEM_ADMIN } as any);
      expect(prisma.pastoralPlan.findMany.mock.calls[1][0].where).toEqual({ deletedAt: null });
    });
  });

  describe('ids do body', () => {
    it('createPlan: comunidade de outra paróquia é recusada', async () => {
      prisma.community.findUnique.mockResolvedValue({ parishId: 'p2' });
      await expect(
        service.createPlan({ title: 'Plano', year: 2026, communityId: 'c9' }, coord),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.pastoralPlan.create).not.toHaveBeenCalled();
    });

    it('createPlan: comunidade da própria paróquia é aceita', async () => {
      prisma.pastoralPlan.create.mockResolvedValue({ id: 'pl2' });
      await service.createPlan({ title: 'Plano', year: 2026, communityId: 'c1' }, coord);
      expect(prisma.pastoralPlan.create.mock.calls[0][0].data).toMatchObject({ parishId: 'p1', communityId: 'c1' });
    });

    it('addAction: responsável de outra paróquia é recusado; da paróquia, aceito', async () => {
      prisma.pastoralObjective.findUnique.mockResolvedValue({ id: 'o1', plan: { parishId: 'p1' } });
      prisma.member.findFirst.mockResolvedValue(null);
      await expect(
        service.addAction('o1', { title: 'Visitar famílias', responsibleMemberId: 'm-x' }, coord),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.pastoralAction.create).not.toHaveBeenCalled();

      prisma.member.findFirst.mockResolvedValue({ id: 'm1' });
      await service.addAction('o1', { title: 'Visitar famílias', responsibleMemberId: 'm1' }, coord);
      expect(prisma.member.findFirst.mock.calls[1][0].where.OR[0]).toEqual({ community: { parishId: 'p1' } });
      expect(prisma.pastoralAction.create).toHaveBeenCalled();
    });
  });

  describe('prazo da ação (dia civil)', () => {
    beforeEach(() => {
      prisma.pastoralObjective.findUnique.mockResolvedValue({ id: 'o1', plan: { parishId: 'p1' } });
    });

    it('ISO à meia-noite UTC ou só o dia viram o dia às 12:00Z (não aparece um dia antes)', async () => {
      await service.addAction('o1', { title: 'A', dueDate: '2026-12-20T00:00:00.000Z' }, coord);
      await service.addAction('o1', { title: 'B', dueDate: '2026-12-20' }, coord);
      const dues = prisma.pastoralAction.create.mock.calls.map(([args]: any[]) => args.data.dueDate.toISOString());
      expect(dues).toEqual(['2026-12-20T12:00:00.000Z', '2026-12-20T12:00:00.000Z']);
    });

    it('prazo inválido → 400; vazio → sem prazo', async () => {
      await expect(service.addAction('o1', { title: 'A', dueDate: '20/12/2026' }, coord)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await service.addAction('o1', { title: 'B', dueDate: '' }, coord);
      expect(prisma.pastoralAction.create.mock.calls[0][0].data.dueDate).toBeNull();
    });
  });
  describe('validação de entrada e plataforma (BAGE-21)', () => {
    const erros = async (cls: any, body: Record<string, unknown>) =>
      (await validate(plainToInstance(cls, body) as object)).map((e) => e.property);

    it('plano: título obrigatório (até 160), ano inteiro de 2000 a 2100', async () => {
      expect(await erros(CreatePlanDto, { title: 'Plano 2027', year: 2027 })).toEqual([]);
      expect(await erros(CreatePlanDto, { title: '   ', year: 2027 })).toEqual(['title']);
      expect(await erros(CreatePlanDto, { year: 2027 })).toEqual(['title']);
      expect(await erros(CreatePlanDto, { title: 'x'.repeat(161), year: 2027 })).toEqual(['title']);
      expect(await erros(CreatePlanDto, { title: 'Plano', year: 2026.5 })).toEqual(['year']);
      expect(await erros(CreatePlanDto, { title: 'Plano', year: 1999 })).toEqual(['year']);
    });

    it('situação do plano inválida e objetivo sem descrição: 400 (antes 500)', async () => {
      expect(await erros(UpdatePlanStatusDto, { status: 'ACTIVE' })).toEqual([]);
      expect(await erros(UpdatePlanStatusDto, { status: 'QUALQUER' })).toEqual(['status']);
      expect(await erros(CreateObjectiveDto, {})).toEqual(['description']);
    });

    it('ação: situação inválida é recusada; prazo vazio ou null passa (apaga)', async () => {
      expect(await erros(UpdateActionDto, { status: 'FEITO' })).toEqual(['status']);
      expect(await erros(UpdateActionDto, { dueDate: null })).toEqual([]);
      expect(await erros(UpdateActionDto, { dueDate: '' })).toEqual([]);
    });

    it('SYSTEM_ADMIN: exige comunidade e grava na paróquia dela', async () => {
      const sys = { id: 's', role: UserRole.SYSTEM_ADMIN } as any;
      await expect(service.createPlan({ title: 'Plano', year: 2027 }, sys)).rejects.toBeInstanceOf(BadRequestException);

      prisma.community.findUnique.mockResolvedValue({ parishId: 'p7' });
      prisma.pastoralPlan.create.mockResolvedValue({ id: 'pl7' });
      await service.createPlan({ title: 'Plano', year: 2027, communityId: 'c7' }, sys);
      expect(prisma.pastoralPlan.create.mock.calls[0][0].data).toMatchObject({ parishId: 'p7', communityId: 'c7' });
    });
  });
  describe('corrigir e excluir objetivo e meta (WAGE-23)', () => {
    const admin = { id: 'a1', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;

    beforeEach(() => {
      prisma.pastoralObjective.findUnique.mockResolvedValue({ id: 'o1', planId: 'pl1', description: 'Antigo', plan: { parishId: 'p1' } });
      prisma.pastoralObjective.update = jest.fn().mockResolvedValue({ id: 'o1', description: 'Novo' });
      prisma.pastoralObjective.delete = jest.fn().mockResolvedValue({ id: 'o1' });
      prisma.pastoralAction.count = jest.fn().mockResolvedValue(0);
      prisma.pastoralGoal = {
        findUnique: jest.fn().mockResolvedValue({
          id: 'g1',
          objectiveId: 'o1',
          description: 'Meta',
          indicator: 'Famílias',
          targetValue: '50',
          currentValue: '10',
          objective: { plan: { parishId: 'p1' } },
        }),
        update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'g1', ...data })),
        delete: jest.fn().mockResolvedValue({ id: 'g1' }),
      };
    });

    it('objetivo com ação cadastrada não é excluído (409); sem ação, sai', async () => {
      prisma.pastoralAction.count.mockResolvedValue(2);
      await expect(service.removeObjective('o1', admin)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.pastoralObjective.delete).not.toHaveBeenCalled();

      prisma.pastoralAction.count.mockResolvedValue(0);
      await expect(service.removeObjective('o1', admin)).resolves.toEqual({ id: 'o1', deleted: true });
    });

    it('objetivo de outra paróquia: 403', async () => {
      prisma.pastoralObjective.findUnique.mockResolvedValue({ id: 'o1', plan: { parishId: 'p2' } });
      await expect(service.updateObjective('o1', 'Novo', admin)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.pastoralObjective.update).not.toHaveBeenCalled();
    });

    it('meta: vazio apaga indicador; campo ausente fica como está', async () => {
      await service.updateGoal('g1', { description: 'Meta nova', indicator: '' }, admin);
      expect(prisma.pastoralGoal.update.mock.calls[0][0].data).toEqual({ description: 'Meta nova', indicator: null });
    });

    it('coordenação de pastoral não corrige nem exclui plano, objetivo ou meta (403)', async () => {
      prisma.pastoralPlan.findFirst.mockResolvedValue({ id: 'pl1', parishId: 'p1', communityId: null });
      prisma.pastoralPlan.update = jest.fn();
      await expect(service.updatePlan('pl1', { title: 'Outro' }, coord)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.updateObjective('o1', 'Novo', coord)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.removeObjective('o1', coord)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.updateGoal('g1', { description: 'Outra' }, coord)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.removeGoal('g1', coord)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.pastoralPlan.update).not.toHaveBeenCalled();
      expect(prisma.pastoralObjective.update).not.toHaveBeenCalled();
      expect(prisma.pastoralObjective.delete).not.toHaveBeenCalled();
      expect(prisma.pastoralGoal.update).not.toHaveBeenCalled();
      expect(prisma.pastoralGoal.delete).not.toHaveBeenCalled();
    });

    it('coordenação de comunidade: só no plano da comunidade que ela gere', async () => {
      const commCoord = { id: 'cc', role: UserRole.COMMUNITY_COORDINATOR, parishId: 'p1' } as any;

      // Plano da paróquia inteira: não
      await expect(service.removeObjective('o1', commCoord)).rejects.toBeInstanceOf(ForbiddenException);
      expect(hierarchy.isCommunityInScope).not.toHaveBeenCalled();

      // Plano de outra comunidade: não
      prisma.pastoralObjective.findUnique.mockResolvedValue({
        id: 'o1',
        planId: 'pl1',
        description: 'Antigo',
        plan: { parishId: 'p1', communityId: 'c2' },
      });
      hierarchy.isCommunityInScope.mockResolvedValue(false);
      await expect(service.removeObjective('o1', commCoord)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.pastoralObjective.delete).not.toHaveBeenCalled();

      // Plano da própria comunidade: sim
      hierarchy.isCommunityInScope.mockResolvedValue(true);
      await expect(service.removeObjective('o1', commCoord)).resolves.toEqual({ id: 'o1', deleted: true });
      expect(hierarchy.isCommunityInScope).toHaveBeenLastCalledWith(commCoord, 'c2');
    });
  });
});
