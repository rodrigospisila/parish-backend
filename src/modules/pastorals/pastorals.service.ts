import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { CreateGlobalPastoralDto } from './dto/create-global-pastoral.dto';
import { UpdateGlobalPastoralDto } from './dto/update-global-pastoral.dto';
import { CreateCommunityPastoralDto } from './dto/create-community-pastoral.dto';
import { UpdateCommunityPastoralDto } from './dto/update-community-pastoral.dto';
import { CreatePastoralGroupDto } from './dto/create-pastoral-group.dto';
import { UpdatePastoralGroupDto } from './dto/update-pastoral-group.dto';
import { CreatePastoralMemberDto } from './dto/create-pastoral-member.dto';
import { UpdatePastoralMemberDto } from './dto/update-pastoral-member.dto';
import { CreateMeetingDto } from './dto/create-meeting.dto';
import { UpdateMeetingDto } from './dto/update-meeting.dto';
import { MarkAttendanceDto } from './dto/mark-attendance.dto';
import { CreateActivityDto } from './dto/create-activity.dto';
import { Prisma, UserRole, NotificationType } from '@prisma/client';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';
import { COORDINATOR_MEMBER_ROLES, SessionUser, resolveCoordinatedPastoralIds } from './coordination-scope';
import { AuditService } from '../../common/audit.service';
import { BROADCAST_AUTHOR_ENTITIES, finishBroadcast, reserveBroadcastQuota } from './broadcast-quota';
import { parseDayInput } from './civil-day';
import { loadMemberConsentFlags } from '../members/member-consent-flags';

/**
 * Dados do membro devolvidos nas listas de equipe: só o necessário para a tela.
 * Contato (telefone/e-mail) vai apenas para quem passou por ensurePastoralAccess
 * — coordenação daquela pastoral ou gestão da comunidade/paróquia/diocese.
 */
const TEAM_MEMBER_SELECT = {
  id: true,
  fullName: true,
  photoUrl: true,
  phone: true,
  email: true,
} as const;

/** Campos de contato do TEAM_MEMBER_SELECT — removidos para quem não coordena a pastoral. */
const TEAM_CONTACT_FIELDS = ['phone', 'email'] as const;

@Injectable()
export class PastoralsService {
  constructor(
    private prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly notificationsService: NotificationsService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Pastorais que o usuário COORDENA (papel COORDINATOR ativo ou coordenação
   * vigente). Ser só membro (pastoralIds = participação) não concede gestão.
   */
  private async getScopedPastoralIds(currentUser?: SessionUser): Promise<string[]> {
    return resolveCoordinatedPastoralIds(this.prisma, currentUser);
  }

  async ensurePastoralAccess(communityPastoralId: string, currentUser?: SessionUser) {
    // Negar por padrão: sem usuário identificado não há acesso
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não tem permissão para acessar esta pastoral');
    }

    if (currentUser.role === UserRole.SYSTEM_ADMIN) {
      return;
    }

    const pastoral = await this.prisma.communityPastoral.findUnique({
      where: { id: communityPastoralId },
      include: {
        community: {
          include: {
            parish: true,
          },
        },
      },
    });

    if (!pastoral || pastoral.deletedAt) {
      throw new NotFoundException('Pastoral comunitária não encontrada');
    }

    if (currentUser.role === UserRole.DIOCESAN_ADMIN) {
      if (pastoral.community.parish.dioceseId !== currentUser.dioceseId) {
        throw new ForbiddenException('Você não tem permissão para acessar esta pastoral');
      }
      return;
    }

    if (currentUser.role === UserRole.PARISH_ADMIN) {
      if (pastoral.community.parishId !== currentUser.parishId) {
        throw new ForbiddenException('Você não tem permissão para acessar esta pastoral');
      }
      return;
    }

    if (currentUser.role === UserRole.COMMUNITY_COORDINATOR) {
      // Principal + comunidades atribuídas por um superior (vínculo de gestão)
      if (!(await this.hierarchyService.isCommunityInScope(currentUser, pastoral.communityId))) {
        throw new ForbiddenException('Você não tem permissão para acessar esta pastoral');
      }
      return;
    }

    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      const scopedPastoralIds = await this.getScopedPastoralIds(currentUser);
      if (!scopedPastoralIds.includes(communityPastoralId)) {
        throw new ForbiddenException('Você não tem permissão para acessar outra pastoral');
      }
      return;
    }

