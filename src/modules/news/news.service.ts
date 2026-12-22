import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ForbiddenException,
  Logger,
  Optional,
} from '@nestjs/common';
import { NotificationType, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CreateNewsDto } from './dto/create-news.dto';
import { UpdateNewsDto } from './dto/update-news.dto';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanAccessService } from '../plans/plan-access.service';

/** As leituras de avisos são públicas (sem login): o plano é conferido como um visitante. */
const PUBLIC_READER = { role: UserRole.FAITHFUL } as const;

/** Teto das listas públicas (antes, sem comunidade e sem take, saíam os avisos do país inteiro). */
export const NEWS_LIST_MAX = 100;
export const NEWS_RECENT_DEFAULT = 10;
export const NEWS_RECENT_MAX = 50;

/** Leitura pública é sempre de uma comunidade (como a agenda fixa). */
function requireCommunityId(communityId?: string): string {
  const id = typeof communityId === 'string' ? communityId.trim() : '';
  if (!id) {
    throw new BadRequestException('Informe a comunidade (communityId)');
  }
  return id;
}

/** `?limit` de /news/recent: padrão 10, máximo 50; inválido cai no padrão. */
function clampRecentLimit(limit?: number): number {
  if (limit == null || !Number.isFinite(limit) || limit < 1) return NEWS_RECENT_DEFAULT;
  return Math.min(Math.floor(limit), NEWS_RECENT_MAX);
}

