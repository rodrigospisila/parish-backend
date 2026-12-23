import {
  Injectable,
  Optional,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import {
  CreateMassScheduleDto,
  MassSchedulePastoralSettingDto,
} from './dto/create-mass-schedule.dto';
import { UpdateMassScheduleDto } from './dto/update-mass-schedule.dto';
import { GenerateScheduleFromMassDto } from './dto/generate-schedule.dto';
import {
  CancelOccurrencesDto,
  MAX_CANCELLATION_DATES,
  MAX_CANCELLATION_REASON,
} from './dto/cancel-occurrences.dto';
import {
  MassScheduleType,
  ScheduleStatus,
  UserRole,
  MassRecurrence,
  NotificationType,
} from '@prisma/client';
import {
  CurrentUser,
  HierarchyService,
  isNoAccessWhere,
  noAccessWhere,
} from '../../common/hierarchy.service';

/**
 * Janela máxima (dias) da expansão da agenda fixa quando a consulta NÃO está
 * presa a uma comunidade (escopo de paróquia/diocese/plataforma): evita
 * materializar milhões de ocorrências numa requisição. O calendário do painel
 * pede no máximo ~42 dias (mês) e as pendências, 30.
 */
export const MAX_BROAD_OCCURRENCE_WINDOW_DAYS = 62;
/** Janela máxima (dias) com a consulta presa a uma comunidade (~15 meses). */
export const MAX_OCCURRENCE_WINDOW_DAYS = 460;
/**
 * Teto de horários numa consulta ampla SEM comunidade escolhida (Agenda Fixa,
 * ocorrências, export .ics). Para o SYSTEM_ADMIN o escopo é o país (~54 mil
 * horários): listar ou expandir tudo numa requisição trava a API.
 */
export const MAX_BROAD_SCHEDULES = 5000;
export const BROAD_SCHEDULES_MESSAGE = 'Escolha uma comunidade para ver a agenda fixa';
import { AuditService } from '../../common/audit.service';
import { MASS_SCHEDULE_TYPE_LABELS } from './mass-schedule-types';
import {
  assertEndTime,
  isUsableEndTime,
  normalizeHhmm,
  occurrenceDays as occurrenceDaysOf,
  occurrenceWindow,
  scheduleHappeningNow,
  shiftedEndTime,
} from './mass-schedule-window';
import { PlanAccessService } from '../plans/plan-access.service';
import { PLAN_REQUIRED_MESSAGE } from '../plans/plan-feature.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { earliestBrazilToday, nowBrazilFloating, nowFloatingIn, timeZoneForState } from '../masses/map-search.utils';

/** Include padrão das pastorais vinculadas (com o nome global para o painel). */
const PASTORAL_INCLUDE = {
  include: {
    communityPastoral: {
      select: {
        id: true,
        communityId: true,
        community: { select: { id: true, name: true } },
        globalPastoral: { select: { id: true, name: true } },
      },
    },
  },
} as const;

/**
 * Retrato do horário fixo para a auditoria (criar/editar/apagar): dá para
 * saber quem mexeu e refazer a Missa apagada por engano.
 */
function massScheduleAuditSnapshot(schedule: {
  communityId: string;
  type: MassScheduleType;
  time: string;
  endTime: string | null;
  recurrence: MassRecurrence;
  dayOfWeek: number | null;
  dayOfMonth: number | null;
  weeksOfMonth: number[];
  isSpecial: boolean;
  specialDate: Date | null;
  notes: string | null;
}): Record<string, unknown> {
  return {
    communityId: schedule.communityId,
    type: schedule.type,
    time: schedule.time,
    endTime: schedule.endTime,
    recurrence: schedule.recurrence,
    dayOfWeek: schedule.dayOfWeek,
    dayOfMonth: schedule.dayOfMonth,
    weeksOfMonth: schedule.weeksOfMonth,
    isSpecial: schedule.isSpecial,
    specialDate: schedule.specialDate ? schedule.specialDate.toISOString() : null,
    notes: schedule.notes,
  };
}

/** Rótulos e durações padrão por tipo de horário fixo (agenda da comunidade). */
const SCHEDULE_LABELS = MASS_SCHEDULE_TYPE_LABELS;

export interface FixedOccurrence {
  id: string;
  massScheduleId: string;
  title: string;
  type: MassScheduleType;
  notes: string | null;
  start: string;
  end: string;
  community: { id: string; name: string } | null;
  isFixed: true;
  /** Data suspensa pela comunidade ("não haverá"): continua na lista, com aviso. */
  cancelled: boolean;
  cancelReason: string | null;
  /**
   * Acontecendo agora: início ≤ agora < fim no relógio da comunidade (fuso pela
   * UF) e a data não está suspensa.
   */
  happeningNow: boolean;
}

/** Data suspensa de um horário fixo (formato das rotas /cancellations). */
export interface MassScheduleCancellationView {
  id: string;
  date: string; // YYYY-MM-DD
  reason: string | null;
  createdAt: Date;
  createdBy: { id: string; name: string } | null;
}

/** Suspensões futuras resumidas, anexadas à lista de horários (app e página pública). */
export interface UpcomingCancellation {
  date: string; // YYYY-MM-DD
  reason: string | null;
}

/** Quantos dias à frente as listas mostram as suspensões (upcomingCancellations). */
export const UPCOMING_CANCELLATIONS_DAYS = 60;
/** Até quando dá para suspender uma data (evita pedidos para daqui a anos). */
const MAX_CANCELLATION_AHEAD_DAYS = 366;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Hora de 00:00 a 23:59 na expansão (aceita "7:30" de carga antiga; o DTO exige HH:MM). */
const VALID_TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Dia de calendário (YYYY-MM-DD) de uma data gravada à meia-noite UTC (@db.Date). */
export function ymd(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Campos que identificam um horário fixo (a duplicidade compara estes). */
interface MassScheduleIdentity {
  communityId: string;
  type?: MassScheduleType | null;
  time?: string | null;
  recurrence?: MassRecurrence | null;
  dayOfWeek?: number | null;
  dayOfMonth?: number | null;
  weeksOfMonth?: number[] | null;
  isSpecial?: boolean | null;
  specialDate?: string | Date | null;
}

/** "7:30" e "07:30" são a mesma hora (carga antiga sem o zero à esquerda). */
function normalizedTime(time?: string | null): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time ?? '').trim());
  return match ? `${match[1].padStart(2, '0')}:${match[2]}` : String(time ?? '').trim();
}

/** Data especial como 'YYYY-MM-DD' (ISO do painel ou @db.Date). */
function identityDay(value?: string | Date | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : ymd(date);
}

/**
 * Identidade canônica do horário, valor × valor (R3#56): só os campos que a
 * recorrência usa (semanal → dia da semana; "1º e 3º sábado" → dia + semanas;
 * "todo dia 13" → dia do mês), hora sem zero à esquerda e data especial só
 * quando o horário é especial. O painel manda o formulário inteiro no PATCH:
 * "mandou o campo" não é "mudou o campo".
 */
function massScheduleIdentity(v: MassScheduleIdentity): string {
  const recurrence = v.recurrence ?? MassRecurrence.WEEKLY;
  const weeks = [...new Set(v.weeksOfMonth ?? [])].sort((a, b) => a - b).join(',');
  return JSON.stringify([
    v.communityId,
    v.type ?? null,
    normalizedTime(v.time),
    recurrence,
    recurrence === MassRecurrence.MONTHLY_DAY ? null : v.dayOfWeek ?? null,
    recurrence === MassRecurrence.MONTHLY_DAY ? v.dayOfMonth ?? null : null,
    recurrence === MassRecurrence.MONTHLY_NTH ? weeks : '',
    !!v.isSpecial,
    v.isSpecial ? identityDay(v.specialDate) : null,
  ]);
}

/** 'YYYY-MM-DD' → Date à meia-noite UTC (como o Prisma grava/lê @db.Date). */
function dayUtc(ymdStr: string): Date {
  return new Date(`${ymdStr}T00:00:00.000Z`);
}

/** Soma dias a um 'YYYY-MM-DD'. */
export function addDaysYmd(ymdStr: string, days: number): string {
  return ymd(new Date(dayUtc(ymdStr).getTime() + days * DAY_MS));
}

/** Data de calendário válida (rejeita 2026-02-30)? */
function isRealDate(ymdStr: string): boolean {
  if (!DATE_RE.test(ymdStr)) return false;
  const d = dayUtc(ymdStr);
  return !Number.isNaN(d.getTime()) && ymd(d) === ymdStr;
}

/**
 * As listagens públicas da agenda fixa (sem login) são sempre de UMA comunidade:
 * sem o parâmetro, 400 em vez de varrer o país inteiro.
 */
