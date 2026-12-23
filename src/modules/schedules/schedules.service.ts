import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  HttpException,
  Logger,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CreateScheduleDto } from './dto/create-schedule.dto';
import { CreateStandaloneScheduleDto } from './dto/create-standalone-schedule.dto';
import { CreateAssignmentDto } from './dto/create-assignment.dto';
import { BulkAssignmentsDto } from './dto/bulk-assignments.dto';
import { ScheduleStatus, AssignmentStatus, NotificationType, UserRole } from '@prisma/client';
import { HierarchyService, CurrentUser, noAccessWhere } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PdfService } from '../pdf/pdf.service';
import { AuditService } from '../../common/audit.service';
import { ScheduleConflictsService } from '../../common/schedule-conflicts.service';
import {
  ScheduleTimeInput,
  addDaysYmd,
  formatYmdBR,
  normalizeStandaloneScheduleDate,
  parseYmd,
  scheduleCivilDay,
  scheduleStart,
  scheduleWindow,
  todayYmd,
  zonedDayRange,
  zonedMinutesOfDay,
  zonedParts,
  zonedYmd,
} from '../../common/schedule-time';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { PlanAccessService } from '../plans/plan-access.service';
import { planFilter, planMark } from '../../common/plan-list';
import { DateWindow, PageRequest, dateWindowFilter, pageArgs } from '../events/list-window';
import { BROADCAST_AUTHOR_ENTITIES, finishBroadcast, reserveBroadcastQuota } from '../pastorals/broadcast-quota';

/** Comunidade da escala: a própria (agenda fixa/avulsa) ou a do evento. */
const scheduleCommunityId = (schedule: { communityId?: string | null; event?: { communityId?: string | null; community?: { id: string } | null } | null }) =>
  schedule.communityId ?? schedule.event?.communityId ?? schedule.event?.community?.id ?? null;

/**
 * Quem vê os contatos (e-mail/telefone/cônjuge/foto) dos escalados: a
 * coordenação (o acesso à escala em si já é checado pelo escopo). Coordenador
 * de pastoral só quando COORDENA alguma pastoral (coordinatedPastoralIds) —
 * nesse caso as atribuições já vêm filtradas pelas pastorais dele. Fiel,
 * voluntário e papel sem coordenação de fato veem só nome e função dos
 * colegas (LGPD: necessidade). Sem usuário: negado.
 */
function canSeeScheduleContacts(user?: CurrentUser, coordinatedPastoralIds: string[] = []): boolean {
  if (!user?.role) {
    return false;
  }
  if (user.role === UserRole.PASTORAL_COORDINATOR) {
    return coordinatedPastoralIds.length > 0;
  }
  return isRoleAtLeast(user.role, UserRole.COMMUNITY_COORDINATOR);
}

/** Membro na resposta de GET /schedules/assignments/:id (sem cadastro completo). */
const ASSIGNMENT_MEMBER_CONTACT_SELECT = { id: true, fullName: true, email: true, phone: true } as const;
const ASSIGNMENT_MEMBER_NAME_SELECT = { id: true, fullName: true } as const;
/** Campos para saber o dia civil e a situação da escala (respostas). */
const OWN_RESPONSE_SCHEDULE_SELECT = {
  status: true,
  deletedAt: true,
  date: true,
  startTime: true,
  endTime: true,
  event: { select: { startDate: true, endDate: true } },
} as const;

/** Dias de histórico considerados na recomendação de candidatos. */
const CANDIDATE_HISTORY_DAYS = 90;

/**
 * Sem `from`/`to`/`page` (e sem evento), as listas de escalas começam neste
 * número de dias atrás: as futuras vêm todas, o passado distante só pedindo.
 */
const DEFAULT_LIST_PAST_DAYS = 180;

/** Situações que ocupam vaga na escala: quem recusou libera o lugar. */
const SLOT_OCCUPYING_STATUSES: AssignmentStatus[] = [AssignmentStatus.PENDING, AssignmentStatus.CONFIRMED];

/** Dados mínimos da atribuição recém-criada para avisar o membro */
interface CreatedAssignmentNotice {
  id: string;
  memberId: string;
  scheduleId: string;
  schedule: {
    title: string;
    date: Date;
    startTime: string | null;
    endTime?: string | null;
    community?: any;
    event?: any;
  };
}

@Injectable()
export class SchedulesService {
  private readonly logger = new Logger(SchedulesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly notificationsService: NotificationsService,
    private readonly pdfService: PdfService,
    private readonly auditService: AuditService,
    private readonly scheduleConflicts: ScheduleConflictsService,
    // Plano por comunidade nas listas (M35/A21). Opcional: specs montam sem ele
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  private toDateOrThrow(value: string): Date {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException('Data da escala informada é inválida');
    }
    return date;
  }

  /**
   * Dia da escala em dd/mm/aaaa, decidido pela escala INTEIRA (com event e
   * startTime): sem evento, date só-dia 00:00Z é o dia UTC; com evento, é o
   * dia de Brasília do início — a Missa do Natal de 24/12 às 21:00 grava
   * 25/12 00:00Z e olhar só a data a rotulava 25/12 (A17, R3#46).
   */
  private formatDateLabel(schedule: ScheduleTimeInput): string {
    return formatYmdBR(scheduleCivilDay(schedule));
  }

  /**
   * Dia civil (AAAA-MM-DD) de um filtro "de/até" da query. Aceita só-dia, a
   * convenção do painel (dia em UTC: 'AAAA-MM-DDT00:00:00.000Z' no "de" e
   * 'AAAA-MM-DDT23:59:59.999Z' no "até") e qualquer outro instante, que vale
   * pelo dia de Brasília.
   */
  private parseFilterDay(value: string, message: string): string {
    const raw = String(value ?? '').trim();
    const panelDay = /^(\d{4}-\d{2}-\d{2})(?:T(?:00:00:00(?:\.000)?|23:59:59(?:\.999)?)Z)?$/.exec(raw);
    if (panelDay && parseYmd(panelDay[1])) return panelDay[1];
    const instant = new Date(raw);
    if (!raw || Number.isNaN(instant.getTime())) {
      throw new BadRequestException(message);
    }
    return zonedYmd(instant);
  }

  /** Data de filtro vinda da query (só-dia ou instante) em dd/mm/aaaa. */
  private formatQueryDateLabel(value: string): string {
    return formatYmdBR(this.parseFilterDay(value, 'Data do período inválida'));
  }

