import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';

export const ENFORCEMENT_DAYS_DEFAULT = 30;
export const ENFORCEMENT_DAYS_MAX = 180;
/** Teto de linhas por dia/tipo/feature/comunidade devolvidas (os totais contam tudo). */
export const ENFORCEMENT_ROWS_MAX = 2000;

export interface EnforcementHitsReport {
  days: number;
  totals: { kind: string; feature: string; mode: string; count: number }[];
  rows: {
    day: string; // YYYY-MM-DD (America/Sao_Paulo)
    kind: string;
    feature: string;
    communityId: string | null;
    communityName: string | null;
    mode: string;
    count: number;
  }[];
  /** `rows` parou no teto (só os dias mais recentes): não some por comunidade a partir delas. */
  rowsTruncated: boolean;
  /**
   * Soma do PERÍODO INTEIRO por comunidade × tipo × feature × modo, agrupada no
   * banco (não corta dias). Maiores primeiro; `lastDay` = último dia com contagem.
   */
  byCommunity: {
    communityId: string | null;
    communityName: string | null;
    kind: string;
    feature: string;
    mode: string;
    count: number;
    lastDay: string | null;
  }[];
  /** `byCommunity` parou no teto (as combinações com menos contagens ficaram de fora). */
  byCommunityTruncated: boolean;
}

/**
 * Leitura das contagens do EnforcementHitsService (`enforcement_hits`) para o
 * painel da Plataforma: o que PLAN/TERMS/PASSWORD_CHANGE bloqueariam (log) ou
 * bloquearam (on) — base para decidir ligar o `on`. Sem dado pessoal: só
 * contagem por dia, tipo, feature e comunidade.
 */
@Injectable()
export class EnforcementReportService {
  constructor(private readonly prisma: PrismaService) {}

  static clampDays(days?: number): number {
    const d = Number.isFinite(days as number) ? Math.trunc(days as number) : ENFORCEMENT_DAYS_DEFAULT;
    return Math.min(Math.max(d, 1), ENFORCEMENT_DAYS_MAX);
  }

  /** Hoje no fuso de São Paulo (mesmo dia gravado pelo EnforcementHitsService). */
  protected today(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  }

  async report(daysParam?: number): Promise<EnforcementHitsReport> {
    const days = EnforcementReportService.clampDays(daysParam);
    const since = new Date(`${this.today()}T00:00:00.000Z`);
    since.setUTCDate(since.getUTCDate() - (days - 1));
    const where = { day: { gte: since } };

    // Um a mais que o teto: diz se cortou sem uma contagem extra
    const [grouped, perCommunityAll, hitsAll] = await Promise.all([
      this.prisma.enforcementHit.groupBy({
        by: ['kind', 'feature', 'mode'],
        where,
        _sum: { count: true },
      }),
      this.prisma.enforcementHit.groupBy({
        by: ['communityId', 'kind', 'feature', 'mode'],
        where,
        _sum: { count: true },
        _max: { day: true },
        orderBy: { _sum: { count: 'desc' } },
        take: ENFORCEMENT_ROWS_MAX + 1,
      }),
      this.prisma.enforcementHit.findMany({
        where,
        select: { day: true, kind: true, feature: true, communityId: true, mode: true, count: true },
        orderBy: [{ day: 'desc' }, { count: 'desc' }],
        take: ENFORCEMENT_ROWS_MAX + 1,
      }),
    ]);
    const hits = hitsAll.slice(0, ENFORCEMENT_ROWS_MAX);
    const perCommunity = perCommunityAll.slice(0, ENFORCEMENT_ROWS_MAX);

    const communityIds = [
      ...new Set([...hits, ...perCommunity].map((h) => h.communityId).filter((id) => !!id)),
    ];
    const communities = communityIds.length
      ? await this.prisma.community.findMany({ where: { id: { in: communityIds } }, select: { id: true, name: true } })
      : [];
    const names = new Map(communities.map((c) => [c.id, c.name]));
    const nameOf = (id: string) => (id ? names.get(id) ?? null : null);

    return {
      days,
      totals: grouped
        .map((g) => ({ kind: g.kind, feature: g.feature, mode: g.mode, count: g._sum.count ?? 0 }))
        .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind) || a.feature.localeCompare(b.feature)),
      rows: hits.map((h) => ({
        day: h.day.toISOString().slice(0, 10),
        kind: h.kind,
        feature: h.feature,
        communityId: h.communityId || null,
        communityName: nameOf(h.communityId),
        mode: h.mode,
        count: h.count,
      })),
      rowsTruncated: hitsAll.length > ENFORCEMENT_ROWS_MAX,
      byCommunity: perCommunity.map((g) => ({
        communityId: g.communityId || null,
        communityName: nameOf(g.communityId),
        kind: g.kind,
        feature: g.feature,
        mode: g.mode,
        count: g._sum?.count ?? 0,
        lastDay: g._max?.day ? g._max.day.toISOString().slice(0, 10) : null,
      })),
      byCommunityTruncated: perCommunityAll.length > ENFORCEMENT_ROWS_MAX,
    };
  }
}