function requireCommunityId(communityId?: string): string {
  const id = typeof communityId === 'string' ? communityId.trim() : '';
  if (!id) {
    throw new BadRequestException('Informe a comunidade (communityId)');
  }
  return id;
}

/** 25/09/2026 */
function brDate(ymdStr: string): string {
  const [y, m, d] = ymdStr.split('-');
  return `${d}/${m}/${y}`;
}

/**
 * Suspensões de hoje até +60 dias, para anexar num `include`/`select` do Prisma.
 * `lookbackDays` recua o início (1 = desde ontem: cobre a ocorrência de ontem
 * que passa da meia-noite, para o "acontecendo agora").
 */
export function upcomingCancellationsSelect(today: string, lookbackDays = 0) {
  return {
    where: {
      date: {
        gte: dayUtc(addDaysYmd(today, -lookbackDays)),
        lte: dayUtc(addDaysYmd(today, UPCOMING_CANCELLATIONS_DAYS)),
      },
    },
    select: { date: true, reason: true },
    orderBy: { date: 'asc' as const },
  };
}

export function toUpcomingCancellations(
  rows: { date: Date; reason: string | null }[] | undefined,
): UpcomingCancellation[] {
  return (rows ?? []).map((c) => ({ date: ymd(c.date), reason: c.reason ?? null }));
}

@Injectable()
export class MassSchedulesService {
  private readonly logger = new Logger(MassSchedulesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    private readonly notificationsService: NotificationsService,
    // PlansModule é global; opcional para os testes que montam o serviço à mão
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  /**
   * Vincular pastorais ao horário é recurso pago (feature `schedules`; a rota
   * própria POST :id/pastorals é barrada pelo plano). Criar/editar o horário é
   * grátis e aceita `pastoralSettings` no mesmo corpo — então, com o plano
   * ligado (`on`) e a comunidade sem acesso, o campo é IGNORADO, sem erro (o
   * painel grátis pode mandá-lo vazio). Em off/log, plataforma ou sem o
   * serviço de plano, nada muda.
   */
  private async pastoralSettingsAllowed(communityId: string, currentUser?: CurrentUser): Promise<boolean> {
    if (!this.planAccess || this.planAccess.enforcement() !== 'on') return true;
    if (currentUser?.role === UserRole.SYSTEM_ADMIN) return true;
    return this.planAccess.communityHasAccess(communityId);
  }

  /**
   * Escala é recurso pago da comunidade DO HORÁRIO. A rota POST :id/schedule
   * não traz comunidade e o guard decide pelo usuário (pároco passa se alguma
   * comunidade da paróquia paga): aqui vale a comunidade do horário. Só no
   * modo `on`; plataforma e serviço ausente passam.
   */
  private async assertSchedulesPlan(communityId: string, currentUser?: CurrentUser) {
    if (await this.pastoralSettingsAllowed(communityId, currentUser)) return;
    throw new ForbiddenException({
      code: 'PLAN_REQUIRED',
      feature: 'schedules',
      communityId,
      message: PLAN_REQUIRED_MESSAGE,
    });
  }

  /** Hoje no relógio de São Paulo, YYYY-MM-DD (método para os testes congelarem). */
  protected todaySaoPaulo(): string {
    return nowBrazilFloating().slice(0, 10);
  }

  /** Hoje no fuso da UF (AC -5; AM/RO/RR/MT/MS -4; o resto, Brasília). */
  protected todayIn(state?: string | null): string {
    return this.nowIn(state).slice(0, 10);
  }

  /** "Agora" (YYYY-MM-DDTHH:MM:SS) no relógio de parede da UF — base do "acontecendo agora". */
  protected nowIn(state?: string | null): string {
    return nowFloatingIn(timeZoneForState(state));
  }

  /**
   * Suspensões para anexar às listas: parte de ONTEM do "hoje" mais atrasado do
   * país (Acre) — cobre o "hoje" de qualquer fuso e a ocorrência de ontem que
   * passa da meia-noite; cada lista corta depois no "hoje" da comunidade.
   */
  private cancellationsForLists() {
    return upcomingCancellationsSelect(this.earliestToday(), 1);
  }

  /**
   * Relógio de UMA requisição: o "agora" e o "hoje" de cada UF são calculados
   * uma vez e reaproveitados por todas as linhas da lista (antes eram
   * recalculados por horário — mais de 100 mil chamadas ao formatador na
   * Agenda Fixa do SYSTEM_ADMIN, com 53 mil horários).
   */
  private requestClock(): (state?: string | null) => { now: string; today: string } {
    const byState = new Map<string, { now: string; today: string }>();
    return (state) => {
      const key = String(state ?? '').trim().toUpperCase();
      let clock = byState.get(key);
      if (!clock) {
        clock = { now: this.nowIn(state), today: this.todayIn(state) };
        byState.set(key, clock);
      }
      return clock;
    };
  }

  /**
   * Suspensões de hoje em diante (lista) + "acontecendo agora" de um horário
   * listado sem data. `clock` é o relógio da requisição (requestClock).
   */
  private listStatus(
    schedule: Parameters<typeof scheduleHappeningNow>[0],
    cancellations: { date: Date; reason: string | null }[] | undefined,
    state: string | null | undefined,
    clock: (state?: string | null) => { now: string; today: string },
  ) {
    const { now, today } = clock(state);
    const all = toUpcomingCancellations(cancellations);
    return {
      upcomingCancellations: all.filter((c) => c.date >= today),
      happeningNow: scheduleHappeningNow(schedule, now, all.map((c) => c.date)),
    };
  }

  /** O "hoje" mais atrasado do país (Acre): início das consultas de datas suspensas. */
  protected earliestToday(): string {
    return earliestBrazilToday();
  }

  private async assertCommunityInScope(communityId: string, currentUser?: CurrentUser) {
    if (!currentUser || currentUser.role === UserRole.SYSTEM_ADMIN) return;
    const inScope = await this.hierarchyService.isCommunityInScope(currentUser, communityId);
    if (!inScope) {
      throw new ForbiddenException('Comunidade fora do seu escopo');
    }
  }

  /**
   * Filtro de escopo hierárquico para horários fixos (por comunidade).
   * Não usa applyEventFilter porque este último ramifica em eventPastorals,
   * que não existe em MassSchedule.
   */
  private massScopeWhere(user: CurrentUser): any {
    // Negar por padrão: escopo não resolvido (sem diocese/paróquia/comunidade)
    // nunca vira `{}` — antes, conta sem comunidade expandia a agenda do país.
    switch (user.role) {
      case UserRole.SYSTEM_ADMIN:
        return {};
      case UserRole.DIOCESAN_ADMIN:
        return user.dioceseId
          ? { community: { parish: { dioceseId: user.dioceseId } } }
          : noAccessWhere();
      case UserRole.PARISH_ADMIN:
        return user.parishId ? { community: { parishId: user.parishId } } : noAccessWhere();
      default:
        return user.communityId ? { communityId: user.communityId } : noAccessWhere();
    }
  }

  /**
   * Janela máxima da expansão para esta consulta: ampla (~15 meses) quando
   * presa a uma comunidade (parâmetro, lista do mapa ou escopo do próprio
   * usuário); curta quando abrange paróquia/diocese/plataforma.
   */
  maxOccurrenceWindowDays(
    currentUser?: CurrentUser,
    communityId?: string,
    opts?: { communityIds?: string[] },
  ): number {
    if (communityId || opts?.communityIds) return MAX_OCCURRENCE_WINDOW_DAYS;
    // Sem usuário só há chamada interna (o mapa público sempre passa communityIds)
    if (!currentUser) return MAX_OCCURRENCE_WINDOW_DAYS;
    const scope = this.massScopeWhere(currentUser);
    if (isNoAccessWhere(scope) || typeof scope.communityId === 'string') {
      return MAX_OCCURRENCE_WINDOW_DAYS;
    }
    return MAX_BROAD_OCCURRENCE_WINDOW_DAYS;
  }

  /**
   * Consulta ampla (paróquia/diocese/plataforma) sem comunidade escolhida
   * passa do teto de horários (MAX_BROAD_SCHEDULES)? Presa a uma comunidade
   * ou a uma lista delas, nunca.
   */
  async exceedsBroadScheduleLimit(
    currentUser?: CurrentUser,
    communityId?: string,
    opts?: { communityIds?: string[]; types?: MassScheduleType[] },
  ): Promise<boolean> {
    if (
      !currentUser ||
      this.maxOccurrenceWindowDays(currentUser, communityId, opts) !== MAX_BROAD_OCCURRENCE_WINDOW_DAYS
    ) {
      return false;
    }
    const where: any = this.massScopeWhere(currentUser);
    if (opts?.types?.length) where.type = { in: opts.types };
    return (await this.prisma.massSchedule.count({ where })) > MAX_BROAD_SCHEDULES;
  }

  /**
   * Valida que as pastorais pertencem à comunidade e monta o array de criação
   * de MassSchedulePastoral (uma linha por pastoral, sem duplicar).
   */
  private async buildPastoralCreate(
    communityId: string,
    settings?: MassSchedulePastoralSettingDto[],
  ) {
    if (!settings || settings.length === 0) return [];
    const byId = new Map<string, MassSchedulePastoralSettingDto>();
    for (const s of settings) byId.set(s.communityPastoralId, s);
    const ids = [...byId.keys()];

    // Multi-comunidade: pastorais/ministérios de OUTRA comunidade da MESMA
    // paróquia podem servir neste horário (ex.: música da matriz nas capelas)
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
      select: { parishId: true },
    });
    const valid = await this.prisma.communityPastoral.findMany({
      where: {
        id: { in: ids },
        deletedAt: null,
        community: { parishId: community?.parishId ?? '__none__' },
      },
      select: { id: true },
    });
    const validIds = new Set(valid.map((v) => v.id));
    const missing = ids.filter((id) => !validIds.has(id));
    if (missing.length) {
      throw new BadRequestException(
        'Uma ou mais pastorais não pertencem à paróquia desta comunidade',
      );
    }

