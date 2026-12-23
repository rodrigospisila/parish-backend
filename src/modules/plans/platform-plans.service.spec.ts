import { BadRequestException, NotFoundException } from '@nestjs/common';
import { planTransition, CurrentPlan, TierInfo } from './plan-transitions';
import { PLAN_ACTIONS } from './dto/update-community-plan.dto';
import { PlatformPlansService } from './platform-plans.service';
import { PlanAccessService } from './plan-access.service';

const DAY = 24 * 60 * 60 * 1000;
const now = new Date('2026-09-24T12:00:00.000Z');
const at = (days: number) => new Date(now.getTime() + days * DAY);

const capela: TierInfo = { id: 'tier_capela', key: 'capela', isActive: true, monthlyPriceCents: 4900, yearlyPriceCents: 49000 };
const inativa: TierInfo = { ...capela, id: 'tier_x', key: 'velha', isActive: false };

const plan = (over: Partial<CurrentPlan> = {}): CurrentPlan => ({
  status: 'FREE',
  tierId: null,
  tier: null,
  billingCycle: null,
  priceCents: null,
  trialEndsAt: null,
  currentPeriodEnd: null,
  ...over,
});

describe('planTransition — ações do PATCH /platform/plans/:communityId', () => {
  it('START_TRIAL sem registro: FREE → TRIAL por 30 dias', () => {
    const r = planTransition(null, { action: 'START_TRIAL' }, null, now);
    expect(r.fromStatus).toBe('FREE');
    expect(r.toStatus).toBe('TRIAL');
    expect(r.data.trialEndsAt).toEqual(at(30));
    expect(r.data.suspendedAt).toBeNull();
  });

  it('START_TRIAL com until e faixa', () => {
    const r = planTransition(plan({ status: 'CANCELED' }), { action: 'START_TRIAL', until: at(45).toISOString() }, capela, now);
    expect(r.data.trialEndsAt).toEqual(at(45));
    expect(r.data.tierId).toBe('tier_capela');
  });

  it('START_TRIAL recusado em plano pago (ACTIVE/PAST_DUE)', () => {
    expect(() => planTransition(plan({ status: 'ACTIVE' }), { action: 'START_TRIAL' }, null, now)).toThrow(BadRequestException);
    expect(() => planTransition(plan({ status: 'PAST_DUE' }), { action: 'START_TRIAL' }, null, now)).toThrow(BadRequestException);
  });

  it('until no passado ou inválido → 400', () => {
    expect(() => planTransition(null, { action: 'START_TRIAL', until: at(-1).toISOString() }, null, now)).toThrow(BadRequestException);
    expect(() => planTransition(null, { action: 'START_TRIAL', until: 'amanhã' }, null, now)).toThrow(BadRequestException);
  });

  it('until só com o dia (campo de data do painel) vale até o fim desse dia em Brasília; hoje é aceito', () => {
    const r = planTransition(null, { action: 'START_TRIAL', until: '2026-12-31' }, null, now);
    expect(r.data.trialEndsAt!.toISOString()).toBe('2027-01-01T02:59:59.000Z');
    // now = 24/09 às 9h em Brasília: escolher o próprio dia 24 passa
    expect(planTransition(null, { action: 'START_TRIAL', until: '2026-09-24' }, null, now).data.trialEndsAt!.toISOString()).toBe(
      '2026-09-25T02:59:59.000Z',
    );
    expect(() => planTransition(null, { action: 'START_TRIAL', until: '2026-09-23' }, null, now)).toThrow(BadRequestException);
  });

  it('ACTIVATE em plano ACTIVE em dia (mudar faixa/preço) mantém o período; vencido começa um ciclo novo', () => {
    const ativo = plan({ status: 'ACTIVE', tierId: capela.id, tier: capela, billingCycle: 'MONTHLY', currentPeriodEnd: at(12) });
    const r = planTransition(ativo, { action: 'ACTIVATE', billingCycle: 'MONTHLY', priceCents: 3900 }, capela, now);
    expect(r.data).toMatchObject({ status: 'ACTIVE', priceCents: 3900, currentPeriodEnd: at(12) });
    const vencido = planTransition({ ...ativo, currentPeriodEnd: at(-1) }, { action: 'ACTIVATE', billingCycle: 'MONTHLY' }, capela, now);
    expect(vencido.data.currentPeriodEnd!.toISOString()).toBe('2026-10-24T12:00:00.000Z');
    const pastDue = planTransition({ ...ativo, status: 'PAST_DUE', currentPeriodEnd: at(-3) }, { action: 'ACTIVATE', billingCycle: 'MONTHLY' }, capela, now);
    expect(pastDue.data.currentPeriodEnd!.toISOString()).toBe('2026-10-24T12:00:00.000Z');
  });

  it('ACTIVATE exige faixa (ativa) e ciclo; preço e período padrão', () => {
    expect(() => planTransition(null, { action: 'ACTIVATE', billingCycle: 'MONTHLY' }, null, now)).toThrow(BadRequestException);
    expect(() => planTransition(null, { action: 'ACTIVATE' }, capela, now)).toThrow(BadRequestException);
    expect(() => planTransition(null, { action: 'ACTIVATE', billingCycle: 'MONTHLY' }, inativa, now)).toThrow(BadRequestException);

    const mensal = planTransition(plan({ status: 'TRIAL' }), { action: 'ACTIVATE', billingCycle: 'MONTHLY' }, capela, now);
    expect(mensal.fromStatus).toBe('TRIAL');
    expect(mensal.toStatus).toBe('ACTIVE');
    expect(mensal.data).toMatchObject({ tierId: 'tier_capela', billingCycle: 'MONTHLY', priceCents: 4900 });
    expect(mensal.data.currentPeriodEnd!.toISOString()).toBe('2026-10-24T12:00:00.000Z');

    const anual = planTransition(null, { action: 'ACTIVATE', billingCycle: 'YEARLY', priceCents: 40000 }, capela, now);
    expect(anual.data.priceCents).toBe(40000);
    expect(anual.data.currentPeriodEnd!.toISOString()).toBe('2027-09-24T12:00:00.000Z');
  });

  it('SUSPEND só de TRIAL/ACTIVE/PAST_DUE; marca suspendedAt', () => {
    const r = planTransition(plan({ status: 'ACTIVE' }), { action: 'SUSPEND' }, null, now);
    expect(r.toStatus).toBe('SUSPENDED');
    expect(r.data.suspendedAt).toEqual(now);
    expect(() => planTransition(null, { action: 'SUSPEND' }, null, now)).toThrow(BadRequestException);
    expect(() => planTransition(plan({ status: 'CANCELED' }), { action: 'SUSPEND' }, null, now)).toThrow(BadRequestException);
  });

  it('REACTIVATE volta a ACTIVE mantendo faixa, ciclo, preço e período vigente', () => {
    const current = plan({
      status: 'SUSPENDED',
      tierId: capela.id,
      tier: capela,
      billingCycle: 'MONTHLY',
      priceCents: 3900,
      currentPeriodEnd: at(10),
    });
    const r = planTransition(current, { action: 'REACTIVATE' }, null, now);
    expect(r.toStatus).toBe('ACTIVE');
    expect(r.data).toMatchObject({ tierId: capela.id, billingCycle: 'MONTHLY', priceCents: 3900, suspendedAt: null });
    expect(r.data.currentPeriodEnd).toEqual(at(10));

    // Período vencido: novo ciclo a partir de agora
    const vencido = planTransition({ ...current, currentPeriodEnd: at(-5) }, { action: 'REACTIVATE' }, null, now);
    expect(vencido.data.currentPeriodEnd!.toISOString()).toBe('2026-10-24T12:00:00.000Z');
  });

  it('REACTIVATE sem faixa/ciclo (ex.: teste suspenso) → 400; não se aplica a ACTIVE', () => {
    expect(() => planTransition(plan({ status: 'SUSPENDED' }), { action: 'REACTIVATE' }, null, now)).toThrow(BadRequestException);
    expect(() => planTransition(plan({ status: 'ACTIVE', tier: capela, billingCycle: 'MONTHLY' }), { action: 'REACTIVATE' }, null, now)).toThrow(
      BadRequestException,
    );
  });

  it('WPLA-17 — mensagens das ações sem código interno nem nome de campo', () => {
    expect(() => planTransition(plan({ status: 'SUSPENDED' }), { action: 'REACTIVATE' }, null, now)).toThrow(
      /Escolha a faixa e o ciclo para reativar, ou use "Voltar ao grátis"/,
    );
    expect(() => planTransition(plan({ status: 'ACTIVE', tier: capela, billingCycle: 'MONTHLY' }), { action: 'REACTIVATE' }, null, now)).toThrow(
      '"Reativar" não vale para um plano ativo (só para plano suspenso, em atraso, cancelado)',
    );
    expect(() => planTransition(null, { action: 'EXTEND' }, null, now)).toThrow('"Estender" não vale para um plano grátis');
    expect(() => planTransition(null, { action: 'ACTIVATE' }, capela, now)).toThrow(/escolha a faixa e o ciclo de cobrança/);
  });

  it('CANCEL e SET_FREE', () => {
    expect(planTransition(plan({ status: 'TRIAL' }), { action: 'CANCEL' }, null, now).toStatus).toBe('CANCELED');
    expect(() => planTransition(null, { action: 'CANCEL' }, null, now)).toThrow(BadRequestException);
    expect(planTransition(plan({ status: 'CANCELED' }), { action: 'SET_FREE' }, null, now).toStatus).toBe('FREE');
    expect(() => planTransition(null, { action: 'SET_FREE' }, null, now)).toThrow(BadRequestException);
  });

  it('EXTEND: teste ganha +30 dias a partir do fim (ou de agora, se já venceu)', () => {
    const vigente = planTransition(plan({ status: 'TRIAL', trialEndsAt: at(5) }), { action: 'EXTEND' }, null, now);
    expect(vigente.toStatus).toBe('TRIAL');
    expect(vigente.data.trialEndsAt).toEqual(at(35));
    const vencido = planTransition(plan({ status: 'TRIAL', trialEndsAt: at(-5) }), { action: 'EXTEND' }, null, now);
    expect(vencido.data.trialEndsAt).toEqual(at(30));
    const ate = planTransition(plan({ status: 'TRIAL', trialEndsAt: at(5) }), { action: 'EXTEND', until: at(90).toISOString() }, null, now);
    expect(ate.data.trialEndsAt).toEqual(at(90));
  });

  it('EXTEND: plano pago ganha um ciclo; status não muda', () => {
    const r = planTransition(
      plan({ status: 'PAST_DUE', billingCycle: 'YEARLY', currentPeriodEnd: new Date('2026-09-01T00:00:00Z') }),
      { action: 'EXTEND' },
      null,
      now,
    );
    expect(r.toStatus).toBe('PAST_DUE');
    expect(r.data.currentPeriodEnd!.toISOString()).toBe('2027-09-24T12:00:00.000Z');
    expect(() => planTransition(plan({ status: 'SUSPENDED' }), { action: 'EXTEND' }, null, now)).toThrow(BadRequestException);
  });
});

