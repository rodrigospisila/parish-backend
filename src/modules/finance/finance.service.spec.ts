import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { FinanceService, currentMonthBR } from './finance.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';

describe('FinanceService (4.3)', () => {
  let service: FinanceService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock; canManageMember: jest.Mock; getCommunityScopeIds: jest.Mock };

  const coord = { id: 'u1', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1', parishId: 'p1' } as any;
  const faithful = { id: 'u2', role: UserRole.FAITHFUL, communityId: 'c1' } as any;

  beforeEach(async () => {
    prisma = {
      financialTransaction: {
        create: jest.fn(async ({ data }: any) => ({ id: 'ft-novo', ...data })),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      financialStatement: { findFirst: jest.fn().mockResolvedValue(null) },
      catechesisFeePayment: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      tither: { findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
      titheContribution: { create: jest.fn(), findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      // Diocese de PG: paróquias p1 e p2
      parish: { findMany: jest.fn(async ({ where }: any) => (where.dioceseId === 'dio-pg' ? [{ id: 'p1' }, { id: 'p2' }] : [])) },
      community: { findUnique: jest.fn(async ({ where }: any) => ({ parishId: where.id === 'c-longe' ? 'p-outra' : 'p1' })) },
      $transaction: jest.fn(async (cb: any) =>
        cb({
          financialTransaction: { create: jest.fn().mockResolvedValue({ id: 'ft1' }) },
          titheContribution: { create: jest.fn().mockResolvedValue({ id: 'tc1' }) },
        }),
      ),
    };
    hierarchy = {
      isCommunityInScope: jest.fn().mockResolvedValue(true),
      canManageMember: jest.fn().mockResolvedValue(true),
      getCommunityScopeIds: jest.fn(async (u: any) => (u?.communityId ? [u.communityId] : [])),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FinanceService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get<FinanceService>(FinanceService);
  });

  it('FAITHFUL não acessa dados individuais de dízimo (LGPD)', async () => {
    await expect(service.contributionsByMonth('2026-07', faithful)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('contribuição de dízimo gera transação financeira (categoria Dízimo)', async () => {
    prisma.tither.findUnique.mockResolvedValue({ id: 't1', memberId: 'm1', member: { communityId: 'c1' } });

    const res: any = await service.addContribution(
      { titherId: 't1', amount: 50, date: '2026-07-10', referenceMonth: '2026-07', method: 'PIX' },
      coord,
    );
    expect(res.id).toBe('tc1');
    expect(prisma.$transaction).toHaveBeenCalled();
  });

  it('FAITHFUL não lista dizimistas (LGPD)', async () => {
    await expect(service.listTithers(faithful)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('listTithers restringe ao escopo da comunidade do coordenador', async () => {
    await service.listTithers(coord);
    expect(prisma.tither.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { member: expect.objectContaining({ communityId: { in: ['c1'] } }) },
      }),
    );
  });
  describe('escopo financeiro (A3/C4)', () => {
    const dioPG = { id: 'd1', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'dio-pg' } as any;
    const dioSemDiocese = { id: 'd2', role: UserRole.DIOCESAN_ADMIN, dioceseId: null } as any;
    const parishAdminSemComunidade = { id: 'p1u', role: UserRole.PARISH_ADMIN, parishId: 'p1', communityId: null } as any;
    const parishAdminSemParoquia = { id: 'p2u', role: UserRole.PARISH_ADMIN, parishId: null, communityId: null } as any;
    const system = { id: 'sys', role: UserRole.SYSTEM_ADMIN } as any;

    it('A3: DIOCESAN_ADMIN lista lançamentos SÓ das paróquias da própria diocese', async () => {
      await service.listTransactions(dioPG, {});
      expect(prisma.financialTransaction.findMany.mock.calls[0][0].where).toEqual({ parishId: { in: ['p1', 'p2'] } });
    });

    it('A3: resumo do DIOCESAN_ADMIN usa o mesmo recorte (somado no banco)', async () => {
      // Sem estornos: as somas de estorno (where com AND) vêm vazias
      prisma.financialTransaction.groupBy.mockImplementation(async ({ where }: any) =>
        where.AND
          ? []
          : [
              { type: 'INCOME', communityId: 'c1', _sum: { amount: 100.1 }, _count: { _all: 2 } },
              { type: 'INCOME', communityId: null, _sum: { amount: 0.2 }, _count: { _all: 1 } },
              { type: 'EXPENSE', communityId: 'c1', _sum: { amount: 30 }, _count: { _all: 1 } },
            ],
      );
      await expect(service.summary(dioPG, {})).resolves.toEqual({
        income: 100.3,
        expense: 30,
        balance: 70.3,
        count: 4,
        reversals: { total: 0, count: 0 },
        expenseReversals: { total: 0, count: 0 },
      });
      expect(prisma.financialTransaction.groupBy.mock.calls[0][0].where).toEqual({ parishId: { in: ['p1', 'p2'] } });
      expect(prisma.financialTransaction.findMany).not.toHaveBeenCalled();
    });

    it('WFIN-07: resumo segue o balancete — estornos abatem receita/despesa e o saldo não muda', async () => {
      // Brutos: receitas 500 (inclui 20 de estorno de despesa); despesas 130 (inclui 50 de estorno de receita)
      prisma.financialTransaction.groupBy.mockImplementation(async ({ where }: any) => {
        const extra = where.AND?.[1];
        if (!extra) {
          return [
            { type: 'INCOME', communityId: 'c1', _sum: { amount: 500 }, _count: { _all: 5 } },
            { type: 'EXPENSE', communityId: 'c1', _sum: { amount: 130 }, _count: { _all: 3 } },
          ];
        }
        if (extra.type === 'EXPENSE') return [{ type: 'EXPENSE', communityId: 'c1', _sum: { amount: 50 }, _count: { _all: 1 } }];
        return [{ type: 'INCOME', communityId: 'c1', _sum: { amount: 20 }, _count: { _all: 1 } }];
      });
      await expect(service.summary(dioPG, {})).resolves.toEqual({
        income: 430,
        expense: 60,
        balance: 370,
        count: 8,
        reversals: { total: 50, count: 1 },
        expenseReversals: { total: 20, count: 1 },
      });
    });

    it('A3: DIOCESAN_ADMIN lista dizimistas só da própria diocese', async () => {
      await service.listTithers(dioPG);
      expect(prisma.tither.findMany.mock.calls[0][0].where).toEqual({
        member: { deletedAt: null, community: { parishId: { in: ['p1', 'p2'] } } },
      });
    });

    it('A3: administrador sem diocese/paróquia no cadastro recebe 403 (nunca "where vazio")', async () => {
      await expect(service.listTransactions(dioSemDiocese, {})).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.listTithers(parishAdminSemParoquia)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.contributionsByMonth('2026-08', parishAdminSemParoquia)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.financialTransaction.findMany).not.toHaveBeenCalled();
      expect(prisma.titheContribution.findMany).not.toHaveBeenCalled();
    });

    it('filtro por comunidade fora do escopo financeiro → 403', async () => {
      await expect(service.listTransactions(dioPG, { communityId: 'c-longe' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.listTransactions(coord, { communityId: 'c-outra' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('filtro por comunidade da própria diocese segue (caminho legítimo)', async () => {
      await service.listTransactions(dioPG, { communityId: 'c1' });
      expect(prisma.financialTransaction.findMany.mock.calls[0][0].where).toEqual({
        parishId: { in: ['p1', 'p2'] },
        communityId: 'c1',
      });
    });

    it('C4: PARISH_ADMIN sem comunidade só recebe contribuições da PRÓPRIA paróquia, recortadas no banco', async () => {
      await service.contributionsByMonth('2026-08', parishAdminSemComunidade);
      expect(prisma.titheContribution.findMany.mock.calls[0][0].where).toEqual({
        referenceMonth: '2026-08',
        tither: { member: { community: { parishId: { in: ['p1'] } } } },
      });
    });

    it('C4: coordenador recebe só as da comunidade dele', async () => {
      await service.contributionsByMonth('2026-08', coord);
      expect(prisma.titheContribution.findMany.mock.calls[0][0].where).toEqual({
        referenceMonth: '2026-08',
        tither: { member: { communityId: { in: ['c1'] } } },
      });
    });

    it('C4: sem mês nunca devolve o histórico inteiro — vale o mês corrente', async () => {
      await service.contributionsByMonth(undefined, system);
      expect(prisma.titheContribution.findMany.mock.calls[0][0].where).toEqual({ referenceMonth: currentMonthBR() });
    });

    it('C4: mês fora do formato AAAA-MM → 400', async () => {
      await expect(service.contributionsByMonth('2026-13', coord)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.contributionsByMonth('agosto', coord)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.titheContribution.findMany).not.toHaveBeenCalled();
    });

    it('lançamento em mês com balancete aprovado/publicado, no futuro ou em 1900 → 400', async () => {
      const base = { type: 'INCOME', category: 'Coleta', amount: 10, communityId: 'c1' } as any;
      prisma.community.findUnique.mockResolvedValue({ parishId: 'p1', parish: { dioceseId: 'd1' } });
      await expect(service.createTransaction({ ...base, date: '1900-01-01' }, coord)).rejects.toThrow('Data muito antiga');
      await expect(service.createTransaction({ ...base, date: '2099-01-01' }, coord)).rejects.toThrow('Data no futuro');
      prisma.financialStatement.findFirst.mockResolvedValue({ id: 's1' });
      await expect(service.createTransaction({ ...base, date: '2026-10-05' }, coord)).rejects.toThrow('balancete de outubro/2026 já foi aprovado');
      expect(prisma.financialStatement.findFirst.mock.calls[0][0].where).toMatchObject({
        parishId: 'p1',
        referenceMonth: '2026-10',
        status: { in: ['APPROVED', 'PUBLISHED'] },
        OR: [{ communityId: null }, { communityId: 'c1' }],
      });
      expect(prisma.financialTransaction.create).not.toHaveBeenCalled();
    });

    it('lançar contribuição exige mês AAAA-MM', async () => {
      prisma.tither.findUnique.mockResolvedValue({ id: 't1', memberId: 'm1', member: { communityId: 'c1' } });
      await expect(
        service.addContribution({ titherId: 't1', amount: 50, date: '2026-07-10', referenceMonth: '07/2026', method: 'PIX' }, coord),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('estorno de lançamento manual e de contribuição (WFIN-01)', () => {
    const admin = { id: 'a1', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;
    const manual = { id: 'ft1', type: 'EXPENSE', category: 'Material', amount: 1500, description: 'Compra', accountName: null, costCenter: 'Obras', communityId: 'c1', parishId: 'p1', dioceseId: 'd1', reversalOfId: null, titheIntentId: null, guestGiftId: null, campaignId: null };

    beforeEach(() => {
      prisma.$queryRaw = jest.fn().mockResolvedValue([]);
      prisma.$transaction = jest.fn(async (cb: any) => cb(prisma));
      prisma.titheContribution.deleteMany = jest.fn().mockResolvedValue({ count: 1 });
    });

    it('despesa digitada errado vira entrada inversa com a data de hoje, apontando o original', async () => {
      prisma.financialTransaction.findUnique.mockResolvedValue(manual);
      const reversal: any = await service.reverseTransaction('ft1', { reason: 'valor errado' }, admin);
      expect(reversal).toMatchObject({ type: 'INCOME', amount: 1500, category: 'Material', costCenter: 'Obras', communityId: 'c1', parishId: 'p1', reversalOfId: 'ft1' });
      expect(reversal.date.toISOString()).toMatch(/T12:00:00\.000Z$/);
      expect(prisma.$queryRaw.mock.calls[0][0].join('?')).toContain('pg_advisory_xact_lock');
    });

    it('não estorna duas vezes, nem estorno, nem lançamento com fluxo próprio, nem fora do escopo', async () => {
      prisma.financialTransaction.findUnique.mockResolvedValue(manual);
      prisma.financialTransaction.findFirst.mockResolvedValueOnce({ id: 'ja' });
      await expect(service.reverseTransaction('ft1', {}, admin)).rejects.toThrow('já foi estornado');
      prisma.financialTransaction.findUnique.mockResolvedValue({ ...manual, reversalOfId: 'x' });
      await expect(service.reverseTransaction('ft1', {}, admin)).rejects.toThrow('já é um estorno');
      prisma.financialTransaction.findUnique.mockResolvedValue({ ...manual, titheIntentId: 'i1' });
      await expect(service.reverseTransaction('ft1', {}, admin)).rejects.toThrow('Dízimo');
      prisma.financialTransaction.findUnique.mockResolvedValue(manual);
      prisma.titheContribution.findFirst.mockResolvedValueOnce({ id: 'tc1' });
      await expect(service.reverseTransaction('ft1', {}, admin)).rejects.toThrow('contribuições');
      prisma.financialTransaction.findUnique.mockResolvedValue({ ...manual, parishId: 'p-outra' });
      await expect(service.reverseTransaction('ft1', {}, admin)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.financialTransaction.create).not.toHaveBeenCalled();
    });

    it('contribuição manual: sai do histórico e a receita ligada recebe a saída inversa', async () => {
      prisma.titheContribution.findUnique.mockResolvedValue({ id: 'tc1', titherId: 't1', amount: 150, referenceMonth: '2026-11', method: 'PIX', financialTransactionId: 'ft2', intent: null, tither: { memberId: 'm1' } });
      prisma.financialTransaction.findUnique.mockResolvedValue({ ...manual, id: 'ft2', type: 'INCOME', category: 'Dízimo', amount: 150 });
      await expect(service.reverseContribution('tc1', {}, admin)).resolves.toEqual({ contributionId: 'tc1', reversalId: 'ft-novo' });
      expect(prisma.titheContribution.deleteMany).toHaveBeenCalledWith({ where: { id: 'tc1' } });
      expect(prisma.financialTransaction.create.mock.calls[0][0].data).toMatchObject({ type: 'EXPENSE', amount: 150, reversalOfId: 'ft2' });
      // Duplo clique: a segunda não acha mais a contribuição
      prisma.titheContribution.deleteMany.mockResolvedValue({ count: 0 });
      await expect(service.reverseContribution('tc1', {}, admin)).rejects.toThrow('já foi estornada');
    });

    it('contribuição do app/registro presencial tem fluxo próprio', async () => {
      prisma.titheContribution.findUnique.mockResolvedValue({ id: 'tc1', intent: { id: 'i1' }, tither: { memberId: 'm1' } });
      await expect(service.reverseContribution('tc1', {}, admin)).rejects.toThrow('desfaça pelo Dízimo');
    });

    it('a lista diz a origem e se o estorno é aceito (o painel esconde o botão)', async () => {
      const rows = [
        { ...manual, id: 'm-ok' },
        { ...manual, id: 'm-estornado' },
        { ...manual, id: 'estorno', reversalOfId: 'm-estornado' },
        { ...manual, id: 'app', titheIntentId: 'i1' },
        { ...manual, id: 'oferta', guestGiftId: 'g1' },
        { ...manual, id: 'campanha', campaignId: 'k1' },
        { ...manual, id: 'contrib' },
        { ...manual, id: 'taxa' },
      ];
      prisma.financialTransaction.findMany.mockImplementation(async ({ where }: any) =>
        where.reversalOfId ? [{ reversalOfId: 'm-estornado' }] : rows,
      );
      prisma.titheContribution.findMany.mockResolvedValue([{ financialTransactionId: 'contrib' }]);
      prisma.catechesisFeePayment.findMany.mockResolvedValue([{ transactionId: 'taxa' }]);
      const listed: any[] = await service.listTransactions(admin, {});
      expect(listed.map((t) => [t.id, t.origin, t.reversible])).toEqual([
        ['m-ok', 'MANUAL', true],
        ['m-estornado', 'MANUAL', false],
        ['estorno', 'REVERSAL', false],
        ['app', 'TITHE_APP', false],
        ['oferta', 'GUEST_GIFT', false],
        ['campanha', 'CAMPAIGN', false],
        ['contrib', 'TITHE_CONTRIBUTION', false],
        ['taxa', 'CATECHESIS_FEE', false],
      ]);
    });

    it('contribuições do mês dizem se vieram do Dízimo online', async () => {
      prisma.titheContribution.findMany.mockResolvedValue([
        { id: 'tc1', amount: 50, method: 'PIX', date: new Date(), tither: { member: { id: 'm1', fullName: 'Fiel Um' } }, intent: { id: 'i1' } },
        { id: 'tc2', amount: 30, method: 'Dinheiro', date: new Date(), tither: { member: { id: 'm2', fullName: 'Fiel Dois' } }, intent: null },
      ]);
      const rows = await service.contributionsByMonth('2026-11', admin);
      expect(rows.map((r) => [r.contributionId, r.fromIntent])).toEqual([['tc1', true], ['tc2', false]]);
    });
  });
});
