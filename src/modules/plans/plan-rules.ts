import { BillingCycle, CommunityPlanStatus } from '@prisma/client';

/**
 * Regras PURAS dos planos da plataforma (sem banco) — fonte única para o
 * guard, o /me/entitlements, o painel do SYSTEM_ADMIN e os testes.
 *
 * Unidade do plano: a COMUNIDADE. O fiel nunca paga; se a comunidade não tem
 * acesso, o recurso pago fica indisponível para todos dela.
 */

/**
 * Recursos pagos (por comunidade) — decisão do dono em 11/11/2026 (plano
 * grátis enxuto): tudo que não é cadastro de membros, horários de missa e
 * confissão ("não haverá" incluso), pino/endereço da própria comunidade,
 * mapa, liturgia e santos é pago. Conta, usuários/convites, auditoria,
 * plano/cobrança, onboarding, notificações pessoais e avisos da plataforma
 * não são "features": ficam sempre livres (não levam `@RequiresFeature`).
 *
 * A ORDEM é contrato com o painel/app (menus) — não reordene.
 */
export const PAID_FEATURES = [
  'pastorals',
  'schedules',
  'swaps',
  'catechesis',
  'formation',
  'rooms',
  'visitation',
  'documents',
  'events',
  'news',
  'prayer-requests',
  'clergy-messages',
  'planning',
  'sacraments',
  'sacrament-processes',
  'finance',
  'tithe',
  'dashboard',
] as const;

export type PaidFeature = (typeof PAID_FEATURES)[number];

/**
 * Recursos sempre liberados (referência para o app/painel montar o menu e
 * para o `/public/plans`).
 */
export const FREE_FEATURES = ['members', 'mass-schedules', 'masses', 'map', 'location', 'liturgy', 'saints'] as const;

export type FreeFeature = (typeof FREE_FEATURES)[number];

/**
 * Recursos de nível PARÓQUIA (configuração/escopo paroquial): sem alvo de
 * comunidade, passam se ALGUMA comunidade da paróquia tiver acesso. É o nível
 * padrão do `@RequiresFeature`/`@PlanGated` para estas features; as demais
 * são por comunidade (formação declara o nível no próprio controller).
 */
export const PARISH_LEVEL_FEATURES: readonly PaidFeature[] = ['planning', 'tithe'];

export function defaultFeatureLevel(feature: PaidFeature): 'community' | 'parish' {
  return PARISH_LEVEL_FEATURES.includes(feature) ? 'parish' : 'community';
}

export type EnforcementMode = 'off' | 'log' | 'on';

/** `PLAN_ENFORCEMENT=off|log|on`; ausente/inválido = `log` (registra, não bloqueia). */
export function parseEnforcement(value: string | undefined | null): EnforcementMode {
  const v = String(value ?? '').trim().toLowerCase();
  if (v === 'off' || v === 'on' || v === 'log') return v;
  return 'log';
}

