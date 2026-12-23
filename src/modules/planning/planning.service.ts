import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { ActionStatus, PlanStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { memberOfParishWhere } from '../pastorals/coordination-scope';
import { parseYmd } from '../../common/schedule-time';

/**
 * Prazo da ação é um DIA: grava o dia civil às 12:00Z (mesma convenção dos
 * lançamentos financeiros). Aceita 'AAAA-MM-DD' ou ISO; antes, o
 * '2026-12-20T00:00:00Z' do painel aparecia como 19/12 no fuso de Brasília.
 */
function dueDateOrNull(raw?: string | null): Date | null {
  if (!raw) return null;
  const day = String(raw).trim().slice(0, 10);
  if (!parseYmd(day)) throw new BadRequestException('Prazo inválido. Use uma data no formato AAAA-MM-DD');
  return new Date(`${day}T12:00:00Z`);
}

/**
 * Planejamento pastoral (roadmap 3.2).
 * Objetivos → metas → ações. Atividades (Event) podem ser vinculadas a objetivos,
 * o elo que tira o sistema da condição de "apenas agenda de tarefas".
 */
@Injectable()
export class PlanningService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
  ) {}

  private auditActor(user: CurrentUser) {
    return { id: user.id, email: user.email, role: user.role };
  }

  private canManagePlan(role: UserRole) {
    return role !== UserRole.VOLUNTEER && role !== UserRole.FAITHFUL;
  }

  async createPlan(dto: { title: string; year: number; communityId?: string }, user: CurrentUser) {
    if (!this.canManagePlan(user.role)) {
      throw new ForbiddenException('Você não tem permissão para criar planos pastorais');
    }
    const isSystemAdmin = user.role === UserRole.SYSTEM_ADMIN;
    if (!user.parishId && !isSystemAdmin) {
      throw new BadRequestException('Usuário sem paróquia vinculada');
    }
    // A plataforma não tem paróquia própria: o plano vai para a paróquia da
    // comunidade escolhida (antes caía em parishId indefinido → 500)
    if (isSystemAdmin && !dto.communityId) {
      throw new BadRequestException('Escolha a comunidade do plano');
    }
    let parishId = user.parishId;
    if (dto.communityId) {
      const inScope = await this.hierarchyService.isCommunityInScope(user, dto.communityId);
      if (!inScope) throw new ForbiddenException('Comunidade fora do seu escopo');
      // O plano é gravado na paróquia do usuário: a comunidade tem de ser dela
      const community = await this.prisma.community.findUnique({
        where: { id: dto.communityId },
        select: { parishId: true },
      });
      if (!community) throw new NotFoundException('Comunidade não encontrada');
      if (isSystemAdmin) parishId = community.parishId;
      if (community.parishId !== parishId) {
        throw new ForbiddenException('Comunidade fora da sua paróquia');
      }
    }

    const plan = await this.prisma.pastoralPlan.create({
      data: { title: dto.title, year: dto.year, parishId: parishId!, communityId: dto.communityId ?? null },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'PastoralPlan', entityId: plan.id });
    return plan;
  }

  async listPlans(user: CurrentUser) {
    const where: any = { deletedAt: null };
    // Mesma regra do loadPlanInScope: plano é da paróquia do usuário. Sem
    // paróquia (ex.: diocesano, coordenação sem parishId), a lista é vazia —
    // antes caía sem filtro e devolvia os planos do país inteiro
    if (user.role !== UserRole.SYSTEM_ADMIN) {
      if (!user.parishId) return [];
      where.parishId = user.parishId;
    }
    return this.prisma.pastoralPlan.findMany({
      where,
      include: {
        _count: { select: { objectives: true } },
        community: { select: { id: true, name: true } },
      },
      orderBy: { year: 'desc' },
    });
  }

  private async loadPlanInScope(planId: string, user: CurrentUser) {
    const plan = await this.prisma.pastoralPlan.findFirst({ where: { id: planId, deletedAt: null } });
    if (!plan) throw new NotFoundException('Plano não encontrado');
    if (user.role !== UserRole.SYSTEM_ADMIN && plan.parishId !== user.parishId) {
      throw new ForbiddenException('Plano fora do seu escopo');
    }
    return plan;
  }

  /**
   * Corrigir e excluir (plano, objetivo, meta) é da administração da paróquia
   * ou da coordenação da comunidade dona do plano. A coordenação de pastoral,
   * e a de outra comunidade, continuam acrescentando itens e atualizando o
   * andamento, mas não apagam nem reescrevem o plano dos outros.
   */
  private async assertCanEditPlan(plan: { communityId: string | null }, user: CurrentUser) {
    if (
      user.role === UserRole.SYSTEM_ADMIN ||
      user.role === UserRole.DIOCESAN_ADMIN ||
      user.role === UserRole.PARISH_ADMIN
    ) {
      return;
    }
    if (
      user.role === UserRole.COMMUNITY_COORDINATOR &&
      plan.communityId &&
      (await this.hierarchyService.isCommunityInScope(user, plan.communityId))
    ) {
      return;
    }
    throw new ForbiddenException('Só a coordenação da comunidade ou a administração da paróquia altera este plano');
  }

  async getPlan(planId: string, user: CurrentUser) {
    await this.loadPlanInScope(planId, user);
    return this.prisma.pastoralPlan.findUnique({
      where: { id: planId },
      include: {
        objectives: {
          include: {
            goals: true,
            actions: {
              include: { responsibleMember: { select: { id: true, fullName: true } } },
            },
            _count: { select: { events: true } },
          },
        },
      },
    });
  }

  async updatePlanStatus(planId: string, status: PlanStatus, user: CurrentUser) {
    await this.loadPlanInScope(planId, user);
    return this.prisma.pastoralPlan.update({ where: { id: planId }, data: { status } });
  }

  /** Corrige título e ano do plano (campo ausente fica como está). */
  async updatePlan(planId: string, dto: { title?: string; year?: number }, user: CurrentUser) {
    const before = await this.loadPlanInScope(planId, user);
    await this.assertCanEditPlan(before, user);
    const updated = await this.prisma.pastoralPlan.update({
      where: { id: planId },
      data: {
        ...(dto.title != null ? { title: dto.title } : {}),
        ...(dto.year != null ? { year: dto.year } : {}),
      },
    });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'UPDATE',
      entity: 'PastoralPlan',
      entityId: planId,
      before: { title: before.title, year: before.year },
      after: { title: updated.title, year: updated.year },
    });
    return updated;
  }

  async addObjective(planId: string, description: string, user: CurrentUser) {
    await this.loadPlanInScope(planId, user);
    const objective = await this.prisma.pastoralObjective.create({ data: { planId, description } });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'PastoralObjective', entityId: objective.id });
    return objective;
  }

  private async loadObjectiveInScope(objectiveId: string, user: CurrentUser) {
    const objective = await this.prisma.pastoralObjective.findUnique({
      where: { id: objectiveId },
      include: { plan: true },
    });
    if (!objective) throw new NotFoundException('Objetivo não encontrado');
    if (user.role !== UserRole.SYSTEM_ADMIN && objective.plan.parishId !== user.parishId) {
      throw new ForbiddenException('Objetivo fora do seu escopo');
    }
    return objective;
  }

  /** Corrige o texto do objetivo. */
  async updateObjective(objectiveId: string, description: string, user: CurrentUser) {
    const before = await this.loadObjectiveInScope(objectiveId, user);
    await this.assertCanEditPlan(before.plan, user);
    const updated = await this.prisma.pastoralObjective.update({
      where: { id: objectiveId },
      data: { description },
    });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'UPDATE',
      entity: 'PastoralObjective',
      entityId: objectiveId,
      before: { description: before.description },
      after: { description },
    });
    return updated;
  }

  /**
   * Exclui o objetivo digitado errado. Com ação cadastrada, não: a ação guarda
   * responsável, prazo e resultados (cancele a ação em vez de apagar o
   * objetivo). As metas saem junto; atividades vinculadas só perdem o vínculo.
   */
  async removeObjective(objectiveId: string, user: CurrentUser) {
    const objective = await this.loadObjectiveInScope(objectiveId, user);
    await this.assertCanEditPlan(objective.plan, user);
    const actions =await this.prisma.pastoralAction.count({ where: { objectiveId } });
    if (actions > 0) {
      throw new ConflictException(
        `Este objetivo tem ${actions} ação(ões) cadastrada(s) e não pode ser excluído. Corrija o texto ou cancele as ações.`,
      );
    }
    await this.prisma.pastoralObjective.delete({ where: { id: objectiveId } });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'DELETE',
      entity: 'PastoralObjective',
      entityId: objectiveId,
      before: { planId: objective.planId, description: objective.description },
    });
    return { id: objectiveId, deleted: true };
  }

  async addGoal(
    objectiveId: string,
    dto: { description: string; indicator?: string; targetValue?: string },
    user: CurrentUser,
  ) {
    await this.loadObjectiveInScope(objectiveId, user);
    return this.prisma.pastoralGoal.create({
      data: {
        objectiveId,
        description: dto.description,
        indicator: dto.indicator ?? null,
        targetValue: dto.targetValue ?? null,
      },
    });
  }

  private async loadGoalInScope(goalId: string, user: CurrentUser) {
    const goal = await this.prisma.pastoralGoal.findUnique({
      where: { id: goalId },
      include: { objective: { include: { plan: true } } },
    });
    if (!goal) throw new NotFoundException('Meta não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && goal.objective.plan.parishId !== user.parishId) {
      throw new ForbiddenException('Meta fora do seu escopo');
    }
    return goal;
  }

  async updateGoalProgress(goalId: string, currentValue: string, user: CurrentUser) {
    await this.loadGoalInScope(goalId, user);
    return this.prisma.pastoralGoal.update({ where: { id: goalId }, data: { currentValue } });
  }

  /** Corrige descrição, indicador e valor da meta (`null`/vazio apaga os opcionais). */
  async updateGoal(
    goalId: string,
    dto: { description?: string; indicator?: string | null; targetValue?: string | null },
    user: CurrentUser,
  ) {
    const before = await this.loadGoalInScope(goalId, user);
    await this.assertCanEditPlan(before.objective.plan, user);
    const optional = (value: string | null | undefined) => (value === undefined ? undefined : value?.trim() || null);
    const updated = await this.prisma.pastoralGoal.update({
      where: { id: goalId },
      data: {
        ...(dto.description != null ? { description: dto.description } : {}),
        ...(dto.indicator !== undefined ? { indicator: optional(dto.indicator) } : {}),
        ...(dto.targetValue !== undefined ? { targetValue: optional(dto.targetValue) } : {}),
      },
    });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'UPDATE',
      entity: 'PastoralGoal',
      entityId: goalId,
      before: { description: before.description, indicator: before.indicator, targetValue: before.targetValue },
      after: { description: updated.description, indicator: updated.indicator, targetValue: updated.targetValue },
    });
    return updated;
  }

  async removeGoal(goalId: string, user: CurrentUser) {
    const goal = await this.loadGoalInScope(goalId, user);
    await this.assertCanEditPlan(goal.objective.plan, user);
    await this.prisma.pastoralGoal.delete({ where: { id: goalId } });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'DELETE',
      entity: 'PastoralGoal',
      entityId: goalId,
      before: {
        objectiveId: goal.objectiveId,
        description: goal.description,
        indicator: goal.indicator,
        targetValue: goal.targetValue,
        currentValue: goal.currentValue,
      },
    });
    return { id: goalId, deleted: true };
  }

  async addAction(
    objectiveId: string,
    dto: { title: string; dueDate?: string; responsibleMemberId?: string },
    user: CurrentUser,
  ) {
    const objective = await this.loadObjectiveInScope(objectiveId, user);
    // Responsável do body: membro da paróquia do plano (o nome dele aparece
    // no detalhe do plano) — id de outra paróquia é recusado
    if (dto.responsibleMemberId) {
      const responsible = await this.prisma.member.findFirst({
        where: memberOfParishWhere(dto.responsibleMemberId, objective.plan.parishId),
        select: { id: true },
      });
      if (!responsible) throw new BadRequestException('Responsável fora da paróquia do plano');
    }
    const action = await this.prisma.pastoralAction.create({
      data: {
        objectiveId,
        title: dto.title,
        dueDate: dueDateOrNull(dto.dueDate),
        responsibleMemberId: dto.responsibleMemberId ?? null,
      },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'PastoralAction', entityId: action.id });
    return action;
  }

  private async loadActionInScope(actionId: string, user: CurrentUser) {
    const action = await this.prisma.pastoralAction.findUnique({
      where: { id: actionId },
      include: { objective: { include: { plan: true } } },
    });
    if (!action) throw new NotFoundException('Ação não encontrada');
    if (user.role !== UserRole.SYSTEM_ADMIN && action.objective.plan.parishId !== user.parishId) {
      throw new ForbiddenException('Ação fora do seu escopo');
    }
    return action;
  }

  async updateAction(
    actionId: string,
    dto: { status?: ActionStatus; resultNotes?: string | null; dueDate?: string | null; title?: string },
    user: CurrentUser,
  ) {
    await this.loadActionInScope(actionId, user);
    const updated = await this.prisma.pastoralAction.update({
      where: { id: actionId },
      data: {
        // `null` em campo obrigatório (situação, título) é ignorado, não vira 500
        ...(dto.status != null ? { status: dto.status } : {}),
        ...(dto.resultNotes !== undefined ? { resultNotes: dto.resultNotes } : {}),
        ...(dto.title != null ? { title: dto.title } : {}),
        ...(dto.dueDate !== undefined ? { dueDate: dueDateOrNull(dto.dueDate) } : {}),
      },
    });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'UPDATE',
      entity: 'PastoralAction',
      entityId: actionId,
      metadata: { status: dto.status, hasResults: dto.resultNotes !== undefined },
    });
    return updated;
  }

  /** Vincula (ou desvincula) uma atividade/evento a um objetivo pastoral. */
  async linkEventToObjective(eventId: string, objectiveId: string | null, user: CurrentUser) {
    const event = await this.prisma.event.findFirst({ where: { id: eventId, deletedAt: null } });
    if (!event) throw new NotFoundException('Evento não encontrado');

    const canManage = await this.hierarchyService.canManageEvent(user.id, eventId);
    if (!canManage) throw new ForbiddenException('Você não pode alterar este evento');

    if (objectiveId) {
      await this.loadObjectiveInScope(objectiveId, user);
    }

    return this.prisma.event.update({ where: { id: eventId }, data: { objectiveId } });
  }
}
