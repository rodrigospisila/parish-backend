import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger, Optional } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { CreatePrayerRequestDto } from './dto/create-prayer-request.dto';
import { UpdatePrayerRequestDto } from './dto/update-prayer-request.dto';
import { NotificationType, PrayerRequestCategory, PrayerRequestStatus, UserRole } from '@prisma/client';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { PlanAccessService } from '../plans/plan-access.service';
import { planFilter } from '../../common/plan-list';
import { todayYmd } from '../../common/schedule-time';

/** Autor visto por quem NÃO modera: só o nome (nada de id, e-mail ou cadastro). */
const AUTHOR_PUBLIC = { select: { fullName: true } } as const;
/** Autor visto pela moderação: o necessário para moderar e prevenir abuso. */
const AUTHOR_MODERATOR = { select: { id: true, fullName: true, email: true } } as const;

/** Mural: página padrão/máxima e validade (pedido antigo sai do mural). */
const WALL_DEFAULT_LIMIT = 50;
const WALL_MAX_LIMIT = 100;
const WALL_DEFAULT_DAYS = 60;
const WALL_MAX_DAYS = 365;
/** "Meus pedidos": os mais recentes do próprio autor. */
const MINE_LIMIT = 100;

/**
 * Chave opaca do autor, só de pedido NÃO anônimo (cujo nome já aparece no
 * mural): o app usa para "não ver mais pedidos desta pessoa" sem receber o
 * memberId. Pedido anônimo não tem chave — não dá para ligá-lo a ninguém.
 */
function authorKeyOf(memberId: string): string {
  return createHash('sha256').update(`prayer-author:${memberId}`).digest('hex').slice(0, 24);
}

/** Inteiro de query entre min e max; ausente → padrão; inválido → 400. */
function parseBoundedInt(value: string | undefined, fallback: number, min: number, max: number, label: string) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new BadRequestException(`${label} inválido`);
  }
  return Math.min(parsed, max);
}

type PrayerRow = {
  id: string;
  title: string;
  description: string;
  category: PrayerRequestCategory;
  isAnonymous: boolean;
  status: PrayerRequestStatus;
  prayerCount: number;
  communityId: string;
  memberId: string | null;
  createdAt: Date;
  updatedAt: Date;
  community?: { id: string; name: string } | null;
  member?: { id: string; fullName: string; email: string | null } | null;
};

/**
 * Remove a identificação do autor quando o pedido é anônimo.
 * Moderadores (COMMUNITY_COORDINATOR ou superior) continuam vendo o autor,
 * pois precisam dele para moderação e prevenção de abuso.
 */
function maskAnonymous<T extends { isAnonymous: boolean; member?: unknown; memberId?: string | null }>(
  request: T,
  viewerRole?: UserRole,
): T {
  const isModerator = viewerRole
    ? isRoleAtLeast(viewerRole, UserRole.COMMUNITY_COORDINATOR)
    : false;

  if (!request.isAnonymous || isModerator) {
    return request;
  }

  return {
    ...request,
    member: null,
    ...(('memberId' in request) ? { memberId: null } : {}),
  };
}

