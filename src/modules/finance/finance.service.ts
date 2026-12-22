import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException, Optional } from '@nestjs/common';
import { Prisma, TransactionType, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { EXPENSE_REVERSAL_WHERE, MAX_TRANSACTION_AMOUNT, REVENUE_REVERSAL_WHERE, round2, sumMoney, toCents } from './money';
import { PlanAccessService } from '../plans/plan-access.service';
import { planFilter } from '../../common/plan-list';
import { assertLedgerDate, assertMonthOpen, civilDayBR } from './closed-month';

const reasonText = (value: unknown) => (typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200) : '');

/**
 * Valor em reais validado também no serviço (o DTO cobre o HTTP; aqui cobre
 * qualquer chamador): número finito, positivo, até 2 casas e com teto.
 */
export function parseMoneyAmount(value: unknown, max = MAX_TRANSACTION_AMOUNT): number {
  const amount = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Valor deve ser positivo');
  if (Math.abs(amount * 100 - toCents(amount)) > 1e-6) throw new BadRequestException('Valor com no máximo 2 casas decimais (centavos)');
  if (amount > max) throw new BadRequestException(`Valor acima do limite de R$ ${max.toLocaleString('pt-BR')}`);
  return round2(amount);
}

/**
 * Dia civil (Brasília) como instante estável às 12:00Z — a mesma convenção do
 * dízimo, para o balancete e os filtros por dia não escorregarem com o fuso.
 * Aceita 'AAAA-MM-DD' ou um instante completo (convertido para o dia em Brasília).
 */
export function civilDate(value: unknown, offsetHours = 12): Date {
  const raw = String(value ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return new Date(`${raw}T${String(offsetHours).padStart(2, '0')}:00:00.000Z`);
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) throw new BadRequestException('Data inválida (use AAAA-MM-DD)');
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(parsed);
  return new Date(`${day}T${String(offsetHours).padStart(2, '0')}:00:00.000Z`);
}

/** Mês corrente em Brasília ('AAAA-MM'). */
export function currentMonthBR(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format(now).slice(0, 7);
}

/**
 * Mês de referência 'AAAA-MM' validado. Vazio → mês corrente (o painel sempre
 * manda, mas o campo pode ser limpo); formato errado → 400.
 */
export function parseReferenceMonth(value: unknown, fallbackToCurrent = true): string {
  const raw = String(value ?? '').trim();
  if (!raw && fallbackToCurrent) return currentMonthBR();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(raw)) throw new BadRequestException('Mês de referência inválido (use AAAA-MM)');
  return raw;
}

/**
 * Escopo financeiro: o MESMO recorte do TitheService.financeScope (paróquias da
 * diocese, a paróquia, ou a comunidade + vínculos ativos da coordenação), mas
 * negando por padrão — quem não tem diocese/paróquia/comunidade no cadastro não
 * cai em "where vazio" (= tudo), recebe 403. {} = sem recorte (só SYSTEM_ADMIN).
 */
export type FinanceScope = { parishIds?: string[]; communityIds?: string[] };

/** Teto da lista de lançamentos (os mais recentes); o resumo soma todos no banco. */
export const MAX_TRANSACTIONS_LISTED = 2000;

/**
 * Recursos financeiros e dízimo (roadmap 4.3).
 *
 * LIMITE: gestão pastoral ≠ contabilidade oficial da paróquia. Este módulo cobre
 * receitas/despesas por comunidade/evento/projeto e o dízimo com fim pastoral; NÃO
 * substitui o sistema contábil/fiscal oficial.
 *
 * LGPD: dados financeiros INDIVIDUAIS (dízimo por pessoa) são restritos a
 * PARISH_ADMIN+ e ao coordenador da Pastoral do Dízimo. Consentimento em `Member`.
 */