describe('PlatformPlansService.update — grava plano + evento', () => {
  let prisma: any;
  let access: { invalidate: jest.Mock };
  let service: PlatformPlansService;

  beforeEach(() => {
    prisma = {
      community: { findUnique: jest.fn().mockResolvedValue({ id: 'com1' }) },
      communityPlan: {
        findUnique: jest.fn().mockResolvedValue(null),
        upsert: jest.fn(async ({ create }) => ({
          status: create.status,
          billingCycle: create.billingCycle ?? null,
          priceCents: create.priceCents ?? null,
          trialEndsAt: create.trialEndsAt ?? null,
          currentPeriodEnd: create.currentPeriodEnd ?? null,
          graceDays: 15,
          suspendedAt: null,
          notes: null,
          updatedAt: new Date(),
          tier: create.tierId ? { key: 'capela', name: 'Capela', monthlyPriceCents: 4900, yearlyPriceCents: 49000 } : null,
        })),
      },
      communityPlanEvent: { create: jest.fn().mockResolvedValue({ id: 'ev1' }) },
      planTier: { findUnique: jest.fn(async ({ where }) => (where.key === 'capela' ? capela : null)) },
    };
    prisma.$transaction = jest.fn((fn: any) => fn(prisma));
    access = { invalidate: jest.fn() };
    service = new PlatformPlansService(prisma, access as unknown as PlanAccessService);
  });

  it('cria o CommunityPlan que não existia, registra START_TRIAL (from FREE → TRIAL) e limpa o cache', async () => {
    const result = await service.update('com1', { action: 'START_TRIAL', note: '  piloto  ' }, 'admin1');

    expect(prisma.communityPlan.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { communityId: 'com1' }, create: expect.objectContaining({ communityId: 'com1', status: 'TRIAL' }) }),
    );
    const event = prisma.communityPlanEvent.create.mock.calls[0][0].data;
    expect(event).toMatchObject({
      communityId: 'com1',
      action: 'START_TRIAL',
      fromStatus: 'FREE',
      toStatus: 'TRIAL',
      byUserId: 'admin1',
      note: 'piloto',
    });
    expect(event.data.created).toBe(true);
    expect(access.invalidate).toHaveBeenCalledWith('com1');
    expect(result.plan?.status).toBe('TRIAL');
    expect(result.paidAccess).toBe(true);
  });

  it('ACTIVATE com faixa: preço padrão da faixa no evento', async () => {
    prisma.communityPlan.findUnique.mockResolvedValue({ ...plan({ status: 'TRIAL', trialEndsAt: at(3) }), tier: null });
    const result = await service.update('com1', { action: 'ACTIVATE', tierKey: 'capela', billingCycle: 'MONTHLY' }, 'admin1');
    const event = prisma.communityPlanEvent.create.mock.calls[0][0].data;
    expect(event).toMatchObject({ action: 'ACTIVATE', fromStatus: 'TRIAL', toStatus: 'ACTIVE' });
    expect(event.data).toMatchObject({ created: false, tierKey: 'capela', billingCycle: 'MONTHLY', priceCents: 4900 });
    expect(result.plan?.effectivePriceCents).toBe(4900);
  });

  it('faixa desconhecida → 400; comunidade inexistente → 404; nada gravado', async () => {
    await expect(service.update('com1', { action: 'ACTIVATE', tierKey: 'ouro', billingCycle: 'MONTHLY' }, 'a')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    prisma.community.findUnique.mockResolvedValue(null);
    await expect(service.update('nada', { action: 'START_TRIAL' }, 'a')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.communityPlan.upsert).not.toHaveBeenCalled();
    expect(prisma.communityPlanEvent.create).not.toHaveBeenCalled();
  });

  it('transição inválida não grava evento', async () => {
    await expect(service.update('com1', { action: 'SUSPEND' }, 'a')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.communityPlanEvent.create).not.toHaveBeenCalled();
    expect(access.invalidate).not.toHaveBeenCalled();
  });

  it('MARK_PAST_DUE: ACTIVE → PAST_DUE (só de ACTIVE)', () => {
    const r = planTransition(plan({ status: 'ACTIVE', currentPeriodEnd: at(-2) }), { action: 'MARK_PAST_DUE' }, null, now);
    expect(r.toStatus).toBe('PAST_DUE');
    expect(r.data.currentPeriodEnd).toBeUndefined(); // mantém o período vencido
    const semData = planTransition(plan({ status: 'ACTIVE' }), { action: 'MARK_PAST_DUE' }, null, now);
    expect(semData.data.currentPeriodEnd).toEqual(now); // carência conta de agora
    expect(() => planTransition(plan({ status: 'TRIAL' }), { action: 'MARK_PAST_DUE' }, null, now)).toThrow(BadRequestException);
  });

  it('EXPIRE_TRIAL (ação do sistema): teste vencido → FREE; só de TRIAL e só depois do fim', () => {
    const r = planTransition(plan({ status: 'TRIAL', trialEndsAt: at(-1), tierId: 'tier_capela' }), { action: 'EXPIRE_TRIAL' }, null, now);
    expect(r.fromStatus).toBe('TRIAL');
    expect(r.toStatus).toBe('FREE');
    // Não apaga trialEndsAt nem a faixa (histórico / escolha da paróquia)
    expect(r.data).toEqual({ status: 'FREE', suspendedAt: null });
    // Sem data de fim também vale (teste sem prazo não dá acesso)
    expect(planTransition(plan({ status: 'TRIAL' }), { action: 'EXPIRE_TRIAL' }, null, now).toStatus).toBe('FREE');
    expect(() => planTransition(plan({ status: 'TRIAL', trialEndsAt: at(3) }), { action: 'EXPIRE_TRIAL' }, null, now)).toThrow(/ainda não terminou/);
    for (const status of ['FREE', 'ACTIVE', 'PAST_DUE', 'SUSPENDED', 'CANCELED'] as const) {
      expect(() => planTransition(plan({ status }), { action: 'EXPIRE_TRIAL' }, null, now)).toThrow(BadRequestException);
    }
    expect(() => planTransition(null, { action: 'EXPIRE_TRIAL' }, null, now)).toThrow(BadRequestException);
  });

  it('EXPIRE_TRIAL não é ação do painel (fica fora de PLAN_ACTIONS)', () => {
    expect(PLAN_ACTIONS as readonly string[]).not.toContain('EXPIRE_TRIAL');
  });
});

