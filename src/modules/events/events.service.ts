import { Injectable, NotFoundException, BadRequestException, ForbiddenException, Optional } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { DuplicateEventDto } from './dto/duplicate-event.dto';
import { AddPastoralToEventDto } from './dto/add-pastoral-to-event.dto';
import { CreateAssignmentDto } from './dto/create-assignment.dto';
import { CheckinAssignmentDto } from './dto/checkin-assignment.dto';
import { EventStatus, EventType, Prisma, UserRole } from '@prisma/client';
import {
  HierarchyService,
  CurrentUser,
  isNoAccessWhere,
  noAccessWhere,
} from '../../common/hierarchy.service';
import { MassSchedulesService } from '../mass-schedules/mass-schedules.service';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { parseClientDateTime } from '../../common/schedule-time';
import { DateWindow, LEGACY_LIST_MAX, PageRequest, Paginated, dateWindowFilter, pageArgs } from './list-window';
import { PlanAccessService } from '../plans/plan-access.service';
import { planFilter } from '../../common/plan-list';

/**
 * Quem vê contatos (e-mail/telefone) de participantes e escalados de um
 * evento: a coordenação (o acesso ao evento já é checado pelo escopo).
 * Fiel/voluntário veem só o nome (LGPD: necessidade).
 */
function canSeeEventContacts(user?: CurrentUser): boolean {
  return !user || isRoleAtLeast(user.role, UserRole.PASTORAL_COORDINATOR);
}

const MEMBER_CONTACT_SELECT = { id: true, fullName: true, email: true, phone: true } as const;
const MEMBER_NAME_SELECT = { id: true, fullName: true } as const;

/** Campos do evento que o PATCH não aceita apagar (`null`), com o nome da tela. */
const REQUIRED_EVENT_FIELDS: ReadonlyArray<readonly [keyof UpdateEventDto, string]> = [
  ['title', 'o título'],
  ['type', 'o tipo'],
  ['startDate', 'o início'],
  ['communityId', 'a comunidade'],
  ['status', 'a situação'],
  ['isPublic', 'a visibilidade'],
  ['isRecurring', 'a recorrência'],
];

/** Teto de GET /events/upcoming (antes o `limit` da query era livre). */
export const UPCOMING_EVENTS_MAX_LIMIT = 100;

/**
 * Comunidade/paróquia/diocese na resposta de GET /events/:id: só o que as
 * telas usam (nome e ids). Nunca a Parish inteira — ela guarda os segredos do
 * dízimo (providerApiKeyEnc, providerWebhookToken, chave Pix).
 */
const EVENT_COMMUNITY_SELECT = {
  id: true,
  name: true,
  parishId: true,
  parish: {
    select: {
      id: true,
      name: true,
      dioceseId: true,
      diocese: { select: { id: true, name: true } },
    },
  },
} as const;