/** Visão de quem não modera: autor só pelo nome (e nenhum, se anônimo), sem memberId. */
function publicView(row: PrayerRow, isOwn = false) {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    isAnonymous: row.isAnonymous,
    status: row.status,
    prayerCount: row.prayerCount,
    communityId: row.communityId,
    community: row.community ? { id: row.community.id, name: row.community.name } : null,
    // O próprio autor sempre se reconhece; para os demais, anônimo é anônimo
    member: row.member && (isOwn || !row.isAnonymous) ? { fullName: row.member.fullName } : null,
    memberId: null,
    isOwn,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class PrayerRequestsService {
  private readonly logger = new Logger(PrayerRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    private readonly notificationsService: NotificationsService,
    // Plano por comunidade nas listas (opcional só para specs que montam o service à mão)
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  private actor(user: CurrentUser) {
    return { id: user.id, email: user.email, role: user.role };
  }

  async create(createPrayerRequestDto: CreatePrayerRequestDto, currentUser: CurrentUser) {
    // Negar por padrão: a rota sempre injeta o usuário
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não pode criar pedidos de oração para esta comunidade');
    }
    const { communityId, memberId: requestedMemberId, ...rest } = createPrayerRequestDto;

    // Verificar se a comunidade existe
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
    });

    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${communityId} não encontrada`);
    }

    // Escopo: o solicitante só pode criar pedidos para comunidades das quais participa
    // (ou que administra, no caso de papéis administrativos)
    const inScope = await this.hierarchyService.isCommunityInScope(currentUser, communityId);
    if (!inScope) {
      throw new ForbiddenException('Você não pode criar pedidos de oração para esta comunidade');
    }

    // Autor = membro do usuário logado. O memberId do corpo só vale para a
    // coordenação (cadastrar em nome de alguém) e para membro do seu escopo;
    // fiel nunca escolhe o autor
    let memberId: string | undefined = undefined;
    const canPickAuthor = isRoleAtLeast(currentUser.role, UserRole.PASTORAL_COORDINATOR);
    if (requestedMemberId && canPickAuthor) {
      const member = await this.prisma.member.findUnique({
        where: { id: requestedMemberId },
      });
      if (!member) {
        throw new NotFoundException(`Membro com ID ${requestedMemberId} não encontrado`);
      }
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, requestedMemberId);
      if (!canManage) {
        throw new ForbiddenException('Membro fora do seu escopo');
      }
      memberId = requestedMemberId;
    } else {
      memberId = (await this.ownMemberId(currentUser)) ?? undefined;
    }

    const created = await this.prisma.prayerRequest.create({
      data: {
        ...rest,
        communityId,
        memberId,
        status: PrayerRequestStatus.PENDING, // Requer moderação
      },
      include: {
        community: {
          select: {
            id: true,
            name: true,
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

    await this.auditService.log({
      actor: this.actor(currentUser),
      action: 'CREATE',
      entity: 'PrayerRequest',
      entityId: created.id,
      metadata: { communityId, isAnonymous: created.isAnonymous, category: created.category },
    });

    await this.notifyModeratorsOfNewRequest(created.id, communityId, currentUser.id);

    return created;
  }

  /**
   * Avisa a moderação da comunidade de que há pedido aguardando. Teto natural:
   * só quando a fila estava vazia (com outros pendentes, a moderação já foi
   * avisada). Sem o texto nem o autor no aviso. Nunca derruba a criação.
   */
  private async notifyModeratorsOfNewRequest(prayerRequestId: string, communityId: string, authorUserId: string) {
    try {
      const otherPending = await this.prisma.prayerRequest.count({
        where: { communityId, status: PrayerRequestStatus.PENDING, id: { not: prayerRequestId } },
      });
      if (otherPending > 0) return;
      const { moderatorIds, communityName } = await this.communityModerators(communityId, authorUserId, false);
      if (!moderatorIds.length) return;
      await this.notificationsService.notifyUsers(
        moderatorIds,
        NotificationType.PRAYER_REQUEST,
        'Pedido de oração para aprovar',
        `Há um pedido de oração${communityName ? ` da ${communityName}` : ''} aguardando aprovação para o mural.`,
        { type: NotificationType.PRAYER_REQUEST, kind: 'prayer-request-pending', prayerRequestId, communityId },
        { bulk: true },
      );
    } catch (error) {
      this.logger.warn(`Aviso do pedido de oração ${prayerRequestId} à moderação falhou: ${(error as Error).message}`);
    }
  }

  // ========== ESCOPO ==========

  /** Membro (cadastro) do usuário logado — o JwtStrategy já o carrega; senão, consulta. */
  private async ownMemberId(user: CurrentUser): Promise<string | null> {
    const fromToken = (user as any)?.member?.id as string | undefined;
    if (fromToken) return fromToken;
    const own = await this.prisma.member.findFirst({
      where: { userId: user.id, deletedAt: null },
      select: { id: true },
    });
    return own?.id ?? null;
  }

  /**
   * Comunidades que o moderador alcança (null = todas, só SYSTEM_ADMIN).
   * Negar por padrão: sem usuário ou abaixo de COMMUNITY_COORDINATOR → nenhuma.
   */
  private async moderationScope(user?: CurrentUser): Promise<string[] | null> {
    if (!user?.id || !isRoleAtLeast(user.role, UserRole.COMMUNITY_COORDINATOR)) return [];
    if (user.role === UserRole.SYSTEM_ADMIN) return null;
    if (user.role === UserRole.DIOCESAN_ADMIN && user.dioceseId) {
      const rows = await this.prisma.community.findMany({
        where: { parish: { dioceseId: user.dioceseId } },
        select: { id: true },
      });
      return rows.map((c) => c.id);
    }
    if (user.role === UserRole.PARISH_ADMIN && user.parishId) {
      const rows = await this.prisma.community.findMany({ where: { parishId: user.parishId }, select: { id: true } });
      return rows.map((c) => c.id);
    }
    // Moderação é gestão: vínculo de fé não entra (a leitura soma os vínculos no readScope)
    return this.hierarchyService.getCommunityScopeIds(user);
  }

  /**
   * Comunidades cujo mural (pedidos APROVADOS) o usuário lê: as que modera mais
   * a principal e os vínculos ativos (do usuário e do cadastro de membro — as
   * comunidades secundárias do app). null = todas (SYSTEM_ADMIN).
   */
  private async readScope(user?: CurrentUser): Promise<string[] | null> {
    if (!user?.id) return [];
    const moderated = await this.moderationScope(user);
    if (moderated === null) return null;
    const userLinks = (user.communities ?? []).filter((c) => c.isActive !== false).map((c) => c.communityId);
    const memberLinks = await this.prisma.memberCommunity.findMany({
      where: { isActive: true, member: { userId: user.id, deletedAt: null } },
      select: { communityId: true },
    });
    return [
      ...new Set(
        [...moderated, user.communityId, ...userLinks, ...memberLinks.map((l) => l.communityId)].filter(
          (id): id is string => !!id,
        ),
      ),
    ];
  }

  /** Recorta o where pelo escopo; communityId explícito fora dele → 403. */
  private applyScope(where: any, scope: string[] | null, communityId?: string) {
    if (communityId) {
      if (scope && !scope.includes(communityId)) {
        throw new ForbiddenException('Comunidade fora do seu escopo');
      }
      where.communityId = communityId;
    } else if (scope) {
      where.communityId = { in: scope };
    }
    return where;
  }

  /** Leitura interna (sem recorte) — nunca devolvida como está para fora. */
  private async loadRaw(id: string): Promise<PrayerRow> {
    const prayerRequest = await this.prisma.prayerRequest.findUnique({
      where: { id },
      include: {
        community: { select: { id: true, name: true } },
        member: AUTHOR_MODERATOR,
      },
    });

    if (!prayerRequest) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }
    return prayerRequest as PrayerRow;
  }

  // ========== LEITURA ==========

  /** Lista da moderação: só as comunidades do moderationScope. */
  async findAll(
    currentUser: CurrentUser,
    communityId?: string,
    category?: PrayerRequestCategory,
    status?: PrayerRequestStatus,
  ) {
    const scope = await this.moderationScope(currentUser);
    const where: any = this.applyScope({}, scope, communityId);

    if (category) {
      where.category = category;
    }

    if (status) {
      where.status = status;
    }

    const requests = await this.prisma.prayerRequest.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        member: {
          select: {
            id: true,
            fullName: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
      // Os 500 mais recentes: a lista da moderação cresce sem fim
      take: 500,
    });
    // Plano (só no modo on): saem os pedidos de comunidades sem acesso
    return planFilter(this.planAccess, currentUser, requests, (request) => request.communityId);
  }

  /**
   * Mural: pedidos APROVADOS das comunidades do usuário (principal e vínculos),
   * do mais novo para o mais antigo, em páginas: `limit` (padrão 50, máx. 100),
   * `before` (createdAt do último item recebido) e `days` (validade: padrão
   * 60, máx. 365). A resposta continua sendo uma lista.
   */
  async findApproved(
    currentUser: CurrentUser,
    communityId?: string,
    category?: PrayerRequestCategory,
    page: { limit?: string; before?: string; days?: string } = {},
  ) {
    const scope = await this.readScope(currentUser);
    const where: any = this.applyScope({ status: PrayerRequestStatus.APPROVED }, scope, communityId);

    if (category) {
      where.category = category;
    }

    const limit = parseBoundedInt(page.limit, WALL_DEFAULT_LIMIT, 1, WALL_MAX_LIMIT, 'Limite');
    const days = parseBoundedInt(page.days, WALL_DEFAULT_DAYS, 1, WALL_MAX_DAYS, 'Período em dias');
    const before = page.before ? new Date(page.before) : null;
    if (before && Number.isNaN(before.getTime())) {
      throw new BadRequestException('Data de referência inválida');
    }
    where.createdAt = {
      gte: new Date(Date.now() - days * 86_400_000),
      ...(before ? { lt: before } : {}),
    };

    // Autores que a pessoa pediu para não ver mais: só os pedidos COM nome.
    // Esconder também os anônimos do bloqueado revelaria quem os escreveu
    // (comparando o mural antes e depois do bloqueio)
    const blocked = currentUser?.id
      ? await this.prisma.prayerRequestAuthorBlock.findMany({
          where: { userId: currentUser.id },
          select: { blockedMemberId: true },
        })
      : [];
    if (blocked.length) {
      where.OR = [
        { memberId: null },
        { isAnonymous: true },
        { memberId: { notIn: blocked.map((block) => block.blockedMemberId) } },
      ];
    }

    const requests = await this.prisma.prayerRequest.findMany({
      where,
      select: {
        id: true,
        title: true,
        description: true,
        category: true,
        isAnonymous: true,
        prayerCount: true,
        createdAt: true,
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        // id só para a chave opaca do autor; nunca sai na resposta
        member: { select: { id: true, fullName: true } },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: limit,
    });

    // Plano (só no modo on): mural só das comunidades com acesso
    const visible = await planFilter(this.planAccess, currentUser, requests, (request) => request.community?.id);

    // Lista pública (fiéis): pedidos anônimos NUNCA expõem o autor
    return visible.map(({ member, ...request }) => {
      const masked = maskAnonymous({ ...request, member });
      return {
        ...masked,
        member: masked.member && member ? { fullName: member.fullName } : null,
        authorKey: masked.member && member ? authorKeyOf(member.id) : null,
      };
    });
  }

  /** "Meus pedidos": os pedidos do próprio autor, em qualquer situação (pendente, aprovado, recusado). */
  async findMine(currentUser: CurrentUser) {
    const memberId = currentUser?.id ? await this.ownMemberId(currentUser) : null;
    if (!memberId) return [];

    const rows = await this.prisma.prayerRequest.findMany({
      where: { memberId },
      include: {
        community: { select: { id: true, name: true } },
        member: AUTHOR_PUBLIC,
      },
      orderBy: { createdAt: 'desc' },
      take: MINE_LIMIT,
    });
    return rows.map((row) => publicView(row as PrayerRow, true));
  }

  async findPending(communityId: string | undefined, currentUser: CurrentUser) {
    // Moderação é por escopo: coordenador vê só a(s) sua(s) comunidade(s)
    const scope = await this.moderationScope(currentUser);
    let where: any;
    try {
      where = this.applyScope({ status: PrayerRequestStatus.PENDING }, scope, communityId);
    } catch {
      throw new ForbiddenException('Comunidade fora do seu escopo de moderação');
    }

    const pending = await this.prisma.prayerRequest.findMany({
      where,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
        member: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
      orderBy: {
        createdAt: 'asc',
      },
    });
    return planFilter(this.planAccess, currentUser, pending, (request) => request.communityId);
  }

  /**
   * Detalhe (negar por padrão):
   * - moderador da comunidade do pedido: tudo, com autor (id, nome, e-mail);
   * - o próprio autor: o pedido em qualquer status, autor só pelo nome;
   * - demais: só pedido APROVADO de comunidade do seu mural, autor só pelo nome
   *   (nenhum, se anônimo).
   * Fora disso, 404 — nem a existência do pedido vaza.
   */
  async findOne(id: string, currentUser: CurrentUser) {
    if (!currentUser?.id) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }
    const row = await this.loadRaw(id);

    const modScope = await this.moderationScope(currentUser);
    if (modScope === null || modScope.includes(row.communityId)) {
      return row;
    }

    const ownMemberId = await this.ownMemberId(currentUser);
    if (ownMemberId && row.memberId === ownMemberId) {
      return publicView(row, true);
    }

    if (row.status === PrayerRequestStatus.APPROVED) {
      const scope = await this.readScope(currentUser);
      if (scope === null || scope.includes(row.communityId)) {
        return publicView(row);
      }
    }

    throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
  }

  // ========== EDIÇÃO (moderação) ==========

  async update(id: string, updatePrayerRequestDto: UpdatePrayerRequestDto, currentUser: CurrentUser) {
    const row = await this.loadRaw(id);
    await this.assertCanModerate(row, currentUser);

    // Só o conteúdo do pedido; o autor nunca é trocado por aqui
    const { title, description, category, isAnonymous, communityId } = updatePrayerRequestDto;
    const data: any = {};
    if (title !== undefined) data.title = title;
    if (description !== undefined) data.description = description;
    if (category !== undefined) data.category = category;
    if (isAnonymous !== undefined) data.isAnonymous = isAnonymous;
    if (communityId !== undefined && communityId !== row.communityId) {
      // Mover o pedido: o destino também precisa estar no escopo de moderação
      await this.assertCanModerate({ communityId }, currentUser);
      data.communityId = communityId;
    }

    const updated = await this.prisma.prayerRequest.update({
      where: { id },
      data,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    await this.auditService.log({
      actor: this.actor(currentUser),
      action: 'UPDATE',
      entity: 'PrayerRequest',
      entityId: id,
      metadata: { fields: Object.keys(data), communityId: updated.communityId },
    });

    return updated;
  }

  async remove(id: string, currentUser: CurrentUser) {
    const row = await this.loadRaw(id);
    await this.assertCanModerate(row, currentUser);

    const removed = await this.prisma.prayerRequest.delete({
      where: { id },
      select: { id: true, communityId: true, status: true },
    });

    await this.auditService.log({
      actor: this.actor(currentUser),
      action: 'DELETE',
      entity: 'PrayerRequest',
      entityId: id,
      before: { communityId: row.communityId, status: row.status },
    });

    return removed;
  }

  /**
   * O autor retira o próprio pedido (dado de saúde e de fé — LGPD): apaga de
   * vez, em qualquer situação. Pedido de outra pessoa → 404 (nem a existência vaza).
   */
  async withdraw(id: string, currentUser: CurrentUser) {
    const memberId = currentUser?.id ? await this.ownMemberId(currentUser) : null;
    const row = await this.loadRaw(id);
    if (!memberId || row.memberId !== memberId) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }

    await this.prisma.prayerRequest.delete({ where: { id } });

    await this.auditService.log({
      actor: this.actor(currentUser),
      action: 'DELETE',
      entity: 'PrayerRequest',
      entityId: id,
      before: { communityId: row.communityId, status: row.status },
      metadata: { byAuthor: true },
    });

    return { id, removed: true };
  }

  // ========== DENÚNCIA (diretriz 1.2 da App Store) ==========

  /**
   * Quem vê o pedido no mural pode denunciá-lo: ele sai do mural na hora (volta
   * a PENDENTE) e a moderação da comunidade é avisada para revisar — aprovar de
   * novo ou rejeitar. Só a primeira denúncia muda o status e avisa (CAS em
   * APROVADO); as seguintes ficam só na auditoria. Fora do mural do usuário → 404.
   */
  async report(id: string, currentUser: CurrentUser, reason?: string) {
    const row = await this.loadRaw(id);

    const scope = await this.readScope(currentUser);
    if (scope !== null && !scope.includes(row.communityId)) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }

    // Uma denúncia por pessoa e pedido (repetir só atualiza o motivo)
    const trimmedReason = reason?.trim() || null;
    await this.prisma.prayerRequestReport.upsert({
      where: { prayerRequestId_reporterUserId: { prayerRequestId: id, reporterUserId: currentUser.id } },
      create: { prayerRequestId: id, reporterUserId: currentUser.id, reason: trimmedReason },
      update: trimmedReason ? { reason: trimmedReason } : {},
    });

    const { count } = await this.prisma.prayerRequest.updateMany({
      where: { id, status: PrayerRequestStatus.APPROVED },
      data: { status: PrayerRequestStatus.PENDING },
    });

    await this.auditService.log({
      actor: this.actor(currentUser),
      action: 'UPDATE',
      entity: 'PrayerRequest',
      entityId: id,
      metadata: { reported: true, reason: trimmedReason, removedFromWall: count > 0 },
    });

    if (count > 0) {
      await this.notifyModeratorsOfReport(row, currentUser.id);
    }

    return { id, reported: true };
  }

  /**
   * "Não ver mais pedidos desta pessoa": guarda o bloqueio no servidor. Só para
   * pedido com nome (o mesmo que recebe authorKey): em pedido anônimo, o efeito
   * no mural revelaria quem o escreveu. Mesma regra de leitura da denúncia;
   * fora do mural do usuário → 404.
   */
  async blockAuthor(id: string, currentUser: CurrentUser) {
    const row = await this.loadRaw(id);

    const scope = await this.readScope(currentUser);
    if (scope !== null && !scope.includes(row.communityId)) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }
    if (!row.memberId) {
      throw new BadRequestException('Não é possível ocultar o autor deste pedido. Você pode denunciá-lo.');
    }
    const ownMemberId = await this.ownMemberId(currentUser);
    if (ownMemberId && row.memberId === ownMemberId) {
      throw new BadRequestException('Este pedido é seu');
    }
    if (row.isAnonymous) {
      throw new BadRequestException('Este pedido é anônimo: não dá para ocultar quem o escreveu. Você pode denunciá-lo.');
    }

    await this.prisma.prayerRequestAuthorBlock.upsert({
      where: { userId_blockedMemberId: { userId: currentUser.id, blockedMemberId: row.memberId } },
      create: { userId: currentUser.id, blockedMemberId: row.memberId },
      update: {},
    });

    return { id, blocked: true };
  }

  /** Desfaz todos os "não ver mais pedidos desta pessoa" do usuário. */
  async clearAuthorBlocks(currentUser: CurrentUser) {
    const { count } = await this.prisma.prayerRequestAuthorBlock.deleteMany({
      where: { userId: currentUser.id },
    });
    return { removed: count };
  }

  /**
   * Moderação da comunidade (mesma regra do moderationScope), sem quem fez a
   * ação; `withPlatform`: também a plataforma (denúncia).
   */
  private async communityModerators(communityId: string, excludeUserId: string, withPlatform: boolean) {
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
      select: { name: true, parishId: true, parish: { select: { dioceseId: true } } },
    });
    const moderators = await this.prisma.user.findMany({
      where: {
        isActive: true,
        id: { not: excludeUserId },
        OR: [
          ...(withPlatform ? [{ role: UserRole.SYSTEM_ADMIN }] : []),
          { role: UserRole.COMMUNITY_COORDINATOR, communityId },
          ...(community?.parishId
            ? [
                { role: UserRole.PARISH_ADMIN, parishId: community.parishId },
                {
                  role: UserRole.COMMUNITY_COORDINATOR,
                  parishId: community.parishId,
                  communities: {
                    some: { communityId, isActive: true, role: UserRole.COMMUNITY_COORDINATOR },
                  },
                },
              ]
            : []),
          ...(community?.parish?.dioceseId
            ? [{ role: UserRole.DIOCESAN_ADMIN, dioceseId: community.parish.dioceseId }]
            : []),
        ],
      },
      select: { id: true },
    });
    return { moderatorIds: moderators.map((user) => user.id), communityName: community?.name ?? null };
  }

  /** Moderação da comunidade do pedido (mesma regra do moderationScope) e a plataforma. */
  private async notifyModeratorsOfReport(row: PrayerRow, reporterUserId: string) {
    try {
      const { moderatorIds, communityName } = await this.communityModerators(row.communityId, reporterUserId, true);
      if (!moderatorIds.length) return;

      // Sem o texto do pedido nem o autor no aviso: o conteúdo fica na moderação
      await this.notificationsService.notifyUsers(
        moderatorIds,
        NotificationType.PRAYER_REQUEST,
        'Pedido de oração denunciado',
        `Um pedido de oração${communityName ? ` da ${communityName}` : ''} foi denunciado e saiu do mural. Revise nos pedidos pendentes: aprove de novo ou rejeite.`,
        { type: NotificationType.PRAYER_REQUEST, kind: 'prayer-request-reported', prayerRequestId: row.id, communityId: row.communityId },
      );
    } catch (error) {
      this.logger.warn(`Aviso da denúncia do pedido ${row.id} falhou: ${(error as Error).message}`);
    }
  }

  // ========== MODERAÇÃO ==========

  /** Negar por padrão: sem usuário, sem papel de moderação ou fora do escopo → 403. */
  private async assertCanModerate(prayerRequest: { communityId?: string | null }, user?: CurrentUser) {
    const communityId = prayerRequest.communityId;
    const scope = await this.moderationScope(user);
    if (!communityId || (scope !== null && !scope.includes(communityId))) {
      throw new ForbiddenException('Você não modera pedidos desta comunidade');
    }
  }

  async approve(id: string, currentUser: CurrentUser) {
    const prayerRequest = await this.loadRaw(id);
    await this.assertCanModerate(prayerRequest, currentUser);

    if (prayerRequest.status === PrayerRequestStatus.APPROVED) {
      throw new ForbiddenException('Pedido já foi aprovado');
    }

    const approved = await this.prisma.prayerRequest.update({
      where: { id },
      data: {
        status: PrayerRequestStatus.APPROVED,
      },
    });

    await this.notifyAuthor(
      prayerRequest,
      currentUser.id,
      'Pedido de oração aprovado',
      `Seu pedido de oração "${prayerRequest.title}" foi aprovado e já está no mural da comunidade.`,
      'prayer-request-approved',
    );

    return approved;
  }

  async reject(id: string, currentUser: CurrentUser, reason?: string) {
    const prayerRequest = await this.loadRaw(id);
    await this.assertCanModerate(prayerRequest, currentUser);

    if (prayerRequest.status === PrayerRequestStatus.REJECTED) {
      throw new ForbiddenException('Pedido já foi rejeitado');
    }

    const rejected = await this.prisma.prayerRequest.update({
      where: { id },
      data: {
        status: PrayerRequestStatus.REJECTED,
      },
    });

    const trimmedReason = reason?.trim();
    if (trimmedReason) {
      await this.auditService.log({
        actor: this.actor(currentUser),
        action: 'UPDATE',
        entity: 'PrayerRequest',
        entityId: id,
        metadata: { rejected: true, reason: trimmedReason },
      });
    }
    await this.notifyAuthor(
      prayerRequest,
      currentUser.id,
      'Pedido de oração não publicado',
      `Seu pedido de oração "${prayerRequest.title}" não foi publicado no mural.${trimmedReason ? ` Motivo: ${trimmedReason}` : ' Se quiser, fale com a coordenação da comunidade.'}`,
      'prayer-request-rejected',
    );

    return rejected;
  }

  /**
   * Avisa o autor do resultado da moderação (o pedido some ou aparece no mural
   * e, antes, ele não sabia por quê). Não avisa quem moderou o próprio pedido.
   * Nunca derruba a moderação.
   */
  private async notifyAuthor(row: PrayerRow, moderatorUserId: string, title: string, body: string, kind: string) {
    if (!row.memberId) return;
    try {
      const author = await this.prisma.member.findUnique({
        where: { id: row.memberId },
        select: { userId: true },
      });
      if (!author?.userId || author.userId === moderatorUserId) return;
      await this.notificationsService.notifyUsers(
        [author.userId],
        NotificationType.PRAYER_REQUEST,
        title,
        body,
        { type: NotificationType.PRAYER_REQUEST, kind, prayerRequestId: row.id, communityId: row.communityId },
      );
    } catch (error) {
      this.logger.warn(`Aviso ao autor do pedido ${row.id} falhou: ${(error as Error).message}`);
    }
  }

  // ========== CONTADOR DE ORAÇÕES ==========

  async incrementPrayerCount(id: string, currentUser: CurrentUser) {
    const prayerRequest = await this.loadRaw(id);

    // Só reza (e conta) quem enxerga o pedido no mural
    const scope = await this.readScope(currentUser);
    if (scope !== null && !scope.includes(prayerRequest.communityId)) {
      throw new NotFoundException(`Pedido de oração com ID ${id} não encontrado`);
    }

    if (prayerRequest.status !== PrayerRequestStatus.APPROVED) {
      throw new ForbiddenException('Apenas pedidos aprovados podem receber orações');
    }

    // Uma oração por pessoa, por pedido, por dia (Brasília): tocar de novo
    // devolve o contador sem somar. Só o contador: a linha completa exporia
    // memberId de pedido anônimo
    const select = { id: true, prayerCount: true } as const;
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.prayerRequestPrayer.createMany({
        data: [{ prayerRequestId: id, userId: currentUser.id, day: todayYmd() }],
        skipDuplicates: true,
      });
      if (count === 0) {
        return tx.prayerRequest.findUniqueOrThrow({ where: { id }, select });
      }
      return tx.prayerRequest.update({
        where: { id },
        data: { prayerCount: { increment: 1 } },
        select,
      });
    });
  }

  // ========== ESTATÍSTICAS ==========

  async getStats(currentUser: CurrentUser, communityId?: string) {
    const scope = await this.moderationScope(currentUser);
    const where: any = this.applyScope({}, scope, communityId);

    const total = await this.prisma.prayerRequest.count({ where });
    const pending = await this.prisma.prayerRequest.count({
      where: { ...where, status: PrayerRequestStatus.PENDING },
    });
    const approved = await this.prisma.prayerRequest.count({
      where: { ...where, status: PrayerRequestStatus.APPROVED },
    });
    const rejected = await this.prisma.prayerRequest.count({
      where: { ...where, status: PrayerRequestStatus.REJECTED },
    });

    const totalPrayers = await this.prisma.prayerRequest.aggregate({
      where: { ...where, status: PrayerRequestStatus.APPROVED },
      _sum: {
        prayerCount: true,
      },
    });

    return {
      total,
      pending,
      approved,
      rejected,
      totalPrayers: totalPrayers._sum.prayerCount || 0,
    };
  }
}
