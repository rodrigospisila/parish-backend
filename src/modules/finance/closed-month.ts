import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';

const MONTH_NAMES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const monthLabel = (referenceMonth: string) => {
  const [y, m] = referenceMonth.split('-').map(Number);
  return `${MONTH_NAMES[(m ?? 1) - 1]}/${y}`;
};

/** Dia civil de Brasília ('AAAA-MM-DD'). */
export const civilDayBR = (value: Date = new Date()) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);

/** Lançamento manual mais antigo aceito: o mesmo alcance do balancete (5 anos). */
const MAX_YEARS_BACK = 5;

/**
 * Data de lançamento digitada à mão (já no dia civil às 12:00Z): nem no futuro
 * nem antes do alcance do balancete — 1900 ou 2099 eram aceitos e sumiam dos
 * relatórios.
 */
export function assertLedgerDate(date: Date, now: Date = new Date()): void {
  const day = date.toISOString().slice(0, 10);
  if (day > civilDayBR(now)) throw new BadRequestException('Data no futuro — use a data em que o dinheiro entrou ou saiu');
  const oldest = `${Number(civilDayBR(now).slice(0, 4)) - MAX_YEARS_BACK}${civilDayBR(now).slice(4)}`;
  if (day < oldest) throw new BadRequestException(`Data muito antiga (mais de ${MAX_YEARS_BACK} anos)`);
}

type Db = PrismaService | Prisma.TransactionClient;

/**
 * Mês ('AAAA-MM') da data quando ele já tem balancete APROVADO ou PUBLICADO da
 * paróquia inteira ou da comunidade do lançamento — senão null. O balancete é
 * uma fotografia: lançar nesse mês mudaria o Financeiro sem mudar o que o
 * conselho aprovou e os fiéis viram.
 */
export async function closedStatementMonth(
  db: Db,
  params: { parishId: string | null | undefined; communityId?: string | null; date: Date },
): Promise<string | null> {
  if (!params.parishId) return null;
  const referenceMonth = params.date.toISOString().slice(0, 7);
  const closed = await db.financialStatement.findFirst({
    where: {
      parishId: params.parishId,
      referenceMonth,
      status: { in: ['APPROVED', 'PUBLISHED'] },
      OR: [{ communityId: null }, ...(params.communityId ? [{ communityId: params.communityId }] : [])],
    },
    select: { id: true },
  });
  return closed ? referenceMonth : null;
}

/** Recusa (400) lançamento em mês com balancete aprovado/publicado, com o caminho para corrigir. */
export async function assertMonthOpen(
  db: Db,
  params: { parishId: string | null | undefined; communityId?: string | null; date: Date },
): Promise<void> {
  const month = await closedStatementMonth(db, params);
  if (month) {
    const otherMonth = month !== civilDayBR().slice(0, 7) ? ' Ou lance com a data de hoje.' : '';
    throw new BadRequestException(
      `O balancete de ${monthLabel(month)} já foi aprovado. Para lançar nesse mês, despublique o balancete (se estiver publicado) e gere-o de novo.${otherMonth}`,
    );
  }
}
