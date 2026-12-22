import { Injectable } from '@nestjs/common';
import { BillingCycle, CommunityPlanStatus, LeadStatus, ParishClaimStatus, SuggestionStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { isPeriodOverdue, monthlyEquivalentCents } from '../plans/plan-rules';
import { tierPrice } from '../plans/plan-transitions';
import { ProductEventsService, saoPauloDay } from '../product-events/product-events.service';

const DAY_MS = 86_400_000;
/** Jobs sem execução nesta janela não aparecem (evita varrer o histórico inteiro de job_runs). */
export const JOBS_LOOKBACK_DAYS = 30;

export interface PlatformPending {
  claimsPending: number;
  leadsNew: number;
  /** Sugestões de fiéis (horário, endereço, pino) ainda não vistas */
  suggestionsPending: number;
}

export interface PlatformOverview extends PlatformPending {
  parishesManaged: number;
  plans: {
    trial: number;
    /** Todo ACTIVE (pagantes + piloto/cortesia) */
    active: number;
    /** Só PAST_DUE (a rotina das 4h30 ainda não marcou os ACTIVE vencidos) */
    pastDue: number;
    suspended: number;
    /** ACTIVE com preço efetivo > 0 — as comunidades que de fato pagam (mesma regra do resumo de planos) */
    activePaying: number;
    /** ACTIVE com preço 0: piloto e cortesia */
    activeCourtesy: number;
    /** Em atraso de verdade: PAST_DUE + ACTIVE com o período vencido (= periodOverdue do resumo de planos) */
    periodOverdue: number;
  };
  mrrCents: number;
  trialsEndingIn7d: number;
  usage7d: { name: string; count: number; uniques: number }[];
  jobs: {
    name: string;
    lastStatus: string;
    lastStartedAt: Date;
    lastFinishedAt: Date | null;
    lastItems: number | null;
    lastError: string | null;
    errors24h: number;
  }[];
  enforcement30d: {
    total: number;
    byKind: { kind: string; mode: string; count: number }[];
    /**
     * Só os bloqueios de plano (PLAN_FEATURE + PLAN_MEMBER_LIMIT), por modo:
     * `on` = barrados de fato; `log` = só registrados. Aceite dos termos e troca
     * de senha ficam fora (estão em byKind).
     */
    plan: { on: number; log: number };
  };
}

/**
 * Início do SYSTEM_ADMIN (ux-dashboards-24, saas-implantacao-16): números do
 * funil e da operação num só lugar. Nenhum dado pessoal.
 */
@Injectable()
export class PlatformOverviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly productEvents: ProductEventsService,
  ) {}

  protected now(): Date {
    return new Date();
  }

  async overview(): Promise<PlatformOverview> {
    const now = this.now();
    const [parishesManaged, pending, counts, money, trialsEndingIn7d, usage7d, jobs, enforcement30d] =
      await Promise.all([
        this.prisma.parish.count({ where: { managedAt: { not: null } } }),
        this.pending(),
        this.planCounts(),
        this.planMoney(now),
        this.prisma.communityPlan.count({
          where: { status: CommunityPlanStatus.TRIAL, trialEndsAt: { gt: now, lte: new Date(now.getTime() + 7 * DAY_MS) } },
        }),
        this.productEvents.totalsByName(7),
        this.jobs(now),
        this.enforcement(now),
      ]);
    const { mrrCents, ...split } = money;
    const plans = { ...counts, ...split };
    return { parishesManaged, ...pending, plans, mrrCents, trialsEndingIn7d, usage7d, jobs, enforcement30d };
  }

  /**
   * O que aguarda o SYSTEM_ADMIN (BENT-02): contadores leves para o menu do
   * painel mostrar ao lado de Reivindicações, Leads e Sugestões — sem SMTP e
   * sem o app, é por aqui que o dono vê que chegou pedido.
   */
  async pending(): Promise<PlatformPending> {
    const [claimsPending, leadsNew, suggestionsPending] = await Promise.all([
      // PENDING e VERIFIED aguardam a aprovação do SYSTEM_ADMIN
      this.prisma.parishClaim.count({
        where: { status: { in: [ParishClaimStatus.PENDING, ParishClaimStatus.VERIFIED] } },
      }),
      this.prisma.lead.count({ where: { status: LeadStatus.NEW } }),
      this.prisma.communitySuggestion.count({ where: { status: SuggestionStatus.PENDING } }),
    ]);
    return { claimsPending, leadsNew, suggestionsPending };
  }

  private async planCounts() {
    const grouped = await this.prisma.communityPlan.groupBy({ by: ['status'], _count: { _all: true } });
    const by = new Map(grouped.map((g) => [g.status, g._count._all]));
    return {
      trial: by.get(CommunityPlanStatus.TRIAL) ?? 0,
      active: by.get(CommunityPlanStatus.ACTIVE) ?? 0,
      pastDue: by.get(CommunityPlanStatus.PAST_DUE) ?? 0,
      suspended: by.get(CommunityPlanStatus.SUSPENDED) ?? 0,
    };
  }

  /**
   * Mesmas regras do resumo de planos (PlatformPlansService.summary):
   * - MRR = soma do equivalente mensal dos ACTIVE com o período em dia:
   *   `priceCents` combinado ou, sem ele, o preço da faixa no ciclo; anual ÷ 12;
   * - ACTIVE com preço > 0 é pagante; com preço 0 é piloto/cortesia (WPLA-08);
   * - em atraso = PAST_DUE + ACTIVE com o período vencido (WPLA-12).
   */
  private async planMoney(now: Date) {
    const plans = await this.prisma.communityPlan.findMany({
      where: { status: { in: [CommunityPlanStatus.ACTIVE, CommunityPlanStatus.PAST_DUE] } },
      select: {
        status: true,
        priceCents: true,
        billingCycle: true,
        currentPeriodEnd: true,
        tier: { select: { monthlyPriceCents: true, yearlyPriceCents: true } },
      },
    });
    let mrrCents = 0;
    let activePaying = 0;
    let activeCourtesy = 0;
    let periodOverdue = 0;
    for (const plan of plans) {
      const cycle = plan.billingCycle ?? BillingCycle.MONTHLY;
      const price = plan.priceCents ?? (plan.tier ? tierPrice(plan.tier, cycle) : 0);
      if (plan.status === CommunityPlanStatus.ACTIVE) {
        if (price > 0) activePaying += 1;
        else activeCourtesy += 1;
      }
      if (plan.status === CommunityPlanStatus.ACTIVE && !isPeriodOverdue(plan, now)) {
        mrrCents += monthlyEquivalentCents(price, cycle);
      } else {
        periodOverdue += 1;
      }
    }
    return { mrrCents, activePaying, activeCourtesy, periodOverdue };
  }

  /** Última execução de cada job (JobRun gravado pelo runExclusiveJob) + erros nas últimas 24 h. */
  private async jobs(now: Date): Promise<PlatformOverview['jobs']> {
    const since = new Date(now.getTime() - JOBS_LOOKBACK_DAYS * DAY_MS);
    const [latest, errors] = await Promise.all([
      this.prisma.jobRun.groupBy({
        by: ['name'],
        // SKIPPED = outra réplica tinha a trava: não é o estado do job
        where: { startedAt: { gte: since }, status: { not: 'SKIPPED' } },
        _max: { startedAt: true },
      }),
      this.prisma.jobRun.groupBy({
        by: ['name'],
        where: { status: 'ERROR', startedAt: { gte: new Date(now.getTime() - DAY_MS) } },
        _count: { _all: true },
      }),
    ]);
    const pairs = latest
      .filter((l) => l._max.startedAt)
      .map((l) => ({ name: l.name, startedAt: l._max.startedAt as Date }));
    if (!pairs.length) return [];

    const runs = await this.prisma.jobRun.findMany({
      where: { OR: pairs },
      select: { name: true, status: true, startedAt: true, finishedAt: true, items: true, error: true },
      orderBy: { startedAt: 'desc' },
    });
    const errorsByName = new Map(errors.map((e) => [e.name, e._count._all]));
    const seen = new Set<string>();
    const result: PlatformOverview['jobs'] = [];
    for (const run of runs) {
      if (seen.has(run.name)) continue;
      seen.add(run.name);
      result.push({
        name: run.name,
        lastStatus: run.status,
        lastStartedAt: run.startedAt,
        lastFinishedAt: run.finishedAt ?? null,
        lastItems: run.items ?? null,
        lastError: run.error ? run.error.slice(0, 300) : null,
        errors24h: errorsByName.get(run.name) ?? 0,
      });
    }
    // Problemas primeiro, depois por nome
    return result.sort(
      (a, b) =>
        Number(b.lastStatus === 'ERROR') - Number(a.lastStatus === 'ERROR') ||
        b.errors24h - a.errors24h ||
        a.name.localeCompare(b.name),
    );
  }

  /**
   * O que os enforcements bloqueariam (log) ou bloquearam (on) em 30 dias —
   * mesma tabela e mesma janela (dia de São Paulo) do EnforcementReportService
   * (GET /platform/enforcement-hits traz o detalhe), aqui só o total por tipo.
   */
  private async enforcement(now: Date): Promise<PlatformOverview['enforcement30d']> {
    const since = new Date(`${saoPauloDay(now)}T00:00:00.000Z`);
    since.setUTCDate(since.getUTCDate() - 29);
    const grouped = await this.prisma.enforcementHit.groupBy({
      by: ['kind', 'mode'],
      where: { day: { gte: since } },
      _sum: { count: true },
    });
    const byKind = grouped
      .map((g) => ({ kind: g.kind, mode: g.mode, count: g._sum.count ?? 0 }))
      .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind));
    const plan = { on: 0, log: 0 };
    for (const row of byKind) {
      if (!row.kind.startsWith('PLAN_')) continue;
      if (row.mode === 'on') plan.on += row.count;
      else plan.log += row.count;
    }
    return { total: byKind.reduce((sum, row) => sum + row.count, 0), byKind, plan };
  }
}