    return [...byId.values()].map((s) => ({
      communityPastoralId: s.communityPastoralId,
      role: s.role ?? null,
      isLeader: s.isLeader ?? false,
      requiredPeople: Number(s.requiredPeople ?? 0),
    }));
  }

  /**
   * Coerência entre a recorrência e os campos que ela usa, com mensagem em
   * português — sem isto o erro só apareceria como violação de CHECK do banco.
   * Também limpa o que não pertence ao tipo escolhido, para não sobrar lixo de
   * uma edição que trocou WEEKLY por MONTHLY_DAY.
   */
  private normalizeRecurrence<T extends {
    recurrence?: MassRecurrence;
    dayOfWeek?: number | null;
    weeksOfMonth?: number[];
    dayOfMonth?: number | null;
  }>(
    dados: T,
    atual?: { recurrence: MassRecurrence; dayOfWeek: number | null; dayOfMonth: number | null; weeksOfMonth?: number[] | null },
  ): T {
    const recorrencia = dados.recurrence ?? atual?.recurrence ?? MassRecurrence.WEEKLY;
    const diaDaSemana = dados.dayOfWeek !== undefined ? dados.dayOfWeek : atual?.dayOfWeek ?? null;
    const diaDoMes = dados.dayOfMonth !== undefined ? dados.dayOfMonth : atual?.dayOfMonth ?? null;

    if (recorrencia === MassRecurrence.MONTHLY_DAY) {
      if (diaDoMes == null) {
        throw new BadRequestException('Informe o dia do mês (1 a 31) para um horário de data fixa.');
      }
      return { ...dados, recurrence: recorrencia, dayOfWeek: null, dayOfMonth: diaDoMes, weeksOfMonth: [] };
    }

    if (diaDaSemana == null) {
      throw new BadRequestException('Informe o dia da semana.');
    }

    if (recorrencia === MassRecurrence.MONTHLY_NTH) {
      // Edição que só troca o dia da semana mantém as semanas já gravadas
      const semanas = [...new Set(dados.weeksOfMonth ?? atual?.weeksOfMonth ?? [])].filter(
        (n) => n === -1 || (n >= 1 && n <= 5),
      );
      if (semanas.length === 0) {
        throw new BadRequestException(
          'Escolha quais ocorrências do mês (1ª a 5ª, ou a última) para um horário mensal.',
        );
      }
      return { ...dados, recurrence: recorrencia, dayOfWeek: diaDaSemana, dayOfMonth: null, weeksOfMonth: semanas };
    }

    return { ...dados, recurrence: MassRecurrence.WEEKLY, dayOfWeek: diaDaSemana, dayOfMonth: null, weeksOfMonth: [] };
  }

  /**
   * Horário idêntico na mesma comunidade (mesmo tipo, hora, recorrência,
   * dia da semana/do mês, semanas do mês e data especial) → 409. Evita a
   * Missa repetida no mapa e no app (cargas e cliques duplos). Compara a hora
   * sem o zero à esquerda (carga antiga "7:30") e as semanas como conjunto.
   */
  private async assertNotDuplicate(
    alvo: MassScheduleIdentity,
    excludeId?: string,
  ) {
    if (!alvo.type || !alvo.time) return;
    const [h, m] = alvo.time.split(':');
    const hora = `${String(parseInt(h, 10)).padStart(2, '0')}:${m}`;
    const horas = [...new Set([hora, hora.replace(/^0(\d)/, '$1')])];
    const candidatos = await this.prisma.massSchedule.findMany({
      where: {
        communityId: alvo.communityId,
        type: alvo.type,
        time: { in: horas },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: {
        id: true,
        recurrence: true,
        dayOfWeek: true,
        dayOfMonth: true,
        weeksOfMonth: true,
        isSpecial: true,
        specialDate: true,
      },
    });
    const dia = (d?: string | Date | null) => {
      if (!d) return null;
      const data = new Date(d);
      return Number.isNaN(data.getTime()) ? String(d) : ymd(data);
    };
    const semanas = (w?: number[] | null) => [...new Set(w ?? [])].sort((a, b) => a - b).join(',');
    const especial = !!alvo.isSpecial;
    const repetido = candidatos.find(
      (c) =>
        (c.recurrence ?? MassRecurrence.WEEKLY) === (alvo.recurrence ?? MassRecurrence.WEEKLY) &&
        (c.dayOfWeek ?? null) === (alvo.dayOfWeek ?? null) &&
        (c.dayOfMonth ?? null) === (alvo.dayOfMonth ?? null) &&
        semanas(c.weeksOfMonth) === semanas(alvo.weeksOfMonth) &&
        !!c.isSpecial === especial &&
        dia(c.specialDate) === dia(alvo.specialDate),
    );
    if (repetido) {
      throw new ConflictException(
        'Já existe um horário igual nesta comunidade (mesmo tipo, dia e hora). Edite o horário existente em vez de criar outro.',
      );
    }
  }

  async create(createMassScheduleDto: CreateMassScheduleDto, currentUser?: CurrentUser) {
    const { communityId, pastoralSettings: pastoralSettingsEnviado, ...bruto } = createMassScheduleDto;
    const rest = this.normalizeRecurrence(bruto);

    // Verificar se a comunidade existe
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
    });

    if (!community) {
      throw new NotFoundException('Comunidade não encontrada');
    }

    await this.assertCommunityInScope(communityId, currentUser);
    // Fim opcional: HH:MM e depois do início (400 em português); null/vazio = sem fim
    const endTime = assertEndTime(rest.time, rest.endTime);
    await this.assertNotDuplicate({ ...rest, communityId });

    // Comunidade no plano grátis (modo `on`): o vínculo de pastorais é ignorado
    const pastoralSettings =
      pastoralSettingsEnviado?.length && !(await this.pastoralSettingsAllowed(communityId, currentUser))
        ? undefined
        : pastoralSettingsEnviado;
    const pastoralsCreate = await this.buildPastoralCreate(communityId, pastoralSettings);

    const created = await this.prisma.massSchedule.create({
      data: {
        ...rest,
        endTime,
        communityId,
        pastorals: { create: pastoralsCreate },
      },
      include: {
        community: { select: { id: true, name: true } },
        pastorals: PASTORAL_INCLUDE,
      },
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'CREATE',
      entity: 'MassSchedule',
      entityId: created.id,
      after: massScheduleAuditSnapshot(created),
      metadata: { communityId },
    });

    return created;
  }

  private auditActor(currentUser?: CurrentUser) {
    return currentUser ? { id: currentUser.id, email: currentUser.email, role: currentUser.role } : null;
  }

  /**
   * Horário especial (data única) que já passou não volta nas listas do fiel
   * (horários da igreja, especiais, favoritos): o app o mostrava para sempre.
   * O "hoje" é o mais cedo do país (Acre). O painel lista todos por /managed.
   */
  private notPastSpecialWhere() {
    return {
      OR: [
        { isSpecial: false },
        { specialDate: null },
        { specialDate: { gte: new Date(`${this.earliestToday()}T00:00:00.000Z`) } },
      ],
    };
  }

  /**
   * Agenda fixa pública de UMA comunidade (GET /mass-schedules?communityId, sem
   * login). Sem communityId: 400 — antes devolvia os ~60 mil horários do país
   * numa consulta só (e caía em 500).
   */
  async findAll(communityId?: string, type?: MassScheduleType) {
    const where: any = {
      communityId: requireCommunityId(communityId),
      ...this.notPastSpecialWhere(),
    };

    if (type) {
      where.type = type;
    }

    const schedules = await this.prisma.massSchedule.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
            state: true,
          },
        },
        // Datas suspensas de hoje até +60 dias (o app mostra "não haverá"). Parte
        // do "hoje" do Acre e corta abaixo no "hoje" do fuso da comunidade.
        cancellations: this.cancellationsForLists(),
      },
      orderBy: [
        { dayOfWeek: 'asc' },
        { time: 'asc' },
      ],
    });

    const clock = this.requestClock();
    return schedules.map(({ cancellations, community, ...schedule }) => ({
      ...schedule,
      community: community ? { id: community.id, name: community.name } : community,
      ...this.listStatus(schedule, cancellations, community?.state, clock),
    }));
  }

  /** Listagem escopada para o painel (Agenda Fixa). */
  async findAllManaged(currentUser: CurrentUser, communityId?: string, type?: MassScheduleType) {
    if (await this.exceedsBroadScheduleLimit(currentUser, communityId, type ? { types: [type] } : undefined)) {
      throw new BadRequestException(BROAD_SCHEDULES_MESSAGE);
    }
    const where: any = this.massScopeWhere(currentUser);
    if (communityId) where.communityId = communityId;
    if (type) where.type = type;

    const schedules = await this.prisma.massSchedule.findMany({
      where,
      include: {
        community: {
          select: { id: true, name: true, state: true, parish: { select: { id: true, name: true } } },
        },
        pastorals: PASTORAL_INCLUDE,
        // Selo "N datas suspensas" no painel (de hoje em diante, no relógio da comunidade)
        cancellations: this.cancellationsForLists(),
      },
      orderBy: [{ dayOfWeek: 'asc' }, { time: 'asc' }],
    });

    const clock = this.requestClock();
    return schedules.map(({ cancellations, community, ...schedule }) => {
      // A UF só serve para o fuso: não entra na resposta
      const { state, ...communityView } = (community ?? {}) as { state?: string | null };
      return {
        ...schedule,
        community: community ? communityView : community,
        ...this.listStatus(schedule, cancellations, state, clock),
      };
    });
  }

  /**
   * Expande os horários fixos (agenda da comunidade) em ocorrências dentro de
   * um período — para o calendário de Eventos mostrá-los materializados, sem
   * inflar o banco. Horários semanais geram uma ocorrência por semana; horários
   * "especiais" (com specialDate) geram uma única ocorrência naquela data.
   */
  async expandOccurrences(
    fromStr: string,
    toStr: string,
    currentUser?: CurrentUser,
    communityId?: string,
    opts?: { communityIds?: string[]; types?: MassScheduleType[] },
  ): Promise<FixedOccurrence[]> {
    const from = new Date(fromStr);
    const to = new Date(toStr);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) {
      throw new BadRequestException('Período inválido');
    }
    // Limita a janela para evitar expansões absurdas: ~15 meses presa a uma
    // comunidade; ~2 meses quando abrange paróquia/diocese/plataforma
    const maxDays = this.maxOccurrenceWindowDays(currentUser, communityId, opts);
    if (to.getTime() - from.getTime() > maxDays * 24 * 60 * 60 * 1000) {
      throw new BadRequestException(
        maxDays === MAX_OCCURRENCE_WINDOW_DAYS
          ? 'Período muito longo'
          : `Período muito longo — sem escolher uma comunidade, consulte até ${maxDays} dias`,
      );
    }
    if (await this.exceedsBroadScheduleLimit(currentUser, communityId, opts)) {
      throw new BadRequestException(BROAD_SCHEDULES_MESSAGE);
    }

    let where: any = currentUser ? this.massScopeWhere(currentUser) : {};
    // Sem escopo resolvido (ex.: conta sem comunidade) não há agenda a expandir
    if (isNoAccessWhere(where) && !communityId) return [];
    // Comunidade explícita: a agenda fixa é pública por comunidade (GET
    // /mass-schedules?communityId é aberto), então o parâmetro troca o escopo
    // por aquela comunidade — vale também para o pároco que segue, como fiel,
    // uma igreja de outra paróquia (antes o escopo dele zerava a lista).
    if (communityId) where = { communityId };
    // Busca por proximidade (sem escopo): restringe a um conjunto de comunidades e tipos
    if (opts?.communityIds) where.communityId = { in: opts.communityIds };
    if (opts?.types?.length) where.type = { in: opts.types };

    const schedules = await this.prisma.massSchedule.findMany({
      where,
      include: { community: { select: { id: true, name: true, state: true } } },
    });

    // Trabalha em dias de calendário UTC para evitar deslocamento de fuso; a
    // hora configurada (HH:MM) é emitida como "wall clock" (horário flutuante),
    // então a missa sempre aparece no horário certo em qualquer fuso.
    const startDay = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
    const endDay = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()));

    const occurrences: FixedOccurrence[] = [];
    // "Agora" no relógio de cada comunidade (fuso pela UF), uma vez por UF
    const clock = this.requestClock();
    const nowFor = (state?: string | null) => clock(state).now;
    for (const schedule of schedules) {
      // Hora fora de 00:00–23:59 (carga antiga): "25:70" cairia no dia seguinte, longe
      // da data da suspensão — fica fora da agenda até ser corrigida
      if (!VALID_TIME_RE.test(schedule.time || '')) continue;
      const now = nowFor((schedule.community as { state?: string | null } | null)?.state);
      for (const day of this.occurrenceDays(schedule, startDay, endDay)) {
        occurrences.push(this.toOccurrence(schedule, day, now));
      }
    }

    // Datas suspensas ("não haverá") da janela: UMA consulta para todos os
    // horários encontrados. A ocorrência continua na lista, marcada — o fiel
    // precisa ver o aviso, não um buraco na agenda.
    if (occurrences.length > 0) {
      const cancellations = await this.prisma.massScheduleCancellation.findMany({
        where: {
          massScheduleId: { in: [...new Set(occurrences.map((o) => o.massScheduleId))] },
          date: { gte: startDay, lte: endDay },
        },
        select: { massScheduleId: true, date: true, reason: true },
      });
      if (cancellations.length > 0) {
        const byKey = new Map(
          cancellations.map((c) => [`${c.massScheduleId}:${ymd(c.date)}`, c.reason ?? null]),
        );
        for (const occ of occurrences) {
          const key = `${occ.massScheduleId}:${occ.start.slice(0, 10)}`;
          if (byKey.has(key)) {
            occ.cancelled = true;
            occ.cancelReason = byKey.get(key) ?? null;
            // "Não haverá": nunca está acontecendo
            occ.happeningNow = false;
          }
        }
      }
    }

    occurrences.sort((a, b) => a.start.localeCompare(b.start));
    return occurrences;
  }

  /**
   * Dias (meia-noite UTC = dia de calendário) em que o horário acontece dentro
   * de [startDay, endDay]. Única fonte da regra de recorrência: usada na
   * expansão da agenda e na validação das datas suspensas.
   */
  private occurrenceDays(
    schedule: Parameters<typeof occurrenceDaysOf>[0],
    startDay: Date,
    endDay: Date,
  ): Date[] {
    return occurrenceDaysOf(schedule, startDay, endDay);
  }

  /**
   * Ocorrências da agenda fixa SEM escala criada no período (pendências).
   * Considera apenas horários com pastorais vinculadas (sem pastoral não há
   * escala a gerar). `pastoralId` filtra pendências que envolvam a pastoral.
   */
  async pendingOccurrences(
    fromStr: string,
    toStr: string,
    currentUser: CurrentUser,
    communityId?: string,
    pastoralId?: string,
  ) {
    // Pendência é dado de gestão: a comunidade escolhida precisa estar no
    // escopo (a expansão trata communityId como agenda pública)
    if (
      communityId &&
      currentUser.role !== UserRole.SYSTEM_ADMIN &&
      !(await this.hierarchyService.isCommunityInScope(currentUser, communityId))
    ) {
      return [];
    }
    let occurrences = await this.expandOccurrences(fromStr, toStr, currentUser, communityId);
    // Escala é paga por comunidade: capela sem plano fica fora das pendências
    // (e do gerar em lote, que parte daqui). Só filtra no modo `on`.
    if (this.planAccess) {
      occurrences = await this.planAccess.filterByPlan(currentUser, occurrences, (o) => o.community?.id);
    }
    if (occurrences.length === 0) return [];

    const massIds = [...new Set(occurrences.map((o) => o.massScheduleId))];
    const [masses, existing] = await Promise.all([
      this.prisma.massSchedule.findMany({
        where: { id: { in: massIds } },
        select: { id: true, pastorals: PASTORAL_INCLUDE },
      }),
      this.prisma.schedule.findMany({
        where: {
          massScheduleId: { in: massIds },
          deletedAt: null,
          date: {
            gte: new Date(new Date(fromStr).getTime() - 24 * 60 * 60 * 1000),
            lte: new Date(new Date(toStr).getTime() + 24 * 60 * 60 * 1000),
          },
        },
        select: { massScheduleId: true, date: true },
      }),
    ]);

    const pastoralsByMass = new Map(
      masses.map((mass) => [
        mass.id,
        mass.pastorals.map((p) => ({
          id: p.communityPastoralId,
          name: p.communityPastoral?.globalPastoral?.name ?? 'Pastoral',
          requiredPeople: p.requiredPeople,
        })),
      ]),
    );
    const covered = new Set(
      existing.map((s) => `${s.massScheduleId}:${s.date.toISOString().slice(0, 10)}`),
    );
    const coordinated = new Set(currentUser.coordinatedPastoralIds ?? []);

    return occurrences
      .map((occurrence) => ({
        ...occurrence,
        date: occurrence.start.slice(0, 10),
        time: occurrence.start.slice(11, 16),
        pastorals: pastoralsByMass.get(occurrence.massScheduleId) ?? [],
      }))
      .filter((occurrence) => occurrence.pastorals.length > 0)
      // Coordenador de pastoral: só os horários em que a pastoral dele serve
      // (generateSchedule recusaria os demais)
      .filter(
        (occurrence) =>
          currentUser.role !== UserRole.PASTORAL_COORDINATOR ||
          occurrence.pastorals.some((p) => coordinated.has(p.id)),
      )
      // Data suspensa: não há missa, então não há escala a sugerir
      .filter((occurrence) => !occurrence.cancelled)
      .filter((occurrence) => !covered.has(`${occurrence.massScheduleId}:${occurrence.date}`))
      .filter(
        (occurrence) =>
          !pastoralId || occurrence.pastorals.some((p) => p.id === pastoralId),
      );
  }

  /**
   * Gera as escalas de TODAS as ocorrências pendentes do período de uma vez.
   * Reusa generateSchedule (escopo, dedupe e cópia das pastorais por item);
   * conflitos de corrida são ignorados, outros erros contam como falha.
   */
  async generatePendingSchedules(
    dto: { from: string; to: string; communityId?: string; pastoralIds?: string[] },
    currentUser: CurrentUser,
  ) {
    // O que já passou não vira escala (generateSchedule recusaria e contaria
    // como falha). Corte grosso pelo "hoje" mais atrasado do país (Acre) e o
    // fino pelo "hoje" da UF de cada comunidade — o mesmo do generateSchedule:
    // entre 00:00 e 02:00 de Brasília o "ontem" do Acre passava e virava falha
    // (R3#53)
    const earliest = this.earliestToday();
    let pending = (await this.pendingOccurrences(dto.from, dto.to, currentUser, dto.communityId)).filter(
      (occurrence) => occurrence.date >= earliest,
    );
    const communityIds = [...new Set(pending.map((o) => o.community?.id).filter((id): id is string => !!id))];
    if (communityIds.length) {
      const communities = await this.prisma.community.findMany({
        where: { id: { in: communityIds } },
        select: { id: true, state: true },
      });
      const clock = this.requestClock();
      const todayByCommunity = new Map(communities.map((c) => [c.id, clock(c.state).today]));
      pending = pending.filter((occurrence) => {
        const id = occurrence.community?.id;
        const today = (id && todayByCommunity.get(id)) || clock(null).today;
        return occurrence.date >= today;
      });
    }
    if (dto.pastoralIds?.length) {
      // Coordenador de pastoral: o filtro só vale para as pastorais que ele coordena
      const own =
        currentUser.role === UserRole.PASTORAL_COORDINATOR
          ? new Set(currentUser.coordinatedPastoralIds ?? [])
          : null;
      const wanted = new Set(dto.pastoralIds.filter((id) => !own || own.has(id)));
      pending = pending.filter((occurrence) =>
        occurrence.pastorals.some((pastoral) => wanted.has(pastoral.id)),
      );
    }

    const created: { id: string; massScheduleId: string; date: string; time: string; title: string }[] = [];
    let failed = 0;
    for (const occurrence of pending) {
      try {
        const schedule = await this.generateSchedule(
          occurrence.massScheduleId,
          { date: occurrence.date },
          currentUser,
        );
        created.push({
          id: schedule.id,
          massScheduleId: occurrence.massScheduleId,
          date: occurrence.date,
          time: occurrence.time,
          title: schedule.title,
        });
      } catch (error) {
        if (error instanceof ConflictException) continue; // outra pessoa acabou de criar
        failed++;
      }
    }

    return { created: created.length, failed, schedules: created };
  }

  private toOccurrence(
    schedule: {
      id: string;
      type: MassScheduleType;
      time: string;
      endTime?: string | null;
      notes: string | null;
      community: { id: string; name: string } | null;
    },
    dayUTC: Date,
    /** "Agora" no relógio de parede da comunidade (para o `happeningNow`). */
    nowLocal?: string,
  ): FixedOccurrence {
    // Horário flutuante (sem Z): representa o relógio de parede da comunidade.
    // Início, fim (endTime ou duração padrão do tipo) e "acontecendo agora"
    // saem da função única (occurrenceWindow).
    const window = occurrenceWindow({
      date: ymd(dayUTC),
      time: schedule.time,
      endTime: schedule.endTime,
      type: schedule.type,
      nowLocal,
    });

    const baseTitle = SCHEDULE_LABELS[schedule.type] ?? schedule.type;
    return {
      id: `mass-${schedule.id}-${window.start.slice(0, 10)}`,
      massScheduleId: schedule.id,
      title: schedule.notes ? `${baseTitle} — ${schedule.notes}` : baseTitle,
      type: schedule.type,
      notes: schedule.notes ?? null,
      start: window.start,
      end: window.end,
      // Só id e nome (a UF do include serve apenas para o fuso)
      community: schedule.community ? { id: schedule.community.id, name: schedule.community.name } : schedule.community,
      isFixed: true,
      cancelled: false,
      cancelReason: null,
      happeningNow: window.happeningNow,
    };
  }

  async findByDayOfWeek(dayOfWeek: number, communityId?: string) {
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      throw new BadRequestException('Dia da semana inválido (0 a 6)');
    }
    // Rota pública: sempre de uma comunidade (ver requireCommunityId)
    const where: any = { dayOfWeek, communityId: requireCommunityId(communityId) };

    return this.prisma.massSchedule.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        time: 'asc',
      },
    });
  }

  async findOne(id: string) {
    const schedule = await this.prisma.massSchedule.findUnique({
      where: { id },
      include: {
        community: true,
        pastorals: PASTORAL_INCLUDE,
      },
    });

    if (!schedule) {
      throw new NotFoundException('Horário não encontrado');
    }

    return schedule;
  }

  /**
   * GET /mass-schedules/:id (rota pública, sem login): só o que o fiel precisa
   * da comunidade — nunca a linha inteira (nome do coordenador, quem conferiu o
   * pino, flags internas). Comunidade arquivada responde 404.
   */
  async findPublicOne(id: string) {
    const schedule = await this.prisma.massSchedule.findFirst({
      where: { id, community: { deletedAt: null } },
      include: {
        community: { select: { id: true, name: true, city: true, state: true } },
        pastorals: PASTORAL_INCLUDE,
      },
    });

    if (!schedule) {
      throw new NotFoundException('Horário não encontrado');
    }

    return schedule;
  }

  /** O usuário é coordenador ATUAL desta pastoral da comunidade? */
  private async isCurrentPastoralCoordinator(userId: string, communityPastoralId: string) {
    const link = await this.prisma.pastoralCoordinator.findFirst({
      where: {
        communityPastoralId,
        isCurrent: true,
        member: { userId, deletedAt: null },
      },
      select: { id: true },
    });
    return !!link;
  }

  /**
   * Quem pode mexer no vínculo de UMA pastoral com o horário fixo: a gestão
   * (coordenação de comunidade ou acima, no escopo) mexe em qualquer uma; o
   * COORDENADOR DE PASTORAL apenas na pastoral que coordena — é ele quem sabe
   * onde a própria equipe serve, sem poder tocar nas demais.
   */
  private async assertPastoralLinkPermission(
    schedule: { communityId: string },
    communityPastoralId: string,
    currentUser: CurrentUser,
  ) {
    const managing = ([
      UserRole.SYSTEM_ADMIN,
      UserRole.DIOCESAN_ADMIN,
      UserRole.PARISH_ADMIN,
      UserRole.COMMUNITY_COORDINATOR,
    ] as UserRole[]).includes(currentUser.role as UserRole);
    if (managing) {
      await this.assertCommunityInScope(schedule.communityId, currentUser);
      return;
    }
    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const coordinates = await this.isCurrentPastoralCoordinator(currentUser.id, communityPastoralId);
      if (coordinates) return;
      throw new ForbiddenException('Você só pode vincular ou desvincular a pastoral que coordena');
    }
    throw new ForbiddenException('Sem permissão para vincular pastorais');
  }

  /** Vincula UMA pastoral ao horário fixo (upsert — atualiza as vagas se já vinculada). */
  async linkPastoral(
    massScheduleId: string,
    dto: { communityPastoralId: string; requiredPeople?: number },
    currentUser: CurrentUser,
  ) {
    if (!dto?.communityPastoralId || typeof dto.communityPastoralId !== 'string') {
      throw new BadRequestException('Informe a pastoral (communityPastoralId)');
    }
    const schedule = await this.findOne(massScheduleId);
    await this.assertPastoralLinkPermission(schedule, dto.communityPastoralId, currentUser);

    // Mesma regra do buildPastoralCreate: pastoral/ministério da MESMA paróquia
    const community = await this.prisma.community.findUnique({
      where: { id: schedule.communityId },
      select: { parishId: true },
    });
    const pastoral = await this.prisma.communityPastoral.findFirst({
      where: {
        id: dto.communityPastoralId,
        deletedAt: null,
        community: { parishId: community?.parishId ?? '__none__' },
      },
      select: { id: true },
    });
    if (!pastoral) {
      throw new BadRequestException('A pastoral não pertence à paróquia desta comunidade');
    }

    const requiredPeople = Math.max(0, Math.floor(Number(dto.requiredPeople ?? 0)) || 0);
    return this.prisma.massSchedulePastoral.upsert({
      where: {
        massScheduleId_communityPastoralId: {
          massScheduleId,
          communityPastoralId: dto.communityPastoralId,
        },
      },
      update: { requiredPeople },
      create: { massScheduleId, communityPastoralId: dto.communityPastoralId, requiredPeople },
      ...PASTORAL_INCLUDE,
    });
  }

  /** Remove o vínculo de UMA pastoral com o horário fixo. */
  async unlinkPastoral(massScheduleId: string, communityPastoralId: string, currentUser: CurrentUser) {
    const schedule = await this.findOne(massScheduleId);
    await this.assertPastoralLinkPermission(schedule, communityPastoralId, currentUser);
    const result = await this.prisma.massSchedulePastoral.deleteMany({
      where: { massScheduleId, communityPastoralId },
    });
    if (result.count === 0) {
      throw new NotFoundException('Esta pastoral não está vinculada a este horário');
    }
    return { removed: result.count };
  }

  async update(id: string, updateMassScheduleDto: UpdateMassScheduleDto, currentUser?: CurrentUser) {
    const schedule = await this.findOne(id); // Verifica se existe
    await this.assertCommunityInScope(schedule.communityId, currentUser);

    const { pastoralSettings: pastoralSettingsEnviado, communityId, ...bruto } = updateMassScheduleDto;
    // A edição pode trocar o tipo de recorrência; a normalização parte do que
    // já está gravado para não exigir o reenvio de campos que não mudaram.
    const mudouRecorrencia =
      bruto.recurrence !== undefined ||
      bruto.dayOfWeek !== undefined ||
      bruto.dayOfMonth !== undefined ||
      bruto.weeksOfMonth !== undefined;
    const rest = mudouRecorrencia
      ? this.normalizeRecurrence(bruto, {
          recurrence: schedule.recurrence,
          dayOfWeek: schedule.dayOfWeek,
          dayOfMonth: schedule.dayOfMonth,
          // Só herda as semanas se continuar mensal (trocar para MONTHLY_NTH exige escolhê-las)
          weeksOfMonth: schedule.recurrence === MassRecurrence.MONTHLY_NTH ? schedule.weeksOfMonth : [],
        })
      : bruto;
    const targetCommunityId = communityId ?? schedule.communityId;
    if (communityId && communityId !== schedule.communityId) {
      await this.assertCommunityInScope(communityId, currentUser);
    }

    // Só confere duplicidade se a edição mexe no que identifica o horário,
    // comparando valor × valor com o gravado (R3#56): o painel manda o
    // formulário inteiro, e editar só a observação/pastorais de um par antigo
    // duplicado dava 409 sempre
    const alvo: MassScheduleIdentity = {
      communityId: targetCommunityId,
      type: rest.type ?? schedule.type,
      time: rest.time ?? schedule.time,
      recurrence: rest.recurrence ?? schedule.recurrence,
      dayOfWeek: rest.dayOfWeek !== undefined ? rest.dayOfWeek : schedule.dayOfWeek,
      dayOfMonth: rest.dayOfMonth !== undefined ? rest.dayOfMonth : schedule.dayOfMonth,
      weeksOfMonth: rest.weeksOfMonth ?? schedule.weeksOfMonth,
      isSpecial: rest.isSpecial ?? schedule.isSpecial,
      specialDate: rest.specialDate !== undefined ? rest.specialDate : schedule.specialDate,
    };
    const mexeNaIdentidade = massScheduleIdentity(alvo) !== massScheduleIdentity({ ...schedule });
    if (mexeNaIdentidade) {
      await this.assertNotDuplicate(alvo, id);
    }

    const data: any = { ...rest };
    if (communityId) data.communityId = communityId;
    // Fim (endTime): enviado → valida contra a hora que vai ficar (400 em
    // português; null/vazio limpa). Não enviado, mas a hora mudou (cliente que
    // não conhece o campo) → o fim acompanha, preservando a duração: "19:00–
    // 20:00" movido para 08:00 vira "08:00–09:00" (antes ficava "08:00–20:00").
    // Se o fim deslocado passar de 23:59, ou o fim gravado já não valia, limpa.
    const horaFinal = rest.time ?? schedule.time;
    if (rest.endTime !== undefined) {
      data.endTime = assertEndTime(horaFinal, rest.endTime);
    } else if (schedule.endTime != null) {
      const fim = shiftedEndTime(schedule.time, schedule.endTime, horaFinal);
      if (fim !== schedule.endTime) data.endTime = fim;
    }
    // Se pastoralSettings vier no payload, substitui as pastorais vinculadas —
    // exceto no plano grátis (modo `on`): aí o campo é ignorado e os vínculos ficam.
    const pastoralSettings =
      pastoralSettingsEnviado !== undefined && !(await this.pastoralSettingsAllowed(targetCommunityId, currentUser))
        ? undefined
        : pastoralSettingsEnviado;
    if (pastoralSettings !== undefined) {
      const pastoralsCreate = await this.buildPastoralCreate(targetCommunityId, pastoralSettings);
      data.pastorals = { deleteMany: {}, create: pastoralsCreate };
    }

    const updated = await this.prisma.massSchedule.update({
      where: { id },
      data,
      include: {
        community: { select: { id: true, name: true } },
        pastorals: PASTORAL_INCLUDE,
      },
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'UPDATE',
      entity: 'MassSchedule',
      entityId: id,
      before: massScheduleAuditSnapshot(schedule),
      after: massScheduleAuditSnapshot(updated),
      metadata: { communityId: updated.communityId, pastoralsReplaced: pastoralSettings !== undefined },
    });

    return updated;
  }

  /**
   * Gera uma escala (Schedule) para uma data específica deste horário fixo,
   * copiando as pastorais vinculadas — mesmo fluxo de uma escala de evento.
   */
  async generateSchedule(
    id: string,
    dto: GenerateScheduleFromMassDto,
    currentUser: CurrentUser,
  ) {
    const mass = await this.prisma.massSchedule.findUnique({
      where: { id },
      include: {
        community: { select: { id: true, name: true, state: true } },
        pastorals: true,
      },
    });
    if (!mass) {
      throw new NotFoundException('Horário não encontrado');
    }
    await this.assertCommunityInScope(mass.communityId, currentUser);
    await this.assertSchedulesPlan(mass.communityId, currentUser);

    if (mass.pastorals.length === 0) {
      throw new BadRequestException(
        'Vincule ao menos uma pastoral a este horário fixo antes de gerar a escala.',
      );
    }
    // Coordenador de pastoral só gera a escala de horário em que a pastoral
    // dele serve — não organiza sozinho a Missa das outras pastorais
    if (currentUser?.role === UserRole.PASTORAL_COORDINATOR) {
      const coordinated = new Set(currentUser.coordinatedPastoralIds ?? []);
      if (!mass.pastorals.some((p) => coordinated.has(p.communityPastoralId))) {
        throw new ForbiddenException(
          'Você só pode gerar a escala de horários em que a pastoral que você coordena serve',
        );
      }
    }

    const date = new Date(dto.date);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Data inválida');
    }

    // Só numa data em que o horário acontece (uma terça não serve para a Missa de domingo)
    const dia = dayUtc(ymd(date));
    if (this.occurrenceDays(mass, dia, dia).length === 0) {
      throw new BadRequestException(
        `Este horário não acontece em ${brDate(ymd(date))}. Escolha uma data da agenda dele.`,
      );
    }

    // Data suspensa ("não haverá"): não gera escala para o que não vai acontecer
    const suspensa = await this.prisma.massScheduleCancellation.findUnique({
      where: { massScheduleId_date: { massScheduleId: id, date: dayUtc(ymd(date)) } },
      select: { id: true },
    });
    if (suspensa) {
      throw new BadRequestException(
        `Este horário está suspenso em ${brDate(ymd(date))}. Reative a data antes de gerar a escala.`,
      );
    }

    // Nem no passado (no relógio da comunidade)
    if (ymd(date) < this.todayIn(mass.community?.state)) {
      throw new BadRequestException(`${brDate(ymd(date))} já passou. Escolha uma data de hoje em diante.`);
    }

    // Deduplicação: no máximo uma escala por (horário fixo, dia)
    const dayStart = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0),
    );
    const dayEnd = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 23, 59, 59),
    );
    const existing = await this.prisma.schedule.findFirst({
      where: {
        massScheduleId: id,
        date: { gte: dayStart, lte: dayEnd },
        deletedAt: null,
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('Já existe uma escala para este horário nesta data.');
    }

    const label = SCHEDULE_LABELS[mass.type] ?? mass.type;
    const title =
      dto.title?.trim() ||
      `${label} ${mass.time}${mass.notes ? ` — ${mass.notes}` : ''}`;
    // Fim da escala: o fim do horário fixo, ou a duração padrão do tipo
    const endTime = isUsableEndTime(mass.time, mass.endTime)
      ? normalizeHhmm(mass.endTime)
      : occurrenceWindow({ date: ymd(date), time: mass.time, type: mass.type }).end.slice(11, 16);

    return this.prisma.schedule.create({
      data: {
        title,
        date,
        communityId: mass.communityId,
        massScheduleId: mass.id,
        startTime: mass.time,
        endTime,
        status: ScheduleStatus.OPEN,
        pastorals: {
          create: mass.pastorals.map((p) => ({
            communityPastoralId: p.communityPastoralId,
            role: p.role,
            isLeader: p.isLeader,
            requiredPeople: p.requiredPeople,
          })),
        },
      },
      include: {
        community: { select: { id: true, name: true } },
        pastorals: PASTORAL_INCLUDE,
      },
    });
  }

  // --- Suspensão pontual ("não haverá") ------------------------------------
  // A Matriz tem Confissão às 09:00 e 15:00, mas em alguns dias não acontece
  // (agenda dos padres). A gestão marca a data; o fiel vê o aviso no app e no
  // mapa; quem favoritou recebe push se for hoje/amanhã. O horário continua.

  /** Horário fixo + escopo de gestão (mesma checagem do Editar). */
  private async findScheduleForCancellation(id: string, currentUser: CurrentUser) {
    const schedule = await this.prisma.massSchedule.findUnique({
      where: { id },
      include: { community: { select: { id: true, name: true, state: true } } },
    });
    if (!schedule) {
      throw new NotFoundException('Horário não encontrado');
    }
    await this.assertCommunityInScope(schedule.communityId, currentUser);
    return schedule;
  }

  private toCancellationView(row: {
    id: string;
    date: Date;
    reason: string | null;
    createdAt: Date;
    createdBy?: { id: string; name: string } | null;
  }): MassScheduleCancellationView {
    return {
      id: row.id,
      date: ymd(row.date),
      reason: row.reason ?? null,
      createdAt: row.createdAt,
      createdBy: row.createdBy ? { id: row.createdBy.id, name: row.createdBy.name } : null,
    };
  }

  private readonly cancellationSelect = {
    id: true,
    date: true,
    reason: true,
    createdAt: true,
    createdBy: { select: { id: true, name: true } },
  } as const;

  /** Datas suspensas do horário no período (padrão: hoje..+60 dias, relógio de SP). */
  async listCancellations(
    id: string,
    currentUser: CurrentUser,
    fromStr?: string,
    toStr?: string,
  ): Promise<MassScheduleCancellationView[]> {
    await this.findScheduleForCancellation(id, currentUser);
    const today = this.todaySaoPaulo();
    const from = fromStr || today;
    const to = toStr || addDaysYmd(from, UPCOMING_CANCELLATIONS_DAYS);
    if (!isRealDate(from) || !isRealDate(to)) {
      throw new BadRequestException('Período inválido: use datas no formato AAAA-MM-DD');
    }
    if (to < from) {
      throw new BadRequestException('Período inválido: a data final é anterior à inicial');
    }

    const rows = await this.prisma.massScheduleCancellation.findMany({
      where: { massScheduleId: id, date: { gte: dayUtc(from), lte: dayUtc(to) } },
      select: this.cancellationSelect,
      orderBy: { date: 'asc' },
    });
    return rows.map((r) => this.toCancellationView(r));
  }

  /**
   * Suspende o horário em uma ou mais datas. Cada data precisa ser uma
   * ocorrência real do horário (mesma regra de recorrência da agenda) e não
   * pode ter passado — hoje pode. Idempotente: data já suspensa só troca o
   * motivo. Escalas já geradas para a data não são tocadas.
   */
  async cancelOccurrences(
    id: string,
    dto: CancelOccurrencesDto,
    currentUser: CurrentUser,
  ): Promise<MassScheduleCancellationView[]> {
    const schedule = await this.findScheduleForCancellation(id, currentUser);

    const dates = [...new Set((dto?.dates ?? []).map((d) => String(d).trim()))].sort();
    if (dates.length === 0) {
      throw new BadRequestException('Informe ao menos uma data');
    }
    if (dates.length > MAX_CANCELLATION_DATES) {
      throw new BadRequestException(`Envie no máximo ${MAX_CANCELLATION_DATES} datas por vez`);
    }
    const invalid = dates.find((d) => !isRealDate(d));
    if (invalid) {
      throw new BadRequestException(`Data inválida: ${invalid} (use o formato AAAA-MM-DD)`);
    }
    const reasonRaw = typeof dto?.reason === 'string' ? dto.reason.trim() : '';
    if (reasonRaw.length > MAX_CANCELLATION_REASON) {
      throw new BadRequestException(`O motivo pode ter no máximo ${MAX_CANCELLATION_REASON} caracteres`);
    }
    const reason = reasonRaw || null;

    // "Hoje" no fuso da UF da comunidade: às 22h no Acre já era amanhã em SP
    // e a suspensão de hoje era recusada como "já passou" (R3#53)
    const today = this.todayIn(schedule.community?.state);
    const past = dates.find((d) => d < today);
    if (past) {
      throw new BadRequestException(`A data ${brDate(past)} já passou`);
    }
    const limit = addDaysYmd(today, MAX_CANCELLATION_AHEAD_DAYS);
    const tooFar = dates.find((d) => d > limit);
    if (tooFar) {
      throw new BadRequestException(
        `Só é possível suspender datas até ${brDate(limit)} (${brDate(tooFar)} está longe demais)`,
      );
    }

    // A data precisa ser um dia em que o horário acontece de verdade
    const validDays = new Set(
      this.occurrenceDays(schedule, dayUtc(dates[0]), dayUtc(dates[dates.length - 1])).map(ymd),
    );
    const label = SCHEDULE_LABELS[schedule.type] ?? schedule.type;
    const notOccurrence = dates.find((d) => !validDays.has(d));
    if (notOccurrence) {
      throw new BadRequestException(
        `Não há ${label} às ${schedule.time} em ${brDate(notOccurrence)}`,
      );
    }

    const alreadyCancelled = await this.prisma.massScheduleCancellation.findMany({
      where: { massScheduleId: id, date: { in: dates.map(dayUtc) } },
      select: { date: true },
    });
    const existing = new Set(alreadyCancelled.map((c) => ymd(c.date)));
    const newDates = dates.filter((d) => !existing.has(d));

    const rows = await this.prisma.$transaction(
      dates.map((d) =>
        this.prisma.massScheduleCancellation.upsert({
          where: { massScheduleId_date: { massScheduleId: id, date: dayUtc(d) } },
          update: { reason },
          create: { massScheduleId: id, date: dayUtc(d), reason, createdById: currentUser.id },
          select: this.cancellationSelect,
        }),
      ),
    );

    // Escalas já geradas para as datas: ficam como estão (a coordenação decide);
    // só registramos na auditoria para quem for conferir.
    const linkedSchedules = await this.prisma.schedule.findMany({
      where: {
        massScheduleId: id,
        deletedAt: null,
        date: {
          gte: dayUtc(dates[0]),
          lt: new Date(dayUtc(dates[dates.length - 1]).getTime() + DAY_MS),
        },
      },
      select: { id: true, date: true },
    });
    const dateSet = new Set(dates);
    const affectedSchedules = linkedSchedules.filter((s) => dateSet.has(ymd(s.date)));

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'MASS_SCHEDULE_CANCELLED',
      entity: 'MassSchedule',
      entityId: id,
      after: { dates, reason },
      metadata: {
        communityId: schedule.communityId,
        newDates,
        reasonUpdatedDates: dates.filter((d) => existing.has(d)),
        existingScheduleIds: affectedSchedules.map((s) => s.id),
      },
    });

    // Push só para datas NOVAS (trocar o motivo não re-notifica ninguém). Fora do
    // caminho da requisição: com muitos favoritos a tela ficava girando (nunca lança)
    void this.notifyFavoritesOfChange(schedule, newDates, 'cancelled', reason, currentUser.id);

    return rows.map((r) => this.toCancellationView(r));
  }

  /** Reativa uma data suspensa ("voltou a acontecer"). 404 se não estava suspensa. */
  async restoreOccurrence(id: string, date: string, currentUser: CurrentUser) {
    const schedule = await this.findScheduleForCancellation(id, currentUser);
    if (!isRealDate(date)) {
      throw new BadRequestException(`Data inválida: ${date} (use o formato AAAA-MM-DD)`);
    }

    const found = await this.prisma.massScheduleCancellation.findUnique({
      where: { massScheduleId_date: { massScheduleId: id, date: dayUtc(date) } },
      select: { id: true, reason: true },
    });
    if (!found) {
      throw new NotFoundException(`Este horário não está suspenso em ${brDate(date)}`);
    }
    await this.prisma.massScheduleCancellation.delete({ where: { id: found.id } });

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'MASS_SCHEDULE_RESTORED',
      entity: 'MassSchedule',
      entityId: id,
      before: { date, reason: found.reason ?? null },
      metadata: { communityId: schedule.communityId },
    });

    // Fora do caminho da requisição, como na suspensão (nunca lança)
    void this.notifyFavoritesOfChange(schedule, [date], 'restored', null, currentUser.id);

    return { ok: true };
  }

  /**
   * Avisa quem favoritou o horário quando a mudança é para HOJE ou AMANHÃ
   * (relógio da UF da comunidade) — mais longe que isso o fiel vê o aviso no app. Nunca
   * lança: falha de push não derruba a suspensão. O autor não recebe.
   */
  private async notifyFavoritesOfChange(
    schedule: { id: string; type: MassScheduleType; time: string; communityId: string; community: { name: string; state?: string | null } | null },
    dates: string[],
    kind: 'cancelled' | 'restored',
    reason: string | null,
    authorId: string,
  ) {
    try {
      const today = this.todayIn(schedule.community?.state);
      const tomorrow = addDaysYmd(today, 1);
      const soon = dates.filter((d) => d === today || d === tomorrow);
      if (soon.length === 0) return;

      const favorites = await this.prisma.massScheduleFavorite.findMany({
        where: { massScheduleId: schedule.id, userId: { not: authorId } },
        select: { userId: true },
      });
      const userIds = favorites.map((f) => f.userId);
      if (userIds.length === 0) return;

      const label = SCHEDULE_LABELS[schedule.type] ?? schedule.type;
      const communityName = schedule.community?.name ?? 'Sua comunidade';
      for (const d of soon) {
        const when = d === today ? 'hoje' : 'amanhã';
        const title =
          kind === 'cancelled'
            ? `${label} das ${schedule.time} não vai acontecer ${when}`
            : `${label} das ${schedule.time} voltou a acontecer ${when}`;
        const body =
          kind === 'cancelled'
            ? reason
              ? `${communityName} — ${reason}`
              : communityName
            : `${communityName} — o horário está mantido.`;
        await this.notificationsService.notifyUsers(
          userIds,
          NotificationType.EVENT_REMINDER,
          title,
          body,
          {
            kind: kind === 'cancelled' ? 'mass-schedule-cancelled' : 'mass-schedule-restored',
            massScheduleId: schedule.id,
            communityId: schedule.communityId,
            date: d,
          },
          // Difusão a todos que favoritaram: sem SMS pago para quem não tem o app (regra B8)
          { bulk: true },
        );
      }
    } catch (error) {
      // Aviso é best-effort: a suspensão já foi gravada
      this.logger.warn(`Falha ao avisar favoritos do horário ${schedule.id}: ${error}`);
    }
  }

  async remove(id: string, currentUser?: CurrentUser) {
    const schedule = await this.findOne(id); // Verifica se existe
    await this.assertCommunityInScope(schedule.communityId, currentUser);

    // A exclusão leva junto (cascata) favoritos, suspensões e vínculos de pastorais:
    // o retrato fica na auditoria para refazer o horário apagado por engano
    const favoritesCount = await this.prisma.massScheduleFavorite.count({ where: { massScheduleId: id } });
    const removed = await this.prisma.massSchedule.delete({
      where: { id },
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'DELETE',
      entity: 'MassSchedule',
      entityId: id,
      before: {
        ...massScheduleAuditSnapshot(schedule),
        pastorals: schedule.pastorals.map((link) => ({
          communityPastoralId: link.communityPastoralId,
          name: link.communityPastoral?.globalPastoral?.name ?? null,
          requiredPeople: link.requiredPeople,
        })),
      },
      metadata: { communityId: schedule.communityId, favoritesCount },
    });

    return removed;
  }

  // Obter horários especiais (festas, solenidades)
  async findSpecialSchedules(communityId?: string) {
    // Rota pública: sempre de uma comunidade (ver requireCommunityId)
    const where: any = {
      isSpecial: true,
      communityId: requireCommunityId(communityId),
      ...this.notPastSpecialWhere(),
    };

    return this.prisma.massSchedule.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        specialDate: 'asc',
      },
    });
  }

  /**
   * Favoritos são pessoais e o horário é público (GET /mass-schedules é
   * aberto): valem para horários de qualquer comunidade — o fiel segue mais de
   * uma igreja. Nada disso dá gestão. `communityId` só filtra a lista.
   */
  async getFavorites(currentUser: CurrentUser, communityId?: string) {
    const where: any = {
      userId: currentUser.id,
      massSchedule: { ...this.notPastSpecialWhere(), ...(communityId ? { communityId } : {}) },
    };

    const favorites = await this.prisma.massScheduleFavorite.findMany({
      where,
      include: {
        massSchedule: {
          include: {
            community: {
              select: {
                id: true,
                name: true,
                state: true,
              },
            },
            // Datas suspensas futuras (mesmo critério do findAll): o app não
            // agenda lembrete local de favorito numa data "não haverá"
            cancellations: this.cancellationsForLists(),
          },
        },
      },
      orderBy: [
        { massSchedule: { dayOfWeek: 'asc' } },
        { massSchedule: { time: 'asc' } },
      ],
    });

    const clock = this.requestClock();
    return favorites.map(({ massSchedule: { cancellations, community, ...schedule } }) => ({
      ...schedule,
      community: community ? { id: community.id, name: community.name } : community,
      ...this.listStatus(schedule, cancellations, community?.state, clock),
    }));
  }

  async addFavorite(scheduleId: string, currentUser: CurrentUser) {
    const schedule = await this.prisma.massSchedule.findUnique({
      where: { id: scheduleId },
    });

    if (!schedule) {
      throw new NotFoundException('Horário não encontrado');
    }

    await this.prisma.massScheduleFavorite.upsert({
      where: {
        userId_massScheduleId: {
          userId: currentUser.id,
          massScheduleId: scheduleId,
        },
      },
      update: {},
      create: {
        userId: currentUser.id,
        massScheduleId: scheduleId,
      },
    });

    return { massScheduleId: scheduleId, favorite: true };
  }

  async removeFavorite(scheduleId: string, currentUser: CurrentUser) {
    const schedule = await this.prisma.massSchedule.findUnique({
      where: { id: scheduleId },
    });

    if (!schedule) {
      throw new NotFoundException('Horário não encontrado');
    }

    await this.prisma.massScheduleFavorite.deleteMany({
      where: {
        userId: currentUser.id,
        massScheduleId: scheduleId,
      },
    });

    return { massScheduleId: scheduleId, favorite: false };
  }
}