    throw new ForbiddenException('Você não tem permissão para acessar esta pastoral');
  }

  private async ensureGroupAccess(groupId: string, currentUser?: CurrentUser) {
    const group = await this.prisma.pastoralGroup.findUnique({
      where: { id: groupId },
      select: {
        communityPastoralId: true,
      },
    });

    if (!group) {
      throw new NotFoundException('Grupo pastoral não encontrado');
    }

    await this.ensurePastoralAccess(group.communityPastoralId, currentUser);
    return group.communityPastoralId;
  }

  private async ensurePastoralMemberAccess(id: string, currentUser?: CurrentUser) {
    const pastoralMember = await this.prisma.pastoralMember.findUnique({
      where: { id },
      select: {
        communityPastoralId: true,
        pastoralGroupId: true,
      },
    });

    if (!pastoralMember) {
      throw new NotFoundException('Vínculo não encontrado');
    }

    if (pastoralMember.communityPastoralId) {
      await this.ensurePastoralAccess(pastoralMember.communityPastoralId, currentUser);
      return;
    }

    if (pastoralMember.pastoralGroupId) {
      await this.ensureGroupAccess(pastoralMember.pastoralGroupId, currentUser);
      return;
    }

    // Vínculo sem pastoral nem grupo: não há escopo para validar — negar
    throw new ForbiddenException('Você não tem permissão para alterar este vínculo');
  }

  // ============================================
  // GLOBAL PASTORALS (SYSTEM_ADMIN only)
  // ============================================

  async createGlobalPastoral(dto: CreateGlobalPastoralDto, userRole: UserRole) {
    // Apenas SYSTEM_ADMIN pode criar pastorais globais
    if (userRole !== UserRole.SYSTEM_ADMIN) {
      throw new ForbiddenException('Só a equipe da plataforma cadastra pastorais no catálogo');
    }

    // Verificar se já existe pastoral com esse nome
    const existing = await this.prisma.globalPastoral.findUnique({
      where: { name: dto.name },
    });

    if (existing) {
      throw new BadRequestException('Já existe uma pastoral com esse nome');
    }

    return this.prisma.globalPastoral.create({
      data: dto,
    });
  }

  async findAllGlobalPastorals() {
    return this.prisma.globalPastoral.findMany({
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Item do catálogo (rota aberta a qualquer logado). Só a contagem de uso:
   * a lista de comunidades do país com o cadastro inteiro delas não sai aqui.
   */
  async findOneGlobalPastoral(id: string) {
    const pastoral = await this.prisma.globalPastoral.findUnique({
      where: { id },
      include: {
        _count: { select: { communityPastorals: { where: { deletedAt: null } } } },
      },
    });

    if (!pastoral) {
      throw new NotFoundException('Pastoral global não encontrada');
    }

    return pastoral;
  }

  async updateGlobalPastoral(id: string, dto: UpdateGlobalPastoralDto, userRole: UserRole) {
    if (userRole !== UserRole.SYSTEM_ADMIN) {
      throw new ForbiddenException('Só a equipe da plataforma altera o catálogo de pastorais');
    }

    await this.findOneGlobalPastoral(id);

    // Se está alterando o nome, verificar duplicação
    if (dto.name) {
      const existing = await this.prisma.globalPastoral.findFirst({
        where: {
          name: dto.name,
          id: { not: id },
        },
      });

      if (existing) {
        throw new BadRequestException('Já existe uma pastoral com esse nome');
      }
    }

    return this.prisma.globalPastoral.update({
      where: { id },
      data: dto,
    });
  }

  async removeGlobalPastoral(id: string, userRole: UserRole) {
    if (userRole !== UserRole.SYSTEM_ADMIN) {
      throw new ForbiddenException('Só a equipe da plataforma exclui pastorais do catálogo');
    }

    await this.findOneGlobalPastoral(id);

    // Excluir apaga em cascata, em TODAS as paróquias, as pastorais vinculadas
    // (equipes, coordenação, vínculos de escala). Em uso → recusa; o caminho é
    // marcar como Inativa. Conta também as excluídas logicamente (também cairiam).
    const [communities, parishes, dioceses] = await Promise.all([
      this.prisma.communityPastoral.count({ where: { globalPastoralId: id } }),
      this.prisma.parishPastoral.count({ where: { globalPastoralId: id } }),
      this.prisma.diocesanPastoral.count({ where: { globalPastoralId: id } }),
    ]);
    if (communities + parishes + dioceses > 0) {
      const usage =
        communities > 0
          ? `${communities} ${communities === 1 ? 'comunidade' : 'comunidades'}`
          : `${parishes + dioceses} ${parishes + dioceses === 1 ? 'vínculo' : 'vínculos'} de paróquia ou diocese`;
      throw new ConflictException(
        `Esta pastoral está em uso (${usage}). Marque como Inativa em vez de excluir.`,
      );
    }

    return this.prisma.globalPastoral.delete({
      where: { id },
    });
  }

  // ============================================
  // COMMUNITY PASTORALS
  // ============================================

  async createCommunityPastoral(dto: CreateCommunityPastoralDto, userId: string) {
    // Verificar se o usuário tem permissão na comunidade
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { community: true },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    // Validar hierarquia de permissões
    const allowedRoles: UserRole[] = [
      UserRole.SYSTEM_ADMIN,
      UserRole.DIOCESAN_ADMIN,
      UserRole.PARISH_ADMIN,
      UserRole.COMMUNITY_COORDINATOR,
    ];
    const canCreate = allowedRoles.includes(user.role);

    if (!canCreate) {
      throw new ForbiddenException('Você não tem permissão para criar pastorais');
    }

    // Verificar se a comunidade existe
    const community = await this.prisma.community.findUnique({
      where: { id: dto.communityId },
    });

    if (!community) {
      throw new NotFoundException('Comunidade não encontrada');
    }

    // Escopo: só cria pastoral em comunidade que o usuário gerencia
    // (diocese/paróquia/comunidade própria) — o papel sozinho não basta
    const canManage = await this.hierarchyService.canManageCommunity(userId, dto.communityId);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para criar pastorais nesta comunidade');
    }

    // Verificar se a pastoral global existe
    const globalPastoral = await this.prisma.globalPastoral.findUnique({
      where: { id: dto.globalPastoralId },
    });

    if (!globalPastoral) {
      throw new NotFoundException('Pastoral global não encontrada');
    }

    // Verificar se já existe essa pastoral na comunidade
    const existing = await this.prisma.communityPastoral.findFirst({
      where: {
        globalPastoralId: dto.globalPastoralId,
        communityId: dto.communityId,
      },
    });

    if (existing && !existing.deletedAt) {
      throw new BadRequestException('Esta pastoral já existe nesta comunidade');
    }

    // Item desativado no catálogo não gera pastoral nova (reativar a que a
    // comunidade já teve continua valendo)
    if (!existing && globalPastoral.status !== 'ACTIVE') {
      throw new BadRequestException(
        'Esta pastoral não está mais disponível no catálogo. Escolha outra ou fale com o suporte do Parish.',
      );
    }

    // Excluída antes (soft delete): o índice único (globalPastoralId,
    // communityId) inclui as excluídas, então "cadastrar de novo" REATIVA a
    // mesma linha — membros, coordenação e histórico voltam junto
    if (existing) {
      const { globalPastoralId: _g, communityId: _c, ...fields } = dto;
      const restored = await this.prisma.communityPastoral.update({
        where: { id: existing.id },
        data: {
          ...fields,
          foundedAt: dto.foundedAt ? parseDayInput(dto.foundedAt, 'Data de fundação') : undefined,
          status: dto.status ?? 'ACTIVE',
          deletedAt: null,
        },
        include: {
          globalPastoral: true,
          community: true,
        },
      });
      await this.auditService.log({
        actor: { id: user.id, email: user.email, role: user.role },
        action: 'UPDATE',
        entity: 'CommunityPastoral',
        entityId: existing.id,
        metadata: { restored: true },
      });
      return restored;
    }

    return this.prisma.communityPastoral.create({
      data: {
        ...dto,
        foundedAt: dto.foundedAt ? parseDayInput(dto.foundedAt, 'Data de fundação') : undefined,
      },
      include: {
        globalPastoral: true,
        community: true,
      },
    });
  }

  /** Pastorais em que o usuário é coordenador ATUAL (vínculos self-service). */
  async findCoordinatedByMe(userId: string) {
    const links = await this.prisma.pastoralCoordinator.findMany({
      where: {
        isCurrent: true,
        member: { userId, deletedAt: null },
        communityPastoral: { deletedAt: null },
      },
      select: {
        communityPastoral: {
          select: {
            id: true,
            communityId: true,
            community: { select: { id: true, name: true } },
            globalPastoral: { select: { id: true, name: true, isCatechesis: true } },
          },
        },
      },
    });
    // Coordenações duplicadas (histórico) não repetem a pastoral
    const unique = new Map(links.map((link) => [link.communityPastoral.id, link.communityPastoral]));
    return [...unique.values()];
  }

  async findAllCommunityPastorals(
    communityId?: string,
    currentUser?: CurrentUser,
    parishId?: string,
  ) {
    // Negar por padrão: sem usuário identificado, a consulta não teria filtro
    if (!currentUser?.id) return [];

    // Aplicar filtros de hierarquia
    const where: any = {};

    // parishId amplia para a paróquia inteira (agenda fixa multi-comunidade)
    if (parishId) {
      where.community = { parishId };
    } else if (communityId) {
      where.communityId = communityId;
    }
    
    // Aplicar filtro de hierarquia baseado no role do usuário.
    // SEGURANÇA: o parishId do query string NUNCA amplia o escopo — papéis
    // restritos só enxergam a própria paróquia/comunidade; sem escopo definido,
    // a resposta é vazia (a rota inclui dados pessoais dos membros).
    if (currentUser) {
      switch (currentUser.role) {
        case UserRole.SYSTEM_ADMIN:
          // Sem filtro adicional
          break;
        case UserRole.DIOCESAN_ADMIN:
          if (!currentUser.dioceseId) return [];
          where.community = {
            ...(parishId ? { parishId } : {}),
            parish: { dioceseId: currentUser.dioceseId },
          };
          break;
        case UserRole.PARISH_ADMIN:
          if (!currentUser.parishId) return [];
          // Parâmetro de outra paróquia não vale: escopo é a própria
          where.community = { parishId: currentUser.parishId };
          break;
        case UserRole.COMMUNITY_COORDINATOR:
        case UserRole.VOLUNTEER:
        case UserRole.FAITHFUL:
        case UserRole.PASTORAL_COORDINATOR: {
          // Multi-comunidade: a comunidade SOLICITADA vale quando o membro tem
          // vínculo ATIVO com ela (app com "comunidade em foco" secundária)
          if (communityId && communityId !== currentUser.communityId) {
            // Coordenador de comunidade: comunidade atribuída por um superior
            if (
              currentUser.role === UserRole.COMMUNITY_COORDINATOR &&
              (await this.hierarchyService.isCommunityInScope(currentUser, communityId))
            ) {
              delete where.community;
              where.communityId = communityId;
              break;
            }
            const requesterMember = await this.prisma.member.findFirst({
              where: { userId: currentUser.id, deletedAt: null },
              select: { id: true },
            });
            const activeLink = requesterMember
              ? await this.prisma.memberCommunity.findFirst({
                  where: { memberId: requesterMember.id, communityId, isActive: true },
                  select: { id: true },
                })
              : null;
            if (activeLink) {
              delete where.community;
              where.communityId = communityId;
              break;
            }
          }
          // parishId só vale quando é a PRÓPRIA paróquia (resolvida pelo token
          // ou pela comunidade do usuário — agenda fixa multi-comunidade)
          let ownParishId = currentUser.parishId ?? null;
          if (!ownParishId && currentUser.communityId) {
            const ownCommunity = await this.prisma.community.findUnique({
              where: { id: currentUser.communityId },
              select: { parishId: true },
            });
            ownParishId = ownCommunity?.parishId ?? null;
          }
          if (parishId && ownParishId && ownParishId === parishId) {
            delete where.communityId;
            where.community = { parishId };
          } else if (currentUser.role === UserRole.COMMUNITY_COORDINATOR && !communityId) {
            // Coordenação de várias comunidades: principal + atribuídas
            const scopeIds = await this.hierarchyService.getCommunityScopeIds(currentUser);
            if (!scopeIds.length) return [];
            delete where.community;
            where.communityId = { in: scopeIds };
          } else if (
            currentUser.role === UserRole.PASTORAL_COORDINATOR &&
            (!communityId || communityId !== currentUser.communityId)
          ) {
            // Pastoral coordenada em comunidade que não é a principal (vínculo
            // de gestão da própria pastoral): sem comunidade pedida, a principal
            // + as que coordena; com outra comunidade pedida, só as que coordena nela
            const coordinated = await this.getScopedPastoralIds(currentUser);
            delete where.community;
            if (communityId) {
              where.communityId = communityId;
              where.id = { in: coordinated };
            } else {
              const clauses: any[] = [
                ...(currentUser.communityId ? [{ communityId: currentUser.communityId }] : []),
                ...(coordinated.length ? [{ id: { in: coordinated } }] : []),
              ];
              if (!clauses.length) return [];
              delete where.communityId;
              where.OR = clauses;
            }
          } else if (currentUser.communityId) {
            delete where.community;
            where.communityId = currentUser.communityId;
          } else {
            return [];
          }
          break;
        }
        default:
          return [];
      }
    }
    
    where.deletedAt = null;

    // LGPD: a rota é aberta a qualquer fiel (aba Pastorais do app) — nunca o
    // cadastro completo do membro. Nome/foto para todos; telefone/e-mail só
    // para quem coordena AQUELA pastoral ou a gere (mesma regra do
    // ensurePastoralAccess), decidido por pastoral logo abaixo.
    const pastorals = await this.prisma.communityPastoral.findMany({
      where,
      include: {
        globalPastoral: true,
        community: {
          include: {
            parish: {
              include: {
                diocese: true,
              },
            },
          },
        },
        members: {
          where: { member: { deletedAt: null } },
          include: {
            member: { select: TEAM_MEMBER_SELECT },
          },
        },
        subGroups: {
          where: { deletedAt: null },
        },
        // Pedidos "quero participar" aguardando decisão — alerta nos cards
        _count: {
          select: {
            joinRequests: { where: { status: 'PENDING', member: { deletedAt: null } } },
          },
        },
      },
      orderBy: {
        globalPastoral: {
          name: 'asc',
        },
      },
    });

    const coordinatedIds =
      currentUser.role === UserRole.PASTORAL_COORDINATOR ? await this.getScopedPastoralIds(currentUser) : [];
    const managedCommunityIds =
      currentUser.role === UserRole.COMMUNITY_COORDINATOR
        ? await this.hierarchyService.getCommunityScopeIds(currentUser)
        : [];
    return pastorals.map((pastoral) =>
      this.canSeeTeamContacts(pastoral, currentUser, coordinatedIds, managedCommunityIds)
        ? pastoral
        : { ...pastoral, members: pastoral.members.map((link) => this.withoutContacts(link)) },
    );
  }

  /**
   * Telefone/e-mail da equipe na LISTAGEM: espelha o ensurePastoralAccess sem
   * consultar por pastoral. A consulta já veio filtrada pelo escopo do usuário;
   * DIOCESAN/PARISH_ADMIN só recebem pastorais da própria diocese/paróquia.
   * Coordenador de comunidade: só as comunidades do escopo de gestão (a lista
   * pode trazer a paróquia inteira ou uma comunidade de vínculo de fé).
   * Coordenador de pastoral: só as pastorais que COORDENA. Fiel/voluntário: nunca.
   */
  private canSeeTeamContacts(
    pastoral: { id: string; communityId: string },
    currentUser: SessionUser,
    coordinatedIds: string[],
    managedCommunityIds: string[],
  ): boolean {
    switch (currentUser.role) {
      case UserRole.SYSTEM_ADMIN:
      case UserRole.DIOCESAN_ADMIN:
      case UserRole.PARISH_ADMIN:
        return true;
      case UserRole.COMMUNITY_COORDINATOR:
        return managedCommunityIds.includes(pastoral.communityId);
      case UserRole.PASTORAL_COORDINATOR:
        return coordinatedIds.includes(pastoral.id);
      default:
        return false;
    }
  }

  /** Vínculo de equipe sem o contato do membro (só identificação). */
  private withoutContacts<T extends { member: Record<string, unknown> }>(link: T): T {
    const member = { ...link.member };
    for (const field of TEAM_CONTACT_FIELDS) delete member[field];
    return { ...link, member };
  }

  async findOneCommunityPastoral(id: string, currentUser?: CurrentUser) {
    await this.ensurePastoralAccess(id, currentUser);

    const pastoral = await this.prisma.communityPastoral.findFirst({
      where: { id, deletedAt: null },
      include: {
        globalPastoral: true,
        community: true,
        // Já passou por ensurePastoralAccess: contato sim, cadastro completo não
        members: {
          where: { member: { deletedAt: null } },
          include: {
            member: { select: TEAM_MEMBER_SELECT },
          },
        },
        subGroups: {
          where: { deletedAt: null },
          include: {
            members: {
              where: { member: { deletedAt: null } },
              include: {
                member: { select: TEAM_MEMBER_SELECT },
              },
            },
          },
        },
        // meetings e activities foram unificados em Event
        // Use eventPastorals para acessar eventos da pastoral
      },
    });

    if (!pastoral) {
      throw new NotFoundException('Pastoral comunitária não encontrada');
    }

    return pastoral;
  }

  async findAvailableMembersForCommunityPastoral(
    communityPastoralId: string,
    currentUser?: CurrentUser,
  ) {
    await this.ensurePastoralAccess(communityPastoralId, currentUser);

    const pastoral = await this.prisma.communityPastoral.findUnique({
      where: { id: communityPastoralId },
      select: {
        id: true,
        communityId: true,
      },
    });

    if (!pastoral) {
      throw new NotFoundException('Pastoral comunitária não encontrada');
    }

    return this.prisma.member.findMany({
      where: {
        communityId: pastoral.communityId,
        status: 'ACTIVE',
        deletedAt: null,
      },
      // O seletor do painel mostra nome + e-mail (para distinguir homônimos);
      // telefone não sai daqui — o contato da equipe vem de /pastorals/members
      select: {
        id: true,
        fullName: true,
        email: true,
      },
      orderBy: {
        fullName: 'asc',
      },
    });
  }

  async updateCommunityPastoral(id: string, dto: UpdateCommunityPastoralDto, currentUser: SessionUser) {
    // Escopo ANTES de qualquer gravação: a pastoral precisa estar na
    // diocese/paróquia/comunidade do usuário
    const pastoral = await this.findOneCommunityPastoral(id, currentUser);

    // Verificar permissões
    const user = await this.prisma.user.findUnique({
      where: { id: currentUser.id },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const allowedRoles: UserRole[] = [
      UserRole.SYSTEM_ADMIN,
      UserRole.DIOCESAN_ADMIN,
      UserRole.PARISH_ADMIN,
      UserRole.COMMUNITY_COORDINATOR,
    ];
    const canUpdate = allowedRoles.includes(user.role);

    if (!canUpdate) {
      throw new ForbiddenException('Você não tem permissão para editar pastorais');
    }

    // Comunidade e pastoral do catálogo são a identidade do registro: não
    // mudam na edição (trocar communityId "sequestraria" a pastoral para
    // outra paróquia). O painel reenvia os valores atuais — iguais passam.
    const { communityId, globalPastoralId, ...editable } = dto;
    if (communityId !== undefined && communityId !== pastoral.communityId) {
      throw new BadRequestException('Não é possível mover a pastoral para outra comunidade');
    }
    if (globalPastoralId !== undefined && globalPastoralId !== pastoral.globalPastoralId) {
      throw new BadRequestException('Não é possível trocar a pastoral do catálogo — crie outra pastoral');
    }

    return this.prisma.communityPastoral.update({
      where: { id },
      data: {
        ...editable,
        // null limpa a data; undefined mantém o valor atual
        foundedAt: dto.foundedAt ? parseDayInput(dto.foundedAt, 'Data de fundação') : dto.foundedAt === null ? null : undefined,
      },
      include: {
        globalPastoral: true,
        community: true,
      },
    });
  }

  async removeCommunityPastoral(id: string, currentUser: SessionUser) {
    // Escopo ANTES do soft delete: pastoral de outra paróquia → 403
    await this.findOneCommunityPastoral(id, currentUser);

    const user = await this.prisma.user.findUnique({
      where: { id: currentUser.id },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const allowedRoles: UserRole[] = [
      UserRole.SYSTEM_ADMIN,
      UserRole.DIOCESAN_ADMIN,
      UserRole.PARISH_ADMIN,
      UserRole.COMMUNITY_COORDINATOR,
    ];
    const canDelete = allowedRoles.includes(user.role);

    if (!canDelete) {
      throw new ForbiddenException('Você não tem permissão para excluir pastorais');
    }

    // Soft delete: preserva membros, histórico de coordenação e vínculos com eventos
    return this.prisma.communityPastoral.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  // ============================================
  // PASTORAL GROUPS (Sub-grupos)
  // ============================================

  async createPastoralGroup(dto: CreatePastoralGroupDto, currentUser?: CurrentUser) {
    await this.ensurePastoralAccess(dto.communityPastoralId, currentUser);

    return this.prisma.pastoralGroup.create({
      data: dto,
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
    });
  }

  async findAllPastoralGroups(communityPastoralId?: string, currentUser?: SessionUser) {
    // Negar por padrão: sem a pastoral, a consulta viraria "todos os grupos
    // do país" com os membros de cada um
    if (!communityPastoralId) {
      throw new BadRequestException('Informe a pastoral (communityPastoralId)');
    }
    await this.ensurePastoralAccess(communityPastoralId, currentUser);

    return this.prisma.pastoralGroup.findMany({
      where: {
        deletedAt: null,
        communityPastoralId,
      },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
        members: {
          where: { member: { deletedAt: null } },
          include: {
            member: { select: TEAM_MEMBER_SELECT },
          },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  async findOnePastoralGroup(id: string, currentUser?: CurrentUser) {
    await this.ensureGroupAccess(id, currentUser);

    const group = await this.prisma.pastoralGroup.findFirst({
      where: { id, deletedAt: null },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
        members: {
          where: { member: { deletedAt: null } },
          include: {
            member: { select: TEAM_MEMBER_SELECT },
          },
        },
      },
    });

    if (!group) {
      throw new NotFoundException('Grupo pastoral não encontrado');
    }

    return group;
  }

  async updatePastoralGroup(id: string, dto: UpdatePastoralGroupDto, currentUser?: CurrentUser) {
    await this.findOnePastoralGroup(id, currentUser);

    return this.prisma.pastoralGroup.update({
      where: { id },
      data: dto,
    });
  }

  async removePastoralGroup(id: string, currentUser?: CurrentUser) {
    await this.findOnePastoralGroup(id, currentUser);

    // Soft delete: preserva vínculos e histórico dos membros do grupo
    return this.prisma.pastoralGroup.update({
      where: { id },
      data: { deletedAt: new Date() },
    });
  }

  // ============================================
  // PASTORAL MEMBERS
  // ============================================

  /**
   * 'COORDINATOR' e o valor canonico verificado pelo controle de acesso
   * (hierarchy.service). As telas enviam 'Coordenador' (pt-BR) — normalizamos aqui.
   */
  private isCoordinatorRole(role?: string | null): boolean {
    return role === 'COORDINATOR' || role === 'Coordenador';
  }

  private normalizeMemberRole(role?: string | null): string | null | undefined {
    return this.isCoordinatorRole(role) ? 'COORDINATOR' : role;
  }

  /**
   * Torna o membro coordenador oficial da pastoral: registra o historico
   * (PastoralCoordinator) e promove o usuario vinculado a PASTORAL_COORDINATOR
   * quando ele tem papel inferior (FAITHFUL/VOLUNTEER). Pode haver mais de um
   * coordenador vigente (casal coordenador, dupla): nomear um não encerra os
   * demais — antes encerrava, mas o vínculo do anterior seguia "Coordenador" e
   * ele geria a pastoral sem receber os avisos. Mesmo efeito do fluxo de
   * cadastro de usuarios (syncPastoralCoordinatorLinks).
   */
  private async promoteMemberToCoordinator(
    memberId: string,
    communityPastoralId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const now = new Date();

    const existingCurrent = await db.pastoralCoordinator.findFirst({
      where: { communityPastoralId, memberId, isCurrent: true },
    });

    if (!existingCurrent) {
      await db.pastoralCoordinator.create({
        data: { communityPastoralId, memberId, startDate: now, isCurrent: true },
      });
    }

    const member = await db.member.findUnique({
      where: { id: memberId },
      select: { userId: true },
    });

    if (member?.userId) {
      const user = await db.user.findUnique({
        where: { id: member.userId },
        select: { role: true },
      });

      if (user && (user.role === UserRole.FAITHFUL || user.role === UserRole.VOLUNTEER)) {
        await db.user.update({
          where: { id: member.userId },
          data: { role: UserRole.PASTORAL_COORDINATOR },
        });
      }
    }
  }

  /**
   * Encerra a coordenacao do membro nesta pastoral e, se ele nao coordena mais
   * nenhuma outra, rebaixa o usuario PASTORAL_COORDINATOR para VOLUNTEER.
   */
  private async demoteMemberFromCoordinator(
    memberId: string,
    communityPastoralId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    await db.pastoralCoordinator.updateMany({
      where: { communityPastoralId, memberId, isCurrent: true },
      data: { isCurrent: false, endDate: new Date() },
    });

    const remainingCoordinations = await db.pastoralCoordinator.count({
      where: { memberId, isCurrent: true },
    });

    if (remainingCoordinations > 0) {
      return;
    }

    const member = await db.member.findUnique({
      where: { id: memberId },
      select: { userId: true },
    });

    if (member?.userId) {
      const user = await db.user.findUnique({
        where: { id: member.userId },
        select: { role: true },
      });

      if (user?.role === UserRole.PASTORAL_COORDINATOR) {
        await db.user.update({
          where: { id: member.userId },
          data: { role: UserRole.VOLUNTEER },
        });
      }
    }
  }

  async addMemberToPastoral(dto: CreatePastoralMemberDto, currentUser?: CurrentUser) {
    let targetCommunityPastoralId = dto.communityPastoralId;

    // Sem pastoral nem grupo não há escopo a validar — negar por padrão
    if (!dto.communityPastoralId && !dto.pastoralGroupId) {
      throw new BadRequestException('Informe a pastoral (communityPastoralId) ou o grupo (pastoralGroupId)');
    }

    if (dto.communityPastoralId) {
      await this.ensurePastoralAccess(dto.communityPastoralId, currentUser);
    }

    if (dto.pastoralGroupId) {
      targetCommunityPastoralId = await this.ensureGroupAccess(dto.pastoralGroupId, currentUser);
    }

    const member = await this.prisma.member.findUnique({
      where: { id: dto.memberId },
      select: {
        id: true,
        communityId: true,
        status: true,
      },
    });

    if (!member) {
      throw new NotFoundException('Membro não encontrado');
    }

    if (member.status !== 'ACTIVE') {
      throw new BadRequestException('Somente membros ativos podem ser adicionados');
    }

    if (targetCommunityPastoralId) {
      const communityPastoral = await this.prisma.communityPastoral.findUnique({
        where: { id: targetCommunityPastoralId },
        select: {
          communityId: true,
        },
      });

      if (!communityPastoral) {
        throw new NotFoundException('Pastoral comunitária não encontrada');
      }

      if (communityPastoral.communityId !== member.communityId) {
        // Multi-comunidade: vínculo secundário ATIVO também habilita a pastoral
        const activeLink = await this.prisma.memberCommunity.findFirst({
          where: {
            memberId: dto.memberId,
            communityId: communityPastoral.communityId,
            isActive: true,
          },
          select: { id: true },
        });
        if (!activeLink) {
          throw new BadRequestException(
            'Somente membros da comunidade (ou com vínculo ativo nela) podem ser adicionados a esta pastoral',
          );
        }
      }
    }

    const existing = await this.prisma.pastoralMember.findFirst({
      where: {
        memberId: dto.memberId,
        communityPastoralId: dto.communityPastoralId,
        pastoralGroupId: dto.pastoralGroupId,
      },
    });

    if (existing) {
      throw new BadRequestException('Membro já está vinculado a esta pastoral ou grupo');
    }

    const normalizedRole = this.normalizeMemberRole(dto.role);

    // Vínculo e coordenação (histórico + papel do usuário) juntos: uma falha no
    // meio não deixa o usuário com papel errado
    return this.prisma.$transaction(async (tx) => {
      const pastoralMember = await tx.pastoralMember.create({
        data: {
          ...dto,
          role: normalizedRole,
        },
        include: {
          // Resposta do POST: nunca o cadastro completo (CPF/RG/observações)
          member: { select: TEAM_MEMBER_SELECT },
          communityPastoral: {
            include: {
              globalPastoral: true,
            },
          },
          pastoralGroup: true,
        },
      });

      if (normalizedRole === 'COORDINATOR' && dto.communityPastoralId) {
        await this.promoteMemberToCoordinator(dto.memberId, dto.communityPastoralId, tx);
      }

      return pastoralMember;
    });
  }

  async findPastoralMembers(
    communityPastoralId?: string,
    pastoralGroupId?: string,
    currentUser?: SessionUser,
  ) {
    // Negar por padrão: sem filtro, o Prisma ignora os `undefined` e a
    // consulta devolveria os membros de TODAS as pastorais do país
    if (!communityPastoralId && !pastoralGroupId) {
      throw new BadRequestException('Informe a pastoral (communityPastoralId) ou o grupo (pastoralGroupId)');
    }

    if (communityPastoralId) {
      await this.ensurePastoralAccess(communityPastoralId, currentUser);
    }

    if (pastoralGroupId) {
      await this.ensureGroupAccess(pastoralGroupId, currentUser);
    }

    const rows = await this.prisma.pastoralMember.findMany({
      where: {
        ...(communityPastoralId ? { communityPastoralId } : {}),
        ...(pastoralGroupId ? { pastoralGroupId } : {}),
        member: { deletedAt: null },
      },
      include: {
        member: { select: TEAM_MEMBER_SELECT },
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
        pastoralGroup: true,
      },
      orderBy: {
        joinedAt: 'desc',
      },
    });

    // Selos só-leitura de LGPD (revogou o consentimento / não autoriza imagem), numa consulta só
    const flags = await loadMemberConsentFlags(this.prisma, rows.map((row) => row.member.id));
    return rows.map((row) => ({ ...row, member: { ...row.member, ...flags.get(row.member.id)! } }));
  }

  async updateMember(id: string, dto: UpdatePastoralMemberDto, currentUser?: CurrentUser) {
    await this.ensurePastoralMemberAccess(id, currentUser);

    const existing = await this.prisma.pastoralMember.findUnique({
      where: { id },
      select: {
        memberId: true,
        communityPastoralId: true,
        role: true,
        isActive: true,
        member: { select: { userId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException('Vínculo de membro não encontrado');
    }

    const normalizedRole = dto.role !== undefined ? this.normalizeMemberRole(dto.role) : undefined;
    const leavesCoordination =
      this.isCoordinatorRole(existing.role) &&
      existing.isActive &&
      ((normalizedRole !== undefined && !this.isCoordinatorRole(normalizedRole)) || dto.isActive === false);
    if (leavesCoordination) {
      await this.assertNotLastSelfCoordinator(existing, currentUser);
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.pastoralMember.update({
        where: { id },
        data: {
          ...dto,
          ...(normalizedRole !== undefined ? { role: normalizedRole } : {}),
        },
        include: {
          // Resposta do PATCH: nunca o cadastro completo (CPF/RG/observações)
          member: { select: TEAM_MEMBER_SELECT },
          communityPastoral: {
            include: {
              globalPastoral: true,
              community: true,
            },
          },
        },
      });

      if (existing.communityPastoralId) {
        const wasCoordinator = this.isCoordinatorRole(existing.role) && existing.isActive;
        const isNowCoordinator = this.isCoordinatorRole(updated.role) && updated.isActive;

        if (isNowCoordinator) {
          // Idempotente — também regulariza vínculos legados gravados como 'Coordenador'
          await this.promoteMemberToCoordinator(existing.memberId, existing.communityPastoralId, tx);
        } else if (wasCoordinator) {
          await this.demoteMemberFromCoordinator(existing.memberId, existing.communityPastoralId, tx);
        }
      }

      return updated;
    });
  }

  async removeMemberFromPastoral(id: string, currentUser?: CurrentUser) {
    await this.ensurePastoralMemberAccess(id, currentUser);

    const existing = await this.prisma.pastoralMember.findUnique({
      where: { id },
      select: {
        memberId: true,
        communityPastoralId: true,
        role: true,
        isActive: true,
        member: { select: { userId: true } },
      },
    });

    if (existing?.isActive && this.isCoordinatorRole(existing.role)) {
      await this.assertNotLastSelfCoordinator(existing, currentUser);
    }

    return this.prisma.$transaction(async (tx) => {
      const removed = await tx.pastoralMember.delete({
        where: { id },
      });

      if (existing?.communityPastoralId) {
        // Quem sai da pastoral sai também dos subgrupos dela (coral, equipe):
        // senão continuaria escalável com o grupo e até como líder dele
        await tx.pastoralMember.deleteMany({
          where: {
            memberId: existing.memberId,
            pastoralGroup: { communityPastoralId: existing.communityPastoralId },
          },
        });
        if (this.isCoordinatorRole(existing.role)) {
          await this.demoteMemberFromCoordinator(existing.memberId, existing.communityPastoralId, tx);
        }
      }

      return removed;
    });
  }

  /**
   * O coordenador de pastoral que tira a PRÓPRIA coordenação perde o acesso de
   * gestão na hora; sendo o único coordenador, a pastoral fica sem ninguém e
   * ele depende de outra pessoa para voltar. Papéis de comunidade para cima
   * não perdem o acesso e seguem livres.
   */
  private async assertNotLastSelfCoordinator(
    link: { memberId: string; communityPastoralId: string | null; member?: { userId: string | null } | null },
    currentUser?: CurrentUser,
  ) {
    if (!link.communityPastoralId || !currentUser) return;
    if (!link.member?.userId || link.member.userId !== currentUser.id) return;
    if (currentUser.role !== UserRole.PASTORAL_COORDINATOR) return;

    const [otherLinks, otherCoordinations] = await Promise.all([
      this.prisma.pastoralMember.count({
        where: {
          communityPastoralId: link.communityPastoralId,
          memberId: { not: link.memberId },
          isActive: true,
          role: { in: COORDINATOR_MEMBER_ROLES },
          member: { deletedAt: null },
        },
      }),
      this.prisma.pastoralCoordinator.count({
        where: {
          communityPastoralId: link.communityPastoralId,
          memberId: { not: link.memberId },
          isCurrent: true,
          member: { deletedAt: null },
        },
      }),
    ]);
    if (otherLinks + otherCoordinations === 0) {
      throw new BadRequestException(
        'Você é o único coordenador desta pastoral. Defina outro coordenador antes de deixar a coordenação.',
      );
    }
  }

  /**
   * Avisa todos os membros ativos de uma pastoral comunitaria com uma mensagem livre
   * do coordenador (ex: "reuniao extra quinta-feira"). Diferente do aviso de escala:
   * alcanca todo o time da pastoral, nao apenas quem esta escalado numa data especifica.
   */
  async notifyMembers(communityPastoralId: string, message: string, currentUser?: CurrentUser) {
    await this.ensurePastoralAccess(communityPastoralId, currentUser);

    const pastoral = await this.prisma.communityPastoral.findUnique({
      where: { id: communityPastoralId },
      select: { id: true, globalPastoral: { select: { name: true } } },
    });

    if (!pastoral) {
      throw new NotFoundException('Pastoral comunitária não encontrada');
    }

    const pastoralMembers = await this.prisma.pastoralMember.findMany({
      where: { communityPastoralId, isActive: true },
      select: { member: { select: { userId: true } } },
    });

    const userIds = [
      ...new Set(
        pastoralMembers.map((pastoralMember) => pastoralMember.member.userId).filter((id): id is string => !!id),
      ),
    ];

    if (userIds.length === 0) {
      return { notified: 0 };
    }

    // Freio de spam/custo (push → e-mail → SMS cobrado): teto por pastoral e
    // por autor no dia. A trilha do envio é também o contador: com ator, ela é
    // gravada sob trava (grupo + autor) ANTES do envio — requisições
    // simultâneas não furam mais o teto
    const auditId = currentUser
      ? await reserveBroadcastQuota(this.prisma, {
          entity: 'PastoralBroadcast',
          entityId: communityPastoralId,
          actor: { id: currentUser.id, role: currentUser.role },
          authorEntities: BROADCAST_AUTHOR_ENTITIES,
          metadata: { length: message.length },
        })
      : null;

    await this.notificationsService.notifyUsers(
      userIds,
      NotificationType.TEAM_BROADCAST,
      `Aviso: ${pastoral.globalPastoral.name}`,
      message,
      { communityPastoralId },
      // Aviso em massa: push → e-mail, sem SMS cobrado (B8)
      { bulk: true },
    );
    if (auditId) {
      await finishBroadcast(this.prisma, auditId, { notified: userIds.length, length: message.length });
    } else {
      await this.auditService.log({
        action: 'CREATE',
        entity: 'PastoralBroadcast',
        entityId: communityPastoralId,
        metadata: { notified: userIds.length, length: message.length },
      });
    }

    return { notified: userIds.length };
  }

  // ============================================
  // MEETINGS & ACTIVITIES (DEPRECATED)
  // ============================================
  /*
   * MÉTODOS DEPRECADOS - Reuniões e Atividades foram unificadas em Event
   * Use EventsService para criar eventos do tipo PASTORAL_MEETING ou PASTORAL_ACTIVITY
   *

  async createMeeting(dto: CreateMeetingDto) {
    return this.prisma.pastoralMeeting.create({
      data: {
        title: dto.title,
        description: dto.description,
        date: new Date(dto.date),
        location: dto.location,
        notes: dto.notes,
        communityPastoralId: dto.communityPastoralId,
      },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
    });
  }

  async findAllMeetings(communityPastoralId?: string) {
    return this.prisma.pastoralMeeting.findMany({
      where: communityPastoralId ? { communityPastoralId } : {},
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
        participants: {
          include: {
            member: true,
          },
        },
      },
      orderBy: {
        date: 'desc',
      },
    });
  }

  async findOneMeeting(id: string) {
    const meeting = await this.prisma.pastoralMeeting.findUnique({
      where: { id },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
        participants: {
          include: {
            member: true,
          },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException('Reunião não encontrada');
    }

    return meeting;
  }

  async updateMeeting(id: string, dto: UpdateMeetingDto) {
    await this.findOneMeeting(id);

    const updateData: any = { ...dto };
    if (dto.date) {
      updateData.date = new Date(dto.date);
    }

    return this.prisma.pastoralMeeting.update({
      where: { id },
      data: updateData,
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
    });
  }

  async removeMeeting(id: string) {
    await this.findOneMeeting(id);

    return this.prisma.pastoralMeeting.delete({
      where: { id },
    });
  }

  async markAttendance(dto: MarkAttendanceDto) {
    // Verificar se reunião existe
    await this.findOneMeeting(dto.meetingId);

    // Verificar se membro existe
    const member = await this.prisma.member.findUnique({
      where: { id: dto.memberId },
    });

    if (!member) {
      throw new NotFoundException('Membro não encontrado');
    }

    // Criar ou atualizar registro de presença
    return this.prisma.pastoralMeetingParticipant.upsert({
      where: {
        meetingId_memberId: {
          meetingId: dto.meetingId,
          memberId: dto.memberId,
        },
      },
      create: {
        meetingId: dto.meetingId,
        memberId: dto.memberId,
        attended: dto.attended,
        attendedAt: dto.attended ? new Date() : null,
      },
      update: {
        attended: dto.attended,
        attendedAt: dto.attended ? new Date() : null,
      },
      include: {
        member: true,
      },
    });
  }

  // ============================================
  // ACTIVITIES
  // ============================================

  async createActivity(dto: CreateActivityDto) {
    return this.prisma.pastoralActivity.create({
      data: {
        title: dto.title,
        description: dto.description,
        startDate: new Date(dto.startDate),
        endDate: dto.endDate ? new Date(dto.endDate) : null,
        location: dto.location,
        communityPastoralId: dto.communityPastoralId,
      },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
    });
  }

  async findAllActivities(communityPastoralId?: string) {
    return this.prisma.pastoralActivity.findMany({
      where: communityPastoralId ? { communityPastoralId } : {},
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
      orderBy: {
        startDate: 'desc',
      },
    });
  }

  async findOneActivity(id: string) {
    const activity = await this.prisma.pastoralActivity.findUnique({
      where: { id },
      include: {
        communityPastoral: {
          include: {
            globalPastoral: true,
          },
        },
      },
    });

    if (!activity) {
      throw new NotFoundException('Atividade não encontrada');
    }

    return activity;
  }

  async removeActivity(id: string) {
    await this.findOneActivity(id);

    return this.prisma.pastoralActivity.delete({
      where: { id },
     });
  }
  */
}