@Injectable()
export class NewsService {
  private readonly logger = new Logger(NewsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly notificationsService: NotificationsService,
    // Opcional só para specs que montam o service à mão
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  /**
   * Avisos são recurso PAGO da comunidade (`news`). As leituras são públicas
   * (o guard não age sem login), então o corte é aqui: no PLAN_ENFORCEMENT=on
   * só entram avisos de comunidades com acesso. Em off/log nada muda.
   * Devolve `null` quando nenhuma comunidade do filtro tem acesso.
   */
  private async planWhere(where: any): Promise<any | null> {
    if (!this.planAccess || this.planAccess.enforcement() !== 'on') return where;
    const rows = await this.prisma.news.findMany({
      where,
      distinct: ['communityId'],
      select: { communityId: true },
    });
    const allowed = await this.planAccess.restrictToPaid(
      PUBLIC_READER,
      rows.map((row) => row.communityId),
    );
    if (!allowed) return where;
    if (allowed.size === 0) return null;
    return { AND: [where, { communityId: { in: [...allowed] } }] };
  }

  async create(createNewsDto: CreateNewsDto, currentUser?: CurrentUser) {
    const { communityId, ...rest } = createNewsDto;

    // Verificar se a comunidade existe
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
    });

    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${communityId} não encontrada`);
    }

    // Escopo: o autor só publica em comunidades do seu alcance
    if (currentUser) {
      const inScope = await this.hierarchyService.isCommunityInScope(currentUser, communityId);
      if (!inScope) {
        throw new ForbiddenException('Você não tem permissão para publicar nesta comunidade');
      }
    }

    const news = await this.prisma.news.create({
      data: {
        ...rest,
        communityId,
      },
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    // Comunicado segmentado por comunidade: dispara notificação aos usuários
    // da comunidade (respeitando opt-out no NotificationsService). Fora do
    // caminho da requisição (eng-qualidade-02): quem publica não espera o
    // aviso chegar a milhares de fiéis; o push sai pela outbox.
    this.broadcastToCommunity(news).catch((error) =>
      this.logger.warn(`Falha ao avisar a comunidade do comunicado ${news.id}: ${error}`),
    );

    return news;
  }

  /**
   * Notifica os usuários vinculados à comunidade do aviso. Best-effort.
   * O tipo URGENT_NOTICE/NEWS respeita o opt-out de comunicações do titular.
   */
  private async broadcastToCommunity(news: {
    id: string;
    title: string;
    communityId: string;
    isUrgent: boolean;
  }) {
    const users = await this.prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          { communityId: news.communityId },
          { communities: { some: { communityId: news.communityId, isActive: true } } },
        ],
      },
      select: { id: true },
    });

    if (users.length === 0) {
      return;
    }

    await this.notificationsService.notifyUsers(
      users.map((user) => user.id),
      news.isUrgent ? NotificationType.URGENT_NOTICE : NotificationType.NEWS,
      news.isUrgent ? 'Aviso urgente' : 'Novo comunicado',
      news.title,
      { newsId: news.id },
      // Difusão: quem não tem o app não recebe SMS pago por comunicado (regra B8)
      { bulk: true },
    );
  }

  async findAll(communityId?: string, category?: string, isUrgent?: boolean) {
    const where: any = { communityId: requireCommunityId(communityId) };

    if (category) {
      where.category = category;
    }

    if (isUrgent !== undefined) {
      where.isUrgent = isUrgent;
    }

    const planned = await this.planWhere(where);
    if (!planned) return [];

    return this.prisma.news.findMany({
      where: planned,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: [
        { isUrgent: 'desc' },
        { publishedAt: 'desc' },
      ],
      take: NEWS_LIST_MAX,
    });
  }

  /**
   * GET /news/:id (público). No PLAN_ENFORCEMENT=on, aviso de comunidade sem
   * acesso responde 404 — igual a um aviso que não existe.
   */
  async findOne(id: string) {
    const news = await this.getOrThrow(id);
    if (
      this.planAccess &&
      this.planAccess.enforcement() === 'on' &&
      !(await this.planAccess.communityHasAccess(news.communityId))
    ) {
      throw new NotFoundException(`Notícia com ID ${id} não encontrada`);
    }
    return news;
  }

  /** Leitura interna (editar/apagar): sem o corte do plano — o guard da rota decide. */
  private async getOrThrow(id: string) {
    const news = await this.prisma.news.findUnique({
      where: { id },
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!news) {
      throw new NotFoundException(`Notícia com ID ${id} não encontrada`);
    }

    return news;
  }

  /**
   * Editar/mover/apagar aviso: o ator precisa GERIR a comunidade do aviso
   * (canManageCommunity) — antes, COMMUNITY_COORDINATOR+ de qualquer paróquia
   * editava, movia ou apagava o aviso de outra. Negar por padrão.
   */
  private async assertCanManageNews(communityId: string, currentUser?: CurrentUser) {
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não tem permissão para alterar este aviso');
    }
    const canManage = await this.hierarchyService.canManageCommunity(currentUser.id, communityId);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para alterar avisos desta comunidade');
    }
  }

  async update(id: string, updateNewsDto: UpdateNewsDto, currentUser?: CurrentUser) {
    const news = await this.getOrThrow(id); // Verifica se existe
    await this.assertCanManageNews(news.communityId, currentUser);

    // Mover o aviso: o destino também precisa estar sob a gestão do ator
    if (updateNewsDto.communityId && updateNewsDto.communityId !== news.communityId) {
      const target = await this.prisma.community.findUnique({
        where: { id: updateNewsDto.communityId },
        select: { id: true },
      });
      if (!target) {
        throw new NotFoundException(`Comunidade com ID ${updateNewsDto.communityId} não encontrada`);
      }
      await this.assertCanManageNews(updateNewsDto.communityId, currentUser);
    }

    return this.prisma.news.update({
      where: { id },
      data: updateNewsDto,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });
  }

  async remove(id: string, currentUser?: CurrentUser) {
    const news = await this.getOrThrow(id); // Verifica se existe
    await this.assertCanManageNews(news.communityId, currentUser);

    return this.prisma.news.delete({
      where: { id },
    });
  }

  // Obter notícias recentes
  async findRecent(communityId?: string, limit?: number) {
    const where: any = { communityId: requireCommunityId(communityId) };

    const planned = await this.planWhere(where);
    if (!planned) return [];

    return this.prisma.news.findMany({
      where: planned,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        publishedAt: 'desc',
      },
      take: clampRecentLimit(limit),
    });
  }

  // Obter avisos urgentes
  async findUrgent(communityId?: string) {
    const where: any = { isUrgent: true, communityId: requireCommunityId(communityId) };

    const planned = await this.planWhere(where);
    if (!planned) return [];

    return this.prisma.news.findMany({
      where: planned,
      include: {
        community: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        publishedAt: 'desc',
      },
      take: NEWS_LIST_MAX,
    });
  }
}