@Injectable()
export class EventsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly massSchedulesService: MassSchedulesService,
    // Plano por comunidade nas listas (opcional só para specs que montam o service à mão)
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  /**
   * Agenda é recurso PAGO da comunidade (`events`). O guard decide a rota;
   * nas listas que juntam várias comunidades (pároco vendo a paróquia, fiel
   * com vínculos) saem os eventos das comunidades sem acesso — só no
   * PLAN_ENFORCEMENT=on. Devolve a condição extra (para somar em AND) ou
   * `null` quando nada muda (off/log, SYSTEM_ADMIN, sem PlanAccessService).
   * Vai no `where` (e não depois da consulta) para não furar `take`/página.
   */
  private async planCommunityCondition(where: any, currentUser?: CurrentUser): Promise<any | null> {
    if (!this.planAccess || !currentUser?.role || currentUser.role === UserRole.SYSTEM_ADMIN) return null;
    if (this.planAccess.enforcement() !== 'on') return null;
    const rows = await this.prisma.event.findMany({
      where,
      distinct: ['communityId'],
      select: { communityId: true },
    });
    const allowed = await this.planAccess.restrictToPaid(
      currentUser,
      rows.map((row) => row.communityId),
    );
    if (!allowed) return null;
    return { communityId: { in: [...allowed] } };
  }

  /**
   * Data/hora do evento vinda do cliente → instante (A19). Sem fuso
   * ('2026-12-20T19:00', o datetime-local do painel) é relógio de parede da
   * paróquia — antes virava 19:00Z e o evento aparecia 3h mais cedo. Com 'Z'
   * ou offset vale como veio. Data inválida é 400, não Invalid Date no banco.
   */
  private formatToISO(dateString: string): Date {
    const parsed = parseClientDateTime(dateString);
    if (!parsed) {
      throw new BadRequestException(`Data/hora inválida: ${String(dateString).slice(0, 40)}`);
    }
    return parsed;
  }

  /**
   * Término antes do início some do calendário e gera .ics inválido
   * (DTEND antes de DTSTART). Igual ao início é aceito, como no painel.
   */
  private assertEndNotBeforeStart(start?: Date | null, end?: Date | null) {
    if (start && end && end.getTime() < start.getTime()) {
      throw new BadRequestException('O término não pode ser antes do início');
    }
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
   * O usuário tem vínculo ATIVO de fé com a comunidade (vínculo N:N do
   * usuário, cadastro de membro principal ou vínculo secundário do membro)?
   * O vínculo é aberto (self-service): dá a agenda PÚBLICA, não a interna.
   */
  private async hasCommunityLink(currentUser: CurrentUser, communityId: string): Promise<boolean> {
    if (
      currentUser.communities?.some(
        (link) => link.communityId === communityId && link.isActive !== false,
      )
    ) {
      return true;
    }

    const member = await this.prisma.member.findFirst({
      where: {
        userId: currentUser.id,
        deletedAt: null,
        OR: [{ communityId }, { communityLinks: { some: { communityId, isActive: true } } }],
      },
      select: { id: true },
    });
    return !!member;
  }

  /**
   * Filtro de escopo das listagens de eventos (/events, export.ics, /upcoming,
   * /range, /type/:type, /recurring). Negar por padrão:
   * - sem usuário ou sem escopo resolvido: nada;
   * - sem comunidade pedida: o escopo hierárquico do usuário;
   * - comunidade pedida dentro do escopo (gestão com escopo; fiel/voluntário,
   *   só a comunidade principal): todos os eventos dela;
   * - comunidade com vínculo de fé: só os eventos PÚBLICOS e os das pastorais
   *   de que o usuário participa;
   * - qualquer outra: escopo AND comunidade. O communityId nunca substitui o
   *   escopo (antes, ?communityId=X abria a agenda de qualquer paróquia).
   *
   * `hideCancelled` (GET /events): para quem não gere a comunidade (fiel e
   * voluntário, e o vínculo de fé), o evento CANCELADO sai da lista — o app
   * 1.2.0 não mostra o status e o fiel iria à igreja à toa.
   */
  private async resolveEventScopeWhere(
    currentUser: CurrentUser | undefined,
    communityId?: string,
    opts: { hideCancelled?: boolean } = {},
  ): Promise<any> {
    if (!currentUser?.id || !currentUser.role) {
      return noAccessWhere();
    }

    const isBaseRole =
      currentUser.role === UserRole.FAITHFUL || currentUser.role === UserRole.VOLUNTEER;
    const notCancelled = opts.hideCancelled ? { status: { not: EventStatus.CANCELLED } } : {};

    const scope = this.hierarchyService.applyEventFilter(currentUser);
    if (!communityId) {
      return isBaseRole && !isNoAccessWhere(scope) ? { ...scope, ...notCancelled } : scope;
    }

    if (currentUser.role === UserRole.SYSTEM_ADMIN) {
      return { communityId };
    }

    const fullAccess = isBaseRole
      ? !!currentUser.communityId && currentUser.communityId === communityId
      : !isNoAccessWhere(scope) &&
        (await this.hierarchyService.isCommunityInScope(currentUser, communityId));
    if (fullAccess) {
      return isBaseRole ? { communityId, ...notCancelled } : { communityId };
    }

    if (await this.hasCommunityLink(currentUser, communityId)) {
      return { communityId, OR: this.communityLinkVisibility(currentUser), ...notCancelled };
    }

    if (isNoAccessWhere(scope)) {
      return noAccessWhere();
    }

    // Ex.: coordenador de pastoral vê, em outra comunidade, só os eventos em
    // que a sua pastoral está envolvida
    return { AND: [scope, { communityId }] };
  }

  /**
   * O que o vínculo de fé mostra de uma comunidade: os eventos públicos e os
   * das pastorais de que o usuário participa (mesma regra na lista e no
   * detalhe).
   */
  private communityLinkVisibility(currentUser: CurrentUser): any[] {
    const participation = (currentUser.pastoralIds ?? []).filter(
      (id): id is string => typeof id === 'string' && !!id,
    );
    return [
      { isPublic: true },
      ...(participation.length
        ? [{ eventPastorals: { some: { communityPastoralId: { in: participation } } } }]
        : []),
    ];
  }

  /**
   * Leitura de um evento (detalhe, pastorais, favoritar): o escopo hierárquico
   * ou, sem ele, o vínculo de fé com a comunidade do evento — o mesmo que a
   * lista (GET /events) já mostra. O vínculo só dá leitura, sem contatos
   * ('link'). Sem nenhum dos dois: null.
   */
  private async resolveEventReadAccess(
    eventId: string,
    currentUser: CurrentUser,
  ): Promise<'scope' | 'link' | null> {
    if (await this.hierarchyService.hasAccessToEvent(currentUser.id, eventId)) {
      return 'scope';
    }

    const event = await this.prisma.event.findFirst({
      where: { id: eventId, deletedAt: null, OR: this.communityLinkVisibility(currentUser) },
      select: { communityId: true },
    });
    if (event?.communityId && (await this.hasCommunityLink(currentUser, event.communityId))) {
      return 'link';
    }
    return null;
  }

  private getEventPastoralWhere(scopedPastoralIds: string[]) {
    return scopedPastoralIds.length
      ? {
          communityPastoralId: {
            in: scopedPastoralIds,
          },
        }
      : undefined;
  }

  private buildEventPastoralsInclude(
    scopedPastoralIds: string[] = [],
    includeAssignments: boolean = false,
    withContacts: boolean = true,
  ) {
    return {
      where: this.getEventPastoralWhere(scopedPastoralIds),
      include: {
        communityPastoral: {
          select: {
            id: true,
            communityId: true,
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
        ...(includeAssignments
          ? {
              assignments: {
                include: {
                  member: {
                    select: withContacts ? MEMBER_CONTACT_SELECT : MEMBER_NAME_SELECT,
                  },
                },
                orderBy: {
                  createdAt: 'asc' as const,
                },
              },
              _count: {
                select: {
                  assignments: true,
                },
              },
            }
          : {}),
      },
      orderBy: {
        isLeader: 'desc' as const,
      },
    };
  }

  private async ensureCreateAccess(communityId: string, currentUser?: CurrentUser) {
    if (!currentUser) {
      return;
    }

    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);

      if (!scopedPastoralIds.length || currentUser.communityId !== communityId) {
        throw new ForbiddenException(
          'Você não tem permissão para criar eventos fora da comunidade da sua pastoral',
        );
      }

      return;
    }

    const canManage = await this.hierarchyService.canManageCommunity(currentUser.id, communityId);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para criar eventos nesta comunidade');
    }
  }

  private async ensureManageEventAccess(
    eventId: string,
    currentUser?: CurrentUser,
    pastoralId?: string,
  ): Promise<string[]> {
    if (!currentUser) {
      return [];
    }

    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);

      if (!scopedPastoralIds.length) {
        throw new ForbiddenException('Você não possui pastoral vinculada para gerenciar este evento');
      }

      if (pastoralId && !scopedPastoralIds.includes(pastoralId)) {
        throw new ForbiddenException('Você não pode operar em outra pastoral');
      }

      if (!pastoralId) {
        const canManage = await this.hierarchyService.canManageEvent(currentUser.id, eventId);
        if (!canManage) {
          throw new ForbiddenException('Você não tem permissão para gerenciar este evento');
        }
      }

      return scopedPastoralIds;
    }

    const canManage = await this.hierarchyService.canManageEvent(currentUser.id, eventId);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para gerenciar este evento');
    }

    return [];
  }

  async create(createEventDto: CreateEventDto, currentUser?: CurrentUser) {
    const { communityId, startDate, endDate, ...rest } = createEventDto;

    const formattedStartDate = this.formatToISO(startDate);
    const formattedEndDate = endDate ? this.formatToISO(endDate) : undefined;
    this.assertEndNotBeforeStart(formattedStartDate, formattedEndDate);

    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
      select: { id: true },
    });

    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${communityId} nao encontrada`);
    }

    await this.ensureCreateAccess(communityId, currentUser);

    return this.prisma.event.create({
      data: {
        ...rest,
        startDate: formattedStartDate,
        endDate: formattedEndDate,
        communityId,
      },
      include: {
        community: {
          select: {
            id: true,
            name: true,
            parish: {
              select: {
                id: true,
                name: true,
                diocese: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
      },
    });
  }

  async findAll(
    communityId?: string,
    type?: EventType,
    q?: string,
    startDate?: string,
    endDate?: string,
    currentUser?: CurrentUser,
    onlyMyPastorals?: boolean,
    window?: DateWindow,
    includeCancelled = false,
  ) {
    const query = await this.buildFindAllQuery(
      communityId,
      type,
      q,
      startDate,
      endDate,
      currentUser,
      onlyMyPastorals,
      window,
      includeCancelled,
    );
    return this.prisma.event.findMany(query);
  }

  /**
   * GET /events com `page` (eng-qualidade-05, contrato C6): mesmos filtros e
   * escopo do findAll, com total e página — `{ items, total, page, pageSize }`.
   */
  async findAllPage(
    communityId: string | undefined,
    type: EventType | undefined,
    q: string | undefined,
    startDate: string | undefined,
    endDate: string | undefined,
    currentUser: CurrentUser | undefined,
    onlyMyPastorals: boolean,
    window: DateWindow | undefined,
    page: PageRequest,
    includeCancelled = false,
  ) {
    const query = await this.buildFindAllQuery(
      communityId,
      type,
      q,
      startDate,
      endDate,
      currentUser,
      onlyMyPastorals,
      window,
      includeCancelled,
    );
    const [total, items] = await Promise.all([
      this.prisma.event.count({ where: query.where }),
      // id desempata eventos no mesmo horário (página estável)
      this.prisma.event.findMany({ ...query, orderBy: [{ startDate: 'asc' }, { id: 'asc' }], ...pageArgs(page) }),
    ]);
    const result: Paginated<(typeof items)[number]> = { items, total, page: page.page, pageSize: page.pageSize };
    return result;
  }

  private async buildFindAllQuery(
    communityId?: string,
    type?: EventType,
    q?: string,
    startDate?: string,
    endDate?: string,
    currentUser?: CurrentUser,
    onlyMyPastorals?: boolean,
    window?: DateWindow,
    includeCancelled = false,
  ) {
    // Escopo do usuário combinado (AND) com a comunidade pedida — nunca
    // substituído por ela (sem escopo próprio, só um vínculo ativo abre algo).
    // Cancelado só volta para o fiel com ?includeCancelled=1 (app que o risca).
    const scopeWhere = await this.resolveEventScopeWhere(currentUser, communityId, {
      hideCancelled: !includeCancelled,
    });
    const scopedPastoralIds =
      currentUser?.role === UserRole.PASTORAL_COORDINATOR
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    const where: any = { ...scopeWhere, deletedAt: null };
    // O filtro de escopo pode conter OR/AND; condições extras entram em AND
    // para não sobrescrevê-lo
    const andConditions: any[] = [];

    if (type) {
      where.type = type;
    }

    if (q) {
      andConditions.push({
        OR: [
          { title: { contains: q, mode: 'insensitive' } },
          { description: { contains: q, mode: 'insensitive' } },
          { location: { contains: q, mode: 'insensitive' } },
          { notes: { contains: q, mode: 'insensitive' } },
        ],
      });
    }

    if (onlyMyPastorals && currentUser) {
      const myPastoralIds = currentUser.pastoralIds?.length
        ? currentUser.pastoralIds
        : await this.hierarchyService.getUserPastoralIds(currentUser.id, false);

      andConditions.push({
        eventPastorals: {
          some: {
            communityPastoralId: {
              in: myPastoralIds,
            },
          },
        },
      });
    }

    if (andConditions.length) {
      where.AND = [...(where.AND ?? []), ...andConditions];
    }

    if (startDate || endDate) {
      where.startDate = {};
      if (startDate) {
        where.startDate.gte = new Date(startDate);
      }
      if (endDate) {
        where.startDate.lte = new Date(endDate);
      }
    }

    // Janela from/to (C6): no banco, somada (AND) a startDate/endDate
    const windowFilter = dateWindowFilter(window);
    if (windowFilter) {
      where.AND = [...(where.AND ?? []), { startDate: windowFilter }];
    }

    // Plano (só no modo on): só comunidades com acesso
    const planCondition = await this.planCommunityCondition(where, currentUser);
    if (planCondition) {
      where.AND = [...(where.AND ?? []), planCondition];
    }

    return {
      where,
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
        eventPastorals: this.buildEventPastoralsInclude(scopedPastoralIds),
        _count: {
          select: {
            participants: true,
          },
        },
      },
      orderBy: {
        startDate: 'asc' as const,
      },
    };
  }

  /**
   * Exporta a agenda em iCalendar (.ics) — importável no Google Calendar,
   * Outlook e Apple Calendar. Janela: últimos 30 dias + próximos 12 meses,
   * respeitando o escopo do usuário (reusa o findAll). Cancelados ficam fora.
   */
  async exportIcs(currentUser?: CurrentUser, communityId?: string): Promise<string> {
    const from = new Date();
    from.setDate(from.getDate() - 30);
    const to = new Date();
    to.setFullYear(to.getFullYear() + 1);

    const events = await this.findAll(
      communityId,
      undefined,
      undefined,
      from.toISOString(),
      to.toISOString(),
      currentUser,
      false,
    );

    const fmt = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const esc = (text: string) =>
      text.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

    // Agenda fixa (Missa/Confissão/Adoração/Terço): escopo amplo
    // (paróquia/diocese/plataforma) sem comunidade escolhida tem a expansão
    // limitada (MassSchedulesService) — exporta só os próximos dias e AVISA no
    // próprio calendário até quando ela vai.
    const maxFixedDays = this.massSchedulesService.maxOccurrenceWindowDays(currentUser, communityId);
    let fixedFrom = from;
    let fixedTo = to;
    const fixedTruncated = to.getTime() - from.getTime() > maxFixedDays * 24 * 60 * 60 * 1000;
    if (fixedTruncated) {
      fixedFrom = new Date();
      fixedTo = new Date(fixedFrom.getTime() + (maxFixedDays - 1) * 24 * 60 * 60 * 1000);
    }

    // Escopo amplo demais (ex.: a plataforma inteira): a agenda fixa fica fora
    // do arquivo, com aviso, em vez de travar a API ou falhar o export
    const fixedOmitted =
      fixedTruncated &&
      (await this.massSchedulesService.exceedsBroadScheduleLimit(currentUser, communityId));

    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Parish//Gestao Paroquial//PT-BR',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'X-WR-CALNAME:Agenda Paroquial',
    ];
    if (fixedOmitted) {
      lines.push(
        `X-WR-CALDESC:${esc(
          'Horários fixos (Missas, Confissões, Adoração, Terço) não incluídos. ' +
            'Para incluí-los, exporte escolhendo uma comunidade.',
        )}`,
      );
    } else if (fixedTruncated) {
      const until = fixedTo.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      lines.push(
        `X-WR-CALDESC:${esc(
          `Horários fixos (Missas, Confissões, Adoração, Terço) incluídos só até ${until}. ` +
            'Para o período completo, exporte escolhendo uma comunidade.',
        )}`,
      );
    }

    for (const event of events as any[]) {
      if (event.status === 'CANCELLED') continue;
      const start = new Date(event.startDate);
      const end = event.endDate ? new Date(event.endDate) : new Date(start.getTime() + 60 * 60 * 1000);
      const description = [event.description, event.community?.name ? `Comunidade: ${event.community.name}` : '']
        .filter(Boolean)
        .join('\n');

      lines.push(
        'BEGIN:VEVENT',
        `UID:${event.id}@parish-app`,
        `DTSTAMP:${fmt(new Date())}`,
        `DTSTART:${fmt(start)}`,
        `DTEND:${fmt(end)}`,
        `SUMMARY:${esc(event.title)}`,
        ...(event.location ? [`LOCATION:${esc(event.location)}`] : []),
        ...(description ? [`DESCRIPTION:${esc(description)}`] : []),
        `STATUS:${event.status === 'PUBLISHED' ? 'CONFIRMED' : 'TENTATIVE'}`,
        'END:VEVENT',
      );
    }

    // Inclui a agenda fixa como ocorrências (janela calculada acima).
    // Horário flutuante (sem Z): '2026-07-05T08:00:00' → '20260705T080000'.
    const fixed = fixedOmitted
      ? []
      : await this.massSchedulesService.expandOccurrences(
          fixedFrom.toISOString(),
          fixedTo.toISOString(),
          currentUser,
          communityId,
        );
    const fmtFloating = (isoLocal: string) => isoLocal.replace(/[-:]/g, '');
    for (const occ of fixed) {
      lines.push(
        'BEGIN:VEVENT',
        `UID:${occ.id}@parish-app`,
        `DTSTAMP:${fmt(new Date())}`,
        `DTSTART:${fmtFloating(occ.start)}`,
        `DTEND:${fmtFloating(occ.end)}`,
        `SUMMARY:${esc(occ.title)}`,
        ...(occ.community?.name ? [`DESCRIPTION:${esc(`Comunidade: ${occ.community.name}`)}`] : []),
        occ.cancelled ? 'STATUS:CANCELLED' : 'STATUS:CONFIRMED',
        'END:VEVENT',
      );
    }

    lines.push('END:VCALENDAR');
    return lines.join('\r\n');
  }

  /**
   * Limite de GET /events/upcoming: padrão 10, teto UPCOMING_EVENTS_MAX_LIMIT
   * (valor inválido/negativo cai no padrão).
   */
  static normalizeUpcomingLimit(limit?: number | string): number {
    const parsed = typeof limit === 'string' ? parseInt(limit, 10) : limit;
    if (!parsed || !Number.isFinite(parsed) || parsed < 1) {
      return 10;
    }
    return Math.min(Math.floor(parsed), UPCOMING_EVENTS_MAX_LIMIT);
  }

  /**
   * Escopo das rotas antigas (/upcoming, /range, /type/:type, /recurring):
   * mesmo filtro do GET /events, em AND com as condições da rota.
   */
  private async scopedLegacyWhere(
    conditions: Record<string, unknown>,
    currentUser: CurrentUser | undefined,
    communityId?: string,
  ) {
    const scopeWhere = await this.resolveEventScopeWhere(currentUser, communityId);
    const where = { AND: [scopeWhere, { ...conditions, deletedAt: null }] };
    // Plano (só no modo on): só comunidades com acesso
    const planCondition = await this.planCommunityCondition(where, currentUser);
    return planCondition ? { AND: [...where.AND, planCondition] } : where;
  }

  async findUpcoming(communityId?: string, limit: number = 10, currentUser?: CurrentUser) {
    const where = await this.scopedLegacyWhere(
      { startDate: { gte: new Date() }, status: 'PUBLISHED' },
      currentUser,
      communityId,
    );

    return this.prisma.event.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
        _count: {
          select: {
            participants: true,
          },
        },
      },
      orderBy: {
        startDate: 'asc',
      },
      take: EventsService.normalizeUpcomingLimit(limit),
    });
  }

  async getFavorites(currentUser: CurrentUser) {
    const scopedPastoralIds =
      currentUser.role === UserRole.PASTORAL_COORDINATOR
        ? await this.getScopedPastoralIds(currentUser)
        : [];

    // Cancelado sai dos favoritos: o app agenda o lembrete "em 1 hora" a
    // partir desta lista
    const favorites = await this.prisma.eventFavorite.findMany({
      where: {
        userId: currentUser.id,
        event: { deletedAt: null, status: { not: EventStatus.CANCELLED } },
      },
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
            eventPastorals: this.buildEventPastoralsInclude(scopedPastoralIds),
            _count: {
              select: {
                participants: true,
              },
            },
          },
        },
      },
      orderBy: {
        event: {
          startDate: 'asc',
        },
      },
    });

    // Plano (só no modo on): favoritos de comunidades sem acesso saem da lista
    return planFilter(
      this.planAccess,
      currentUser,
      favorites.map((favorite) => favorite.event),
      (event) => event.communityId,
    );
  }

  async addFavorite(eventId: string, currentUser: CurrentUser) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} nao encontrado`);
    }

    if (!(await this.resolveEventReadAccess(eventId, currentUser))) {
      throw new ForbiddenException('Você não tem permissão para favoritar este evento');
    }

    await this.prisma.eventFavorite.upsert({
      where: {
        userId_eventId: {
          userId: currentUser.id,
          eventId,
        },
      },
      update: {},
      create: {
        userId: currentUser.id,
        eventId,
      },
    });

    return { eventId, favorite: true };
  }

  async removeFavorite(eventId: string, currentUser: CurrentUser) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} nao encontrado`);
    }

    if (!(await this.resolveEventReadAccess(eventId, currentUser))) {
      throw new ForbiddenException('Você não tem permissão para desfavoritar este evento');
    }

    await this.prisma.eventFavorite.deleteMany({
      where: {
        userId: currentUser.id,
        eventId,
      },
    });

    return { eventId, favorite: false };
  }

  async findRecurring(communityId?: string, currentUser?: CurrentUser) {
    const where = await this.scopedLegacyWhere({ isRecurring: true }, currentUser, communityId);

    return this.prisma.event.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
      },
      orderBy: {
        startDate: 'asc',
      },
      take: LEGACY_LIST_MAX,
    });
  }

  async findOne(id: string, currentUser?: CurrentUser) {
    let access: 'scope' | 'link' | null = null;
    if (currentUser) {
      access = await this.resolveEventReadAccess(id, currentUser);
      if (!access) {
        throw new ForbiddenException('Você não tem permissão para acessar este evento');
      }
    }

    const scopedPastoralIds =
      currentUser?.role === UserRole.PASTORAL_COORDINATOR
        ? await this.getScopedPastoralIds(currentUser)
        : [];
    // Fiel/voluntário e acesso só por vínculo de fé: participantes e escalados
    // só com o nome (sem contato)
    const withContacts = access !== 'link' && canSeeEventContacts(currentUser);

    const event = await this.prisma.event.findFirst({
      where: { id, deletedAt: null },
      include: {
        // select explícito: a Parish inteira levava os segredos do dízimo
        community: {
          select: EVENT_COMMUNITY_SELECT,
        },
        eventPastorals: this.buildEventPastoralsInclude(scopedPastoralIds, true, withContacts),
        participants: {
          include: {
            member: {
              select: withContacts ? MEMBER_CONTACT_SELECT : MEMBER_NAME_SELECT,
            },
          },
          orderBy: {
            registeredAt: 'asc',
          },
        },
        _count: {
          select: {
            participants: true,
          },
        },
      },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${id} nao encontrado`);
    }

    return event;
  }

  async update(id: string, updateEventDto: UpdateEventDto, currentUser?: CurrentUser) {
    await this.ensureManageEventAccess(id, currentUser);

    if (
      currentUser?.role === UserRole.PASTORAL_COORDINATOR &&
      updateEventDto.communityId &&
      updateEventDto.communityId !== currentUser.communityId
    ) {
      throw new ForbiddenException('Você não pode mover o evento para outra comunidade');
    }

    // Mover o evento: o destino também precisa estar sob a gestão do ator
    // (antes, admin de uma paróquia "entregava" o evento a qualquer comunidade)
    if (updateEventDto.communityId && currentUser) {
      const current = await this.prisma.event.findUnique({
        where: { id },
        select: { communityId: true },
      });
      if (!current) {
        throw new NotFoundException(`Evento com ID ${id} nao encontrado`);
      }
      if (
        current.communityId !== updateEventDto.communityId &&
        currentUser.role !== UserRole.PASTORAL_COORDINATOR &&
        !(await this.hierarchyService.canManageCommunity(currentUser.id, updateEventDto.communityId))
      ) {
        throw new ForbiddenException('Você não pode mover o evento para uma comunidade fora do seu escopo');
      }
    }

    // `null` apaga o campo opcional (descrição, local, término, limite...);
    // nos obrigatórios não há o que apagar
    const required = REQUIRED_EVENT_FIELDS.filter(([field]) => (updateEventDto as any)[field] === null);
    if (required.length) {
      throw new BadRequestException(`Preencha ${required.map(([, label]) => label).join(', ')}`);
    }
    const dataToUpdate: any = { ...updateEventDto };
    if (updateEventDto.startDate) {
      dataToUpdate.startDate = this.formatToISO(updateEventDto.startDate as string);
    }
    if (updateEventDto.endDate) {
      dataToUpdate.endDate = this.formatToISO(updateEventDto.endDate as string);
    }
    if (dataToUpdate.startDate || dataToUpdate.endDate) {
      // Veio só um dos dois: compara com o que já está gravado (término
      // apagado com null não volta a valer o antigo)
      const endSent = updateEventDto.endDate !== undefined;
      const stored =
        dataToUpdate.startDate && endSent
          ? null
          : await this.prisma.event.findUnique({
              where: { id },
              select: { startDate: true, endDate: true },
            });
      this.assertEndNotBeforeStart(
        dataToUpdate.startDate ?? stored?.startDate,
        endSent ? dataToUpdate.endDate : stored?.endDate,
      );
    }

    return this.prisma.event.update({
      where: { id },
      data: dataToUpdate,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
        _count: {
          select: {
            participants: true,
          },
        },
      },
    });
  }

  async remove(id: string, currentUser?: CurrentUser) {
    await this.ensureManageEventAccess(id, currentUser);

    // Soft delete: preserva escalas, presenças e histórico vinculados
    return this.prisma.event.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  async findByType(type: EventType, communityId?: string, currentUser?: CurrentUser) {
    if (!Object.values(EventType).includes(type)) {
      throw new BadRequestException('Tipo de evento inválido');
    }
    const where = await this.scopedLegacyWhere({ type }, currentUser, communityId);

    return this.prisma.event.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
      },
      orderBy: {
        startDate: 'asc',
      },
      take: LEGACY_LIST_MAX,
    });
  }

  async findByDateRange(
    startDate: string,
    endDate: string,
    communityId?: string,
    currentUser?: CurrentUser,
  ) {
    const from = new Date(startDate);
    const to = new Date(endDate);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('Informe startDate e endDate validos');
    }
    const where = await this.scopedLegacyWhere(
      { startDate: { gte: from, lte: to } },
      currentUser,
      communityId,
    );

    return this.prisma.event.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        eventPastorals: this.buildEventPastoralsInclude(),
      },
      orderBy: {
        startDate: 'asc',
      },
      take: LEGACY_LIST_MAX,
    });
  }

  /**
   * Inscrição em evento (achado A10). Negar por padrão:
   * - o usuário precisa ter acesso ao evento (hasAccessToEvent);
   * - o fiel inscreve/remove só a si mesmo e aos próprios dependentes
   *   (responsibleId); qualquer outro membro exige canManageEvent (coordenação
   *   com escopo sobre o evento).
   */
  private async assertCanHandleParticipation(
    eventId: string,
    memberId: string,
    currentUser: CurrentUser,
  ) {
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não tem permissão para alterar inscrições deste evento');
    }
    if (!eventId || !memberId) {
      throw new BadRequestException('Informe o evento e o membro');
    }

    const hasAccess = await this.hierarchyService.hasAccessToEvent(currentUser.id, eventId);
    if (!hasAccess) {
      throw new ForbiddenException('Você não tem permissão para acessar este evento');
    }

    const event = await this.prisma.event.findFirst({
      where: { id: eventId, deletedAt: null },
      select: { id: true, maxParticipants: true },
    });
    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} nao encontrado`);
    }

    const member = await this.prisma.member.findFirst({
      where: { id: memberId, deletedAt: null },
      select: { id: true, userId: true, responsibleId: true },
    });

    const self = await this.prisma.member.findFirst({
      where: { userId: currentUser.id, deletedAt: null },
      select: { id: true },
    });
    const isSelfOrDependent =
      !!member &&
      (member.userId === currentUser.id || (!!self && member.responsibleId === self.id));

    if (!isSelfOrDependent) {
      const canManage = await this.hierarchyService.canManageEvent(currentUser.id, eventId);
      if (!canManage) {
        throw new ForbiddenException(
          'Você só pode inscrever ou remover a si mesmo e aos seus dependentes',
        );
      }
    }

    if (!member) {
      throw new NotFoundException(`Membro com ID ${memberId} nao encontrado`);
    }

    return event;
  }

  async addParticipant(eventId: string, memberId: string, currentUser: CurrentUser) {
    const event = await this.assertCanHandleParticipation(eventId, memberId, currentUser);

    const existing = await this.prisma.eventParticipant.findUnique({
      where: {
        eventId_memberId: {
          eventId,
          memberId,
        },
      },
    });

    if (existing) {
      throw new BadRequestException('Membro já está inscrito neste evento');
    }

    if (event.maxParticipants) {
      const count = await this.prisma.eventParticipant.count({
        where: { eventId },
      });

      if (count >= event.maxParticipants) {
        throw new BadRequestException('Evento lotado');
      }
    }

    // Resposta sem contato do membro (a inscrição não é canal de consulta)
    return this.prisma.eventParticipant.create({
      data: {
        eventId,
        memberId,
      },
      include: {
        member: {
          select: MEMBER_NAME_SELECT,
        },
      },
    });
  }

  async removeParticipant(eventId: string, memberId: string, currentUser: CurrentUser) {
    await this.assertCanHandleParticipation(eventId, memberId, currentUser);

    const participant = await this.prisma.eventParticipant.findUnique({
      where: {
        eventId_memberId: {
          eventId,
          memberId,
        },
      },
    });

    if (!participant) {
      throw new NotFoundException('Inscrição não encontrada');
    }

    return this.prisma.eventParticipant
      .delete({
        where: {
          eventId_memberId: {
            eventId,
            memberId,
          },
        },
      })
      .catch((error) => {
        // Duplo toque em "cancelar inscrição": o segundo delete não acha a linha (P2025)
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
          throw new NotFoundException('Inscrição não encontrada');
        }
        throw error;
      });
  }

  async getParticipants(eventId: string, currentUser?: CurrentUser) {
    await this.findOne(eventId);

    // A lista de participantes expõe contatos pessoais (e-mail/telefone):
    // exigir acesso hierárquico ao evento.
    if (currentUser && currentUser.role !== 'SYSTEM_ADMIN') {
      const hasAccess = await this.hierarchyService.hasAccessToEvent(currentUser.id, eventId);
      if (!hasAccess) {
        throw new ForbiddenException('Você não tem permissão para ver os participantes deste evento');
      }
    }

    // Contatos só para a coordenação; fiel/voluntário veem nome e comunidade
    const withContacts = canSeeEventContacts(currentUser);

    return this.prisma.eventParticipant.findMany({
      where: { eventId },
      include: {
        member: {
          select: {
            id: true,
            fullName: true,
            ...(withContacts ? { email: true, phone: true } : {}),
            communityId: true,
            community: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: {
        registeredAt: 'asc',
      },
    });
  }

  async duplicate(id: string, duplicateEventDto: DuplicateEventDto, user: CurrentUser) {
    const originalEvent = await this.findOne(id, user);
    await this.ensureManageEventAccess(id, user);

    const duration = originalEvent.endDate
      ? originalEvent.endDate.getTime() - originalEvent.startDate.getTime()
      : 0;

    const pastoralsToDuplicate = originalEvent.eventPastorals || [];
    // Só escalas vivas: a apagada ou cancelada pela coordenação não volta nas cópias
    const schedulesToCopy = duplicateEventDto.copyTeam
      ? await this.prisma.schedule.findMany({
          where: { eventId: id, deletedAt: null, status: { not: 'CANCELLED' } },
          include: { pastorals: true, assignments: true },
        })
      : [];
    // Datas inválidas barram antes de criar qualquer evento (antes, metade ficava criada)
    const startDates = duplicateEventDto.dates.map((dateStr) => ({
      dateStr,
      start: this.formatToISO(dateStr),
    }));
    const createdEvents: any[] = [];
    const failedDates: string[] = [];
    let lastError: unknown = null;

    for (const { dateStr, start: newStartDate } of startDates) {
      const newEndDate = duration > 0 ? new Date(newStartDate.getTime() + duration) : undefined;

      // Evento + escalas de cada data juntos: ou entra tudo, ou nada daquela data
      const newEvent = await this.prisma
        .$transaction(async (tx) => {
          const created = await tx.event.create({
            data: {
              title: originalEvent.title,
              description: originalEvent.description,
              type: originalEvent.type,
              startDate: newStartDate,
              endDate: newEndDate,
              location: originalEvent.location,
              isRecurring: false,
              maxParticipants: originalEvent.maxParticipants,
              isPublic: originalEvent.isPublic,
              status: originalEvent.status,
              communityId: originalEvent.communityId,
              eventPastorals: pastoralsToDuplicate.length
                ? {
                    create: pastoralsToDuplicate.map((eventPastoral: any) => ({
                      communityPastoralId: eventPastoral.communityPastoralId,
                      role: eventPastoral.role,
                      isLeader: eventPastoral.isLeader,
                      requiredPeople: eventPastoral.requiredPeople ?? 0,
                      notes: eventPastoral.notes,
                    })),
                  }
                : undefined,
            },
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
              eventPastorals: this.buildEventPastoralsInclude(),
              _count: {
                select: {
                  participants: true,
                },
              },
            },
          });

          if (schedulesToCopy.length > 0) {
            await this.cloneSchedulesForEvent(
              tx,
              schedulesToCopy,
              originalEvent.startDate,
              created.id,
              newStartDate,
            );
          }

          return created;
        })
        .catch((error) => {
          lastError = error;
          failedDates.push(dateStr);
          return null;
        });

      if (newEvent) createdEvents.push(newEvent);
    }

    // Nenhuma data entrou: o erro vale para a requisição inteira
    if (createdEvents.length === 0 && lastError) throw lastError;

    return {
      message: failedDates.length
        ? `${createdEvents.length} eventos criados com sucesso; ${failedDates.length} data(s) não puderam ser criadas`
        : `${createdEvents.length} eventos criados com sucesso`,
      events: createdEvents,
      failedDates,
    };
  }

  /**
   * Clona as escalas (e a equipe ja escalada) de um evento original para um novo evento
   * duplicado, preservando o deslocamento de horario entre a escala e o inicio do evento.
   * Atribuicoes clonadas voltam para status PENDING (a pessoa precisa reconfirmar).
   */
  private async cloneSchedulesForEvent(
    tx: Prisma.TransactionClient,
    schedulesToCopy: Array<{
      title: string;
      description: string | null;
      date: Date;
      pastorals: Array<{
        communityPastoralId: string;
        role: string | null;
        isLeader: boolean;
        requiredPeople: number;
      }>;
      assignments: Array<{
        memberId: string;
        role: string;
        communityPastoralId: string | null;
      }>;
    }>,
    originalEventStartDate: Date,
    newEventId: string,
    newEventStartDate: Date,
  ) {
    for (const originalSchedule of schedulesToCopy) {
      const offsetMs = originalSchedule.date.getTime() - originalEventStartDate.getTime();
      const newScheduleDate = new Date(newEventStartDate.getTime() + offsetMs);

      await tx.schedule.create({
        data: {
          title: originalSchedule.title,
          description: originalSchedule.description,
          date: newScheduleDate,
          eventId: newEventId,
          pastorals: originalSchedule.pastorals.length
            ? {
                create: originalSchedule.pastorals.map((pastoral) => ({
                  communityPastoralId: pastoral.communityPastoralId,
                  role: pastoral.role,
                  isLeader: pastoral.isLeader,
                  requiredPeople: pastoral.requiredPeople,
                })),
              }
            : undefined,
          assignments: originalSchedule.assignments.length
            ? {
                create: originalSchedule.assignments.map((assignment) => ({
                  memberId: assignment.memberId,
                  role: assignment.role,
                  communityPastoralId: assignment.communityPastoralId,
                })),
              }
            : undefined,
        },
      });
    }
  }

  async addPastoralToEvent(eventId: string, dto: AddPastoralToEventDto, currentUser?: CurrentUser) {
    const event = await this.prisma.event.findUnique({
      where: { id: eventId },
      include: {
        eventPastorals: true,
      },
    });

    if (!event) {
      throw new NotFoundException(`Evento com ID ${eventId} nao encontrado`);
    }

    const pastoral = await this.prisma.communityPastoral.findUnique({
      where: { id: dto.communityPastoralId },
      include: {
        globalPastoral: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!pastoral) {
      throw new NotFoundException(`Pastoral com ID ${dto.communityPastoralId} nao encontrada`);
    }

    if (pastoral.communityId !== event.communityId) {
      throw new BadRequestException('Evento e pastoral precisam pertencer a mesma comunidade');
    }

    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);

        if (!scopedPastoralIds.includes(dto.communityPastoralId) || currentUser.communityId !== event.communityId) {
          throw new ForbiddenException('Você só pode vincular a sua pastoral a eventos da sua comunidade');
        }
      } else {
        await this.ensureManageEventAccess(eventId, currentUser);
      }
    }

    return this.prisma.eventPastoral.upsert({
      where: {
        eventId_communityPastoralId: {
          eventId,
          communityPastoralId: dto.communityPastoralId,
        },
      },
      update: {
        role: dto.role,
        isLeader: dto.isLeader || false,
        requiredPeople: dto.requiredPeople ?? 0,
      },
      create: {
        eventId,
        communityPastoralId: dto.communityPastoralId,
        role: dto.role,
        isLeader: dto.isLeader || false,
        requiredPeople: dto.requiredPeople ?? 0,
      },
      include: {
        communityPastoral: {
          select: {
            id: true,
            communityId: true,
            // Campo legado para exibir planejamento no app web
            // quando não definido, considera 0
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
  }

  async getEventPastorals(eventId: string, currentUser?: CurrentUser) {
    let access: 'scope' | 'link' | null = null;
    if (currentUser) {
      access = await this.resolveEventReadAccess(eventId, currentUser);
      if (!access) {
        throw new ForbiddenException('Você não tem permissão para acessar este evento');
      }
    }
    // Acesso só por vínculo de fé: escalados sem contato, como para o fiel
    const withContacts = access !== 'link' && canSeeEventContacts(currentUser);

    const scopedPastoralIds =
      currentUser?.role === UserRole.PASTORAL_COORDINATOR
        ? await this.getScopedPastoralIds(currentUser)
        : [];

    return this.prisma.eventPastoral.findMany({
      where: {
        eventId,
        ...(this.getEventPastoralWhere(scopedPastoralIds) || {}),
      },
      include: {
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
        assignments: {
          include: {
            member: {
              // Fiel/voluntário: só o nome dos escalados
              select: withContacts ? MEMBER_CONTACT_SELECT : MEMBER_NAME_SELECT,
            },
          },
          orderBy: {
            createdAt: 'asc',
          },
        },
        _count: {
          select: {
            assignments: true,
          },
        },
      },
      orderBy: {
        isLeader: 'desc',
      },
    });
  }

  async removePastoralFromEvent(eventId: string, pastoralId: string, currentUser?: CurrentUser) {
    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
        if (!scopedPastoralIds.includes(pastoralId)) {
          throw new ForbiddenException('Você não pode remover outra pastoral deste evento');
        }
      } else {
        await this.ensureManageEventAccess(eventId, currentUser);
      }
    }

    const eventPastoral = await this.prisma.eventPastoral.findUnique({
      where: {
        eventId_communityPastoralId: {
          eventId,
          communityPastoralId: pastoralId,
        },
      },
    });

    if (!eventPastoral) {
      throw new NotFoundException('Pastoral não está vinculada a este evento');
    }

    return this.prisma.eventPastoral.delete({
      where: {
        eventId_communityPastoralId: {
          eventId,
          communityPastoralId: pastoralId,
        },
      },
    });
  }

  async createAssignment(
    eventId: string,
    pastoralId: string,
    dto: CreateAssignmentDto,
    currentUser?: CurrentUser,
  ) {
    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
        if (!scopedPastoralIds.includes(pastoralId)) {
          throw new ForbiddenException('Você não pode escalar membros de outra pastoral');
        }
      } else {
        await this.ensureManageEventAccess(eventId, currentUser);
      }
    }

    const eventPastoral = await this.prisma.eventPastoral.findUnique({
      where: {
        eventId_communityPastoralId: {
          eventId,
          communityPastoralId: pastoralId,
        },
      },
    });

    if (!eventPastoral) {
      throw new NotFoundException('Pastoral não está vinculada a este evento');
    }

    const pastoralMember = await this.prisma.pastoralMember.findFirst({
      where: {
        communityPastoralId: pastoralId,
        memberId: dto.memberId,
        isActive: true,
      },
    });

    if (!pastoralMember) {
      throw new BadRequestException('Membro não pertence a esta pastoral');
    }

    return this.prisma.eventPastoralAssignment.create({
      data: {
        eventPastoralId: eventPastoral.id,
        memberId: dto.memberId,
        role: dto.role,
        notes: dto.notes,
      },
      include: {
        member: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
          },
        },
      },
    });
  }

  async getAssignments(eventId: string, pastoralId: string, currentUser?: CurrentUser) {
    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
        if (!scopedPastoralIds.includes(pastoralId)) {
          throw new ForbiddenException('Você não pode visualizar atribuições de outra pastoral');
        }
      } else {
        await this.ensureManageEventAccess(eventId, currentUser);
      }
    }

    const eventPastoral = await this.prisma.eventPastoral.findUnique({
      where: {
        eventId_communityPastoralId: {
          eventId,
          communityPastoralId: pastoralId,
        },
      },
    });

    if (!eventPastoral) {
      throw new NotFoundException('Pastoral não está vinculada a este evento');
    }

    return this.prisma.eventPastoralAssignment.findMany({
      where: { eventPastoralId: eventPastoral.id },
      include: {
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
        createdAt: 'asc',
      },
    });
  }

  async checkinAssignment(
    assignmentId: string,
    dto: CheckinAssignmentDto,
    currentUser?: CurrentUser,
  ) {
    const assignment = await this.prisma.eventPastoralAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        eventPastoral: {
          select: {
            eventId: true,
            communityPastoralId: true,
          },
        },
      },
    });

    if (!assignment) {
      throw new NotFoundException('Escalação não encontrada');
    }

    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
        if (!scopedPastoralIds.includes(assignment.eventPastoral.communityPastoralId)) {
          throw new ForbiddenException('Você não pode registrar presença em outra pastoral');
        }
      } else {
        await this.ensureManageEventAccess(assignment.eventPastoral.eventId, currentUser);
      }
    }

    return this.prisma.eventPastoralAssignment.update({
      where: { id: assignmentId },
      data: {
        checkedIn: dto.checkedIn,
        checkedInAt: dto.checkedIn ? new Date() : null,
      },
      include: {
        member: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phone: true,
          },
        },
      },
    });
  }

  async removeAssignment(assignmentId: string, currentUser?: CurrentUser) {
    const assignment = await this.prisma.eventPastoralAssignment.findUnique({
      where: { id: assignmentId },
      include: {
        eventPastoral: {
          select: {
            eventId: true,
            communityPastoralId: true,
          },
        },
      },
    });

    if (!assignment) {
      throw new NotFoundException('Escalação não encontrada');
    }

    if (currentUser) {
      if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
        const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
        if (!scopedPastoralIds.includes(assignment.eventPastoral.communityPastoralId)) {
          throw new ForbiddenException('Você não pode remover atribuições de outra pastoral');
        }
      } else {
        await this.ensureManageEventAccess(assignment.eventPastoral.eventId, currentUser);
      }
    }

    return this.prisma.eventPastoralAssignment.delete({
      where: { id: assignmentId },
    });
  }
}