describe('PlatformPlansService.list — filtros, piloto e assinatura', () => {
  let prisma: any;
  let service: PlatformPlansService;
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'nova',
    name: 'Capela nova',
    city: 'Imbituva',
    state: 'PR',
    parish: { id: 'P-PILOTO', name: 'Paróquia piloto', diocese: null },
    communityPlan: null,
    _count: { memberLinks: 0 },
    ...over,
  });

  beforeEach(() => {
    prisma = {
      community: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([row()]) },
      parish: { findMany: jest.fn().mockResolvedValue([{ id: 'P-PILOTO' }]) },
      member: { count: jest.fn().mockResolvedValue(0) },
    };
    service = new PlatformPlansService(prisma, { invalidate: jest.fn() } as unknown as PlanAccessService);
  });

  it('sem busca: só comunidades com plano/uso; com busca: também as de paróquia gerida; com parishId: todas da paróquia', async () => {
    await service.list({});
    const base = prisma.community.findMany.mock.calls[0][0].where.AND[0].OR;
    expect(base).not.toContainEqual({ parish: { managedAt: { not: null } } });

    await service.list({ search: 'São José' });
    expect(prisma.community.findMany.mock.calls[1][0].where.AND[0].OR).toContainEqual({ parish: { managedAt: { not: null } } });

    await service.list({ parishId: 'P1' });
    expect(prisma.community.findMany.mock.calls[2][0].where.AND[0]).toEqual({ parishId: 'P1' });
  });

  it('comunidade nova de paróquia do piloto: pilot e paidAccess verdadeiros, mesmo sem plano', async () => {
    const res = await service.list({});
    expect(res.items[0]).toMatchObject({ pilot: true, paidAccess: true, plan: null });
    prisma.parish.findMany.mockResolvedValue([]);
    expect((await service.list({})).items[0]).toMatchObject({ pilot: false, paidAccess: false });
  });

  it('endingInDays filtra testes que acabam no prazo e ordena pelo fim; overdue = PAST_DUE ou ACTIVE vencido', async () => {
    await service.list({ endingInDays: 7 });
    const args = prisma.community.findMany.mock.calls[0][0];
    expect(args.where.AND).toContainEqual({
      communityPlan: { is: { status: 'TRIAL', trialEndsAt: { gt: expect.any(Date), lte: expect.any(Date) } } },
    });
    expect(args.orderBy[0]).toEqual({ communityPlan: { trialEndsAt: 'asc' } });

    await service.list({ overdue: true });
    const overdue = prisma.community.findMany.mock.calls[1][0];
    expect(overdue.where.AND).toContainEqual({
      OR: [
        { communityPlan: { is: { status: 'PAST_DUE' } } },
        { communityPlan: { is: { status: 'ACTIVE', currentPeriodEnd: { lte: expect.any(Date) } } } },
      ],
    });
    expect(overdue.orderBy[0]).toEqual({ communityPlan: { currentPeriodEnd: 'asc' } });

    await expect(service.list({ endingInDays: 400 })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('assinatura que paga o plano: situação e próxima cobrança, `live` quando ainda cobra', async () => {
    const nextDueDate = new Date('2027-01-10T12:00:00.000Z');
    prisma.community.findMany.mockResolvedValue([
      row({
        communityPlan: {
          status: 'SUSPENDED',
          billingCycle: 'MONTHLY',
          priceCents: 4900,
          trialEndsAt: null,
          currentPeriodEnd: null,
          graceDays: 15,
          suspendedAt: null,
          notes: null,
          updatedAt: new Date(),
          tier: null,
          billingAccountId: 'acc1',
          billingAccount: { status: 'ACTIVE', nextDueDate },
        },
      }),
    ]);
    const res = await service.list({});
    expect(res.items[0].plan?.subscription).toEqual({ billingAccountId: 'acc1', status: 'ACTIVE', nextDueDate, live: true });
  });

  it('teste acabado com a 1ª cobrança compensando (PENDING): acesso na carência, como no guarda', async () => {
    prisma.parish.findMany.mockResolvedValue([]);
    const trialPlan = (status: string) => ({
      status: 'TRIAL',
      billingCycle: 'MONTHLY',
      priceCents: 4900,
      trialEndsAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
      currentPeriodEnd: null,
      graceDays: 15,
      suspendedAt: null,
      notes: null,
      updatedAt: new Date(),
      tier: null,
      billingAccountId: 'acc1',
      billingAccount: { status, nextDueDate: null },
    });
    prisma.community.findMany.mockResolvedValue([row({ communityPlan: trialPlan('PENDING') })]);
    expect((await service.list({})).items[0]).toMatchObject({ paidAccess: true });
    prisma.community.findMany.mockResolvedValue([row({ communityPlan: trialPlan('CANCELED') })]);
    expect((await service.list({})).items[0]).toMatchObject({ paidAccess: false });
  });
});

describe('PlatformPlansService — vencimento e MRR (M38)', () => {
  let prisma: any;
  let access: { invalidate: jest.Mock };
  let service: PlatformPlansService;
  const realNow = new Date();
  const day = (n: number) => new Date(realNow.getTime() + n * DAY);

  beforeEach(() => {
    prisma = {
      communityPlan: {
        findMany: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        groupBy: jest.fn().mockResolvedValue([{ status: 'ACTIVE', _count: { _all: 3 } }]),
        count: jest.fn().mockResolvedValue(0),
      },
      community: { count: jest.fn().mockResolvedValue(0) },
      communityPlanEvent: { create: jest.fn().mockResolvedValue({ id: 'ev' }) },
    };
    prisma.$transaction = jest.fn((fn: any) => fn(prisma));
    access = { invalidate: jest.fn() };
    service = new PlatformPlansService(prisma, access as unknown as PlanAccessService);
  });

  it('markOverduePlans: ACTIVE vencido → PAST_DUE com evento AUTO_PAST_DUE; idempotente (CAS no status)', async () => {
    prisma.communityPlan.findMany.mockResolvedValue([
      { communityId: 'c1', currentPeriodEnd: day(-3), graceDays: 15 },
      { communityId: 'c2', currentPeriodEnd: day(-1), graceDays: 15 },
    ]);
    // c2 mudou no meio do caminho (painel/outra réplica)
    prisma.communityPlan.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    const result = await service.markOverduePlans({ now: realNow, byUserId: null });

    expect(prisma.communityPlan.findMany.mock.calls[0][0].where).toEqual({ status: 'ACTIVE', currentPeriodEnd: { lte: realNow } });
    expect(prisma.communityPlan.updateMany).toHaveBeenCalledWith({
      where: { communityId: 'c1', status: 'ACTIVE' },
      data: { status: 'PAST_DUE' },
    });
    expect(prisma.communityPlanEvent.create).toHaveBeenCalledTimes(1);
    expect(prisma.communityPlanEvent.create.mock.calls[0][0].data).toMatchObject({
      communityId: 'c1',
      action: 'AUTO_PAST_DUE',
      fromStatus: 'ACTIVE',
      toStatus: 'PAST_DUE',
    });
    expect(result).toEqual({ dryRun: false, count: 1, communityIds: ['c1'] });
    expect(access.invalidate).toHaveBeenCalledWith('c1');
    expect(access.invalidate).not.toHaveBeenCalledWith('c2');
  });

  it('markOverduePlans dryRun: só lista, não grava', async () => {
    prisma.communityPlan.findMany.mockResolvedValue([{ communityId: 'c1', currentPeriodEnd: day(-3), graceDays: 15 }]);
    await expect(service.markOverduePlans({ dryRun: true })).resolves.toEqual({ dryRun: true, count: 1, communityIds: ['c1'] });
    expect(prisma.communityPlan.updateMany).not.toHaveBeenCalled();
    expect(prisma.communityPlanEvent.create).not.toHaveBeenCalled();
  });

  it('summary: MRR só com período em dia; vencido na carência vai para overdueMrrCents; além da carência sai', async () => {
    prisma.communityPlan.findMany.mockResolvedValue([
      { status: 'ACTIVE', priceCents: 9900, billingCycle: 'MONTHLY', currentPeriodEnd: day(10), graceDays: 15, tier: null },
      { status: 'ACTIVE', priceCents: 4900, billingCycle: 'MONTHLY', currentPeriodEnd: day(-5), graceDays: 15, tier: null },
      { status: 'PAST_DUE', priceCents: 16900, billingCycle: 'MONTHLY', currentPeriodEnd: day(-40), graceDays: 15, tier: null },
      { status: 'ACTIVE', priceCents: 120000, billingCycle: 'YEARLY', currentPeriodEnd: null, graceDays: 15, tier: null },
    ]);
    const summary = await service.summary();
    expect(summary.mrrCents).toBe(9900 + 10000);
    expect(summary.overdueMrrCents).toBe(4900);
    expect(summary.periodOverdue).toBe(2);
    expect(summary).toMatchObject({ activePaying: 3, activeCourtesy: 0 });
  });

  it('summary: piloto e cortesia (ACTIVE com preço 0) não contam como pagantes', async () => {
    prisma.communityPlan.findMany.mockResolvedValue([
      { status: 'ACTIVE', priceCents: 9900, billingCycle: 'MONTHLY', currentPeriodEnd: day(10), graceDays: 15, tier: null },
      { status: 'ACTIVE', priceCents: 0, billingCycle: null, currentPeriodEnd: null, graceDays: 15, tier: null },
      { status: 'ACTIVE', priceCents: 0, billingCycle: 'MONTHLY', currentPeriodEnd: day(20), graceDays: 15, tier: null },
    ]);
    const summary = await service.summary();
    expect(summary).toMatchObject({ activePaying: 1, activeCourtesy: 2, mrrCents: 9900 });
  });
});