export interface PlanAccessFields {
  status: CommunityPlanStatus | `${CommunityPlanStatus}`;
  trialEndsAt?: Date | string | null;
  currentPeriodEnd?: Date | string | null;
  graceDays?: number | null;
  /**
   * Status da conta de faturamento que paga este plano (BillingAccount.status),
   * quando o chamador o conhece. Só muda o TRIAL: contratação com a 1ª
   * cobrança ainda em aberto (PENDING) ganha a carência depois do teste.
   */
  billingStatus?: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GRACE_DAYS = 15;

function toTime(value: Date | string | null | undefined): number | null {
  if (!value) return null;
  const t = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(t) ? t : null;
}

/**
 * A comunidade tem acesso aos recursos pagos?
 * - sem plano (null) / FREE / SUSPENDED / CANCELED → não
 * - TRIAL → só enquanto trialEndsAt > agora; se a paróquia já contratou e a 1ª
 *   cobrança ainda está compensando (`billingStatus` PENDING), até
 *   trialEndsAt + graceDays — o 1º vencimento cai no último dia do teste
 *   (firstDueDate) e boleto/Pix pago nesse dia chega depois
 * - ACTIVE → até currentPeriodEnd + graceDays; sem currentPeriodEnd (contrato
 *   sem data de renovação) → sim. Período vencido vale como PAST_DUE mesmo
 *   antes de a rotina `markOverduePlans` gravar o status
 * - PAST_DUE → até currentPeriodEnd + graceDays (sem currentPeriodEnd → não)
 */
export function hasPaidAccess(plan: PlanAccessFields | null | undefined, now: Date = new Date()): boolean {
  if (!plan) return false;
  const nowMs = now.getTime();

  switch (plan.status) {
    case 'ACTIVE': {
      const end = toTime(plan.currentPeriodEnd);
      return end === null || withinGrace(end, plan.graceDays, nowMs);
    }
    case 'TRIAL': {
      const ends = toTime(plan.trialEndsAt);
      if (ends === null) return false;
      if (ends > nowMs) return true;
      return plan.billingStatus === 'PENDING' && withinGrace(ends, plan.graceDays, nowMs);
    }
    case 'PAST_DUE': {
      const end = toTime(plan.currentPeriodEnd);
      if (end === null) return false;
      return withinGrace(end, plan.graceDays, nowMs);
    }
    default:
      return false;
  }
}

function withinGrace(endMs: number, graceDays: number | null | undefined, nowMs: number): boolean {
  const grace = graceDays ?? DEFAULT_GRACE_DAYS;
  return endMs + Math.max(0, grace) * DAY_MS > nowMs;
}

/**
 * Quando o acesso pago acaba, pelas mesmas regras de `hasPaidAccess`
 * (carência incluída). null = sem acesso agora, ou acesso sem prazo (ACTIVE
 * sem currentPeriodEnd).
 */
export function paidAccessEndsAt(plan: PlanAccessFields | null | undefined, now: Date = new Date()): Date | null {
  if (!plan || !hasPaidAccess(plan, now)) return null;
  if (plan.status === 'TRIAL') {
    const ends = toTime(plan.trialEndsAt)!;
    return new Date(plan.billingStatus === 'PENDING' ? ends + Math.max(0, plan.graceDays ?? DEFAULT_GRACE_DAYS) * DAY_MS : ends);
  }
  return graceEndsAt(plan);
}

/** Plano pago (ACTIVE/PAST_DUE) com o período já vencido (currentPeriodEnd <= agora). */
export function isPeriodOverdue(plan: PlanAccessFields | null | undefined, now: Date = new Date()): boolean {
  if (!plan || (plan.status !== 'ACTIVE' && plan.status !== 'PAST_DUE')) return false;
  const end = toTime(plan.currentPeriodEnd);
  return end !== null && end <= now.getTime();
}

/** Fim da carência (currentPeriodEnd + graceDays) de um plano pago; null sem período. */
export function graceEndsAt(plan: Pick<PlanAccessFields, 'currentPeriodEnd' | 'graceDays'> | null | undefined): Date | null {
  const end = toTime(plan?.currentPeriodEnd);
  if (end === null) return null;
  return new Date(end + Math.max(0, plan?.graceDays ?? DEFAULT_GRACE_DAYS) * DAY_MS);
}

/** Soma um ciclo de cobrança (mês/ano do calendário, em UTC). */
export function addCycle(from: Date, cycle: BillingCycle | `${BillingCycle}`): Date {
  const d = new Date(from.getTime());
  if (cycle === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
}

export function addDays(from: Date, days: number): Date {
  return new Date(from.getTime() + days * DAY_MS);
}

/** Valor mensal equivalente (para MRR): anual / 12, arredondado. */
export function monthlyEquivalentCents(priceCents: number, cycle: BillingCycle | `${BillingCycle}` | null | undefined): number {
  if (!Number.isFinite(priceCents) || priceCents <= 0) return 0;
  return cycle === 'YEARLY' ? Math.round(priceCents / 12) : priceCents;
}

export function isPaidFeature(value: string): value is PaidFeature {
  return (PAID_FEATURES as readonly string[]).includes(value);
}
