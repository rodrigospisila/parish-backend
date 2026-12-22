import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { BillingAccountStatus, BillingCycle, CommunityPlanStatus, PlanTier, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { pilotParishWhere } from '../jobs/plan-lifecycle-rules';
import { PlanAccessService, activeMembersWhere } from './plan-access.service';
import { addDays, graceEndsAt, hasPaidAccess, isPeriodOverdue, monthlyEquivalentCents } from './plan-rules';
import { planTransition, tierPrice } from './plan-transitions';
import { UpdateCommunityPlanDto } from './dto/update-community-plan.dto';
import { UpsertPlanTierDto } from './dto/upsert-plan-tier.dto';

/**
 * "Já usa a plataforma": tem pastoral, escala, turma de catequese, sala,
 * documento ou alguém com papel acima de FAITHFUL ligado a ela. Mesmo
 * critério do script prisma/platform/iniciar-testes.ts.
 */
export const COMMUNITY_IN_USE_WHERE: Prisma.CommunityWhereInput[] = [
  { communityPastorals: { some: { deletedAt: null } } },
  { schedules: { some: { deletedAt: null } } },
  { catechesisClasses: { some: { deletedAt: null } } },
  { rooms: { some: { deletedAt: null } } },
  { documents: { some: { deletedAt: null } } },
  { users: { some: { role: { not: UserRole.FAITHFUL } } } },
  { userCommunities: { some: { isActive: true, role: { not: UserRole.FAITHFUL } } } },
];

/** Vínculo ativo de membro com conta no app */
const MEMBER_WITH_ACCOUNT: Prisma.MemberCommunityWhereInput = {
  isActive: true,
  member: { userId: { not: null }, deletedAt: null },
};

const PLAN_SELECT = {
  status: true,
  billingCycle: true,
  priceCents: true,
  trialEndsAt: true,
  currentPeriodEnd: true,
  graceDays: true,
  suspendedAt: true,
  notes: true,
  updatedAt: true,
  tier: { select: { key: true, name: true, monthlyPriceCents: true, yearlyPriceCents: true, maxMembers: true } },
  // Só a situação da assinatura que paga o plano — nada do cadastro nem do provedor
  billingAccountId: true,
  billingAccount: { select: { status: true, nextDueDate: true } },
} satisfies Prisma.CommunityPlanSelect;

type PlanRow = Prisma.CommunityPlanGetPayload<{ select: typeof PLAN_SELECT }>;

/** Acesso pago como o guarda vê: o teste com a 1ª cobrança compensando (PENDING) ganha a carência. */
function planHasPaidAccess(plan: PlanRow | null, now: Date): boolean {
  return hasPaidAccess(plan && { ...plan, billingStatus: plan.billingAccount?.status ?? null }, now);
}

/** Assinatura que ainda cobra: suspender/cancelar o plano aqui NÃO para a cobrança. */
const LIVE_BILLING_STATUSES: BillingAccountStatus[] = [
  BillingAccountStatus.PENDING,
  BillingAccountStatus.ACTIVE,
  BillingAccountStatus.PAST_DUE,
];

export interface ListPlansQuery {
  status?: string;
  search?: string;
  state?: string;
  dioceseId?: string;
  /** Todas as comunidades desta paróquia (mesmo sem uso nem plano) */
  parishId?: string;
  /** Testes que acabam nos próximos N dias (1 a 90) */
  endingInDays?: number;
  /** Período pago vencido: PAST_DUE ou ACTIVE com o período no passado (mesma regra do resumo) */
  overdue?: boolean;
  limit?: number;
  offset?: number;
}

@Injectable()
export class PlatformPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: PlanAccessService,
  ) {}

  serializePlan(plan: PlanRow | null, now: Date = new Date()) {
    if (!plan) return null;
    const cycle = plan.billingCycle;
    return {
      status: plan.status,
      tierKey: plan.tier?.key ?? null,
      tierName: plan.tier?.name ?? null,
      billingCycle: cycle,
      priceCents: plan.priceCents,
      /** Preço que vale: o combinado ou o da faixa no ciclo */
      effectivePriceCents: plan.priceCents ?? (plan.tier && cycle ? tierPrice(plan.tier, cycle) : null),
      trialEndsAt: plan.trialEndsAt,
      currentPeriodEnd: plan.currentPeriodEnd,
      graceDays: plan.graceDays,
      suspendedAt: plan.suspendedAt,
      notes: plan.notes,
      updatedAt: plan.updatedAt,
      /** Período pago vencido (ACTIVE/PAST_DUE com currentPeriodEnd no passado) */
      periodOverdue: isPeriodOverdue(plan, now),
      /** Fim da carência: depois disso o acesso pago acaba */
      graceEndsAt: graceEndsAt(plan),
      maxMembers: plan.tier?.maxMembers ?? null,
      /**
       * Assinatura da paróquia que paga este plano. `live` = ainda cobra:
       * suspender, cancelar ou voltar ao grátis por aqui não para a cobrança, e
       * o próximo pagamento reativa o plano — para parar, cancele a assinatura
       * em Plano e assinatura (POST /billing/cancel)
       */
      subscription:
        plan.billingAccountId && plan.billingAccount
          ? {
              billingAccountId: plan.billingAccountId,
              status: plan.billingAccount.status,
              nextDueDate: plan.billingAccount.nextDueDate,
              live: LIVE_BILLING_STATUSES.includes(plan.billingAccount.status),
            }
          : null,
    };
  }

  // ------------------------------------------------------------------
  // Lista / resumo
  // ------------------------------------------------------------------

  async list(query: ListPlansQuery) {
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
    const offset = Math.max(Number(query.offset) || 0, 0);
    const now = new Date();
    const search = query.search?.trim();
    const parishId = query.parishId?.trim();

    // Filtro-base: comunidade com plano, fiéis com conta ou em uso — sem ele a
    // lista traria as 53 mil comunidades do território. Paróquia recém-aprovada
    // (gerida, mas só com membros no grátis) não passa nele: com busca ela
    // também entra, para o dono achar e ativar o plano; com parishId, todas
    // as comunidades daquela paróquia
    const used: Prisma.CommunityWhereInput[] = [
      { communityPlan: { isNot: null } },
      { memberLinks: { some: MEMBER_WITH_ACCOUNT } },
      ...COMMUNITY_IN_USE_WHERE,
    ];
    const and: Prisma.CommunityWhereInput[] = [];
    if (parishId) and.push({ parishId });
    else and.push({ OR: search ? [...used, { parish: { managedAt: { not: null } } }] : used });

    if (query.status) {
      const status = String(query.status).toUpperCase();
      if (!(Object.values(CommunityPlanStatus) as string[]).includes(status)) {
        throw new BadRequestException(`status inválido: ${query.status}`);
      }
      and.push(
        status === CommunityPlanStatus.FREE
          ? { OR: [{ communityPlan: { is: null } }, { communityPlan: { is: { status: CommunityPlanStatus.FREE } } }] }
          : { communityPlan: { is: { status: status as CommunityPlanStatus } } },
      );
    }
    const endingInDays = Math.trunc(Number(query.endingInDays) || 0);
    if (endingInDays) {
      if (endingInDays < 1 || endingInDays > 90) throw new BadRequestException('O filtro de testes acabando aceita de 1 a 90 dias');
      and.push({
        communityPlan: { is: { status: CommunityPlanStatus.TRIAL, trialEndsAt: { gt: now, lte: addDays(now, endingInDays) } } },
      });
    }
    if (query.overdue) {
      and.push({
        OR: [
          { communityPlan: { is: { status: CommunityPlanStatus.PAST_DUE } } },
          { communityPlan: { is: { status: CommunityPlanStatus.ACTIVE, currentPeriodEnd: { lte: now } } } },
        ],
      });
    }
    if (search) {
      and.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { city: { contains: search, mode: 'insensitive' } },
          { parish: { name: { contains: search, mode: 'insensitive' } } },
        ],
      });
    }
    if (query.state?.trim()) and.push({ state: { equals: query.state.trim(), mode: 'insensitive' } });
    if (query.dioceseId?.trim()) and.push({ parish: { dioceseId: query.dioceseId.trim() } });

    const where: Prisma.CommunityWhereInput = { deletedAt: null, AND: and };

    // Filtro de prazo (teste acabando, período vencido): o que vence primeiro vem primeiro
    const statusFilter = query.status ? String(query.status).toUpperCase() : null;
    const orderBy: Prisma.CommunityOrderByWithRelationInput[] = [{ memberLinks: { _count: 'desc' } }, { name: 'asc' }];
    if (endingInDays || statusFilter === CommunityPlanStatus.TRIAL) orderBy.unshift({ communityPlan: { trialEndsAt: 'asc' } });
    else if (query.overdue || statusFilter === CommunityPlanStatus.PAST_DUE) {
      orderBy.unshift({ communityPlan: { currentPeriodEnd: 'asc' } });
    }

    const [total, rows] = await Promise.all([
      this.prisma.community.count({ where }),
      this.prisma.community.findMany({
        where,
        select: {
          id: true,
          name: true,
          city: true,
          state: true,
          parish: { select: { id: true, name: true, diocese: { select: { id: true, name: true } } } },
          communityPlan: { select: PLAN_SELECT },
          _count: { select: { memberLinks: { where: MEMBER_WITH_ACCOUNT } } },
        },
        orderBy,
        take: limit,
        skip: offset,
      }),
    ]);

    // Piloto é por PARÓQUIA (pilotParishWhere): comunidade nova dela, sem
    // plano, também tem acesso total — mesmo critério do PlanAccessService
    const parishIds = [...new Set(rows.map((row) => row.parish?.id).filter((id): id is string => !!id))];
    const pilotParishIds = new Set(
      parishIds.length
        ? (
            await this.prisma.parish.findMany({
              where: { AND: [{ id: { in: parishIds } }, pilotParishWhere()] },
              select: { id: true },
            })
          ).map((parish) => parish.id)
        : [],
    );

    // Limite da faixa (B32): conta os membros ativos só das comunidades cuja
    // faixa tem maxMembers (poucas) — mesmo critério do MemberLimitGuard
    const limited = rows.filter((row) => row.communityPlan?.tier?.maxMembers);
    const activeByCommunity = new Map<string, number>(
      await Promise.all(
        limited.map(async (row) => [row.id, await this.prisma.member.count({ where: activeMembersWhere(row.id) })] as const),
      ),
    );

    return {
      total,
      items: rows.map((row) => {
        const maxMembers = row.communityPlan?.tier?.maxMembers ?? null;
        const activeMembers = activeByCommunity.get(row.id) ?? null;
        const pilot = !!row.parish && pilotParishIds.has(row.parish.id);
        return {
          communityId: row.id,
          name: row.name,
          city: row.city,
          state: row.state,
          parish: row.parish ? { id: row.parish.id, name: row.parish.name } : null,
          diocese: row.parish?.diocese ? { id: row.parish.diocese.id, name: row.parish.diocese.name } : null,
          /** Fiéis com conta no app vinculados (ordenação/uso) — NÃO é a métrica do limite da faixa */
          membersWithAccount: row._count.memberLinks,
          /**
           * Membros ativos, inclusive quem entrou pelo app — métrica do limite
           * da faixa (só quando a faixa tem limite)
           */
          activeMembers,
          /** Acima do limite de membros da faixa */
          overTierLimit: maxMembers !== null && activeMembers !== null && activeMembers > maxMembers,
          plan: this.serializePlan(row.communityPlan, now),
          paidAccess: pilot || planHasPaidAccess(row.communityPlan, now),
          /**
           * Paróquia do piloto (acesso total por dado, não pelo plano desta
           * comunidade): suspender/cancelar o plano daqui não tira o acesso
           */
          pilot,
        };
      }),
    };
  }

  async summary() {
    const now = new Date();
    const [grouped, freeWithoutPlan, trialsEndingIn15d, paying] = await Promise.all([
      this.prisma.communityPlan.groupBy({ by: ['status'], _count: { _all: true } }),
      // Sem registro = FREE: conta só as que aparecem na lista (com uso ou fiéis
      // com conta), não as 53 mil comunidades do território
      this.prisma.community.count({
        where: {
          deletedAt: null,
          communityPlan: { is: null },
          OR: [{ memberLinks: { some: MEMBER_WITH_ACCOUNT } }, ...COMMUNITY_IN_USE_WHERE],
        },
      }),
      this.prisma.communityPlan.count({
        where: { status: CommunityPlanStatus.TRIAL, trialEndsAt: { gt: now, lte: addDays(now, 15) } },
      }),
      this.prisma.communityPlan.findMany({
        where: { status: { in: [CommunityPlanStatus.ACTIVE, CommunityPlanStatus.PAST_DUE] } },
        select: {
          status: true,
          priceCents: true,
          billingCycle: true,
          currentPeriodEnd: true,
          graceDays: true,
          tier: { select: { monthlyPriceCents: true, yearlyPriceCents: true } },
        },
      }),
    ]);

    const byStatus = Object.fromEntries(Object.values(CommunityPlanStatus).map((s) => [s, 0])) as Record<
      CommunityPlanStatus,
      number
    >;
    for (const row of grouped) byStatus[row.status] = row._count._all;
    byStatus.FREE += freeWithoutPlan;

    // MRR só com o período EM DIA: vencido (na carência ou além) não é
    // receita recorrente; o que ainda está na carência vai para overdueMrrCents
    let mrrCents = 0;
    let overdueMrrCents = 0;
    let periodOverdue = 0;
    // ACTIVE dividido pelo preço: piloto e cortesia (preço 0) não são venda
    let activePaying = 0;
    let activeCourtesy = 0;
    for (const plan of paying) {
      const cycle = plan.billingCycle ?? BillingCycle.MONTHLY;
      const price = plan.priceCents ?? (plan.tier ? tierPrice(plan.tier, cycle) : 0);
      const monthly = monthlyEquivalentCents(price, cycle);
      if (plan.status === CommunityPlanStatus.ACTIVE) {
        if (price > 0) activePaying += 1;
        else activeCourtesy += 1;
      }
      if (plan.status === CommunityPlanStatus.ACTIVE && !isPeriodOverdue(plan, now)) {
        mrrCents += monthly;
      } else {
        periodOverdue += 1;
        if (hasPaidAccess(plan, now)) overdueMrrCents += monthly;
      }
    }

    return {
      byStatus,
      trialsEndingIn15d,
      pastDue: byStatus.PAST_DUE,
      periodOverdue,
      mrrCents,
      overdueMrrCents,
      /** ACTIVE com preço acima de zero: as comunidades que de fato pagam */
      activePaying,
      /** ACTIVE com preço zero: piloto e cortesia */
      activeCourtesy,
    };
  }

  // ------------------------------------------------------------------
  // Mudança de plano
  // ------------------------------------------------------------------

  async update(communityId: string, dto: UpdateCommunityPlanDto, byUserId: string | null) {
    const community = await this.prisma.community.findUnique({ where: { id: communityId }, select: { id: true } });
    if (!community) throw new NotFoundException('Comunidade não encontrada');

    const current = await this.prisma.communityPlan.findUnique({
      where: { communityId },
      include: { tier: true },
    });

    let tier: PlanTier | null = null;
    if (dto.tierKey) {
      tier = await this.prisma.planTier.findUnique({ where: { key: dto.tierKey } });
      if (!tier) throw new BadRequestException(`Faixa desconhecida: ${dto.tierKey}`);
    }

    const now = new Date();
    const result = planTransition(current, dto, tier, now);

    const plan = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.communityPlan.upsert({
        where: { communityId },
        create: { communityId, ...result.data },
        update: result.data,
        select: PLAN_SELECT,
      });
      await tx.communityPlanEvent.create({
        data: {
          communityId,
          action: dto.action,
          fromStatus: result.fromStatus,
          toStatus: result.toStatus,
          byUserId,
          note: dto.note?.trim() || null,
          data: JSON.parse(
            JSON.stringify({
              created: !current,
              tierKey: saved.tier?.key ?? null,
              billingCycle: saved.billingCycle,
              priceCents: saved.priceCents,
              trialEndsAt: saved.trialEndsAt,
              currentPeriodEnd: saved.currentPeriodEnd,
              ...(dto.until ? { until: dto.until } : {}),
            }),
          ),
        },
      });
      return saved;
    });

    this.access.invalidate(communityId);
    return { communityId, plan: this.serializePlan(plan, now), paidAccess: planHasPaidAccess(plan, now) };
  }

  /**
   * Rotina de vencimento (M38): ACTIVE com currentPeriodEnd no passado vira
   * PAST_DUE, com CommunityPlanEvent AUTO_PAST_DUE. O acesso segue até
   * currentPeriodEnd + graceDays (hasPaidAccess já trata o ACTIVE vencido do
   * mesmo jeito, então rodar atrasado não muda o acesso, só o status e o
   * painel). Idempotente: a troca é condicional ao status ainda ser ACTIVE.
   *
   * Chamável por um job diário (a agenda fica com quem cuida de jobs/) ou por
   * POST /platform/plans/mark-overdue. dryRun só lista.
   */
  async markOverduePlans(options: { now?: Date; dryRun?: boolean; byUserId?: string | null } = {}) {
    const now = options.now ?? new Date();
    const overdue = await this.prisma.communityPlan.findMany({
      where: { status: CommunityPlanStatus.ACTIVE, currentPeriodEnd: { lte: now } },
      select: { communityId: true, currentPeriodEnd: true, graceDays: true },
      orderBy: { currentPeriodEnd: 'asc' },
      take: 1000,
    });
    if (options.dryRun) {
      return { dryRun: true, count: overdue.length, communityIds: overdue.map((row) => row.communityId) };
    }

    const changed: string[] = [];
    for (const row of overdue) {
      const done = await this.prisma.$transaction(async (tx) => {
        const res = await tx.communityPlan.updateMany({
          where: { communityId: row.communityId, status: CommunityPlanStatus.ACTIVE },
          data: { status: CommunityPlanStatus.PAST_DUE },
        });
        if (res.count === 0) return false; // mudou no meio do caminho (painel/outra réplica)
        await tx.communityPlanEvent.create({
          data: {
            communityId: row.communityId,
            action: 'AUTO_PAST_DUE',
            fromStatus: CommunityPlanStatus.ACTIVE,
            toStatus: CommunityPlanStatus.PAST_DUE,
            byUserId: options.byUserId ?? null,
            note: 'Período vencido sem renovação: em carência',
            data: JSON.parse(
              JSON.stringify({ currentPeriodEnd: row.currentPeriodEnd, graceDays: row.graceDays, graceEndsAt: graceEndsAt(row) }),
            ),
          },
        });
        return true;
      });
      if (done) {
        changed.push(row.communityId);
        this.access.invalidate(row.communityId);
      }
    }
    return { dryRun: false, count: changed.length, communityIds: changed };
  }

  async events(communityId: string) {
    const community = await this.prisma.community.findUnique({ where: { id: communityId }, select: { id: true } });
    if (!community) throw new NotFoundException('Comunidade não encontrada');

    const events = await this.prisma.communityPlanEvent.findMany({
      where: { communityId },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const userIds = [...new Set(events.map((e) => e.byUserId).filter((id): id is string => !!id))];
    const users = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
      : [];
    const names = new Map(users.map((u) => [u.id, u.name]));

    return events.map((e) => ({
      id: e.id,
      action: e.action,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      byUserId: e.byUserId,
      byUserName: e.byUserId ? (names.get(e.byUserId) ?? null) : null,
      note: e.note,
      data: e.data,
      createdAt: e.createdAt,
    }));
  }

  // ------------------------------------------------------------------
  // Faixas
  // ------------------------------------------------------------------

  listTiers() {
    return this.prisma.planTier.findMany({ orderBy: [{ sortOrder: 'asc' }, { monthlyPriceCents: 'asc' }] });
  }

  async upsertTier(key: string, dto: UpsertPlanTierDto) {
    const normalized = String(key ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,39}$/.test(normalized)) {
      throw new BadRequestException('Chave inválida (use a-z, 0-9 e hífen; 2 a 40 caracteres)');
    }

    const data: Prisma.PlanTierUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.description !== undefined) data.description = dto.description?.trim() || null;
    if (dto.maxMembers !== undefined) data.maxMembers = dto.maxMembers;
    if (dto.monthlyPriceCents !== undefined) data.monthlyPriceCents = dto.monthlyPriceCents;
    if (dto.yearlyPriceCents !== undefined) data.yearlyPriceCents = dto.yearlyPriceCents;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (dto.sortOrder !== undefined) data.sortOrder = dto.sortOrder;

    const existing = await this.prisma.planTier.findUnique({ where: { key: normalized } });
    if (existing) {
      return this.prisma.planTier.update({ where: { key: normalized }, data });
    }

    if (!dto.name || dto.monthlyPriceCents === undefined || dto.yearlyPriceCents === undefined) {
      throw new BadRequestException('Faixa nova exige name, monthlyPriceCents e yearlyPriceCents');
    }
    return this.prisma.planTier.create({
      data: {
        key: normalized,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        maxMembers: dto.maxMembers ?? null,
        monthlyPriceCents: dto.monthlyPriceCents,
        yearlyPriceCents: dto.yearlyPriceCents,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }
}