  /**
   * Notifica o membro escalado (criação ou substituição de atribuição).
   * Best-effort: NotificationsService nunca lanca exception.
   */
  private async notifyMember(
    memberId: string,
    type: NotificationType,
    title: string,
    body: string,
    data?: Record<string, unknown>,
  ) {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: { userId: true },
    });

    if (member?.userId) {
      // Contrato do app: `type` + `scheduleId` + `assignmentId` no data do push
      await this.notificationsService.notifyUser(member.userId, type, title, body, { type, ...data });
      return;
    }

    // Membro sem conta de usuário (sem app): tenta SMS direto (roadmap 2.3)
    await this.notificationsService.notifyMemberWithoutAccountBySms(memberId, title, body);
  }

  /**
   * Resolve quem deve ser avisado sobre uma pastoral: o(s) coordenador(es) atual(is)
   * da pastoral ou, na ausencia destes, o(s) COMMUNITY_COORDINATOR da comunidade.
   */
  private async getResponsibleCoordinatorUserIds(
    communityPastoralId?: string | null,
    communityId?: string,
  ): Promise<string[]> {
    const userIds: string[] = [];

    if (communityPastoralId) {
      const pastoralCoordinators = await this.prisma.pastoralCoordinator.findMany({
        where: { communityPastoralId, isCurrent: true },
        include: { member: { select: { userId: true } } },
      });
      userIds.push(
        ...pastoralCoordinators
          .map((coordinator) => coordinator.member.userId)
          .filter((id): id is string => !!id),
      );
    }

    if (userIds.length === 0 && communityId) {
      const communityCoordinators = await this.prisma.user.findMany({
        where: { communityId, role: 'COMMUNITY_COORDINATOR', isActive: true },
        select: { id: true },
      });
      userIds.push(...communityCoordinators.map((user) => user.id));
    }

    return [...new Set(userIds)];
  }

  /**
   * Pastorais que o usuário COORDENA (coordinatedPastoralIds da sessão).
   * `pastoralIds` é participação e não concede gestão. Sessão sem o campo
   * (formato antigo): lista vazia — negar por padrão.
   */
  private async getScopedPastoralIds(currentUser?: CurrentUser): Promise<string[]> {
    if (!currentUser?.id || !Array.isArray(currentUser.coordinatedPastoralIds)) {
      return [];
    }

    return currentUser.coordinatedPastoralIds.filter(
      (id): id is string => typeof id === 'string' && !!id,
    );
  }

  /**
   * Operações de GESTÃO de escala: o coordenador de pastoral precisa coordenar
   * ao menos uma pastoral (antes, lista vazia = "sem filtro" = todas as
   * pastorais da escala). Demais papéis: [] (o escopo vem da hierarquia).
   */
  private async requireCoordinatedPastoralIds(currentUser?: CurrentUser): Promise<string[]> {
    if (currentUser?.role !== UserRole.PASTORAL_COORDINATOR) {
      return [];
    }
    const scoped = await this.getScopedPastoralIds(currentUser);
    if (!scoped.length) {
      throw new ForbiddenException('Você não coordena nenhuma pastoral');
    }
    return scoped;
  }

  /**
   * Membro escalado precisa pertencer à comunidade da escala (principal ou
   * vínculo ativo) — antes, sem pastoral vinculada, qualquer memberId do país
   * era aceito (e a resposta devolvia e-mail/telefone dele).
   */
  private async assertMemberBelongsToSchedule(memberId: string, scheduleId: string) {
    const schedule = await this.prisma.schedule.findUnique({
      where: { id: scheduleId },
      select: { communityId: true, event: { select: { communityId: true } } },
    });
    const communityId = schedule?.event?.communityId ?? schedule?.communityId ?? null;
    if (!communityId) {
      throw new ForbiddenException('Escala sem comunidade definida');
    }

    const member = await this.prisma.member.findFirst({
      where: {
        id: memberId,
        deletedAt: null,
        OR: [{ communityId }, { communityLinks: { some: { communityId, isActive: true } } }],
      },
      select: { id: true },
    });
    if (!member) {
      throw new ForbiddenException('Membro não pertence à comunidade desta escala');
    }
  }

  private getScopedAssignmentWhere(scopedPastoralIds: string[]) {
    return scopedPastoralIds.length
      ? {
          OR: [
            {
              communityPastoralId: {
                in: scopedPastoralIds,
              },
            },
            {
              member: {
                pastoralMemberships: {
                  some: {
                    communityPastoralId: {
                      in: scopedPastoralIds,
                    },
                    isActive: true,
                  },
                },
              },
            },
          ],
        }
      : undefined;
  }

  private getScopedEventPastoralWhere(scopedPastoralIds: string[]) {
    return scopedPastoralIds.length
      ? {
          communityPastoralId: {
            in: scopedPastoralIds,
          },
        }
      : undefined;
  }

  private getScopedSchedulePastoralWhere(scopedPastoralIds: string[]) {
    return scopedPastoralIds.length
      ? {
          communityPastoralId: {
            in: scopedPastoralIds,
          },
        }
      : undefined;
  }

  private mapSchedulePastoralToEventPastoral(schedulePastoral: any) {
    return {
      communityPastoralId: schedulePastoral.communityPastoralId,
      requiredPeople: schedulePastoral.requiredPeople,
      role: schedulePastoral.role,
      isLeader: schedulePastoral.isLeader,
      communityPastoral: {
        id: schedulePastoral.communityPastoral?.id,
        communityId: schedulePastoral.communityPastoral?.communityId ?? null,
        community: schedulePastoral.communityPastoral?.community ?? null,
        scheduleCouplesTogether:
          schedulePastoral.communityPastoral?.scheduleCouplesTogether ?? false,
        scheduleByGroup: schedulePastoral.communityPastoral?.scheduleByGroup ?? false,
        globalPastoral: schedulePastoral.communityPastoral?.globalPastoral || null,
      },
    };
  }

  private normalizeSchedulePayload<T extends { event: any; pastorals?: any[] }>(schedule: T) {
    const { pastorals = [], ...rest } = schedule as T & { pastorals?: any[] };

    // Escala sem evento (Fase 4.1): sintetiza um resumo "event-like" com os dados
    // da própria escala, para o front renderizar os dois casos com o mesmo shape.
    const raw = schedule as any;
    const baseEvent = schedule.event ?? {
      id: null,
      title: raw.title ?? null,
      type: null,
      location: raw.location ?? null,
      community: raw.community ?? null,
    };

    return {
      ...rest,
      isStandalone: !schedule.event,
      event: {
        ...baseEvent,
        eventPastorals: pastorals.map((pastoral) => this.mapSchedulePastoralToEventPastoral(pastoral)),
      },
    };
  }

  /** Mesmo dia civil no fuso da paróquia (instantes). */
  private isSameCalendarDay(left: Date, right: Date) {
    return zonedYmd(left) === zonedYmd(right);
  }

  /**
   * Janela da escala pelo helper único de fuso (A17): sem evento, dia civil +
   * startTime/endTime no fuso da paróquia; com evento, os horários do evento.
   */
  private getScheduleWindow(schedule: ScheduleTimeInput) {
    return scheduleWindow(schedule);
  }

  private getMinutesOfDay(date: Date) {
    return zonedMinutesOfDay(date);
  }

  private formatMinutes(minutes: number) {
    const normalized = Math.max(0, Math.min(minutes, 24 * 60));
    const hours = Math.floor(normalized / 60)
      .toString()
      .padStart(2, '0');
    const mins = Math.floor(normalized % 60)
      .toString()
      .padStart(2, '0');
    return `${hours}:${mins}`;
  }

  private getWeekdayLabel(dayOfWeek: number) {
    const labels = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
    return labels[dayOfWeek] || 'dia informado';
  }

  private formatDateTimeLabel(date: Date) {
    const p = zonedParts(date);
    const day = p.day.toString().padStart(2, '0');
    const month = p.month.toString().padStart(2, '0');
    return `${day}/${month}/${p.year} ${this.formatMinutes(this.getMinutesOfDay(date))}`;
  }

  private mergeAvailabilityRanges(
    rules: Array<{
      startMinutes: number;
      endMinutes: number;
    }>,
  ) {
    const ordered = rules
      .map((rule) => ({
        startMinutes: rule.startMinutes,
        endMinutes: rule.endMinutes,
      }))
      .sort((left, right) => left.startMinutes - right.startMinutes);

    return ordered.reduce<Array<{ startMinutes: number; endMinutes: number }>>((acc, rule) => {
      const last = acc[acc.length - 1];

      if (!last || rule.startMinutes > last.endMinutes) {
        acc.push({ ...rule });
        return acc;
      }

      last.endMinutes = Math.max(last.endMinutes, rule.endMinutes);
      return acc;
    }, []);
  }

  private evaluateAvailability(input: {
    scheduleWindow: { start: Date; end: Date };
    rules: Array<{
      dayOfWeek: number;
      startMinutes: number;
      endMinutes: number;
      isActive: boolean;
      notes?: string | null;
    }>;
    exceptions: Array<{
      startDate: Date;
      endDate: Date;
      notes?: string | null;
    }>;
  }) {
    const activeRules = input.rules.filter((rule) => rule.isActive);

    // O bloqueio por período (férias, viagem) vale mesmo para quem não cadastrou
    // horários semanais — por isso é avaliado antes do retorno NOT_CONFIGURED.
    const overlappingException = input.exceptions.find((item) =>
      this.windowsOverlap(input.scheduleWindow, {
        start: item.startDate,
        end: item.endDate,
      }),
    );

    if (overlappingException) {
      return {
        status: 'UNAVAILABLE' as const,
        hasConfig: true,
        summary: [
          overlappingException.notes?.trim()
            ? `Indisponível: ${overlappingException.notes.trim()}`
            : `Bloqueado entre ${this.formatDateTimeLabel(overlappingException.startDate)} e ${this.formatDateTimeLabel(overlappingException.endDate)}`,
        ],
      };
    }

    if (!activeRules.length) {
      return {
        status: 'NOT_CONFIGURED' as const,
        hasConfig: false,
        summary: ['Disponibilidade semanal ainda não cadastrada'],
      };
    }

    if (!this.isSameCalendarDay(input.scheduleWindow.start, input.scheduleWindow.end)) {
      return {
        status: 'PARTIAL' as const,
        hasConfig: true,
        summary: ['Evento cruza mais de um dia; validar disponibilidade manualmente'],
      };
    }

    const dayOfWeek = zonedParts(input.scheduleWindow.start).weekday;
    const dayRules = activeRules.filter((rule) => rule.dayOfWeek === dayOfWeek);

    if (!dayRules.length) {
      return {
        status: 'UNAVAILABLE' as const,
        hasConfig: true,
        summary: [`Sem disponibilidade cadastrada para ${this.getWeekdayLabel(dayOfWeek)}`],
      };
    }

    const mergedRanges = this.mergeAvailabilityRanges(dayRules);
    const scheduleStartMinutes = this.getMinutesOfDay(input.scheduleWindow.start);
    const scheduleEndMinutes = this.getMinutesOfDay(input.scheduleWindow.end);
    const coveringRange = mergedRanges.find(
      (range) =>
        range.startMinutes <= scheduleStartMinutes && range.endMinutes >= scheduleEndMinutes,
    );

    if (coveringRange) {
      return {
        status: 'AVAILABLE' as const,
        hasConfig: true,
        summary: [
          `Disponível em ${this.getWeekdayLabel(dayOfWeek)}, ${this.formatMinutes(coveringRange.startMinutes)}-${this.formatMinutes(coveringRange.endMinutes)}`,
        ],
      };
    }

    const partialRange = mergedRanges.find(
      (range) =>
        range.startMinutes < scheduleEndMinutes && range.endMinutes > scheduleStartMinutes,
    );

    if (partialRange) {
      return {
        status: 'PARTIAL' as const,
        hasConfig: true,
        summary: [
          `Disponibilidade parcial em ${this.getWeekdayLabel(dayOfWeek)}, ${this.formatMinutes(partialRange.startMinutes)}-${this.formatMinutes(partialRange.endMinutes)}`,
        ],
      };
    }

    return {
      status: 'UNAVAILABLE' as const,
      hasConfig: true,
      summary: [
        `Horário fora da janela cadastrada para ${this.getWeekdayLabel(dayOfWeek)}`,
      ],
    };
  }

  private windowsOverlap(
    left: { start: Date; end: Date },
    right: { start: Date; end: Date },
  ) {
    return left.start.getTime() < right.end.getTime() && right.start.getTime() < left.end.getTime();
  }

  private buildHistorySummary(
    assignments: Array<{
      id: string;
      role: string;
      status: AssignmentStatus;
      checkedIn: boolean;
      checkedInAt: Date | null;
      schedule: {
        id: string;
        title: string;
        date: Date;
        event?: {
          title?: string | null;
          location?: string | null;
        } | null;
      };
    }>,
  ) {
    const now = new Date();
    const pastAssignments = assignments
      .filter((assignment) => assignment.schedule.date.getTime() < now.getTime())
      .sort((a, b) => b.schedule.date.getTime() - a.schedule.date.getTime());

    const actionableAssignments = pastAssignments.filter(
      (assignment) => assignment.status !== AssignmentStatus.DECLINED,
    );
    const checkedInCount = actionableAssignments.filter((assignment) => assignment.checkedIn).length;
    const noShowCount = actionableAssignments.filter((assignment) => !assignment.checkedIn).length;
    const declinedCount = assignments.filter(
      (assignment) => assignment.status === AssignmentStatus.DECLINED,
    ).length;
    const respondedCount = pastAssignments.filter(
      (assignment) => assignment.status !== AssignmentStatus.PENDING,
    ).length;
    const attendanceRate =
      actionableAssignments.length > 0
        ? (checkedInCount / actionableAssignments.length) * 100
        : 0;
    const responseRate =
      pastAssignments.length > 0 ? (respondedCount / pastAssignments.length) * 100 : 0;

    const recent = pastAssignments.slice(0, 5).map((assignment) => ({
      assignmentId: assignment.id,
      scheduleId: assignment.schedule.id,
      title: assignment.schedule.event?.title || assignment.schedule.title,
      role: assignment.role,
      date: assignment.schedule.date,
      location: assignment.schedule.event?.location || null,
      outcome: assignment.checkedIn
        ? 'CHECKED_IN'
        : assignment.status === AssignmentStatus.DECLINED
          ? 'DECLINED'
          : 'NO_SHOW',
      status: assignment.status,
      checkedIn: assignment.checkedIn,
      checkedInAt: assignment.checkedInAt,
    }));

    return {
      totalPastAssignments: pastAssignments.length,
      actionableAssignments: actionableAssignments.length,
      respondedCount,
      checkedInCount,
      declinedCount,
      noShowCount,
      attendanceRate: parseFloat(attendanceRate.toFixed(2)),
      responseRate: parseFloat(responseRate.toFixed(2)),
      recent,
    };
  }

  private buildRecommendation(input: {
    currentScheduleAssigned: boolean;
    overlappingAssignmentsCount: number;
    sameDayAssignmentsCount: number;
    upcoming30DaysCount: number;
    noShowCount: number;
    attendanceRate: number;
    checkedInCount: number;
    respondedCount: number;
    hasAvailabilityConfig: boolean;
    availabilityStatus: 'NOT_CONFIGURED' | 'AVAILABLE' | 'PARTIAL' | 'UNAVAILABLE';
  }) {
    const reasons: string[] = [];
    let score = 100;

    if (input.currentScheduleAssigned) {
      score -= 1000;
      reasons.push('Já está atribuído(a) nesta escala');
    }

    if (input.overlappingAssignmentsCount > 0) {
      score -= 60;
      reasons.push(`Conflito de horário com ${input.overlappingAssignmentsCount} escala(s)`);
    }

    if (input.sameDayAssignmentsCount > 0) {
      score -= 20;
      reasons.push(`Já atua em ${input.sameDayAssignmentsCount} escala(s) no mesmo dia`);
    }

    if (input.upcoming30DaysCount >= 4) {
      score -= 15;
      reasons.push('Carga alta de escalas nos próximos 30 dias');
    } else if (input.upcoming30DaysCount >= 2) {
      score -= 8;
      reasons.push('Já possui outras escalas nos próximos dias');
    }

    if (input.noShowCount >= 3) {
      score -= 20;
      reasons.push('Histórico recente de faltas exige atenção');
    } else if (input.noShowCount > 0) {
      score -= 8;
      reasons.push('Já teve falta recente em escala');
    }

    if (input.checkedInCount >= 3 && input.attendanceRate >= 80) {
      score += 10;
      reasons.push('Bom histórico recente de presença');
    }

    if (input.availabilityStatus === 'AVAILABLE') {
      score += 8;
      reasons.push('Disponibilidade compatível com data e horário');
    } else if (input.availabilityStatus === 'PARTIAL') {
      score -= 20;
      reasons.push('Disponibilidade cobre apenas parte do horário');
    } else if (input.availabilityStatus === 'UNAVAILABLE') {
      score -= 50;
      reasons.push('Disponibilidade indica indisponibilidade neste horário');
    }

    if (input.respondedCount >= 3) {
      score += 5;
      reasons.push('Costuma responder às convocações');
    }

    if (!input.hasAvailabilityConfig) {
      reasons.push('Disponibilidade ainda não cadastrada');
    }

    const level =
      input.currentScheduleAssigned ||
      input.overlappingAssignmentsCount > 0 ||
      input.availabilityStatus === 'UNAVAILABLE'
        ? 'CONFLICT'
        : input.sameDayAssignmentsCount > 0 ||
            input.noShowCount >= 2 ||
            input.upcoming30DaysCount >= 4 ||
            input.availabilityStatus === 'PARTIAL'
          ? 'ATTENTION'
          : 'RECOMMENDED';

    return {
      level,
      score,
      reasons,
    };
  }

  // ========== SCHEDULES ==========

  async createSchedule(createScheduleDto: CreateScheduleDto, currentUser?: CurrentUser) {
    const { eventId, date, pastoralSettings = [], ...rest } = createScheduleDto;
    const scheduleDate = this.toDateOrThrow(date);
    const now = new Date();
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);

    if (scheduleDate.getTime() < now.getTime()) {
      throw new BadRequestException('Não é possível criar escala em data e horário anteriores');
    }

    // Verificar se o evento existe
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        eventPastorals: {
          select: {
            communityPastoralId: true,
            role: true,
            isLeader: true,
            requiredPeople: true,
            communityPastoral: {
              select: {
                id: true,
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} não encontrado`);
    }

    if (scheduleDate.getTime() < event.startDate.getTime()) {
      throw new BadRequestException('Data da escala não pode ser anterior ao início do evento');
    }

    if (event.endDate && scheduleDate.getTime() > event.endDate.getTime()) {
      throw new BadRequestException('Data da escala não pode ser posterior ao fim do evento');
    }

    const duplicateSchedule = await this.prisma.schedule.findFirst({
      where: {
        eventId,
        date: scheduleDate,
      },
    });

    if (duplicateSchedule) {
      throw new BadRequestException('Já existe uma escala para este evento nesta data e horário');
    }

    // Validar acesso ao evento para PASTORAL_COORDINATOR
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToEvent(currentUser.id, eventId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para criar escalas para este evento');
      }
    }

    const eventPastorals = event.eventPastorals || [];
    const availablePastoralIds = new Set(eventPastorals.map((item) => item.communityPastoralId));
    const duplicatePastoralIds = pastoralSettings.filter(
      (item, index, list) => list.findIndex((candidate) => candidate.communityPastoralId === item.communityPastoralId) !== index,
    );

    if (duplicatePastoralIds.length > 0) {
      throw new BadRequestException('Não envie pastorais duplicadas na configuração da escala');
    }

    for (const pastoralSetting of pastoralSettings) {
      if (!availablePastoralIds.has(pastoralSetting.communityPastoralId)) {
        throw new BadRequestException('Uma das pastorais informadas não pertence ao evento selecionado');
      }

      if (scopedPastoralIds.length && !scopedPastoralIds.includes(pastoralSetting.communityPastoralId)) {
        throw new ForbiddenException('Você não pode alterar a quantidade de vagas de outra pastoral');
      }
    }

    const pastoralSettingsMap = new Map(
      pastoralSettings.map((item) => [item.communityPastoralId, Number(item.requiredPeople || 0)]),
    );

    const createdSchedule = await this.prisma.schedule.create({
      data: {
        ...rest,
        date: scheduleDate,
        eventId,
        status: ScheduleStatus.OPEN,
        pastorals: {
          create: eventPastorals.map((eventPastoral) => ({
            communityPastoralId: eventPastoral.communityPastoralId,
            role: eventPastoral.role || null,
            isLeader: eventPastoral.isLeader,
            requiredPeople: pastoralSettingsMap.has(eventPastoral.communityPastoralId)
              ? pastoralSettingsMap.get(eventPastoral.communityPastoralId) || 0
              : Number(eventPastoral.requiredPeople || 0),
          })),
        },
      },
      include: {
        event: {
          select: {
            id: true,
            title: true,
            type: true,
            community: {
              select: {
                id: true,
                name: true,
                parish: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        pastorals: {
          where: this.getScopedSchedulePastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              select: {
                id: true,
                communityId: true,
                community: { select: { id: true, name: true } },
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: {
            isLeader: 'desc',
          },
        },
      },
    });

    return this.normalizeSchedulePayload(createdSchedule);
  }

  /**
   * Cria uma escala de serviço contínuo SEM evento (Fase 4.1).
   * Ancorada diretamente na comunidade + horário próprio.
   */
  async createStandaloneSchedule(dto: CreateStandaloneScheduleDto, currentUser: CurrentUser) {
    // Escala avulsa: date é só-dia (00:00Z do dia CIVIL da paróquia) e a hora
    // vem em startTime. O painel manda o datetime-local como instante (22:00
    // de 10/10 = 01:00Z de 11/10): o dia sai do fuso da paróquia e, sem
    // startTime, a hora sai do próprio instante (R3#45). Só-dia sem horário
    // vale o dia inteiro — hoje ainda pode.
    const normalized = normalizeStandaloneScheduleDate(dto.date, dto.startTime);
    if (!normalized) {
      throw new BadRequestException('Data da escala informada é inválida');
    }
    const { date: scheduleDate, startTime } = normalized;
    const now = new Date();
    const standaloneTime = { date: scheduleDate, startTime };
    const isPast = startTime
      ? scheduleStart(standaloneTime).getTime() < now.getTime()
      : scheduleCivilDay(standaloneTime) < todayYmd(now);
    if (isPast) {
      throw new BadRequestException('Não é possível criar escala em data e horário anteriores');
    }

    const inScope = await this.hierarchyService.isCommunityInScope(currentUser, dto.communityId);
    if (!inScope) {
      throw new ForbiddenException('Você não tem permissão para criar escalas nesta comunidade');
    }

    const pastoralSettings = dto.pastoralSettings ?? [];
    // Coordenador de pastoral: só quem coordena alguma pastoral cria escala
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);
    // Valida que as pastorais pertencem à comunidade e (para coordenador) ao seu escopo
    if (pastoralSettings.length) {
      const communityPastorals = await this.prisma.communityPastoral.findMany({
        where: { communityId: dto.communityId, deletedAt: null },
        select: { id: true },
      });
      const validIds = new Set(communityPastorals.map((cp) => cp.id));
      for (const setting of pastoralSettings) {
        if (!validIds.has(setting.communityPastoralId)) {
          throw new BadRequestException('Pastoral informada não pertence a esta comunidade');
        }
        if (scopedPastoralIds.length && !scopedPastoralIds.includes(setting.communityPastoralId)) {
          throw new ForbiddenException('Você não pode configurar vagas de outra pastoral');
        }
      }
    }

    const created = await this.prisma.schedule.create({
      data: {
        title: dto.title,
        description: dto.description ?? null,
        date: scheduleDate,
        communityId: dto.communityId,
        startTime,
        endTime: dto.endTime ?? null,
        location: dto.location ?? null,
        status: ScheduleStatus.OPEN,
        pastorals: {
          create: pastoralSettings.map((setting) => ({
            communityPastoralId: setting.communityPastoralId,
            requiredPeople: Number(setting.requiredPeople || 0),
          })),
        },
      },
      include: {
        community: { select: { id: true, name: true } },
        pastorals: {
          include: {
            communityPastoral: {
              select: { id: true, globalPastoral: { select: { id: true, name: true } } },
            },
          },
        },
      },
    });

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'CREATE',
      entity: 'Schedule',
      entityId: created.id,
      metadata: { standalone: true, communityId: dto.communityId },
    });

    return created;
  }

  async findAllSchedules(eventId?: string, currentUser?: CurrentUser, window?: DateWindow) {
    // Sem janela nem evento: todas as futuras e só os últimos meses do passado
    // (antes vinha o histórico inteiro, que cresce toda semana com a agenda fixa)
    const effectiveWindow =
      window ?? (eventId ? undefined : { from: new Date(Date.now() - DEFAULT_LIST_PAST_DAYS * 24 * 60 * 60 * 1000) });
    const { items } = await this.listSchedules(eventId, currentUser, effectiveWindow);
    return items;
  }

  /**
   * GET /schedules com `page` (eng-qualidade-05, contrato C6): mesmo escopo e
   * filtros do findAllSchedules, com total — `{ items, total, page, pageSize }`.
   */
  async findSchedulesPage(eventId: string | undefined, currentUser: CurrentUser | undefined, window: DateWindow | undefined, page: PageRequest) {
    const { items, total } = await this.listSchedules(eventId, currentUser, window, page);
    return { items, total: total ?? items.length, page: page.page, pageSize: page.pageSize };
  }

  private async listSchedules(eventId?: string, currentUser?: CurrentUser, window?: DateWindow, page?: PageRequest) {
    const hierarchyFilter = currentUser ? this.hierarchyService.applyScheduleFilter(currentUser) : noAccessWhere();
    const scopedPastoralIds =
      currentUser?.role === 'PASTORAL_COORDINATOR'
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    const assignmentWhere = this.getScopedAssignmentWhere(scopedPastoralIds);
    // Fiel/voluntário: só nome e função dos escalados (sem e-mail/telefone)
    const withContacts = canSeeScheduleContacts(currentUser, scopedPastoralIds);

    // Combina o filtro de escopo (pode conter OR para escalas com/sem evento)
    // com a exclusão de eventos arquivados — sem quebrar escalas standalone.
    const where: any = { deletedAt: null };
    const andConditions: any[] = [
      // Escala sem evento OU cujo evento não está arquivado
      { OR: [{ eventId: null }, { event: { deletedAt: null } }] },
    ];
    if (hierarchyFilter.OR) {
      andConditions.push({ OR: hierarchyFilter.OR });
    } else {
      Object.assign(where, hierarchyFilter);
    }
    if (eventId) {
      where.eventId = eventId;
    }
    // Janela from/to (C6): no banco, pela data da escala (índice em schedules.date)
    const dateFilter = dateWindowFilter(window);
    if (dateFilter) {
      andConditions.push({ date: dateFilter });
    }
    where.AND = andConditions;

    const total = page ? await this.prisma.schedule.count({ where }) : null;
    const schedules = await this.prisma.schedule.findMany({
      ...(page ? pageArgs(page) : {}),
      where,
      include: {
        event: {
          select: {
            id: true,
            title: true,
            type: true,
            community: {
              select: {
                id: true,
                name: true,
                parish: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        // Comunidade da própria escala (fallback para escala sem evento)
        community: {
          select: {
            id: true,
            name: true,
            parish: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        pastorals: {
          where: this.getScopedSchedulePastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              select: {
                id: true,
                communityId: true,
                community: { select: { id: true, name: true } },
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: {
            isLeader: 'desc',
          },
        },
        assignments: {
          where: assignmentWhere,
          include: {
            communityPastoral: {
              select: {
                id: true,
                community: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
            member: {
              select: withContacts
                ? {
                    id: true,
                    fullName: true,
                    email: true,
                    phone: true,
                    spouseId: true,
                  }
                : { id: true, fullName: true },
            },
          },
        },
        _count: {
          select: {
            assignments: true,
            // Total sem o filtro de pastoral (canManageWhole)
            pastorals: true,
          },
        },
      },
      // Com página, o id desempata escalas do mesmo dia (página estável)
      orderBy: page ? [{ date: 'asc' }, { id: 'asc' }] : { date: 'asc' },
    });

    const normalized = schedules.map((schedule) => ({
      ...this.normalizeSchedulePayload(schedule),
      canManageWhole: this.canManageWholeSchedule(currentUser, scopedPastoralIds, schedule),
    }));
    // Escalas de UM evento (?eventId) são do calendário (grátis — plan-routes);
    // a lista geral marca com cadeado as de comunidade sem o plano (M35)
    if (eventId || !currentUser) return { items: normalized, total };
    const items = await planMark(this.planAccess, currentUser, normalized, (schedule: any) => scheduleCommunityId(schedule));
    return { items, total };
  }

  async findOneSchedule(id: string, currentUser?: CurrentUser) {
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, id);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para acessar esta escala');
      }
    }

    const scopedPastoralIds =
      currentUser?.role === 'PASTORAL_COORDINATOR'
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    const assignmentWhere = this.getScopedAssignmentWhere(scopedPastoralIds);
    // Fiel/voluntário: só nome e função dos escalados (sem contato, foto,
    // cônjuge nem os pedidos de troca dos colegas)
    const withContacts = canSeeScheduleContacts(currentUser, scopedPastoralIds);

    const schedule = await this.prisma.schedule.findFirst({
      where: { id, deletedAt: null },
      include: {
        event: {
          include: {
            community: {
              select: {
                id: true,
                name: true,
                parish: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        // Comunidade da própria escala (fallback para escala sem evento)
        community: {
          select: {
            id: true,
            name: true,
            parish: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        pastorals: {
          where: this.getScopedSchedulePastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              select: {
                id: true,
                communityId: true,
                community: { select: { id: true, name: true } },
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: {
            isLeader: 'desc',
          },
        },
        assignments: {
          where: assignmentWhere,
          include: {
            communityPastoral: {
              select: {
                id: true,
                community: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
            member: {
              select: withContacts
                ? {
                    id: true,
                    fullName: true,
                    email: true,
                    phone: true,
                    photoUrl: true,
                    spouseId: true,
                    spouse: { select: { id: true, fullName: true } },
                  }
                : { id: true, fullName: true },
            },
            // Grupo escalado como unidade (pastorais por grupos)
            pastoralGroup: {
              select: { id: true, name: true },
            },
            // Pedidos de troca em aberto — destacados na gestão da escala
            // (só a coordenação; para o fiel, filtro que não casa com nada)
            swapRequests: {
              where: withContacts ? { status: 'PENDING' } : { id: '__none__' },
              select: { id: true, message: true, createdAt: true },
              orderBy: { createdAt: 'desc' },
            },
          },
          orderBy: {
            role: 'asc',
          },
        },
        _count: {
          select: {
            assignments: true,
            // Total sem o filtro de pastoral (canManageWhole)
            pastorals: true,
          },
        },
      },
    });

    if (!schedule) {
      throw new NotFoundException(`Escala com ID ${id} não encontrada`);
    }

    // Casais: marca se o cônjuge do escalado participa da MESMA pastoral da
    // atribuição (alertas de "sem o cônjuge" só fazem sentido nesse caso).
    const spousePairs = schedule.assignments
      .filter((a: any) => a.member?.spouseId && a.communityPastoralId)
      .map((a: any) => ({ spouseId: a.member.spouseId as string, pastoralId: a.communityPastoralId as string }));
    if (spousePairs.length > 0) {
      const memberships = await this.prisma.pastoralMember.findMany({
        where: {
          isActive: true,
          OR: spousePairs.map((pair) => ({
            memberId: pair.spouseId,
            communityPastoralId: pair.pastoralId,
          })),
        },
        select: { memberId: true, communityPastoralId: true },
      });
      const membershipSet = new Set(memberships.map((m) => `${m.memberId}|${m.communityPastoralId}`));
      for (const assignment of schedule.assignments as any[]) {
        assignment.spouseInSamePastoral =
          Boolean(assignment.member?.spouseId) &&
          Boolean(assignment.communityPastoralId) &&
          membershipSet.has(`${assignment.member.spouseId}|${assignment.communityPastoralId}`);
      }
    }

    // Casal escalado JUNTO na mesma escala: exposto para a UI rotular o par.
    // Quem recusou/expirou não está 'servindo' — fica fora do par.
    {
      const activeStatuses = new Set(['PENDING', 'CONFIRMED']);
      const scheduledMemberIds = new Set(
        (schedule.assignments as any[])
          .filter((a) => activeStatuses.has(a.status))
          .map((a) => a.member?.id)
          .filter(Boolean),
      );
      for (const assignment of schedule.assignments as any[]) {
        assignment.coupleWith =
          activeStatuses.has(assignment.status) &&
          assignment.member?.spouseId &&
          scheduledMemberIds.has(assignment.member.spouseId)
            ? assignment.member.spouse?.fullName ?? null
            : null;
      }
    }

    return {
      ...this.normalizeSchedulePayload(schedule),
      canManageWhole: this.canManageWholeSchedule(currentUser, scopedPastoralIds, schedule),
    };
  }

  async removeSchedule(id: string, currentUser?: CurrentUser) {
    await this.findOneSchedule(id, currentUser);

    // Validar acesso à escala
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, id);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para excluir esta escala');
      }
      await this.assertCanManageWholeSchedule(
        currentUser,
        id,
        'Esta escala tem outras pastorais. Peça à coordenação da comunidade para excluí-la.',
      );
    }

    const schedule = await this.prisma.schedule.findUnique({
      where: { id },
      select: {
        title: true,
        status: true,
        date: true,
        startTime: true,
        endTime: true,
        event: { select: { startDate: true, endDate: true } },
      },
    });

    // Soft delete: preserva atribuições, confirmações e histórico de presença
    const removed = await this.prisma.schedule.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    // A escala some de "Minhas escalas": quem ainda ia servir é avisado como no
    // cancelamento (escala já cancelada ou que já passou não avisa de novo)
    if (
      schedule &&
      schedule.status !== ScheduleStatus.CANCELLED &&
      scheduleCivilDay(schedule) >= todayYmd()
    ) {
      await this.notifyScheduleCancelled(id, schedule.title, schedule);
    }

    return removed;
  }

  /**
   * Ações sobre a escala INTEIRA (excluir, mudar a situação): o coordenador de
   * pastoral só age quando todas as pastorais da escala são coordenadas por
   * ele. Antes, coordenar uma delas (ou ser da comunidade da escala sem
   * pastoral) bastava para apagar ou cancelar a escala das outras pastorais.
   */
  private async assertCanManageWholeSchedule(currentUser: CurrentUser, scheduleId: string, message: string) {
    if (currentUser.role !== UserRole.PASTORAL_COORDINATOR) {
      return;
    }
    const coordinated = await this.requireCoordinatedPastoralIds(currentUser);
    const linked = await this.prisma.schedulePastoral.findMany({
      where: { scheduleId },
      select: { communityPastoralId: true },
    });
    if (!linked.length || linked.some((sp) => !coordinated.includes(sp.communityPastoralId))) {
      throw new ForbiddenException(message);
    }
  }

  /**
   * `canManageWhole` das leituras (BESC-05): o mesmo critério de
   * assertCanManageWholeSchedule, para o painel não oferecer excluir/mudar a
   * situação que a API recusaria. Para o coordenador de pastoral, as pastorais
   * da escala já vêm filtradas pelas que ele coordena; o total vem do _count.
   */
  private canManageWholeSchedule(
    currentUser: CurrentUser | undefined,
    scopedPastoralIds: string[],
    schedule: { pastorals?: unknown[]; _count?: { pastorals?: number } },
  ) {
    if (!currentUser || currentUser.role === UserRole.FAITHFUL) return false;
    if (currentUser.role !== UserRole.PASTORAL_COORDINATOR) return true;
    const total = schedule._count?.pastorals ?? 0;
    return scopedPastoralIds.length > 0 && total > 0 && (schedule.pastorals?.length ?? 0) === total;
  }

  // ========== ASSIGNMENTS ==========

  async createAssignment(
    createAssignmentDto: CreateAssignmentDto,
    currentUser?: CurrentUser,
    options?: { skipNotify?: boolean },
  ) {
    const {
      scheduleId,
      memberId,
      role,
      communityPastoralId,
    } = createAssignmentDto;
    // Coordenador de pastoral sem pastoral coordenada: negado (lista vazia não
    // pode virar "todas as pastorais da escala")
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);

    // Verificar se a escala existe (excluída não recebe convocação). O evento
    // entra para o início efetivo: escala de evento às 21:00 grava 00:00Z e,
    // sem ele, parecia só-dia do dia seguinte (R3#46)
    const schedule = await this.prisma.schedule.findFirst({
      where: { id: scheduleId, deletedAt: null },
      include: {
        event: { select: { startDate: true, endDate: true } },
        pastorals: {
          select: {
            communityPastoralId: true,
            requiredPeople: true,
          },
        },
      },
    });

    if (!schedule) {
      throw new NotFoundException(`Escala com ID ${scheduleId} não encontrada`);
    }

    if (schedule.status !== ScheduleStatus.OPEN) {
      throw new BadRequestException('Escala não está aberta para atribuição');
    }

    // Impedir atribuicao em escalas passadas (inicio efetivo: a Missa fixa de
    // hoje a noite, gravada 00:00Z, ainda aceita escalados pela manha)
    if (scheduleStart(schedule).getTime() < new Date().getTime()) {
      throw new BadRequestException('Não é possível adicionar membros em escalas com data/hora passada');
    }

    // Validar acesso à escala
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para adicionar membros a esta escala');
      }
    }

    // Verificar se o membro existe e esta ativo
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
    });

    if (!member) {
      throw new NotFoundException(`Membro com ID ${memberId} não encontrado`);
    }

    if (member.status !== 'ACTIVE') {
      throw new BadRequestException('Somente membros ativos podem ser escalados');
    }

    const schedulePastorals = schedule.pastorals || [];
    const hasEventPastorals = schedulePastorals.length > 0;
    // Sem pastoral vinculada não há o filtro "membro da pastoral": o membro
    // precisa ser da comunidade da escala (antes, qualquer membro do país)
    if (!hasEventPastorals) {
      await this.assertMemberBelongsToSchedule(memberId, scheduleId);
    }
    const requestedPastoralId = communityPastoralId?.trim() || '';
    const allowedPastoralIds = scopedPastoralIds.length
      ? schedulePastorals
          .map((schedulePastoral) => schedulePastoral.communityPastoralId)
          .filter((schedulePastoralId) => scopedPastoralIds.includes(schedulePastoralId))
      : schedulePastorals.map((schedulePastoral) => schedulePastoral.communityPastoralId);
    let resolvedCommunityPastoralId = requestedPastoralId || '';

    if (hasEventPastorals) {
      if (!requestedPastoralId && allowedPastoralIds.length === 1) {
        resolvedCommunityPastoralId = allowedPastoralIds[0];
      }

      if (requestedPastoralId && !schedulePastorals.some((ep) => ep.communityPastoralId === requestedPastoralId)) {
        throw new BadRequestException('Esta pastoral não está vinculada ao evento da escala');
      }

      if (
        requestedPastoralId &&
        scopedPastoralIds.length > 0 &&
        !allowedPastoralIds.includes(requestedPastoralId)
      ) {
        throw new ForbiddenException('Você não tem permissão para atribuir esta pastoral nesta escala');
      }

      if (!requestedPastoralId && allowedPastoralIds.length !== 1) {
        if (allowedPastoralIds.length === 0) {
          throw new ForbiddenException('Você não pode atribuir membros para pastoral sem permissão');
        }

        throw new BadRequestException(
          'Este evento possui mais de uma pastoral vinculada. Selecione a pastoral para esta atribuição',
        );
      }

      const pastoralMember = await this.prisma.pastoralMember.findFirst({
        where: {
          memberId,
          communityPastoralId: resolvedCommunityPastoralId,
          isActive: true,
        },
      });

      if (!pastoralMember) {
        throw new BadRequestException('Membro não pertence a esta pastoral');
      }

      const selectedPastoral = schedulePastorals.find(
        (schedulePastoral) => schedulePastoral.communityPastoralId === resolvedCommunityPastoralId,
      );
      const requiredPeople = Number(selectedPastoral?.requiredPeople || 0);

      // Pastoral que escala por GRUPOS: vagas contam grupos, não pessoas —
      // integrantes do grupo não disputam a capacidade individual.
      const pastoralFlags = await this.prisma.communityPastoral.findUnique({
        where: { id: resolvedCommunityPastoralId },
        select: { scheduleByGroup: true },
      });

      if (requiredPeople > 0 && !pastoralFlags?.scheduleByGroup) {
        // Quem recusou não ocupa vaga (o unique escala+membro impede repeti-lo)
        const assignedCount = await this.prisma.scheduleAssignment.count({
          where: {
            scheduleId,
            communityPastoralId: resolvedCommunityPastoralId,
            status: { in: SLOT_OCCUPYING_STATUSES },
          },
        });

        if (assignedCount >= requiredPeople) {
          throw new BadRequestException('Limite de membros atingido para esta pastoral nesta escala');
        }
      }
    } else if (requestedPastoralId) {
      throw new BadRequestException('Evento desta escala não possui pastorais vinculadas');
    }

    // Evitar duplicidade para o mesmo membro e mesma funcao
    const existingAssignment = await this.prisma.scheduleAssignment.findFirst({
      where: {
        scheduleId,
        memberId,
        role,
      },
    });

    if (existingAssignment) {
      throw new BadRequestException(
        `Membro já está atribuído a esta escala com a função ${role}`,
      );
    }

    const existingForSchedule = await this.prisma.scheduleAssignment.findFirst({
      where: {
        scheduleId,
        memberId,
      },
    });

    if (existingForSchedule) {
      throw new BadRequestException('Membro já foi adicionado nesta escala para outra função');
    }

    // Conflito GLOBAL (qualquer comunidade): avisa e exige confirmação explícita
    const globalConflicts = await this.scheduleConflicts.findConflicts([memberId], scheduleId);
    if (globalConflicts.length > 0 && !createAssignmentDto.overrideConflict) {
      throw new ConflictException({
        message: this.scheduleConflicts.summarize(globalConflicts),
        code: 'GLOBAL_CONFLICT',
        conflicts: globalConflicts,
      });
    }

    const createdAssignment = await this.prisma.scheduleAssignment.create({
      data: {
        role,
        scheduleId,
        memberId,
        ...(resolvedCommunityPastoralId
          ? {
              communityPastoralId: resolvedCommunityPastoralId,
            }
          : {}),
      },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            startTime: true,
            endTime: true,
            community: { select: { id: true, name: true } },
            // startDate/endDate: o rótulo do aviso decide o dia pela escala inteira
            event: {
              select: { startDate: true, endDate: true, community: { select: { id: true, name: true } } },
            },
          },
        },
        member: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
          },
        },
        communityPastoral: {
          select: {
            id: true,
            globalPastoral: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    // Override de conflito confirmado pelo coordenador: fica registrado
    if (globalConflicts.length > 0 && currentUser) {
      await this.auditService.log({
        actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
        action: 'CREATE',
        entity: 'ScheduleAssignment',
        entityId: createdAssignment.id,
        metadata: {
          conflictOverridden: true,
          conflicts: globalConflicts.map((conflict) => ({
            scheduleId: conflict.scheduleId,
            type: conflict.type,
            communityName: conflict.communityName,
          })),
        },
      });
    }

    // No lote a notificação é disparada depois do laço (em paralelo)
    if (!options?.skipNotify) {
      await this.notifyAssignmentCreated(createdAssignment);
    }

    return createdAssignment;
  }

  private async notifyAssignmentCreated(createdAssignment: CreatedAssignmentNotice) {
    const createdCommunity =
      createdAssignment.schedule.event?.community ?? createdAssignment.schedule.community ?? null;
    await this.notifyMember(
      createdAssignment.memberId,
      NotificationType.ASSIGNMENT_CREATED,
      'Nova escala',
      `Você foi escalado(a) para "${createdAssignment.schedule.title}"${createdCommunity ? ` · ${createdCommunity.name}` : ''} em ${this.formatDateLabel(createdAssignment.schedule)}${createdAssignment.schedule.startTime ? ` às ${createdAssignment.schedule.startTime}` : ''}.`,
      {
        kind: 'assignment-created',
        scheduleId: createdAssignment.scheduleId,
        assignmentId: createdAssignment.id,
        ...(createdCommunity ? { communityId: createdCommunity.id } : {}),
      },
    );
  }

  /**
   * Avisa quem saiu da escala por ação da coordenação (remoção ou
   * substituição). Não avisa quem já tinha recusado, escala cancelada ou que
   * já passou, nem quando a própria pessoa fez a remoção. Push SEM scheduleId:
   * o app 1.2.0 leva todo push com scheduleId à tela de coordenação, que o
   * voluntário não acessa. Nunca derruba a operação já concluída.
   */
  private async notifyAssignmentRemoved(
    assignment: { id: string; memberId: string; status: AssignmentStatus },
    schedule: ScheduleTimeInput & { title: string; status: ScheduleStatus },
    replaced: boolean,
    currentUser?: CurrentUser,
  ) {
    try {
      if (
        assignment.status === AssignmentStatus.DECLINED ||
        schedule.status === ScheduleStatus.CANCELLED ||
        scheduleCivilDay(schedule) < todayYmd()
      ) {
        return;
      }
      const member = await this.prisma.member.findUnique({
        where: { id: assignment.memberId },
        select: { userId: true },
      });
      if (currentUser && member?.userId === currentUser.id) {
        return;
      }
      const when = this.formatDateLabel(schedule);
      await this.notifyMember(
        assignment.memberId,
        NotificationType.TEAM_BROADCAST,
        'Alteração na escala',
        replaced
          ? `A coordenação colocou outra pessoa no seu lugar na escala "${schedule.title}" de ${when}. Você não está mais escalado(a) nela.`
          : `A coordenação retirou você da escala "${schedule.title}" de ${when}. Você não está mais escalado(a) nela.`,
        { kind: replaced ? 'assignment-replaced-out' : 'assignment-removed' },
      );
    } catch (error) {
      this.logger.warn(`Aviso de saída da escala (${assignment.id}) falhou: ${(error as Error).message}`);
    }
  }

  /**
   * Convoca de uma vez os membros de uma pastoral da escala (reunião de
   * pastoral, mutirão…). Cada membro passa pelas mesmas validações da
   * convocação individual; quem não puder entrar (já escalado, inativo,
   * conflito de horário, limite de vagas) volta em `skipped` com o motivo,
   * sem abortar os demais.
   */
  async createAssignmentsBulk(scheduleId: string, dto: BulkAssignmentsDto, currentUser?: CurrentUser) {
    const schedule = await this.prisma.schedule.findFirst({
      where: { id: scheduleId, deletedAt: null },
      select: {
        id: true,
        status: true,
        date: true,
        startTime: true,
        endTime: true,
        event: { select: { startDate: true, endDate: true } },
        pastorals: { select: { communityPastoralId: true } },
      },
    });
    if (!schedule) {
      throw new NotFoundException(`Escala com ID ${scheduleId} não encontrada`);
    }
    // As mesmas regras da convocação individual, mas ANTES do laço: um lote
    // inteiro "pulado" não pode parecer sucesso
    if (schedule.status !== ScheduleStatus.OPEN) {
      throw new BadRequestException('Escala não está aberta para convocação');
    }
    // Início efetivo (como na convocação individual): a Missa fixa de hoje à
    // noite grava 00:00Z e ainda aceita convocação pela manhã
    if (scheduleStart(schedule).getTime() < Date.now()) {
      throw new BadRequestException('Não é possível convocar para uma escala com data/hora passada');
    }
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para adicionar membros a esta escala');
      }
    }

    // Coordenador de pastoral: só as pastorais que COORDENA (o token traz todas
    // as que ele frequenta; ser membro do coral não autoriza convocar o coral)
    const schedulePastoralIds = schedule.pastorals.map((sp) => sp.communityPastoralId);
    let allowedPastoralIds = schedulePastoralIds;
    if (currentUser?.role === 'PASTORAL_COORDINATOR') {
      const coordinated = await this.hierarchyService.getUserPastoralIds(currentUser.id, true);
      allowedPastoralIds = schedulePastoralIds.filter((id) => coordinated.includes(id));
      if (!allowedPastoralIds.length) {
        throw new ForbiddenException('Você não coordena nenhuma pastoral desta escala');
      }
    }
    const communityPastoralId = dto.communityPastoralId?.trim() || (allowedPastoralIds.length === 1 ? allowedPastoralIds[0] : '');
    if (!communityPastoralId) {
      throw new BadRequestException(
        allowedPastoralIds.length === 0
          ? 'A escala não tem pastoral vinculada'
          : 'Esta escala tem mais de uma pastoral. Informe qual pastoral convocar',
      );
    }
    if (!allowedPastoralIds.includes(communityPastoralId)) {
      throw new ForbiddenException('Você não pode convocar esta pastoral nesta escala');
    }
    const pastoralFlags = await this.prisma.communityPastoral.findUnique({
      where: { id: communityPastoralId },
      select: { scheduleByGroup: true },
    });
    if (pastoralFlags?.scheduleByGroup) {
      throw new BadRequestException('Esta pastoral escala por grupos/equipes — use a escalação de grupo');
    }

    const alreadyAssigned = new Set(
      (await this.prisma.scheduleAssignment.findMany({ where: { scheduleId }, select: { memberId: true } })).map((a) => a.memberId),
    );
    const pastoralMembers = await this.prisma.pastoralMember.findMany({
      where: {
        communityPastoralId,
        isActive: true,
        leftAt: null,
        member: { deletedAt: null, status: 'ACTIVE', ...(dto.memberIds?.length ? { id: { in: dto.memberIds } } : {}) },
      },
      select: { memberId: true, member: { select: { fullName: true } } },
      orderBy: { member: { fullName: 'asc' } },
    });

    const created: { memberId: string; fullName: string; assignmentId: string }[] = [];
    const skipped: { memberId: string; fullName: string; reason: string; conflict?: boolean }[] = [];
    const toNotify: CreatedAssignmentNotice[] = [];
    let capReached = false;
    for (const pm of pastoralMembers) {
      const fullName = pm.member.fullName;
      if (alreadyAssigned.has(pm.memberId)) {
        skipped.push({ memberId: pm.memberId, fullName, reason: 'já está nesta escala' });
        continue;
      }
      if (capReached) {
        skipped.push({ memberId: pm.memberId, fullName, reason: 'limite de vagas da pastoral atingido' });
        continue;
      }
      try {
        const assignment = await this.createAssignment(
          { scheduleId, memberId: pm.memberId, role: dto.role, communityPastoralId, overrideConflict: dto.overrideConflict },
          currentUser,
          { skipNotify: true },
        );
        created.push({ memberId: pm.memberId, fullName, assignmentId: assignment.id });
        toNotify.push(assignment);
      } catch (error: any) {
        if (!(error instanceof HttpException)) {
          // Falha de infraestrutura (banco, rede): não vaza detalhe interno ao toast
          this.logger.error(`Convocação em lote: falha ao escalar ${pm.memberId} na escala ${scheduleId}`, error?.stack ?? String(error));
          skipped.push({ memberId: pm.memberId, fullName, reason: 'erro interno ao escalar' });
          continue;
        }
        const response = error.getResponse();
        const message: string =
          (typeof response === 'object' && response && (response as any).message) || error.message || 'não foi possível escalar';
        if (/limite de membros/i.test(message)) capReached = true;
        const isConflict = typeof response === 'object' && !!response && (response as any).code === 'GLOBAL_CONFLICT';
        skipped.push({
          memberId: pm.memberId,
          fullName,
          reason: isConflict ? `conflito de horário: ${message}` : message,
          ...(isConflict ? { conflict: true } : {}),
        });
      }
    }

    // Avisos em paralelo, fora do laço (push/e-mail não seguram a resposta por membro)
    await Promise.allSettled(toNotify.map((assignment) => this.notifyAssignmentCreated(assignment)));

    // Membros informados que não pertencem (mais) à pastoral
    if (dto.memberIds?.length) {
      const known = new Set(pastoralMembers.map((pm) => pm.memberId));
      for (const memberId of dto.memberIds) {
        if (!known.has(memberId)) skipped.push({ memberId, fullName: 'membro desconhecido', reason: 'não é membro ativo desta pastoral' });
      }
    }

    return { scheduleId, communityPastoralId, role: dto.role, total: pastoralMembers.length, created, skipped };
  }

  async findAllAssignments(scheduleId?: string, memberId?: string, currentUser?: CurrentUser) {
    // Negar por padrão: rota sempre autenticada; sem usuário não há escopo
    if (!currentUser) {
      return [];
    }

    const scopedPastoralIds =
      currentUser.role === 'PASTORAL_COORDINATOR'
        ? await this.getScopedPastoralIds(currentUser)
        : [];

    // Fiel/voluntário (e coordenador de pastoral que não coordena nenhuma):
    // com scheduleId, a equipe da escala (se tiver acesso a ela) só com nome e
    // função; sem scheduleId, apenas as próprias atribuições.
    if (!canSeeScheduleContacts(currentUser, scopedPastoralIds)) {
      return this.findAssignmentsForBaseRole(currentUser, scheduleId);
    }
    const where: any = {};
    const andConditions: any[] = [];

    if (scheduleId) {
      where.scheduleId = scheduleId;
    }

    if (memberId) {
      where.memberId = memberId;
    }

    if (!scopedPastoralIds.length) {
      // Escopo hierárquico da escala para TODA a coordenação (antes, quem não
      // era coordenador de pastoral via as atribuições do país inteiro)
      andConditions.push({ schedule: this.hierarchyService.applyScheduleFilter(currentUser) });
    }

    if (scopedPastoralIds.length) {
      where.schedule = {
        pastorals: {
          some: {
            communityPastoralId: {
              in: scopedPastoralIds,
            },
          },
        },
      };
      where.OR = [
        {
          communityPastoralId: {
            in: scopedPastoralIds,
          },
        },
        {
          member: {
            pastoralMemberships: {
              some: {
                communityPastoralId: {
                  in: scopedPastoralIds,
                },
                isActive: true,
              },
            },
          },
        },
      ];
    }

    if (andConditions.length) {
      where.AND = andConditions;
    }

    return this.prisma.scheduleAssignment.findMany({
      where,
      include: {
        schedule: {
          include: {
            event: {
              select: {
                id: true,
                title: true,
                type: true,
              },
            },
          },
        },
        member: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      // Sem escala informada: as 500 mais recentes (a lista cresce sem fim)
      ...(scheduleId ? {} : { take: 500 }),
    });
  }

  /**
   * GET /schedules/assignments/all para fiel/voluntário (achado C5).
   * - com scheduleId: a equipe da escala (tela "Equipe" do app), exigindo
   *   acesso à escala, e só com nome/função/status — sem contatos;
   * - sem scheduleId: apenas as atribuições do próprio membro.
   */
  private async findAssignmentsForBaseRole(currentUser: CurrentUser, scheduleId?: string) {
    const basicInclude = {
      schedule: {
        select: {
          id: true,
          title: true,
          date: true,
          startTime: true,
          endTime: true,
          status: true,
          event: { select: { id: true, title: true, type: true } },
        },
      },
      member: { select: { id: true, fullName: true } },
    } as const;

    const member = await this.prisma.member.findFirst({
      where: { userId: currentUser.id, deletedAt: null },
      select: { id: true },
    });

    if (scheduleId) {
      // Quem está escalado vê a própria equipe mesmo servindo fora da
      // comunidade principal (capela/comunidade secundária, onde o escopo
      // hierárquico não alcança); os demais precisam de acesso à escala.
      const servesInSchedule = member
        ? !!(await this.prisma.scheduleAssignment.findFirst({
            where: { scheduleId, memberId: member.id },
            select: { id: true },
          }))
        : false;
      const hasAccess =
        servesInSchedule ||
        (await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId));
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para acessar esta escala');
      }
      return this.prisma.scheduleAssignment.findMany({
        where: { scheduleId },
        include: basicInclude,
        orderBy: { createdAt: 'desc' },
      });
    }

    if (!member) {
      return [];
    }

    return this.prisma.scheduleAssignment.findMany({
      where: { memberId: member.id },
      include: basicInclude,
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOneAssignment(id: string, currentUser?: CurrentUser) {
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToAssignment(currentUser.id, id);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para acessar esta atribuição');
      }
    }

    // Contatos só para a coordenação (mesma regra de GET /schedules/:id); antes
    // `member: true` devolvia o cadastro inteiro (CPF, endereço, saúde...)
    const scopedPastoralIds =
      currentUser?.role === UserRole.PASTORAL_COORDINATOR
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    const withContacts = canSeeScheduleContacts(currentUser, scopedPastoralIds);

    const assignment = await this.prisma.scheduleAssignment.findUnique({
      where: { id },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            startTime: true,
            endTime: true,
            status: true,
            eventId: true,
            communityId: true,
            event: {
              select: { id: true, title: true, type: true, startDate: true, communityId: true },
            },
          },
        },
        member: {
          select: withContacts ? ASSIGNMENT_MEMBER_CONTACT_SELECT : ASSIGNMENT_MEMBER_NAME_SELECT,
        },
        communityPastoral: {
          select: {
            id: true,
            communityId: true,
            globalPastoral: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
    });

    if (!assignment) {
      throw new NotFoundException(`Atribuição com ID ${id} não encontrada`);
    }

    return assignment;
  }

  async removeAssignment(id: string, currentUser?: CurrentUser) {
    const assignment = await this.findOneAssignment(id, currentUser);

    // Validar acesso à escala
    if (currentUser && assignment.scheduleId) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, assignment.scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para remover membros desta escala');
      }
    }

    const removed = await this.prisma.scheduleAssignment.delete({
      where: { id },
    });

    await this.notifyAssignmentRemoved(assignment, assignment.schedule, false, currentUser);

    return removed;
  }

  async replaceAssignment(
    id: string,
    newMemberId: string,
    currentUser?: CurrentUser,
    overrideConflict?: boolean,
  ) {
    const assignment = await this.findOneAssignment(id, currentUser);
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);

    if (assignment.checkedIn) {
      throw new BadRequestException('Não é possível substituir um membro após o check-in');
    }

    if (assignment.memberId === newMemberId) {
      throw new BadRequestException('Selecione um membro diferente para a substituição');
    }

    const schedule = await this.prisma.schedule.findUnique({
      where: { id: assignment.scheduleId },
      include: {
        // Início efetivo da escala de evento (R3#46)
        event: { select: { startDate: true, endDate: true } },
        pastorals: {
          select: {
            communityPastoralId: true,
            requiredPeople: true,
          },
        },
      },
    });

    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }

    if (schedule.status !== ScheduleStatus.OPEN) {
      throw new BadRequestException('Escala não está aberta para substituição');
    }

    if (scheduleStart(schedule).getTime() < new Date().getTime()) {
      throw new BadRequestException('Não é possível substituir membros em escalas com data/hora passada');
    }

    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, assignment.scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para substituir membros nesta escala');
      }
    }

    const member = await this.prisma.member.findUnique({
      where: { id: newMemberId },
    });

    if (!member) {
      throw new NotFoundException('Membro não encontrado');
    }

    if (member.status !== 'ACTIVE') {
      throw new BadRequestException('Somente membros ativos podem ser escalados');
    }

    const schedulePastorals = schedule.pastorals || [];
    const hasEventPastorals = schedulePastorals.length > 0;
    // Substituto sem pastoral para validar: precisa ser da comunidade da escala
    if (!hasEventPastorals) {
      await this.assertMemberBelongsToSchedule(newMemberId, assignment.scheduleId);
    }
    const requestedPastoralId = assignment.communityPastoralId?.trim() || '';
    const allowedPastoralIds = scopedPastoralIds.length
      ? schedulePastorals
          .map((schedulePastoral) => schedulePastoral.communityPastoralId)
          .filter((schedulePastoralId) => scopedPastoralIds.includes(schedulePastoralId))
      : schedulePastorals.map((schedulePastoral) => schedulePastoral.communityPastoralId);
    let resolvedCommunityPastoralId = requestedPastoralId || '';

    if (hasEventPastorals) {
      if (!requestedPastoralId && allowedPastoralIds.length === 1) {
        resolvedCommunityPastoralId = allowedPastoralIds[0];
      }

      if (requestedPastoralId && !schedulePastorals.some((ep) => ep.communityPastoralId === requestedPastoralId)) {
        throw new BadRequestException('Esta pastoral não está vinculada ao evento da escala');
      }

      if (
        requestedPastoralId &&
        scopedPastoralIds.length > 0 &&
        !allowedPastoralIds.includes(requestedPastoralId)
      ) {
        throw new ForbiddenException('Você não tem permissão para substituir esta pastoral nesta escala');
      }

      if (!requestedPastoralId && allowedPastoralIds.length !== 1) {
        if (allowedPastoralIds.length === 0) {
          throw new ForbiddenException('Você não pode atribuir membros para pastoral sem permissão');
        }

        throw new BadRequestException(
          'Este evento possui mais de uma pastoral vinculada. Selecione a pastoral para esta atribuição',
        );
      }

      const pastoralMember = await this.prisma.pastoralMember.findFirst({
        where: {
          memberId: newMemberId,
          communityPastoralId: resolvedCommunityPastoralId,
          isActive: true,
        },
      });

      if (!pastoralMember) {
        throw new BadRequestException('Membro não pertence a esta pastoral');
      }

      const selectedPastoral = schedulePastorals.find(
        (schedulePastoral) => schedulePastoral.communityPastoralId === resolvedCommunityPastoralId,
      );
      const requiredPeople = Number(selectedPastoral?.requiredPeople || 0);

      // Pastoral que escala por GRUPOS: vagas contam grupos, não pessoas —
      // integrantes do grupo não disputam a capacidade individual.
      const pastoralFlags = await this.prisma.communityPastoral.findUnique({
        where: { id: resolvedCommunityPastoralId },
        select: { scheduleByGroup: true },
      });

      if (requiredPeople > 0 && !pastoralFlags?.scheduleByGroup) {
        const assignedCount = await this.prisma.scheduleAssignment.count({
          where: {
            scheduleId: assignment.scheduleId,
            communityPastoralId: resolvedCommunityPastoralId,
            status: { in: SLOT_OCCUPYING_STATUSES },
            NOT: {
              id,
            },
          },
        });

        if (assignedCount >= requiredPeople) {
          throw new BadRequestException('Limite de membros atingido para esta pastoral nesta escala');
        }
      }
    } else if (requestedPastoralId) {
      throw new BadRequestException('Evento desta escala não possui pastorais vinculadas');
    }

    const existingAssignment = await this.prisma.scheduleAssignment.findFirst({
      where: {
        scheduleId: assignment.scheduleId,
        memberId: newMemberId,
        role: assignment.role,
        NOT: {
          id,
        },
      },
    });

    if (existingAssignment) {
      throw new BadRequestException(
        `Membro já está atribuído a esta escala com a função ${assignment.role}`,
      );
    }

    const existingForSchedule = await this.prisma.scheduleAssignment.findFirst({
      where: {
        scheduleId: assignment.scheduleId,
        memberId: newMemberId,
        NOT: {
          id,
        },
      },
    });

    if (existingForSchedule) {
      throw new BadRequestException('Membro já foi adicionado nesta escala para outra função');
    }

    // Conflito GLOBAL (qualquer comunidade) do substituto
    const globalConflicts = await this.scheduleConflicts.findConflicts(
      [newMemberId],
      assignment.scheduleId,
    );
    if (globalConflicts.length > 0 && !overrideConflict) {
      throw new ConflictException({
        message: this.scheduleConflicts.summarize(globalConflicts),
        code: 'GLOBAL_CONFLICT',
        conflicts: globalConflicts,
      });
    }

    const newAssignment = await this.prisma.$transaction(async (tx) => {
      await tx.scheduleAssignment.delete({
        where: { id },
      });

      return tx.scheduleAssignment.create({
        data: {
          role: assignment.role,
          scheduleId: assignment.scheduleId,
          memberId: newMemberId,
          ...(resolvedCommunityPastoralId
            ? {
                communityPastoralId: resolvedCommunityPastoralId,
              }
            : {}),
        },
        include: {
          schedule: {
            select: {
              id: true,
              title: true,
              date: true,
              startTime: true,
              endTime: true,
              // Comunidade e início do evento: rótulo e comunidade do aviso
              community: { select: { id: true, name: true } },
              event: {
                select: { startDate: true, endDate: true, community: { select: { id: true, name: true } } },
              },
            },
          },
          member: {
            select: {
              id: true,
              fullName: true,
              email: true,
              phone: true,
            },
          },
          communityPastoral: {
            select: {
              id: true,
              globalPastoral: {
                select: {
                  id: true,
                  name: true,
                },
              },
            },
          },
        },
      });
    });

    if (globalConflicts.length > 0 && currentUser) {
      await this.auditService.log({
        actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
        action: 'UPDATE',
        entity: 'ScheduleAssignment',
        entityId: newAssignment.id,
        metadata: {
          conflictOverridden: true,
          replacedAssignmentId: id,
          conflicts: globalConflicts.map((conflict) => ({
            scheduleId: conflict.scheduleId,
            type: conflict.type,
            communityName: conflict.communityName,
          })),
        },
      });
    }

    const replacedCommunity =
      (newAssignment.schedule as any).event?.community ??
      (newAssignment.schedule as any).community ??
      null;
    await this.notifyMember(
      newMemberId,
      NotificationType.ASSIGNMENT_REPLACED,
      'Você foi escalado(a)',
      `Você foi escalado(a) para "${newAssignment.schedule.title}"${replacedCommunity ? ` · ${replacedCommunity.name}` : ''} em ${this.formatDateLabel(newAssignment.schedule)} (substituição).`,
      {
        kind: 'assignment-replaced',
        scheduleId: assignment.scheduleId,
        assignmentId: newAssignment.id,
        ...(replacedCommunity ? { communityId: replacedCommunity.id } : {}),
      },
    );
    await this.notifyAssignmentRemoved(assignment, schedule, true, currentUser);

    return newAssignment;
  }

  // ========== CHECK-IN ==========

  async checkIn(id: string, currentUser?: CurrentUser) {
    const assignment = await this.findOneAssignment(id, currentUser);

    // Validar permissão para fazer check-in
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToAssignment(currentUser.id, id);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para fazer check-in nesta escala');
      }
    }

    if (assignment.checkedIn) {
      throw new BadRequestException('Check-in já realizado');
    }

    if (assignment.status !== 'CONFIRMED') {
      throw new BadRequestException('A atribuição precisa estar confirmada antes do check-in');
    }

    return this.prisma.scheduleAssignment.update({
      where: { id },
      data: {
        checkedIn: true,
        checkedInAt: new Date(),
      },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            startTime: true,
            community: { select: { id: true, name: true } },
            event: { select: { community: { select: { id: true, name: true } } } },
          },
        },
        member: {
          select: {
            id: true,
            fullName: true,
          },
        },
      },
    });
  }

  async undoCheckIn(id: string, currentUser?: CurrentUser) {
    const assignment = await this.findOneAssignment(id, currentUser);

    // Validar permissão para desfazer check-in
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToAssignment(currentUser.id, id);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para desfazer check-in nesta escala');
      }
    }

    if (!assignment.checkedIn) {
      throw new BadRequestException('Check-in não foi realizado');
    }

    return this.prisma.scheduleAssignment.update({
      where: { id },
      data: {
        checkedIn: false,
        checkedInAt: null,
      },
    });
  }

  // ========== MEMBROS ELEGÍVEIS ==========

  /**
   * Busca membros elegíveis para uma escala baseado nas pastorais vinculadas ao evento
   * Se o evento tiver pastorais vinculadas, retorna apenas membros dessas pastorais
   * Se não tiver pastorais vinculadas, retorna todos os membros da comunidade do evento
   */
  async findEligibleMembers(eventId: string, currentUser?: CurrentUser) {
    // Lista de contatos (e-mail/telefone/cônjuge) para montar a escala: só a
    // coordenação com GESTÃO sobre o evento (antes bastava "ver" o evento — o
    // fiel recebia os contatos da comunidade). Negar por padrão.
    if (!currentUser?.id || !isRoleAtLeast(currentUser.role, UserRole.PASTORAL_COORDINATOR)) {
      throw new ForbiddenException('Somente a coordenacao pode consultar os membros elegiveis');
    }

    // Coordenador de pastoral: só as pastorais que COORDENA (não basta participar)
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);

    const canManage = await this.hierarchyService.canManageEvent(currentUser.id, eventId);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para gerenciar este evento');
    }

    // Buscar o evento com suas pastorais vinculadas
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        eventPastorals: {
          where: this.getScopedEventPastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              include: {
                members: {
                  where: { isActive: true },
                  include: {
                    member: {
                      select: {
                        id: true,
                        fullName: true,
                        email: true,
                        phone: true,
                        photoUrl: true,
                        status: true,
                        spouseId: true,
                        spouse: { select: { id: true, fullName: true } },
                      },
                    },
                  },
                },
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} não encontrado`);
    }

    // Se o evento tem pastorais vinculadas, retornar membros dessas pastorais
    if (event.eventPastorals && event.eventPastorals.length > 0) {
      const membersMap = new Map();
      const pastoralInfo: any[] = [];

      for (const ep of event.eventPastorals) {
        const pastoral = ep.communityPastoral;
        const pastoralName = pastoral.globalPastoral?.name || 'Pastoral';
        
        pastoralInfo.push({
          id: pastoral.id,
          name: pastoralName,
          role: ep.role,
          isLeader: ep.isLeader,
        });

        for (const pm of pastoral.members) {
          if (pm.member.status === 'ACTIVE') {
            if (!membersMap.has(pm.member.id)) {
              membersMap.set(pm.member.id, {
                ...pm.member,
                pastorals: [{ name: pastoralName, role: pm.role }],
              });
            } else {
              const existing = membersMap.get(pm.member.id);
              existing.pastorals.push({ name: pastoralName, role: pm.role });
            }
          }
        }
      }

      return {
        eventId: event.id,
        eventTitle: event.title,
        community: event.community,
        pastorals: pastoralInfo,
        hasPastorals: true,
        members: Array.from(membersMap.values()),
      };
    }

    if (scopedPastoralIds.length) {
      return {
        eventId: event.id,
        eventTitle: event.title,
        community: event.community,
        pastorals: [],
        hasPastorals: false,
        members: [],
      };
    }

    // Se não tem pastorais vinculadas, retornar todos os membros ativos da comunidade
    const members = await this.prisma.member.findMany({
      where: {
        communityId: event.communityId,
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: {
        id: true,
        fullName: true,
        email: true,
        phone: true,
        photoUrl: true,
        status: true,
      },
      orderBy: {
        fullName: 'asc',
      },
    });

    return {
      eventId: event.id,
      eventTitle: event.title,
      community: event.community,
      pastorals: [],
      hasPastorals: false,
      members: members.map(m => ({ ...m, pastorals: [] })),
    };
  }

  async findScheduleCandidates(scheduleId: string, currentUser?: CurrentUser) {
    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para acessar esta escala');
      }
    }

    // Candidatos trazem contatos: coordenador de pastoral só com pastoral
    // coordenada (lista vazia não pode virar "todas as pastorais")
    const scopedPastoralIds = await this.requireCoordinatedPastoralIds(currentUser);
    const assignmentWhere = this.getScopedAssignmentWhere(scopedPastoralIds);

    const schedule = await this.prisma.schedule.findUnique({
      where: { id: scheduleId },
      include: {
        event: {
          include: {
            community: {
              select: {
                id: true,
                name: true,
                parish: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        // Comunidade própria (escala sem evento — Fase 4.1)
        community: {
          select: { id: true, name: true, parish: { select: { id: true, name: true } } },
        },
        pastorals: {
          where: this.getScopedSchedulePastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              include: {
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
                members: {
                  where: { isActive: true },
                  include: {
                    member: {
                      select: {
                        id: true,
                        fullName: true,
                        email: true,
                        phone: true,
                        photoUrl: true,
                        status: true,
                        spouseId: true,
                        spouse: { select: { id: true, fullName: true } },
                      },
                    },
                  },
                },
              },
            },
          },
          orderBy: {
            isLeader: 'desc',
          },
        },
        assignments: {
          where: assignmentWhere,
          include: {
            member: {
              select: {
                id: true,
                fullName: true,
              },
            },
            communityPastoral: {
              select: {
                id: true,
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }

    // Resumo do "evento" null-safe: usa o evento quando existe; senão, os dados
    // próprios da escala sem evento (Fase 4.1).
    const eventSummary = schedule.event
      ? {
          id: schedule.event.id,
          title: schedule.event.title,
          type: schedule.event.type,
          location: schedule.event.location,
          community: schedule.event.community,
        }
      : {
          id: null,
          title: schedule.title,
          type: null,
          location: schedule.location,
          community: schedule.community,
        };

    const membersMap = new Map<string, any>();
    const pastoralSummaries = (schedule.pastorals || []).map((schedulePastoral) => {
      const assignedCount = schedule.assignments.filter(
        (assignment) =>
          assignment.communityPastoralId === schedulePastoral.communityPastoralId &&
          SLOT_OCCUPYING_STATUSES.includes(assignment.status),
      ).length;
      const requiredPeople = Number(schedulePastoral.requiredPeople || 0);

      return {
        id: schedulePastoral.communityPastoral.id,
        communityPastoralId: schedulePastoral.communityPastoralId,
        name: schedulePastoral.communityPastoral.globalPastoral?.name || 'Pastoral',
        role: schedulePastoral.role,
        isLeader: schedulePastoral.isLeader,
        requiredPeople,
        assignedCount,
        remainingPeople: requiredPeople > 0 ? Math.max(requiredPeople - assignedCount, 0) : null,
        // Regra de escala da pastoral: casais servem juntos
        scheduleCouplesTogether: schedulePastoral.communityPastoral.scheduleCouplesTogether ?? false,
        // Regra de escala: esta pastoral escala grupos/equipes
        scheduleByGroup: (schedulePastoral.communityPastoral as any).scheduleByGroup ?? false,
      };
    });

    // Grupos das pastorais "por grupo" (contagem de membros e líder) para o
    // coordenador escalar a EQUIPE como unidade.
    const groupPastoralIds = (schedule.pastorals || [])
      .filter((sp) => (sp.communityPastoral as any).scheduleByGroup)
      .map((sp) => sp.communityPastoralId);
    const assignedGroupIds = new Set(
      (schedule.assignments as any[])
        .map((assignment) => assignment.pastoralGroupId)
        .filter((id: string | null): id is string => Boolean(id)),
    );
    const groups = groupPastoralIds.length
      ? (
          await this.prisma.pastoralGroup.findMany({
            where: {
              communityPastoralId: { in: groupPastoralIds },
              deletedAt: null,
              status: 'ACTIVE',
            },
            include: {
              members: {
                where: { isActive: true },
                select: { role: true, member: { select: { fullName: true } } },
              },
            },
            orderBy: { name: 'asc' },
          })
        ).map((group) => ({
          id: group.id,
          name: group.name,
          communityPastoralId: group.communityPastoralId,
          membersCount: group.members.length,
          leaderName:
            group.members.find((m) => /coorden|coordin|l[íi]der/i.test(m.role || ''))?.member.fullName ||
            null,
          alreadyAssigned: assignedGroupIds.has(group.id),
        }))
      : [];

    if (schedule.pastorals.length > 0) {
      for (const schedulePastoral of schedule.pastorals) {
        const pastoral = schedulePastoral.communityPastoral;
        const pastoralName = pastoral.globalPastoral?.name || 'Pastoral';

        for (const pastoralMember of pastoral.members) {
          if (pastoralMember.member.status !== 'ACTIVE') {
            continue;
          }

          if (!membersMap.has(pastoralMember.member.id)) {
            membersMap.set(pastoralMember.member.id, {
              ...pastoralMember.member,
              pastorals: [],
            });
          }

          membersMap.get(pastoralMember.member.id).pastorals.push({
            id: pastoral.id,
            communityPastoralId: pastoral.id,
            name: pastoralName,
            role: pastoralMember.role,
            eventRole: schedulePastoral.role,
            isLeader: schedulePastoral.isLeader,
          });
        }
      }
    } else if (!scopedPastoralIds.length) {
      const scheduleCommunityId = schedule.event?.communityId ?? schedule.communityId;
      const members = scheduleCommunityId
        ? await this.prisma.member.findMany({
            where: {
              communityId: scheduleCommunityId,
              status: 'ACTIVE',
              deletedAt: null,
            },
            select: {
              id: true,
              fullName: true,
              email: true,
              phone: true,
              photoUrl: true,
              spouseId: true,
              spouse: { select: { id: true, fullName: true } },
            },
            orderBy: {
              fullName: 'asc',
            },
          })
        : [];

      for (const member of members) {
        membersMap.set(member.id, {
          ...member,
          pastorals: [],
        });
      }
    }

    const candidateIds = Array.from(membersMap.keys());

    if (!candidateIds.length) {
      return {
        scheduleId: schedule.id,
        startTime: (schedule as any).startTime ?? null,
        title: schedule.title,
        date: schedule.date,
        event: eventSummary,
        pastorals: pastoralSummaries,
        groups,
        hasPastorals: schedule.pastorals.length > 0,
        availabilityFeatureEnabled: false,
        members: [],
      };
    }

    // startTime/endTime entram na janela: escala da agenda fixa não tem evento
    const currentWindow = this.getScheduleWindow({
      date: schedule.date,
      startTime: schedule.startTime,
      endTime: schedule.endTime,
      event: schedule.event,
    });
    const currentDay = scheduleCivilDay(schedule);
    // Histórico "recente" (faltas, presença, carga) e conflitos futuros: não
    // precisa de todas as escalas desde sempre de cada candidato
    const historyFrom = new Date(Date.now() - CANDIDATE_HISTORY_DAYS * 24 * 60 * 60 * 1000);
    const [relatedAssignments, availabilityRules, availabilityExceptions] = await Promise.all([
      this.prisma.scheduleAssignment.findMany({
        where: {
          memberId: {
            in: candidateIds,
          },
          schedule: { deletedAt: null, date: { gte: historyFrom } },
        },
        include: {
          schedule: {
            include: {
              event: {
                select: {
                  id: true,
                  title: true,
                  startDate: true,
                  endDate: true,
                  location: true,
                  community: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: {
          schedule: {
            date: 'desc',
          },
        },
      }),
      this.prisma.memberAvailabilityRule.findMany({
        where: {
          memberId: {
            in: candidateIds,
          },
          isActive: true,
        },
        select: {
          memberId: true,
          dayOfWeek: true,
          startMinutes: true,
          endMinutes: true,
          isActive: true,
          notes: true,
        },
      }),
      this.prisma.memberAvailabilityException.findMany({
        where: {
          memberId: {
            in: candidateIds,
          },
          endDate: {
            gte: currentWindow.start,
          },
          startDate: {
            lte: currentWindow.end,
          },
        },
        select: {
          memberId: true,
          startDate: true,
          endDate: true,
          notes: true,
        },
      }),
    ]);
    const availabilityRulesByMember = availabilityRules.reduce<Map<string, typeof availabilityRules>>(
      (acc, rule) => {
        const current = acc.get(rule.memberId) || [];
        current.push(rule);
        acc.set(rule.memberId, current);
        return acc;
      },
      new Map(),
    );
    const availabilityExceptionsByMember = availabilityExceptions.reduce<
      Map<string, typeof availabilityExceptions>
    >((acc, item) => {
      const current = acc.get(item.memberId) || [];
      current.push(item);
      acc.set(item.memberId, current);
      return acc;
    }, new Map());
    const now = new Date();
    const next30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
    const last30Days = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const members = candidateIds
      .map((memberId) => {
        const member = membersMap.get(memberId);
        const memberAssignments = relatedAssignments.filter((assignment) => assignment.memberId === memberId);
        const availability = this.evaluateAvailability({
          scheduleWindow: currentWindow,
          rules: availabilityRulesByMember.get(memberId) || [],
          exceptions: availabilityExceptionsByMember.get(memberId) || [],
        });
        const currentScheduleAssigned = schedule.assignments.some((assignment) => assignment.memberId === memberId);
        // Início efetivo (Missa fixa de hoje à noite ainda é futura às 10h)
        const futureAssignments = memberAssignments.filter(
          (assignment) =>
            assignment.scheduleId !== schedule.id &&
            scheduleStart(assignment.schedule).getTime() >= now.getTime(),
        );
        const sameDayAssignments = futureAssignments.filter(
          (assignment) => scheduleCivilDay(assignment.schedule) === currentDay,
        );
        const overlappingAssignments = futureAssignments.filter((assignment) =>
          this.windowsOverlap(currentWindow, this.getScheduleWindow(assignment.schedule)),
        );
        const upcoming30DaysCount = futureAssignments.filter(
          (assignment) => assignment.schedule.date.getTime() <= next30Days.getTime(),
        ).length;
        const past30DaysCount = memberAssignments.filter(
          (assignment) =>
            assignment.schedule.date.getTime() < now.getTime() &&
            assignment.schedule.date.getTime() >= last30Days.getTime(),
        ).length;
        const history = this.buildHistorySummary(memberAssignments);
        const recommendation = this.buildRecommendation({
          currentScheduleAssigned,
          overlappingAssignmentsCount: overlappingAssignments.length,
          sameDayAssignmentsCount: sameDayAssignments.length,
          upcoming30DaysCount,
          noShowCount: history.noShowCount,
          attendanceRate: history.attendanceRate,
          checkedInCount: history.checkedInCount,
          respondedCount: history.respondedCount,
          hasAvailabilityConfig: availability.hasConfig,
          availabilityStatus: availability.status,
        });

        const mapConflict = (assignment: any) => ({
          assignmentId: assignment.id,
          scheduleId: assignment.scheduleId,
          title: assignment.schedule.event?.title || assignment.schedule.title,
          role: assignment.role,
          date: assignment.schedule.date,
          location: assignment.schedule.event?.location || null,
          community: assignment.schedule.event?.community?.name || null,
          status: assignment.status,
          checkedIn: assignment.checkedIn,
        });

        return {
          id: member.id,
          fullName: member.fullName,
          email: member.email,
          phone: member.phone,
          photoUrl: member.photoUrl,
          pastorals: member.pastorals,
          currentScheduleAssigned,
          conflicts: {
            sameDayAssignments: sameDayAssignments.slice(0, 3).map(mapConflict),
            overlappingAssignments: overlappingAssignments.slice(0, 3).map(mapConflict),
          },
          load: {
            upcoming30DaysCount,
            past30DaysCount,
            nextAssignments: futureAssignments.slice(0, 3).map(mapConflict),
          },
          history,
          availability,
          recommendation,
        };
      })
      .sort((left, right) => {
        if (left.recommendation.score !== right.recommendation.score) {
          return right.recommendation.score - left.recommendation.score;
        }

        if (left.currentScheduleAssigned !== right.currentScheduleAssigned) {
          return left.currentScheduleAssigned ? 1 : -1;
        }

        if (left.history.noShowCount !== right.history.noShowCount) {
          return left.history.noShowCount - right.history.noShowCount;
        }

        if (left.load.upcoming30DaysCount !== right.load.upcoming30DaysCount) {
          return left.load.upcoming30DaysCount - right.load.upcoming30DaysCount;
        }

        return left.fullName.localeCompare(right.fullName);
      });

    return {
      scheduleId: schedule.id,
      title: schedule.title,
      date: schedule.date,
      // Escala da agenda fixa: date é só-dia e a hora vem daqui (A17)
      startTime: schedule.startTime ?? null,
      endTime: schedule.endTime ?? null,
      event: eventSummary,
      pastorals: pastoralSummaries,
      groups,
      hasPastorals: schedule.pastorals.length > 0,
      availabilityFeatureEnabled: true,
      members,
    };
  }

  /**
   * Gerador de rodízio (Fase 4.6). Para um conjunto de escalas, ranqueia os
   * candidatos com o scoring já existente e distribui em rodízio, penalizando
   * quem já foi alocado neste lote para equalizar a carga.
   * dryRun=true devolve apenas a prévia; dryRun=false cria as atribuições PENDING.
   */
  /**
   * Escala um GRUPO/equipe inteiro (pastorais com scheduleByGroup): cria uma
   * atribuição por membro ativo do grupo, todas marcadas com pastoralGroupId.
   * A capacidade é contada em GRUPOS distintos (requiredPeople = nº de grupos).
   */
  async createGroupAssignment(
    dto: {
      scheduleId: string;
      pastoralGroupId: string;
      role?: string;
      overrideConflict?: boolean;
      /** Troca atômica: remove este grupo na MESMA transação em que escala o novo */
      replaceGroupId?: string;
    },
    currentUser: CurrentUser,
  ) {
    const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, dto.scheduleId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para alterar esta escala');
    }

    const schedule = await this.prisma.schedule.findFirst({
      where: { id: dto.scheduleId, deletedAt: null },
      include: {
        event: { select: { startDate: true, endDate: true } },
        pastorals: { select: { communityPastoralId: true, requiredPeople: true, role: true } },
        assignments: { select: { memberId: true, pastoralGroupId: true } },
      },
    });
    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }
    // Mesmas regras da convocação individual
    if (schedule.status !== ScheduleStatus.OPEN) {
      throw new BadRequestException('Escala não está aberta para atribuição');
    }
    if (scheduleStart(schedule).getTime() < Date.now()) {
      throw new BadRequestException('Não é possível adicionar membros em escalas com data/hora passada');
    }

    const group = await this.prisma.pastoralGroup.findFirst({
      where: { id: dto.pastoralGroupId, deletedAt: null },
      include: {
        communityPastoral: { select: { id: true, scheduleByGroup: true } },
        members: {
          where: { isActive: true },
          select: { memberId: true },
        },
      },
    });
    if (!group) {
      throw new NotFoundException('Grupo não encontrado');
    }

    const schedulePastoral = schedule.pastorals.find(
      (sp) => sp.communityPastoralId === group.communityPastoralId,
    );
    if (!schedulePastoral) {
      throw new BadRequestException('A pastoral deste grupo não está vinculada a esta escala');
    }

    // Escopo do coordenador de pastoral
    if (currentUser.role === 'PASTORAL_COORDINATOR') {
      const scoped = await this.getScopedPastoralIds(currentUser);
      if (!scoped.includes(group.communityPastoralId)) {
        throw new ForbiddenException('Você só pode escalar grupos das suas pastorais');
      }
    }

    if (group.members.length === 0) {
      throw new BadRequestException('Este grupo não possui membros ativos');
    }

    // Capacidade em grupos distintos (numa troca, o grupo substituído não conta)
    const requiredGroups = Number(schedulePastoral.requiredPeople || 0);
    const assignedGroupIds = new Set(
      schedule.assignments
        .map((a) => a.pastoralGroupId)
        .filter((id): id is string => Boolean(id)),
    );
    const replaceGroupId = dto.replaceGroupId?.trim() || null;
    if (replaceGroupId) {
      if (replaceGroupId === group.id) {
        throw new BadRequestException('Selecione um grupo diferente para a troca');
      }
      if (!assignedGroupIds.has(replaceGroupId)) {
        throw new BadRequestException('O grupo a substituir não está escalado nesta escala');
      }
      assignedGroupIds.delete(replaceGroupId);
    }
    if (assignedGroupIds.has(group.id)) {
      throw new BadRequestException('Este grupo já está escalado nesta escala');
    }
    if (requiredGroups > 0 && assignedGroupIds.size >= requiredGroups) {
      throw new BadRequestException('Limite de grupos atingido para esta escala');
    }

    const alreadyAssignedMemberIds = new Set(
      schedule.assignments
        .filter((a) => !replaceGroupId || a.pastoralGroupId !== replaceGroupId)
        .map((a) => a.memberId),
    );
    const role = dto.role?.trim() || schedulePastoral.role || group.name;
    const toCreate = group.members.filter((m) => !alreadyAssignedMemberIds.has(m.memberId));

    // Conflito GLOBAL dos integrantes (qualquer comunidade)
    const globalConflicts = await this.scheduleConflicts.findConflicts(
      toCreate.map((m) => m.memberId),
      dto.scheduleId,
    );
    if (globalConflicts.length > 0 && !dto.overrideConflict) {
      throw new ConflictException({
        message: this.scheduleConflicts.summarize(globalConflicts),
        code: 'GLOBAL_CONFLICT',
        conflicts: globalConflicts,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      if (replaceGroupId) {
        await tx.scheduleAssignment.deleteMany({
          where: { scheduleId: dto.scheduleId, pastoralGroupId: replaceGroupId },
        });
      }
      await tx.scheduleAssignment.createMany({
        data: toCreate.map((m) => ({
          scheduleId: dto.scheduleId,
          memberId: m.memberId,
          role,
          communityPastoralId: group.communityPastoralId,
          pastoralGroupId: group.id,
        })),
        // Corrida contra o unique (scheduleId, memberId): ignora em vez de 500
        skipDuplicates: true,
      });
    });

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'CREATE',
      entity: 'ScheduleGroupAssignment',
      entityId: `${dto.scheduleId}:${group.id}`,
      metadata: {
        groupName: group.name,
        created: toCreate.length,
        ...(replaceGroupId ? { replacedGroupId: replaceGroupId } : {}),
        ...(globalConflicts.length > 0 ? { conflictOverridden: true } : {}),
      },
    });

    return {
      groupId: group.id,
      groupName: group.name,
      created: toCreate.length,
      skipped: group.members.length - toCreate.length,
    };
  }

  /** Remove o grupo inteiro da escala (todas as atribuições do grupo). */
  async removeGroupAssignment(scheduleId: string, pastoralGroupId: string, currentUser: CurrentUser) {
    const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para alterar esta escala');
    }

    // Coordenador de pastoral: só grupos das pastorais que coordena
    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const group = await this.prisma.pastoralGroup.findUnique({
        where: { id: pastoralGroupId },
        select: { communityPastoralId: true },
      });
      const scoped = await this.getScopedPastoralIds(currentUser);
      if (!group || !scoped.includes(group.communityPastoralId)) {
        throw new ForbiddenException('Você só pode remover grupos das suas pastorais');
      }
    }

    const result = await this.prisma.scheduleAssignment.deleteMany({
      where: { scheduleId, pastoralGroupId },
    });

    return { removed: result.count };
  }

  /**
   * Atualiza as vagas (requiredPeople) das pastorais já vinculadas à escala.
   * Não adiciona nem remove pastorais — só ajusta as vagas de cada uma.
   */
  async updateSchedulePastorals(
    scheduleId: string,
    dto: { pastoralSettings: Array<{ communityPastoralId: string; requiredPeople: number }> },
    currentUser: CurrentUser,
  ) {
    const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para alterar esta escala');
    }

    const schedule = await this.prisma.schedule.findFirst({
      where: { id: scheduleId, deletedAt: null },
      include: { pastorals: { select: { communityPastoralId: true } } },
    });
    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }

    const linked = new Set(schedule.pastorals.map((p) => p.communityPastoralId));
    const scopedPastoralIds =
      currentUser.role === 'PASTORAL_COORDINATOR' ? await this.getScopedPastoralIds(currentUser) : null;

    for (const setting of dto.pastoralSettings || []) {
      if (!linked.has(setting.communityPastoralId)) {
        throw new BadRequestException('Pastoral não vinculada a esta escala');
      }
      if (scopedPastoralIds && !scopedPastoralIds.includes(setting.communityPastoralId)) {
        throw new ForbiddenException('Você só pode ajustar vagas das suas pastorais');
      }
      await this.prisma.schedulePastoral.updateMany({
        where: { scheduleId, communityPastoralId: setting.communityPastoralId },
        data: { requiredPeople: Math.max(0, Number(setting.requiredPeople || 0)) },
      });
    }

    return this.findOneSchedule(scheduleId, currentUser);
  }

  async generateRotation(
    dto: {
      scheduleIds: string[];
      dryRun?: boolean;
      /** Vagas por pastoral definidas na própria geração (persistidas ao publicar) */
      slotOverrides?: Array<{
        scheduleId: string;
        settings: Array<{ communityPastoralId: string; requiredPeople: number }>;
      }>;
      /** Casais juntos (política preferencial) nas pastorais com a regra ativa; default true */
      couplesTogether?: boolean;
    },
    currentUser: CurrentUser,
  ) {
    const dryRun = dto.dryRun !== false;
    const timesPicked = new Map<string, number>(); // memberId -> vezes escolhido no lote

    if (!Array.isArray(dto.scheduleIds) || !dto.scheduleIds.length) {
      throw new BadRequestException('Escolha ao menos uma escala para o rodízio');
    }

    // Vagas definidas na própria geração: scheduleId -> (communityPastoralId -> vagas).
    // Só valem para as escalas do lote (o acesso a cada uma é conferido em
    // findScheduleCandidates); vaga de outra escala é descartada, nunca gravada.
    // Coordenador de pastoral só ajusta as pastorais que coordena (mesma regra
    // de updateSchedulePastorals).
    const selectedIds = new Set(dto.scheduleIds);
    const coordinatedPastoralIds =
      currentUser.role === UserRole.PASTORAL_COORDINATOR
        ? await this.requireCoordinatedPastoralIds(currentUser)
        : null;
    const overrideMap = new Map<string, Map<string, number>>();
    for (const override of dto.slotOverrides ?? []) {
      if (!selectedIds.has(override.scheduleId)) {
        continue;
      }
      if (
        coordinatedPastoralIds &&
        (override.settings ?? []).some((s) => !coordinatedPastoralIds.includes(s.communityPastoralId))
      ) {
        throw new ForbiddenException('Você só pode ajustar vagas das suas pastorais');
      }
      overrideMap.set(
        override.scheduleId,
        new Map(
          (override.settings ?? []).map((s) => [
            s.communityPastoralId,
            Math.max(0, Number(s.requiredPeople || 0)),
          ]),
        ),
      );
    }

    const preview: Array<{
      scheduleId: string;
      title: string;
      date: Date;
      suggestions: Array<{
        role: string;
        memberId: string;
        memberName: string;
        score: number;
        spouseId?: string | null;
        /** Sugestão de GRUPO (pastorais que escalam por grupo) */
        pastoralGroupId?: string | null;
      }>;
      gaps: Array<{ role: string; missing: number }>;
      /** Pastorais da escala com as vagas efetivas (para edição na UI do rodízio) */
      pastorals: Array<{ communityPastoralId: string; name: string; requiredPeople: number }>;
      /** Escala sem nenhuma pastoral vinculada */
      noPastorals?: boolean;
      /** Pastorais vinculadas, mas todas com 0 vagas (nada a sugerir) */
      noSlots?: boolean;
      /** Todas as vagas já estão preenchidas — nada a completar */
      allFilled?: boolean;
      /** Casados escalados sem o cônjuge por falta de vaga (política preferencial) */
      coupleWarnings?: string[];
      /** Avisos do revezamento de grupos (ex.: grupo com escala no mesmo dia) */
      groupWarnings?: string[];
    }> = [];

    for (const scheduleId of dto.scheduleIds) {
      const candidates = await this.findScheduleCandidates(scheduleId, currentUser);

      // Atribuições existentes: o rodízio COMPLETA a escala — desconta as vagas
      // já ocupadas e nunca sugere quem já está escalado.
      const existingAssignments = await this.prisma.scheduleAssignment.findMany({
        where: { scheduleId },
        select: { memberId: true, communityPastoralId: true, status: true },
      });
      // Quem recusou continua fora das sugestões, mas não ocupa vaga
      const assignedMemberIds = new Set(existingAssignments.map((a) => a.memberId));
      const assignedByPastoral = new Map<string, number>();
      for (const assignment of existingAssignments) {
        if (assignment.communityPastoralId && SLOT_OCCUPYING_STATUSES.includes(assignment.status)) {
          assignedByPastoral.set(
            assignment.communityPastoralId,
            (assignedByPastoral.get(assignment.communityPastoralId) ?? 0) + 1,
          );
        }
      }

      const suggestions: Array<{
        role: string;
        memberId: string;
        memberName: string;
        score: number;
        spouseId?: string | null;
        pastoralGroupId?: string | null;
      }> = [];
      const gaps: Array<{ role: string; missing: number }> = [];
      const coupleWarnings: string[] = [];
      const groupWarnings: string[] = [];
      const pickedInThisSchedule = new Set<string>();
      const overrides = overrideMap.get(scheduleId);
      const effectiveRequired = (pastoral: any) =>
        Number(
          (overrides?.has(pastoral.communityPastoralId)
            ? overrides.get(pastoral.communityPastoralId)
            : pastoral.requiredPeople) || 0,
        );
      const remainingFor = (pastoral: any) =>
        Math.max(
          0,
          effectiveRequired(pastoral) - (assignedByPastoral.get(pastoral.communityPastoralId) ?? 0),
        );

      // Pastorais por GRUPO: vagas contam grupos distintos já escalados
      const assignedGroupCountByPastoral = new Map<string, number>();
      for (const candidateGroup of ((candidates as any).groups ?? []) as any[]) {
        if (candidateGroup.alreadyAssigned) {
          assignedGroupCountByPastoral.set(
            candidateGroup.communityPastoralId,
            (assignedGroupCountByPastoral.get(candidateGroup.communityPastoralId) ?? 0) + 1,
          );
        }
      }
      const groupRemainingFor = (pastoral: any) =>
        Math.max(
          0,
          effectiveRequired(pastoral) -
            (assignedGroupCountByPastoral.get(pastoral.communityPastoralId) ?? 0),
        );

      // ===== 🎵 Revezamento de GRUPOS (pastorais com scheduleByGroup) =====
      const groupModePastorals = candidates.pastorals.filter((p: any) => p.scheduleByGroup);
      if (groupModePastorals.length > 0) {
        const allGroups = (((candidates as any).groups ?? []) as any[]).filter((g) =>
          groupModePastorals.some((p: any) => p.communityPastoralId === g.communityPastoralId),
        );
        const allGroupIds = allGroups.map((g) => g.id);
        // Carga dos grupos (últimos 90 dias + futuras) e conflito no mesmo dia
        const loadSince = new Date();
        loadSince.setDate(loadSince.getDate() - 90);
        const groupLoadRows = allGroupIds.length
          ? await this.prisma.scheduleAssignment.findMany({
              where: {
                pastoralGroupId: { in: allGroupIds },
                schedule: { deletedAt: null, date: { gte: loadSince } },
              },
              select: {
                pastoralGroupId: true,
                scheduleId: true,
                schedule: {
                  select: {
                    date: true,
                    startTime: true,
                    event: { select: { startDate: true, endDate: true } },
                  },
                },
              },
            })
          : [];
        // Dia civil da paróquia (A17), não o fuso do processo
        const dayKeyOf = (value: ScheduleTimeInput) => scheduleCivilDay(value);
        // eventSummary sempre vem preenchido; escala sem evento tem id null
        const targetDayKey = dayKeyOf({
          date: new Date(candidates.date as any),
          startTime: (candidates as any).startTime ?? null,
          event: (candidates as any).event?.id ? {} : null,
        });
        const groupLoad = new Map<string, Set<string>>();
        const groupSameDay = new Set<string>();
        for (const row of groupLoadRows) {
          if (!row.pastoralGroupId) continue;
          if (!groupLoad.has(row.pastoralGroupId)) groupLoad.set(row.pastoralGroupId, new Set());
          groupLoad.get(row.pastoralGroupId)!.add(row.scheduleId);
          if (row.scheduleId !== scheduleId && dayKeyOf(row.schedule) === targetDayKey) {
            groupSameDay.add(row.pastoralGroupId);
          }
        }

        for (const pastoral of groupModePastorals) {
          let remainingGroups = groupRemainingFor(pastoral);
          if (remainingGroups <= 0) continue;

          const pool = allGroups
            .filter(
              (g) =>
                g.communityPastoralId === (pastoral as any).communityPastoralId &&
                !g.alreadyAssigned &&
                g.membersCount > 0,
            )
            .map((g) => ({
              group: g,
              conflict: groupSameDay.has(g.id),
              load:
                (groupLoad.get(g.id)?.size ?? 0) +
                (timesPicked.get(`group:${g.id}`) ?? 0) * 100,
            }))
            .sort(
              (a, b) =>
                Number(a.conflict) - Number(b.conflict) ||
                a.load - b.load ||
                a.group.name.localeCompare(b.group.name),
            );

          for (const entry of pool) {
            if (remainingGroups <= 0) break;
            suggestions.push({
              role: (pastoral as any).name || 'Grupo',
              memberId: `group:${entry.group.id}`,
              memberName: `🎵 ${entry.group.name} (${entry.group.membersCount} integrante${entry.group.membersCount > 1 ? 's' : ''})`,
              score: -entry.load,
              spouseId: null,
              pastoralGroupId: entry.group.id,
            });
            timesPicked.set(`group:${entry.group.id}`, (timesPicked.get(`group:${entry.group.id}`) ?? 0) + 1);
            if (entry.conflict) {
              groupWarnings.push(
                `O grupo ${entry.group.name} já serve em outra escala no mesmo dia`,
              );
            }
            remainingGroups--;
          }
          if (remainingGroups > 0) {
            gaps.push({ role: (pastoral as any).name || 'Grupo', missing: remainingGroups });
          }
        }
      }

      for (const pastoral of candidates.pastorals) {
        // Pastorais por grupo já foram tratadas pelo revezamento de grupos
        if ((pastoral as any).scheduleByGroup) continue;
        const required = remainingFor(pastoral);
        if (required <= 0) continue;

        // Candidatos elegíveis para esta pastoral, ordenados por score do rodízio
        const ranked = candidates.members
          .filter((m: any) => m.pastorals?.some((p: any) => p.communityPastoralId === pastoral.communityPastoralId))
          .filter((m: any) => !assignedMemberIds.has(m.id))
          .filter((m: any) => !pickedInThisSchedule.has(m.id))
          .map((m: any) => {
            const base = m.recommendation?.score ?? 0;
            // Penaliza quem já foi alocado no lote (equaliza carga)
            const penalty = (timesPicked.get(m.id) ?? 0) * 25;
            return { member: m, score: base - penalty };
          })
          .sort((a, b) => b.score - a.score);

        const roleLabel = pastoral.name || 'Função';
        // Casais juntos: regra da pastoral, com opt-out pontual na geração
        const coupleActive =
          Boolean((pastoral as any).scheduleCouplesTogether) && dto.couplesTogether !== false;
        let filled = 0;
        const pick = (member: any, score: number) => {
          suggestions.push({
            role: roleLabel,
            memberId: member.id,
            memberName: member.fullName,
            score,
            spouseId: member.spouseId ?? null,
          });
          pickedInThisSchedule.add(member.id);
          timesPicked.set(member.id, (timesPicked.get(member.id) ?? 0) + 1);
          filled++;
        };
        for (const entry of ranked) {
          if (filled >= required) break;
          // Pode já ter entrado como cônjuge de um escolhido anterior
          if (pickedInThisSchedule.has(entry.member.id)) continue;
          pick(entry.member, entry.score);
          // Política preferencial: puxa o cônjuge junto quando elegível; sem
          // vaga para os dois, escala um e REGISTRA o aviso para o coordenador.
          if (coupleActive && entry.member.spouseId && !assignedMemberIds.has(entry.member.spouseId)) {
            const spouseEntry = ranked.find(
              (candidate) =>
                candidate.member.id === entry.member.spouseId &&
                !pickedInThisSchedule.has(candidate.member.id),
            );
            if (spouseEntry) {
              if (filled < required) {
                pick(spouseEntry.member, spouseEntry.score);
              } else {
                coupleWarnings.push(
                  `${entry.member.fullName} ficará sem o cônjuge (${spouseEntry.member.fullName}) — não há vaga para os dois em ${roleLabel}`,
                );
              }
            }
          }
        }
        if (filled < required) {
          gaps.push({ role: roleLabel, missing: required - filled });
        }
      }

      preview.push({
        scheduleId,
        title: candidates.title,
        date: candidates.date,
        suggestions,
        gaps,
        pastorals: candidates.pastorals.map((p: any) => ({
          communityPastoralId: p.communityPastoralId,
          name: p.name || 'Pastoral',
          requiredPeople: effectiveRequired(p),
        })),
        noPastorals: candidates.pastorals.length === 0,
        noSlots:
          candidates.pastorals.length > 0 &&
          !candidates.pastorals.some((p: any) => effectiveRequired(p) > 0),
        allFilled:
          candidates.pastorals.some((p: any) => effectiveRequired(p) > 0) &&
          candidates.pastorals.every((p: any) =>
            (p as any).scheduleByGroup ? groupRemainingFor(p) === 0 : remainingFor(p) === 0,
          ),
        coupleWarnings,
        groupWarnings,
      });
    }

    if (dryRun) {
      return { dryRun: true, preview };
    }

    // Persiste as vagas definidas na geração antes de criar as atribuições
    for (const [scheduleId, overrides] of overrideMap) {
      for (const [communityPastoralId, requiredPeople] of overrides) {
        await this.prisma.schedulePastoral.updateMany({
          where: { scheduleId, communityPastoralId },
          data: { requiredPeople },
        });
      }
    }

    // Publica: cria as atribuições PENDING sugeridas
    let created = 0;
    for (const item of preview) {
      for (const suggestion of item.suggestions) {
        // Sugestão de GRUPO: escala a equipe inteira
        if (suggestion.pastoralGroupId) {
          try {
            await this.createGroupAssignment(
              {
                scheduleId: item.scheduleId,
                pastoralGroupId: suggestion.pastoralGroupId,
                overrideConflict: true,
              },
              currentUser,
            );
            created++;
          } catch {
            // ignora conflitos individuais; a prévia já sinalizou lacunas
          }
          continue;
        }
        try {
          await this.createAssignment(
            {
              scheduleId: item.scheduleId,
              memberId: suggestion.memberId,
              role: suggestion.role,
              overrideConflict: true,
            },
            currentUser,
          );
          created++;
        } catch {
          // ignora conflitos individuais; a prévia já sinalizou lacunas
        }
      }
    }
    return { dryRun: false, created, preview };
  }

  // ========== MINHAS ESCALAS ==========

  /**
   * Busca as escalas do usuário logado
   * Retorna apenas escalas futuras ou do dia atual
   */
  async findMyAssignments(userId: string, currentUser?: Pick<CurrentUser, 'role'>) {
    // Buscar o membro vinculado ao usuário
    const member = await this.prisma.member.findFirst({
      where: { userId },
    });

    // Sem cadastro de membro ligado ao login: `hasMember: false` deixa a tela
    // orientar a pessoa (em vez de "nenhuma escala" para sempre)
    if (!member) {
      return {
        memberId: null,
        hasMember: false,
        upcoming: [],
        past: [],
        message: 'Usuário não possui cadastro de membro',
      };
    }

    // Dia civil da paróquia em meia-noite UTC — compatível com datas date-only
    // (antes saía do fuso do processo)
    const today = new Date(`${todayYmd()}T00:00:00.000Z`);

    // Buscar escalas futuras
    const allUpcoming = await this.prisma.scheduleAssignment.findMany({
      where: {
        memberId: member.id,
        schedule: {
          deletedAt: null,
          date: {
            gte: today,
          },
        },
      },
      include: {
        pastoralGroup: {
          select: { id: true, name: true },
        },
        schedule: {
          include: {
            community: {
              select: {
                id: true,
                name: true,
                parish: { select: { id: true, name: true } },
              },
            },
            event: {
              select: {
                id: true,
                title: true,
                type: true,
                location: true,
                community: {
                  select: {
                    id: true,
                    name: true,
                    parish: { select: { id: true, name: true } },
                  },
                },
              },
            },
          },
        },
      },
      orderBy: {
        schedule: {
          date: 'asc',
        },
      },
    });
    // Rota "minhas" (A21): vale a comunidade da ESCALA, não a do usuário
    const planUser = currentUser ?? { role: UserRole.FAITHFUL };
    const upcomingAssignments = await planFilter(this.planAccess, planUser, allUpcoming, (a) => scheduleCommunityId(a.schedule));

    // Buscar escalas passadas (últimos 30 dias)
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const allPast = await this.prisma.scheduleAssignment.findMany({
      where: {
        memberId: member.id,
        schedule: {
          deletedAt: null,
          date: {
            lt: today,
            gte: thirtyDaysAgo,
          },
        },
      },
      include: {
        schedule: {
          include: {
            community: { select: { id: true, name: true, parish: { select: { id: true, name: true } } } },
            event: {
              select: {
                id: true,
                title: true,
                type: true,
                location: true,
                communityId: true,
                community: { select: { id: true, name: true, parish: { select: { id: true, name: true } } } },
              },
            },
          },
        },
      },
      orderBy: {
        schedule: {
          date: 'desc',
        },
      },
      take: 10,
    });
    const pastAssignments = await planFilter(this.planAccess, planUser, allPast, (a) => scheduleCommunityId(a.schedule));

    // Grupos em que o membro é líder (para responder pela equipe)
    const groupMemberships = await this.prisma.pastoralMember.findMany({
      where: { memberId: member.id, isActive: true, pastoralGroupId: { not: null } },
      select: { pastoralGroupId: true, role: true },
    });
    const leaderGroupIds = new Set(
      groupMemberships
        .filter((membership) => /coorden|coordin|l[íi]der/i.test(membership.role || ''))
        .map((membership) => membership.pastoralGroupId!),
    );

    // Cônjuge escalado nas MESMAS escalas → badge "servindo em casal"
    // Só é "casal" quando os dois servem na MESMA pastoral e ela escala casais
    // juntos — a mesma condição que a recusa em casal honra no backend
    const coupleScheduleIds = new Set<string>();
    let spouseName: string | null = null;
    if ((member as any).spouseId) {
      const scheduleIds = [...upcomingAssignments, ...pastAssignments].map((a) => a.scheduleId);
      const own = scheduleIds.length
        ? await this.prisma.scheduleAssignment.findMany({
            where: { memberId: member.id, scheduleId: { in: scheduleIds }, communityPastoralId: { not: null } },
            select: { scheduleId: true, communityPastoralId: true },
          })
        : [];
      const pairs = own.map((a) => ({ scheduleId: a.scheduleId, communityPastoralId: a.communityPastoralId as string }));
      if (pairs.length) {
        const spouseAssignments = await this.prisma.scheduleAssignment.findMany({
          where: {
            memberId: (member as any).spouseId,
            status: { in: ['PENDING', 'CONFIRMED'] },
            communityPastoral: { scheduleCouplesTogether: true },
            OR: pairs,
          },
          select: { scheduleId: true, member: { select: { fullName: true } } },
        });
        for (const sa of spouseAssignments) {
          coupleScheduleIds.add(sa.scheduleId);
          spouseName = sa.member.fullName;
        }
      }
    }

    // Pedido de troca ainda aberto: a tela troca 'Pedir troca' por 'Troca pedida'
    const pendingSwaps = upcomingAssignments.length
      ? await this.prisma.assignmentSwapRequest.findMany({
          where: { assignmentId: { in: upcomingAssignments.map((a) => a.id) }, status: 'PENDING' },
          select: { id: true, assignmentId: true },
        })
      : [];
    const pendingSwapByAssignment = new Map(pendingSwaps.map((swap) => [swap.assignmentId, swap.id]));

    return {
      memberId: member.id,
      hasMember: true,
      memberName: member.fullName,
      upcoming: upcomingAssignments.map((a) => ({
        id: a.id,
        role: a.role,
        status: a.status,
        checkedIn: a.checkedIn,
        checkedInAt: a.checkedInAt,
        coupleWith: coupleScheduleIds.has(a.scheduleId) ? spouseName : null,
        hasPendingSwap: pendingSwapByAssignment.has(a.id),
        pendingSwapId: pendingSwapByAssignment.get(a.id) ?? null,
        pastoralGroup: (a as any).pastoralGroup ?? null,
        isGroupLeader: Boolean(
          (a as any).pastoralGroupId && leaderGroupIds.has((a as any).pastoralGroupId),
        ),
        schedule: {
          id: a.schedule.id,
          title: a.schedule.title,
          description: a.schedule.description,
          date: a.schedule.date,
          startTime: a.schedule.startTime,
          endTime: a.schedule.endTime,
          // OPEN | CLOSED | CANCELLED | COMPLETED: escala cancelada não pede resposta
          status: a.schedule.status,
          // Sem evento: `date` só-dia + startTime; com evento: instante real
          isStandalone: !a.schedule.eventId,
          // Local da própria escala (agenda fixa/avulsa); com evento, ver event.location
          location: a.schedule.location ?? null,
          // Comunidade da escala: do evento OU da própria (agenda fixa/avulsa)
          community: a.schedule.event?.community ?? (a.schedule as any).community ?? null,
          event: a.schedule.event,
        },
      })),
      past: pastAssignments.map((a) => ({
        id: a.id,
        role: a.role,
        status: a.status,
        checkedIn: a.checkedIn,
        checkedInAt: a.checkedInAt,
        coupleWith: coupleScheduleIds.has(a.scheduleId) ? spouseName : null,
        schedule: {
          id: a.schedule.id,
          title: a.schedule.title,
          date: a.schedule.date,
          // Escala sem evento grava `date` só-dia (00:00Z): a hora vem daqui
          startTime: a.schedule.startTime,
          endTime: a.schedule.endTime,
          status: a.schedule.status,
          isStandalone: !a.schedule.eventId,
          location: a.schedule.location ?? null,
          // Comunidade da escala: do evento OU da própria (agenda fixa/avulsa)
          community: a.schedule.event?.community ?? a.schedule.community ?? null,
          event: a.schedule.event,
        },
      })),
    };
  }

  /**
   * Líder do grupo responde (confirma/recusa) a escala EM NOME de toda a equipe.
   * Também permitido aos papéis de coordenação (resposta assistida).
   */
  async respondGroupAssignment(
    dto: { scheduleId: string; pastoralGroupId: string; action: 'confirm' | 'decline'; reason?: string },
    currentUser: CurrentUser,
  ) {
    if (!dto?.scheduleId || !dto?.pastoralGroupId) {
      throw new BadRequestException('Informe a escala e o grupo');
    }
    if (dto.action !== 'confirm' && dto.action !== 'decline') {
      throw new BadRequestException('Ação inválida: escolha confirmar ou recusar');
    }

    const schedule = await this.prisma.schedule.findFirst({
      where: { id: dto.scheduleId, deletedAt: null },
      select: { status: true, deletedAt: true },
    });
    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }
    this.assertScheduleAcceptsResponse(schedule);

    // O grupo precisa pertencer a uma pastoral vinculada à escala (mesma regra
    // de createGroupAssignment) — senão não há equipe desta escala a responder.
    const group = await this.prisma.pastoralGroup.findFirst({
      where: { id: dto.pastoralGroupId, deletedAt: null },
      select: { id: true, communityPastoralId: true },
    });
    if (!group) {
      throw new NotFoundException('Grupo não encontrado');
    }
    const linkedPastoral = await this.prisma.schedulePastoral.findFirst({
      where: { scheduleId: dto.scheduleId, communityPastoralId: group.communityPastoralId },
      select: { id: true },
    });
    if (!linkedPastoral) {
      throw new BadRequestException('A pastoral deste grupo não está vinculada a esta escala');
    }

    // 1) Líder do grupo responde pela própria equipe (qualquer papel)
    const member = await this.prisma.member.findFirst({
      where: { userId: currentUser.id },
      select: { id: true },
    });
    const membership = member
      ? await this.prisma.pastoralMember.findFirst({
          where: {
            memberId: member.id,
            pastoralGroupId: dto.pastoralGroupId,
            isActive: true,
          },
          select: { role: true },
        })
      : null;
    const isGroupLeader = !!membership && /coorden|coordin|l[íi]der/i.test(membership.role || '');

    // 2) Coordenação (resposta assistida): exige escopo sobre a escala e, para
    //    o coordenador de pastoral, que a pastoral do grupo seja dele.
    if (!isGroupLeader) {
      if (!this.assistedResponseRoles.includes(currentUser.role)) {
        throw new ForbiddenException('Apenas o líder do grupo pode responder pela equipe');
      }
      await this.assertCanRespondForMember(currentUser, dto.scheduleId);
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        // Coordenação de fato (não basta ser membro da pastoral)
        const coordinated =
          currentUser.coordinatedPastoralIds ??
          (await this.hierarchyService.getUserPastoralIds(currentUser.id, true));
        if (!coordinated.includes(group.communityPastoralId)) {
          throw new ForbiddenException('Você só pode responder por grupos das suas pastorais');
        }
      }
    }

    const data: any =
      dto.action === 'confirm'
        ? {
            status: 'CONFIRMED',
            respondedByUserId: currentUser.id,
            respondedAt: new Date(),
            declineReason: null,
          }
        : {
            status: 'DECLINED',
            respondedByUserId: currentUser.id,
            respondedAt: new Date(),
            declineReason: dto.reason?.trim() || null,
          };

    const result = await this.prisma.scheduleAssignment.updateMany({
      where: {
        scheduleId: dto.scheduleId,
        pastoralGroupId: dto.pastoralGroupId,
        checkedIn: false,
      },
      data,
    });

    return { updated: result.count, action: dto.action };
  }

  /**
   * Papéis que podem responder uma escala em nome do membro (confirmação assistida,
   * ex.: membro sem smartphone que confirmou verbalmente com o coordenador).
   */
  private readonly assistedResponseRoles: UserRole[] = [
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  ];

  /**
   * O próprio membro não responde escala de um dia que já passou: uma resposta
   * antiga guardada offline no app não sobrescreve o que aconteceu. A
   * coordenação continua podendo registrar (ex.: confirmar para dar presença).
   */
  /** Escala cancelada ou excluída não recebe confirmação nem recusa (de ninguém). */
  private assertScheduleAcceptsResponse(schedule: { status: ScheduleStatus; deletedAt: Date | null }) {
    if (schedule.deletedAt || schedule.status === ScheduleStatus.CANCELLED) {
      throw new BadRequestException('Esta escala foi cancelada e não precisa mais de resposta.');
    }
  }

  private assertOwnResponseNotPast(schedule: ScheduleTimeInput) {
    if (scheduleCivilDay(schedule) < todayYmd()) {
      throw new BadRequestException(
        'Esta escala já passou. Se precisar corrigir a resposta, fale com a coordenação.',
      );
    }
  }

  /**
   * Resposta assistida: papel de coordenação com escopo sobre a escala. Com a
   * atribuição informada, o coordenador de pastoral só responde por quem está
   * escalado numa pastoral que ele COORDENA.
   */
  private async assertCanRespondForMember(
    currentUser: CurrentUser,
    scheduleId: string,
    assignment?: { communityPastoralId: string | null },
  ) {
    if (!this.assistedResponseRoles.includes(currentUser.role)) {
      throw new ForbiddenException('Você não tem permissão para responder esta escala');
    }

    if (assignment && currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const coordinated = await this.getScopedPastoralIds(currentUser);
      if (!assignment.communityPastoralId || !coordinated.includes(assignment.communityPastoralId)) {
        throw new ForbiddenException('Você só pode responder por membros das pastorais que coordena');
      }
    }

    const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para responder escalas desta comunidade');
    }
  }

  /**
   * Confirma participação em uma escala.
   * O próprio membro confirma, ou um coordenador confirma em nome dele
   * (auditado em respondedByUserId/respondedAt).
   */
  async confirmAssignment(assignmentId: string, currentUser: CurrentUser) {
    const assignment = await this.prisma.scheduleAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        member: {
          select: { id: true, userId: true, fullName: true },
        },
        schedule: { select: OWN_RESPONSE_SCHEDULE_SELECT },
      },
    });

    if (!assignment) {
      throw new NotFoundException('Escala não encontrada');
    }

    this.assertScheduleAcceptsResponse(assignment.schedule);
    const isOwner = !!assignment.member.userId && assignment.member.userId === currentUser.id;
    if (isOwner) {
      this.assertOwnResponseNotPast(assignment.schedule);
    } else {
      await this.assertCanRespondForMember(currentUser, assignment.scheduleId, assignment);
    }

    // Voltar atrás numa recusa: a recusa liberou a vaga, que a coordenação
    // pode ter preenchido com outra pessoa
    const wasDeclined = assignment.status === AssignmentStatus.DECLINED;
    if (wasDeclined) {
      await this.assertSlotAvailableForReconfirm(assignment);
    }

    const confirmed = await this.prisma.scheduleAssignment.update({
      where: { id: assignmentId },
      data: {
        status: 'CONFIRMED',
        respondedAt: new Date(),
        respondedByUserId: isOwner ? null : currentUser.id,
        declineReason: null,
      },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            startTime: true,
            community: { select: { id: true, name: true } },
            event: { select: { community: { select: { id: true, name: true } } } },
          },
        },
      },
    });

    // A coordenação recebeu o aviso de recusa e pode estar atrás de substituto
    if (wasDeclined && isOwner) {
      try {
        const coordinatorUserIds = (
          await this.getResponsibleCoordinatorUserIds(
            confirmed.communityPastoralId,
            confirmed.schedule.community?.id ?? confirmed.schedule.event?.community?.id ?? undefined,
          )
        ).filter((userId) => userId !== currentUser.id);
        if (coordinatorUserIds.length > 0) {
          await this.notificationsService.notifyUsers(
            coordinatorUserIds,
            NotificationType.TEAM_BROADCAST,
            'Presença confirmada de novo',
            `${assignment.member.fullName} desfez a recusa e confirmou a escala "${confirmed.schedule.title}" (${this.formatDateLabel(assignment.schedule)}). Não precisa mais de substituto.`,
            {
              type: NotificationType.TEAM_BROADCAST,
              kind: 'assignment-reconfirmed',
              scheduleId: confirmed.scheduleId,
              assignmentId: confirmed.id,
            },
          );
        }
      } catch (error) {
        this.logger.warn(`Falha ao avisar a coordenação da reconfirmação ${assignmentId}: ${error}`);
      }
    }

    return confirmed;
  }

  /**
   * A recusa liberou a vaga da pastoral: só volta a confirmar se ainda houver
   * lugar (pastoral sem limite ou que escala por grupos não tem conta de vagas).
   */
  private async assertSlotAvailableForReconfirm(assignment: {
    id: string;
    scheduleId: string;
    communityPastoralId: string | null;
  }) {
    if (!assignment.communityPastoralId) {
      return;
    }
    const [linked, pastoral] = await Promise.all([
      this.prisma.schedulePastoral.findFirst({
        where: { scheduleId: assignment.scheduleId, communityPastoralId: assignment.communityPastoralId },
        select: { requiredPeople: true },
      }),
      this.prisma.communityPastoral.findUnique({
        where: { id: assignment.communityPastoralId },
        select: { scheduleByGroup: true },
      }),
    ]);
    const requiredPeople = Number(linked?.requiredPeople || 0);
    if (requiredPeople <= 0 || pastoral?.scheduleByGroup) {
      return;
    }
    const occupied = await this.prisma.scheduleAssignment.count({
      where: {
        scheduleId: assignment.scheduleId,
        communityPastoralId: assignment.communityPastoralId,
        status: { in: SLOT_OCCUPYING_STATUSES },
        id: { not: assignment.id },
      },
    });
    if (occupied >= requiredPeople) {
      throw new ConflictException(
        'A vaga liberada pela recusa já foi preenchida por outra pessoa. Para voltar à escala, fale com a coordenação.',
      );
    }
  }

  /**
   * Recusa participação em uma escala.
   * O próprio membro recusa, ou um coordenador recusa em nome dele
   * (auditado em respondedByUserId/respondedAt).
   */
  async declineAssignment(
    assignmentId: string,
    currentUser: CurrentUser,
    reason?: string,
    declineCouple = false,
  ) {
    const assignment = await this.prisma.scheduleAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        member: {
          select: { id: true, userId: true, fullName: true, spouseId: true },
        },
        communityPastoral: { select: { scheduleCouplesTogether: true } },
        schedule: { select: OWN_RESPONSE_SCHEDULE_SELECT },
      },
    });

    if (!assignment) {
      throw new NotFoundException('Escala não encontrada');
    }

    this.assertScheduleAcceptsResponse(assignment.schedule);
    const isOwner = !!assignment.member.userId && assignment.member.userId === currentUser.id;
    if (isOwner) {
      this.assertOwnResponseNotPast(assignment.schedule);
    } else {
      await this.assertCanRespondForMember(currentUser, assignment.scheduleId, assignment);
    }

    const updatedAssignment = await this.prisma.scheduleAssignment.update({
      where: { id: assignmentId },
      data: {
        status: 'DECLINED',
        respondedAt: new Date(),
        respondedByUserId: isOwner ? null : currentUser.id,
        declineReason: reason?.trim() || null,
      },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            startTime: true,
            endTime: true,
            communityId: true,
            event: {
              select: { communityId: true, startDate: true, endDate: true },
            },
          },
        },
      },
    });

    // Escala com evento usa a comunidade do evento; sem evento, a própria da escala
    const scheduleCommunityId =
      updatedAssignment.schedule.event?.communityId ?? updatedAssignment.schedule.communityId ?? undefined;
    const coordinatorUserIds = await this.getResponsibleCoordinatorUserIds(
      updatedAssignment.communityPastoralId,
      scheduleCommunityId,
    );

    if (coordinatorUserIds.length > 0) {
      await this.notificationsService.notifyUsers(
        coordinatorUserIds,
        NotificationType.ASSIGNMENT_DECLINED,
        'Recusa em escala',
        `${assignment.member.fullName} recusou a escala "${updatedAssignment.schedule.title}" (${this.formatDateLabel(updatedAssignment.schedule)}). Função: ${updatedAssignment.role}.`,
        {
          type: NotificationType.ASSIGNMENT_DECLINED,
          kind: 'assignment-declined',
          scheduleId: updatedAssignment.scheduleId,
          assignmentId: updatedAssignment.id,
        },
      );
    }

    // Recusa em casal (pastoral "casais servem juntos"): o cônjuge escalado na
    // mesma escala é recusado junto, com rastro de quem decidiu
    let coupleDeclined: string | null = null;
    if (
      declineCouple &&
      assignment.member.spouseId &&
      assignment.communityPastoralId &&
      assignment.communityPastoral?.scheduleCouplesTogether
    ) {
      // Só o cônjuge escalado na MESMA pastoral — na mesma escala ele pode
      // servir em outra pastoral, sem regra de casal
      const spouseAssignment = await this.prisma.scheduleAssignment.findFirst({
        where: {
          scheduleId: assignment.scheduleId,
          memberId: assignment.member.spouseId,
          communityPastoralId: assignment.communityPastoralId,
          status: { in: ['PENDING', 'CONFIRMED'] },
        },
        include: { member: { select: { fullName: true, userId: true } } },
      });
      if (spouseAssignment) {
        const trimmedReason = reason?.trim();
        await this.prisma.scheduleAssignment.update({
          where: { id: spouseAssignment.id },
          data: {
            status: 'DECLINED',
            respondedAt: new Date(),
            respondedByUserId: currentUser.id,
            declineReason: `Recusa em casal com ${assignment.member.fullName}${trimmedReason ? ` — ${trimmedReason}` : ''}`,
          },
        });
        coupleDeclined = spouseAssignment.member.fullName;
        await this.auditService.log({
          actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
          action: 'UPDATE',
          entity: 'ScheduleAssignment',
          entityId: spouseAssignment.id,
          before: { status: spouseAssignment.status },
          after: { status: 'DECLINED', coupleDeclineFrom: assignment.id },
        });
        if (spouseAssignment.member.userId && spouseAssignment.member.userId !== currentUser.id) {
          await this.notificationsService.notifyUsers(
            [spouseAssignment.member.userId],
            NotificationType.ASSIGNMENT_DECLINED,
            'Escala recusada em casal',
            `${assignment.member.fullName} recusou a escala "${updatedAssignment.schedule.title}" (${this.formatDateLabel(updatedAssignment.schedule)}) por vocês dois.`,
            {
              type: NotificationType.ASSIGNMENT_DECLINED,
              kind: 'couple-declined',
              scheduleId: updatedAssignment.scheduleId,
              assignmentId: spouseAssignment.id,
            },
          );
        }
        if (coordinatorUserIds.length > 0) {
          await this.notificationsService.notifyUsers(
            coordinatorUserIds,
            NotificationType.ASSIGNMENT_DECLINED,
            'Recusa em casal',
            `${spouseAssignment.member.fullName} também recusou "${updatedAssignment.schedule.title}" (casal com ${assignment.member.fullName}) — o par precisa de substituição.`,
            {
              type: NotificationType.ASSIGNMENT_DECLINED,
              kind: 'assignment-declined',
              scheduleId: updatedAssignment.scheduleId,
              assignmentId: spouseAssignment.id,
            },
          );
        }
      }
    }

    return { ...updatedAssignment, coupleDeclined };
  }

  // ========== RELATÓRIOS ==========

  async getCoordinatorOverview(currentUser?: CurrentUser, from?: string, to?: string) {
    const hierarchyFilter = currentUser ? this.hierarchyService.applyScheduleFilter(currentUser) : noAccessWhere();
    const scopedPastoralIds =
      currentUser?.role === 'PASTORAL_COORDINATOR'
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    const assignmentWhere = this.getScopedAssignmentWhere(scopedPastoralIds);
    const where: any = { deletedAt: null };
    const overviewAndConditions: any[] = [
      { OR: [{ eventId: null }, { event: { deletedAt: null } }] },
    ];
    if (hierarchyFilter.OR) {
      overviewAndConditions.push({ OR: hierarchyFilter.OR });
    } else {
      Object.assign(where, hierarchyFilter);
    }
    where.AND = overviewAndConditions;

    // Sem período: todas as futuras e só os últimos meses do passado
    if (!from && !to) {
      from = addDaysYmd(todayYmd(), -DEFAULT_LIST_PAST_DAYS);
    }

    if (from || to) {
      // Dia civil do filtro. Schedule.date tem duas semânticas (R3#48): sem
      // evento é só-dia (00:00Z do dia) e com evento é instante real — um
      // único intervalo de instantes punha no "até" a escala só-dia do dia
      // SEGUINTE (00:00Z < 23:59 de Brasília) e no "de" a Missa das 21h do
      // dia ANTERIOR (00:00Z). Cada semântica tem o próprio corte.
      const fromDay = from ? this.parseFilterDay(from, 'Data inicial (from) inválida') : null;
      const toDay = to ? this.parseFilterDay(to, 'Data final (to) inválida') : null;

      if (fromDay && toDay && fromDay > toDay) {
        throw new BadRequestException('Data inicial não pode ser maior que data final');
      }

      const dayOnlyFilter: any = {};
      const instantFilter: any = {};
      if (fromDay) {
        dayOnlyFilter.gte = new Date(`${fromDay}T00:00:00.000Z`);
        instantFilter.gte = zonedDayRange(fromDay).start;
      }
      if (toDay) {
        // Considera ate o fim do dia informado, no fuso da paroquia
        dayOnlyFilter.lte = new Date(`${toDay}T00:00:00.000Z`);
        instantFilter.lte = zonedDayRange(toDay).end;
      }
      overviewAndConditions.push({
        OR: [
          { eventId: null, date: dayOnlyFilter },
          { eventId: { not: null }, date: instantFilter },
        ],
      });
    }

    const schedules = await this.prisma.schedule.findMany({
      where,
      include: {
        event: {
          select: {
            id: true,
            title: true,
            type: true,
            location: true,
            // Início/fim: cabeçalho do PDF no horário real da escala
            startDate: true,
            endDate: true,
            community: {
              select: {
                id: true,
                name: true,
                parish: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        // Comunidade da própria escala (fallback para escala sem evento)
        community: {
          select: {
            id: true,
            name: true,
            parish: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        pastorals: {
          where: this.getScopedSchedulePastoralWhere(scopedPastoralIds),
          include: {
            communityPastoral: {
              select: {
                id: true,
                communityId: true,
                community: { select: { id: true, name: true } },
                scheduleCouplesTogether: true,
                scheduleByGroup: true,
                globalPastoral: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
          orderBy: {
            isLeader: 'desc',
          },
        },
        assignments: {
          where: assignmentWhere,
          include: {
            member: {
              select: {
                id: true,
                fullName: true,
                spouseId: true,
              },
            },
            // Pedidos de troca em aberto (alerta para o coordenador)
            swapRequests: {
              where: { status: 'PENDING' },
              select: { id: true, message: true, createdAt: true },
              orderBy: { createdAt: 'desc' },
            },
          },
          orderBy: {
            role: 'asc',
          },
        },
      },
      orderBy: {
        date: 'asc',
      },
    });

    // Visão consolidada e o PDF (que a reusa): sem as escalas de comunidade
    // sem o plano (M35)
    const paidSchedules = currentUser
      ? await planFilter(this.planAccess, currentUser, schedules, (schedule: any) => scheduleCommunityId(schedule))
      : schedules;

    return paidSchedules.map((schedule) => {
      const total = schedule.assignments.length;
      const pending = schedule.assignments.filter((assignment) => assignment.status === 'PENDING').length;
      const confirmed = schedule.assignments.filter((assignment) => assignment.status === 'CONFIRMED').length;
      const declined = schedule.assignments.filter((assignment) => assignment.status === 'DECLINED').length;
      const checkedIn = schedule.assignments.filter((assignment) => assignment.checkedIn).length;
      const swapsPending = schedule.assignments.filter(
        (assignment: any) => (assignment.swapRequests?.length ?? 0) > 0,
      ).length;
      const attendanceRate = total > 0 ? parseFloat(((checkedIn / total) * 100).toFixed(2)) : 0;
      const normalizedSchedule = this.normalizeSchedulePayload(schedule as any);

      return {
        scheduleId: schedule.id,
        startTime: (schedule as any).startTime ?? null,
        title: schedule.title,
        date: schedule.date,
        // Situação da escala (OPEN | CLOSED | CANCELLED | COMPLETED): selo no painel do coordenador
        status: schedule.status,
        // Sem evento (agenda fixa/avulsa) `date` é só-dia e a hora vem em
        // startTime; com evento é o instante real (21h em Brasília = 00:00Z)
        isStandalone: !schedule.eventId,
        event: normalizedSchedule.event,
        counts: {
          total,
          pending,
          confirmed,
          declined,
          checkedIn,
          swapsPending,
        },
        attendanceRate,
        assignments: schedule.assignments.map((assignment: any) => ({
          id: assignment.id,
          memberId: assignment.memberId,
          memberName: assignment.member?.fullName || 'Membro',
          role: assignment.role,
          status: assignment.status,
          checkedIn: assignment.checkedIn,
          checkedInAt: assignment.checkedInAt,
          hasPendingSwap: (assignment.swapRequests?.length ?? 0) > 0,
          // Mensagem do pedido de troca mais recente (tooltip do coordenador)
          pendingSwapMessage: assignment.swapRequests?.[0]?.message ?? null,
          // Casal: usado para destacar cônjuges escalados juntos
          spouseId: (assignment.member as any)?.spouseId ?? null,
        })),
      };
    });
  }

  /**
   * Gera o PDF da escala do período (para impressão/mural da sacristia).
   * Reusa o escopo e a consolidação do getCoordinatorOverview.
   */
  async exportSchedulesPdf(currentUser?: CurrentUser, from?: string, to?: string): Promise<Buffer> {
    const overview = await this.getCoordinatorOverview(currentUser, from, to);

    const statusLabels: Record<string, string> = {
      PENDING: 'Aguardando',
      CONFIRMED: 'Confirmado',
      DECLINED: 'Recusado',
    };

    // Escala cancelada não vai para o mural: os nomes sairiam como se valesse
    const sections = overview.filter((schedule) => schedule.status !== 'CANCELLED').map((schedule) => {
      const community = schedule.event?.community?.name;
      const location = schedule.event?.location;
      const subheadingParts = [community, location].filter(Boolean);
      // Início efetivo: só-dia (00:00Z) + startTime, ou o horário do evento —
      // a data crua da escala só-dia saía como 21:00 do dia anterior
      const realEvent: any = schedule.event?.id ? schedule.event : null;
      const start = scheduleStart({ date: schedule.date, startTime: schedule.startTime, event: realEvent });

      return {
        heading: `${this.formatDateTimeLabel(start)} — ${schedule.event?.title || schedule.title}`,
        subheading: subheadingParts.length ? subheadingParts.join(' · ') : undefined,
        columns: ['Função', 'Membro', 'Situação'],
        widths: [2, 4, 2],
        rows: schedule.assignments.map((assignment) => [
          assignment.role,
          assignment.memberName,
          assignment.checkedIn ? 'Presente' : statusLabels[assignment.status] || assignment.status,
        ]),
      };
    });

    if (sections.length === 0) {
      sections.push({
        heading: 'Nenhuma escala no período informado',
        subheading: undefined,
        columns: ['Função', 'Membro', 'Situação'],
        widths: [2, 4, 2],
        rows: [],
      });
    }

    const periodParts: string[] = [];
    if (from) periodParts.push(`de ${this.formatQueryDateLabel(from)}`);
    if (to) periodParts.push(`até ${this.formatQueryDateLabel(to)}`);

    return this.pdfService.renderTableDocument({
      title: 'Escala de Serviço',
      subtitle: periodParts.length ? `Período ${periodParts.join(' ')}` : undefined,
      sections,
      footer: `Emitido em ${this.formatDateTimeLabel(new Date())} — Parish`,
    });
  }

  async getMemberStats(memberId: string, currentUser?: CurrentUser) {
    // Escopo: o próprio membro, SYSTEM_ADMIN ou gestor com acesso hierárquico
    if (currentUser && currentUser.role !== 'SYSTEM_ADMIN') {
      const member = await this.prisma.member.findUnique({
        where: { id: memberId },
        select: { id: true, userId: true },
      });

      if (!member) {
        throw new NotFoundException('Membro não encontrado');
      }

      const isSelf = !!member.userId && member.userId === currentUser.id;
      if (!isSelf) {
        const canManage = await this.hierarchyService.canManageMember(currentUser.id, memberId);
        if (!canManage) {
          throw new ForbiddenException('Você não tem permissão para ver as estatísticas deste membro');
        }
      }
    }

    const assignments = await this.prisma.scheduleAssignment.findMany({
      where: { memberId },
      include: {
        schedule: {
          select: {
            id: true,
            title: true,
            date: true,
            event: {
              select: {
                title: true,
                location: true,
              },
            },
          },
        },
      },
      orderBy: {
        schedule: {
          date: 'desc',
        },
      },
    });

    const history = this.buildHistorySummary(assignments);

    return {
      memberId,
      total: history.totalPastAssignments,
      checkedIn: history.checkedInCount,
      missed: history.noShowCount,
      noShowCount: history.noShowCount,
      declinedCount: history.declinedCount,
      respondedCount: history.respondedCount,
      attendanceRate: history.attendanceRate,
      responseRate: history.responseRate,
      recent: history.recent,
    };
  }

  async updateScheduleStatus(scheduleId: string, status: ScheduleStatus, currentUser?: CurrentUser) {
    const schedule = await this.prisma.schedule.findUnique({
      where: { id: scheduleId },
      select: {
        id: true,
        title: true,
        status: true,
        date: true,
        startTime: true,
        endTime: true,
        event: { select: { startDate: true, endDate: true } },
      },
    });

    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }

    if (currentUser) {
      const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para alterar esta escala');
      }
      await this.assertCanManageWholeSchedule(
        currentUser,
        scheduleId,
        'Esta escala tem outras pastorais. Peça à coordenação da comunidade para mudar a situação dela.',
      );
    }

    const updatedSchedule = await this.prisma.schedule.update({
      where: { id: scheduleId },
      data: { status },
    });

    // Avisa só na MUDANÇA: cancelar de novo não repete o push, e desfazer um
    // cancelamento avisa a equipe de que a escala continua de pé.
    const wasCancelled = schedule.status === ScheduleStatus.CANCELLED;
    if (status === ScheduleStatus.CANCELLED && !wasCancelled) {
      await this.notifyScheduleCancelled(schedule.id, schedule.title, schedule);
    } else if (wasCancelled && status !== ScheduleStatus.CANCELLED) {
      await this.notifyScheduleReopened(schedule.id, schedule.title, schedule);
    }

    return updatedSchedule;
  }

  /**
   * Contas de quem ainda vai servir na escala (quem recusou não recebe mais
   * avisos dela). `pastoralIds`: só as atribuições dessas pastorais.
   */
  private async getAssignedUserIds(scheduleId: string, pastoralIds?: string[]): Promise<string[]> {
    const assignments = await this.prisma.scheduleAssignment.findMany({
      where: {
        scheduleId,
        status: { in: SLOT_OCCUPYING_STATUSES },
        ...(pastoralIds ? { communityPastoralId: { in: pastoralIds } } : {}),
      },
      select: { member: { select: { userId: true } } },
    });

    const userIds = assignments
      .map((assignment) => assignment.member.userId)
      .filter((id): id is string => !!id);

    return [...new Set(userIds)];
  }

  private async notifyScheduleCancelled(scheduleId: string, title: string, schedule: ScheduleTimeInput) {
    const userIds = await this.getAssignedUserIds(scheduleId);

    if (userIds.length === 0) {
      return;
    }

    await this.notificationsService.notifyUsers(
      userIds,
      NotificationType.SCHEDULE_CANCELLED,
      'Escala cancelada',
      `A escala "${title}" em ${this.formatDateLabel(schedule)} foi cancelada.`,
      { type: NotificationType.SCHEDULE_CANCELLED, kind: 'schedule-cancelled', scheduleId },
    );
  }

  private async notifyScheduleReopened(scheduleId: string, title: string, schedule: ScheduleTimeInput) {
    const userIds = await this.getAssignedUserIds(scheduleId);

    if (userIds.length === 0) {
      return;
    }

    await this.notificationsService.notifyUsers(
      userIds,
      NotificationType.TEAM_BROADCAST,
      'Escala reaberta',
      `A escala "${title}" em ${this.formatDateLabel(schedule)} foi reaberta. Desconsidere o aviso de cancelamento.`,
      { type: NotificationType.TEAM_BROADCAST, kind: 'schedule-reopened', scheduleId },
    );
  }

  /**
   * Avisa todos os membros escalados de uma escala com uma mensagem livre do coordenador.
   */
  async notifyTeam(scheduleId: string, message: string, currentUser: CurrentUser) {
    const schedule = await this.prisma.schedule.findUnique({
      where: { id: scheduleId },
      select: { id: true, title: true },
    });

    if (!schedule) {
      throw new NotFoundException('Escala não encontrada');
    }

    const hasAccess = await this.hierarchyService.hasAccessToSchedule(currentUser.id, scheduleId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para avisar a equipe desta escala');
    }

    // Coordenador de pastoral avisa só quem está escalado nas pastorais dele
    const pastoralIds =
      currentUser.role === UserRole.PASTORAL_COORDINATOR
        ? await this.requireCoordinatedPastoralIds(currentUser)
        : undefined;
    const userIds = await this.getAssignedUserIds(scheduleId, pastoralIds);

    if (userIds.length === 0) {
      return { notified: 0 };
    }

    // Teto diário por escala e por autor (somado aos avisos de pastoral e
    // catequese): a trilha reservada antes do envio é o próprio contador
    const auditId = await reserveBroadcastQuota(this.prisma, {
      entity: 'ScheduleBroadcast',
      entityId: scheduleId,
      actor: { id: currentUser.id, role: currentUser.role },
      authorEntities: BROADCAST_AUTHOR_ENTITIES,
      metadata: { length: message.length },
    });

    await this.notificationsService.notifyUsers(
      userIds,
      NotificationType.TEAM_BROADCAST,
      `Aviso: ${schedule.title}`,
      message,
      { type: NotificationType.TEAM_BROADCAST, kind: 'team-broadcast', scheduleId },
      // Aviso em massa: push → e-mail, sem SMS cobrado (B8)
      { bulk: true },
    );
    await finishBroadcast(this.prisma, auditId, { notified: userIds.length, length: message.length });

    return { notified: userIds.length };
  }
}





