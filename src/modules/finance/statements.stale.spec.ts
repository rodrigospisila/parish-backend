import { UserRole } from '@prisma/client';
import { StatementsService } from './statements.service';

/** WFIN-13: a tela do balancete avisa quando os lançamentos mudaram depois da fotografia. */
describe('StatementsService — balancete desatualizado (stale)', () => {
  const admin = { id: 'u-adm', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;
  // Fotografia: receitas 100 líquidas (+ 10 de estorno de receita), despesas 40
  const snapshot = {
    referenceMonth: '2026-10',
    income: { total: 100, count: 2 },
    expense: { total: 40, count: 1 },
    reversals: { total: 10, count: 1 },
    balance: 60,
  };
  const statement = { id: 's1', parishId: 'p1', communityId: null, referenceMonth: '2026-10', status: 'APPROVED', snapshot, community: null };

  function build(sums: Array<{ communityId: string | null; type: string; date: Date; _sum: { amount: number } }>) {
    const prisma: any = {
      financialStatement: { findUnique: jest.fn().mockResolvedValue(statement) },
      financialTransaction: { groupBy: jest.fn().mockResolvedValue(sums) },
    };
    const service = new StatementsService(prisma, {} as any, {} as any, {} as any, {} as any);
    jest.spyOn(service as any, 'assertScope').mockResolvedValue(undefined);
    return { service, prisma };
  }
  const day = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`);

  it('lançamentos iguais à fotografia: stale false', async () => {
    const { service, prisma } = build([
      { communityId: 'c1', type: 'INCOME', date: day('2026-10-05'), _sum: { amount: 110 } },
      { communityId: null, type: 'EXPENSE', date: day('2026-10-20'), _sum: { amount: 50 } },
      // Outro mês não entra
      { communityId: 'c1', type: 'INCOME', date: day('2026-11-02'), _sum: { amount: 999 } },
    ]);
    await expect(service.get(admin, 's1')).resolves.toMatchObject({ id: 's1', stale: false });
    expect(prisma.financialTransaction.groupBy.mock.calls[0][0].where).toEqual({
      parishId: 'p1',
      date: { gte: new Date('2026-10-01T00:00:00.000Z'), lt: new Date('2026-11-01T00:00:00.000Z') },
    });
  });

  it('lançamento novo no mês depois da geração: stale true', async () => {
    const { service } = build([
      { communityId: 'c1', type: 'INCOME', date: day('2026-10-05'), _sum: { amount: 110 } },
      { communityId: 'c1', type: 'INCOME', date: day('2026-10-30'), _sum: { amount: 25 } },
      { communityId: null, type: 'EXPENSE', date: day('2026-10-20'), _sum: { amount: 50 } },
    ]);
    await expect(service.get(admin, 's1')).resolves.toMatchObject({ stale: true });
  });
});