@Injectable()
export class FinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    // Opcional: specs montam o service à mão; no app vem do PlansModule (global)
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  private canManageFinance(role: UserRole) {
    return (
      role === UserRole.SYSTEM_ADMIN ||
      role === UserRole.DIOCESAN_ADMIN ||
      role === UserRole.PARISH_ADMIN ||
      role === UserRole.COMMUNITY_COORDINATOR
    );
  }

  // ===== TRANSAÇÕES (receitas/despesas) =====

  async createTransaction(
    dto: { type: TransactionType; category: string; amount: number; description?: string; date: string; communityId?: string; parishId?: string; accountName?: string; costCenter?: string | null },
    user: CurrentUser,
  ) {
    if (!this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão financeira');
    // Paróquia/diocese do lançamento: da comunidade quando informada (admins sem
    // paróquia própria não podem gerar lançamento "sem dono"), senão do usuário
    // ou de um parishId explícito dentro do escopo
    let parishId: string | null = user.parishId ?? null;
    let dioceseId: string | null = user.dioceseId ?? null;
    if (dto.communityId) {
      const inScope = await this.hierarchyService.isCommunityInScope(user, dto.communityId);
      if (!inScope) throw new ForbiddenException('Comunidade fora do seu escopo');
      const community = await this.prisma.community.findUnique({
        where: { id: dto.communityId },
        select: { parishId: true, parish: { select: { dioceseId: true } } },
      });
      if (community) {
        parishId = community.parishId;
        dioceseId = community.parish?.dioceseId ?? dioceseId;
      }
    } else if (dto.parishId && dto.parishId !== parishId) {
      const parish = await this.prisma.parish.findUnique({ where: { id: dto.parishId }, select: { id: true, dioceseId: true } });
      if (!parish) throw new NotFoundException('Paróquia não encontrada');
      const allowed =
        user.role === UserRole.SYSTEM_ADMIN || (user.role === UserRole.DIOCESAN_ADMIN && parish.dioceseId === user.dioceseId);
      if (!allowed) throw new ForbiddenException('Paróquia fora do seu escopo');
      parishId = parish.id;
      dioceseId = parish.dioceseId ?? dioceseId;
    }
    const amount = parseMoneyAmount(dto.amount);
    if (dto.type !== TransactionType.INCOME && dto.type !== TransactionType.EXPENSE) {
      throw new BadRequestException('Tipo inválido (use INCOME ou EXPENSE)');
    }
    const category = typeof dto.category === 'string' ? dto.category.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) : '';
    if (!category) throw new BadRequestException('Informe a categoria');
    // Coordenação lança na própria comunidade; ninguém cria lançamento "sem dono"
    let communityId = dto.communityId ?? null;
    if (!communityId && !isRoleAtLeast(user.role, UserRole.PARISH_ADMIN)) {
      communityId = user.communityId ?? null;
      if (!communityId) throw new BadRequestException('Informe a comunidade do lançamento');
      if (!parishId) {
        const community = await this.prisma.community.findUnique({ where: { id: communityId }, select: { parishId: true, parish: { select: { dioceseId: true } } } });
        parishId = community?.parishId ?? null;
        dioceseId = community?.parish?.dioceseId ?? dioceseId;
      }
    }
    if (!parishId) throw new BadRequestException('Informe a comunidade ou a paróquia do lançamento');
    const date = civilDate(dto.date);
    assertLedgerDate(date);
    await assertMonthOpen(this.prisma, { parishId, communityId, date });

    const tx = await this.prisma.financialTransaction.create({
      data: {
        type: dto.type,
        category,
        amount,
        description: dto.description ?? null,
        date,
        accountName: dto.accountName ?? null,
        costCenter: typeof dto.costCenter === 'string' ? dto.costCenter.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) || null : null,
        communityId,
        parishId,
        dioceseId,
      },
    });
    await this.auditService.log({ actor: { id: user.id, email: user.email, role: user.role }, action: 'CREATE', entity: 'FinancialTransaction', entityId: tx.id, metadata: { type: dto.type, category, amount } });
    return tx;
  }

  /** Resolvedor único do escopo financeiro (transações, resumo, dizimistas, contribuições). */
  async financeScope(user: CurrentUser): Promise<FinanceScope> {
    if (!user?.id || !this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão financeira');
    if (user.role === UserRole.SYSTEM_ADMIN) return {};
    if (user.role === UserRole.DIOCESAN_ADMIN) {
      if (!user.dioceseId) throw new ForbiddenException('Seu cadastro não tem diocese — sem escopo financeiro');
      const parishes = await this.prisma.parish.findMany({ where: { dioceseId: user.dioceseId }, select: { id: true } });
      return { parishIds: parishes.map((p) => p.id) };
    }
    if (user.role === UserRole.PARISH_ADMIN) {
      if (!user.parishId) throw new ForbiddenException('Seu cadastro não tem paróquia — sem escopo financeiro');
      return { parishIds: [user.parishId] };
    }
    // Vínculo de fé não amplia escopo financeiro: só a comunidade principal e as de gestão
    const communityIds = await this.hierarchyService.getCommunityScopeIds(user);
    if (!communityIds.length) throw new ForbiddenException('Seu cadastro não tem comunidade — sem escopo financeiro');
    return { communityIds };
  }

  /** Comunidade pedida no filtro precisa estar no escopo FINANCEIRO (não só no de leitura). */
  private async assertCommunityInFinanceScope(scope: FinanceScope, communityId: string) {
    if (scope.communityIds) {
      if (!scope.communityIds.includes(communityId)) throw new ForbiddenException('Comunidade fora do seu escopo');
      return;
    }
    if (scope.parishIds) {
      const community = await this.prisma.community.findUnique({ where: { id: communityId }, select: { parishId: true } });
      if (!community || !scope.parishIds.includes(community.parishId)) {
        throw new ForbiddenException('Comunidade fora do seu escopo');
      }
    }
  }

  /** Recorte dos MEMBROS (dizimistas) pelo escopo financeiro. */
  private memberScopeWhere(scope: FinanceScope): any {
    if (scope.communityIds) return { communityId: { in: scope.communityIds } };
    if (scope.parishIds) return { community: { parishId: { in: scope.parishIds } } };
    return {};
  }

  /** Recorte dos lançamentos: escopo financeiro + filtros de comunidade e período. */
  private async transactionsWhere(user: CurrentUser, filters: { communityId?: string; from?: string; to?: string }) {
    const scope = await this.financeScope(user);
    const where: any = {};
    if (scope.parishIds) where.parishId = { in: scope.parishIds };
    if (scope.communityIds) where.communityId = { in: scope.communityIds };
    if (filters.communityId) {
      await this.assertCommunityInFinanceScope(scope, filters.communityId);
      where.communityId = filters.communityId;
    }
    if (filters.from || filters.to) {
      // 'até' é o dia inteiro: lançamentos gravados às 12:00Z do próprio dia entram
      const from = filters.from ? civilDate(filters.from, 0) : null;
      const toRaw = filters.to ? String(filters.to).slice(0, 10) : null;
      const to = toRaw && /^\d{4}-\d{2}-\d{2}$/.test(toRaw) ? new Date(new Date(`${toRaw}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000) : filters.to ? new Date(filters.to) : null;
      where.date = {
        ...(from ? { gte: from } : {}),
        ...(to ? { lt: to } : {}),
      };
    }
    return where;
  }

  async listTransactions(user: CurrentUser, filters: { communityId?: string; from?: string; to?: string }) {
    const where = await this.transactionsWhere(user, filters);
    // Os mais recentes primeiro, com teto: sem período o histórico inteiro
    // viajava a cada abertura (os totais vêm do resumo, somados no banco)
    const rows = await this.prisma.financialTransaction.findMany({ where, orderBy: { date: 'desc' }, take: MAX_TRANSACTIONS_LISTED });
    // Visão agregada (paróquia/diocese): no modo `on` saem os lançamentos das
    // comunidades sem plano; os da paróquia (sem comunidade) ficam
    const visible = await planFilter(this.planAccess, user, rows, (row) => row.communityId);
    return this.withOrigin(visible);
  }

  /**
   * Acrescenta `origin` (de onde veio o lançamento) e `reversible` (se
   * POST /finance/transactions/:id/reverse aceita) — o painel só mostra
   * "Estornar" quando a API vai aceitar. Mesmas regras de reverseTransaction,
   * salvo o mês fechado (o estorno entra com a data de hoje).
   */
  private async withOrigin<T extends { id: string; reversalOfId: string | null; titheIntentId: string | null; guestGiftId: string | null; campaignId: string | null }>(rows: T[]) {
    const ids = rows.map((row) => row.id);
    const [contributions, feePayments, reversals] = ids.length
      ? await Promise.all([
          this.prisma.titheContribution.findMany({ where: { financialTransactionId: { in: ids } }, select: { financialTransactionId: true } }),
          this.prisma.catechesisFeePayment.findMany({ where: { transactionId: { in: ids } }, select: { transactionId: true } }),
          this.prisma.financialTransaction.findMany({ where: { reversalOfId: { in: ids } }, select: { reversalOfId: true } }),
        ])
      : [[], [], []];
    const fromContribution = new Set(contributions.map((c) => c.financialTransactionId));
    const fromFee = new Set(feePayments.map((f) => f.transactionId));
    const reversed = new Set(reversals.map((r) => r.reversalOfId));
    return rows.map((row) => {
      const origin = row.reversalOfId
        ? 'REVERSAL'
        : row.titheIntentId
          ? 'TITHE_APP'
          : row.guestGiftId
            ? 'GUEST_GIFT'
            : row.campaignId
              ? 'CAMPAIGN'
              : fromContribution.has(row.id)
                ? 'TITHE_CONTRIBUTION'
                : fromFee.has(row.id)
                  ? 'CATECHESIS_FEE'
                  : 'MANUAL';
      return { ...row, origin, reversible: origin === 'MANUAL' && !reversed.has(row.id) };
    });
  }

  /**
   * Prestação de contas: totais de receita/despesa/saldo no escopo (somados no
   * banco), pela regra do balancete — estorno de receita abate a receita (não
   * vira despesa) e estorno de despesa abate a despesa (não vira receita). O
   * saldo é o mesmo das somas brutas.
   */
  async summary(user: CurrentUser, filters: { communityId?: string; from?: string; to?: string }) {
    const where = await this.transactionsWhere(user, filters);
    const sumBy = (extra?: Prisma.FinancialTransactionWhereInput) =>
      this.prisma.financialTransaction.groupBy({
        by: ['type', 'communityId'],
        where: extra ? { AND: [where, extra] } : where,
        _sum: { amount: true },
        _count: { _all: true },
      });
    const [groups, revenueReversalGroups, expenseReversalGroups] = await Promise.all([
      sumBy(),
      sumBy(REVENUE_REVERSAL_WHERE),
      sumBy(EXPENSE_REVERSAL_WHERE),
    ]);
    // Mesmo corte de plano da lista (por comunidade)
    const [visible, visibleRevenueReversals, visibleExpenseReversals] = await Promise.all(
      [groups, revenueReversalGroups, expenseReversalGroups].map((rows) => planFilter(this.planAccess, user, rows, (group) => group.communityId)),
    );
    // Somas em centavos: o dinheiro ainda é Float no banco (sem resíduo binário no total)
    const sumOf = (rows: typeof groups) => sumMoney(rows.map((g) => round2(g._sum.amount ?? 0)));
    const countOf = (rows: typeof groups) => rows.reduce((acc, g) => acc + g._count._all, 0);
    const rawIncome = sumOf(visible.filter((g) => g.type === TransactionType.INCOME));
    const rawExpense = sumOf(visible.filter((g) => g.type === TransactionType.EXPENSE));
    const reversals = { total: sumOf(visibleRevenueReversals), count: countOf(visibleRevenueReversals) };
    const expenseReversals = { total: sumOf(visibleExpenseReversals), count: countOf(visibleExpenseReversals) };
    return {
      income: round2(rawIncome - expenseReversals.total - reversals.total),
      expense: round2(rawExpense - reversals.total - expenseReversals.total),
      balance: round2(rawIncome - rawExpense),
      count: countOf(visible),
      reversals,
      expenseReversals,
    };
  }

  /** O lançamento precisa estar no escopo financeiro de quem o estorna (pela comunidade/paróquia gravada nele). */
  private async assertTransactionInScope(user: CurrentUser, transaction: { parishId: string | null; communityId: string | null }) {
    const scope = await this.financeScope(user);
    const inScope =
      (!scope.parishIds && !scope.communityIds) ||
      (scope.parishIds ? !!transaction.parishId && scope.parishIds.includes(transaction.parishId) : false) ||
      (scope.communityIds ? !!transaction.communityId && scope.communityIds.includes(transaction.communityId) : false);
    if (!inScope) throw new ForbiddenException('Lançamento fora do seu escopo');
  }

  /**
   * Lançamento inverso (nunca apaga): mesmo valor, tipo oposto, apontando o
   * original (`reversalOfId`), com a data de HOJE — um mês já prestado não
   * muda. Receita estornada sai da receita no balancete; despesa estornada sai
   * da despesa. Trava por lançamento: duplo clique estorna uma vez só.
   */
  private async createReversal(
    tx: Prisma.TransactionClient,
    original: { id: string; type: TransactionType; category: string; amount: number; description: string | null; accountName: string | null; costCenter: string | null; communityId: string | null; parishId: string | null; dioceseId: string | null },
    reason: string,
  ) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'parish:finance-reversal:' + original.id}))::text`;
    const already = await tx.financialTransaction.findFirst({ where: { reversalOfId: original.id }, select: { id: true } });
    if (already) throw new ConflictException('Este lançamento já foi estornado');
    return tx.financialTransaction.create({
      data: {
        type: original.type === TransactionType.INCOME ? TransactionType.EXPENSE : TransactionType.INCOME,
        category: original.category,
        amount: original.amount,
        description: `Estorno — ${original.description || original.category}${reason ? ` (${reason})` : ''}`.slice(0, 250),
        date: new Date(`${civilDayBR()}T12:00:00.000Z`),
        accountName: original.accountName,
        costCenter: original.costCenter,
        communityId: original.communityId,
        parishId: original.parishId,
        dioceseId: original.dioceseId,
        reversalOfId: original.id,
      },
    });
  }

  /**
   * Estorna um lançamento MANUAL do Financeiro (digitado errado: valor, tipo,
   * comunidade). Lançamentos com fluxo próprio ficam de fora: Pix/cobrança do
   * app, campanha, oferta de visitante, taxa da catequese e contribuição de
   * dízimo (esta se estorna pela contribuição).
   */
  async reverseTransaction(id: string, dto: { reason?: string }, user: CurrentUser) {
    if (!this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão financeira');
    const original = await this.prisma.financialTransaction.findUnique({ where: { id } });
    if (!original) throw new NotFoundException('Lançamento não encontrado');
    await this.assertTransactionInScope(user, original);
    if (original.reversalOfId) throw new BadRequestException('Este lançamento já é um estorno');
    if (original.titheIntentId || original.guestGiftId) {
      throw new BadRequestException('Lançamento do dízimo pelo app ou de oferta: o estorno é feito no Dízimo');
    }
    if (original.campaignId) throw new BadRequestException('Lançamento de campanha: estorne pela própria campanha');
    const [contribution, feePayment] = await Promise.all([
      this.prisma.titheContribution.findFirst({ where: { financialTransactionId: id }, select: { id: true } }),
      this.prisma.catechesisFeePayment.findFirst({ where: { transactionId: id }, select: { id: true } }),
    ]);
    if (contribution) throw new BadRequestException('Lançamento de contribuição de dízimo: estorne pela lista de contribuições');
    if (feePayment) throw new BadRequestException('Taxa da catequese: desfaça o pagamento na própria catequese');
    const date = new Date(`${civilDayBR()}T12:00:00.000Z`);
    await assertMonthOpen(this.prisma, { parishId: original.parishId, communityId: original.communityId, date });
    const reason = reasonText(dto?.reason);
    const reversal = await this.prisma.$transaction((tx) => this.createReversal(tx, original, reason));
    await this.auditService.log({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'CREATE',
      entity: 'FinancialTransaction',
      entityId: reversal.id,
      metadata: { reversalOf: id, type: reversal.type, amount: reversal.amount, reason: reason || null },
    });
    return reversal;
  }

  // ===== DÍZIMO =====

  async registerTither(dto: { memberId: string; registrationNumber?: string }, user: CurrentUser) {
    if (!this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão');
    const member = await this.prisma.member.findFirst({ where: { id: dto.memberId, deletedAt: null } });
    if (!member) throw new NotFoundException('Membro não encontrado');
    const canManage = await this.hierarchyService.canManageMember(user.id, dto.memberId);
    if (!canManage && user.role !== UserRole.SYSTEM_ADMIN) {
      throw new ForbiddenException('Membro fora do seu escopo');
    }

    return this.prisma.tither.upsert({
      where: { memberId: dto.memberId },
      create: { memberId: dto.memberId, registrationNumber: dto.registrationNumber ?? null },
      update: { registrationNumber: dto.registrationNumber ?? undefined, status: 'ACTIVE' },
    });
  }

  /** Dizimistas do escopo do usuário (dados restritos à coordenação — LGPD). */
  async listTithers(user: CurrentUser) {
    if (!user?.role || !this.canManageFinance(user.role)) {
      throw new ForbiddenException('Dados individuais de dízimo são restritos');
    }
    const scope = await this.financeScope(user);
    const memberWhere: any = { deletedAt: null, ...this.memberScopeWhere(scope) };
    return this.prisma.tither.findMany({
      where: { member: memberWhere },
      include: {
        member: { select: { id: true, fullName: true } },
        _count: { select: { contributions: true } },
      },
      orderBy: { member: { fullName: 'asc' } },
    });
  }

  async addContribution(
    dto: { titherId: string; amount: number; date: string; referenceMonth: string; method: string; receiptNumber?: string },
    user: CurrentUser,
  ) {
    if (!this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão');
    const tither = await this.prisma.tither.findUnique({
      where: { id: dto.titherId },
      include: { member: { include: { community: { select: { parishId: true, parish: { select: { dioceseId: true } } } } } } },
    });
    if (!tither) throw new NotFoundException('Dizimista não encontrado');
    const canManage = await this.hierarchyService.canManageMember(user.id, tither.memberId);
    if (!canManage && user.role !== UserRole.SYSTEM_ADMIN) {
      throw new ForbiddenException('Fora do seu escopo');
    }
    const amount = parseMoneyAmount(dto.amount);
    const referenceMonth = parseReferenceMonth(dto.referenceMonth, false);
    const date = civilDate(dto.date);
    assertLedgerDate(date);
    // Paróquia/diocese do dizimista (não do token de quem lança)
    const parishId = tither.member.community?.parishId ?? user.parishId ?? null;
    await assertMonthOpen(this.prisma, { parishId, communityId: tither.member.communityId, date });

    // Cada contribuição gera uma transação financeira (categoria "Dízimo")
    const result = await this.prisma.$transaction(async (prisma) => {
      const financial = await prisma.financialTransaction.create({
        data: {
          type: TransactionType.INCOME,
          category: 'Dízimo',
          amount,
          description: `Dízimo ${referenceMonth}`,
          date,
          communityId: tither.member.communityId,
          parishId,
          dioceseId: tither.member.community?.parish?.dioceseId ?? user.dioceseId ?? null,
        },
      });
      const contribution = await prisma.titheContribution.create({
        data: {
          titherId: dto.titherId,
          amount,
          date,
          referenceMonth,
          method: dto.method,
          receiptNumber: dto.receiptNumber ?? null,
          financialTransactionId: financial.id,
        },
      });
      return contribution;
    });

    await this.auditService.log({ actor: { id: user.id, email: user.email, role: user.role }, action: 'CREATE', entity: 'TitheContribution', entityId: result.id, metadata: { titherId: dto.titherId, referenceMonth } });
    return result;
  }

  /**
   * Estorna uma contribuição de dízimo LANÇADA À MÃO (dizimista, valor ou mês
   * errado): ela sai do histórico/extrato do dizimista e o lançamento
   * financeiro ligado recebe o lançamento inverso com a data de hoje.
   * Contribuição do app ou do registro presencial tem fluxo próprio no Dízimo.
   */
  async reverseContribution(id: string, dto: { reason?: string }, user: CurrentUser) {
    if (!this.canManageFinance(user.role)) throw new ForbiddenException('Sem permissão');
    const contribution = await this.prisma.titheContribution.findUnique({
      where: { id },
      include: { intent: { select: { id: true } }, tither: { select: { memberId: true } } },
    });
    if (!contribution) throw new NotFoundException('Contribuição não encontrada');
    if (contribution.intent) {
      throw new BadRequestException('Contribuição pelo app ou do registro presencial: desfaça pelo Dízimo');
    }
    const financial = contribution.financialTransactionId
      ? await this.prisma.financialTransaction.findUnique({ where: { id: contribution.financialTransactionId } })
      : null;
    if (financial) {
      // Escopo pela comunidade/paróquia que RECEBEU (não por onde o membro está hoje)
      await this.assertTransactionInScope(user, financial);
      await assertMonthOpen(this.prisma, { parishId: financial.parishId, communityId: financial.communityId, date: new Date(`${civilDayBR()}T12:00:00.000Z`) });
    } else {
      const canManage = await this.hierarchyService.canManageMember(user.id, contribution.tither.memberId);
      if (!canManage && user.role !== UserRole.SYSTEM_ADMIN) throw new ForbiddenException('Fora do seu escopo');
    }
    const reason = reasonText(dto?.reason);
    const reversal = await this.prisma.$transaction(async (tx) => {
      // Compare-and-set: duplo clique estorna uma vez só
      const removed = await tx.titheContribution.deleteMany({ where: { id } });
      if (removed.count !== 1) throw new ConflictException('Esta contribuição já foi estornada');
      return financial ? this.createReversal(tx, financial, reason) : null;
    });
    await this.auditService.log({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'DELETE',
      entity: 'TitheContribution',
      entityId: id,
      before: { titherId: contribution.titherId, amount: contribution.amount, referenceMonth: contribution.referenceMonth, method: contribution.method },
      metadata: { reversalId: reversal?.id ?? null, reason: reason || null },
    });
    return { contributionId: id, reversalId: reversal?.id ?? null };
  }

  /**
   * Contribuintes por mês (dado individual — acesso restrito). O recorte é feito
   * NO BANCO pelo escopo financeiro (dizimista → membro → comunidade/paróquia) e
   * sempre de UM mês: sem mês vale o corrente, nunca o histórico inteiro.
   */
  async contributionsByMonth(referenceMonth: string | undefined, user: CurrentUser) {
    if (!user?.role || !this.canManageFinance(user.role)) {
      throw new ForbiddenException('Dados individuais de dízimo são restritos');
    }
    const month = parseReferenceMonth(referenceMonth);
    const scope = await this.financeScope(user);
    const memberWhere = this.memberScopeWhere(scope);
    const rows = await this.prisma.titheContribution.findMany({
      where: {
        referenceMonth: month,
        ...(Object.keys(memberWhere).length ? { tither: { member: memberWhere } } : {}),
      },
      include: {
        tither: { include: { member: { select: { id: true, fullName: true, communityId: true } } } },
        intent: { select: { id: true } },
      },
      orderBy: { date: 'desc' },
    });
    return rows.map((r) => ({
      contributionId: r.id,
      member: { id: r.tither.member.id, name: r.tither.member.fullName },
      amount: r.amount,
      method: r.method,
      date: r.date,
      // Pix do app ou registro presencial: desfaz-se no Dízimo online, não pelo estorno da contribuição
      fromIntent: !!r.intent,
    }));
  }
}
