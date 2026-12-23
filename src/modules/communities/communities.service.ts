import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CreateCommunityDto } from './dto/create-community.dto';
import { UpdateCommunityDto } from './dto/update-community.dto';
import { UpdateCommunityLocationDto } from './dto/update-community-location.dto';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { ListPage, ListPaging, foldedColumn, inIdOrder, likePattern } from './list-paging';

/** Include da lista de gestão (as contagens só saem para a página pedida no modo paginado). */
const LIST_INCLUDE = {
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
  _count: {
    select: {
      members: true,
      events: true,
    },
  },
} satisfies Prisma.CommunityInclude;

/**
 * Mesma lista para quem está ABAIXO de coordenador de comunidade (fiel,
 * voluntário, coordenador de pastoral): select explícito com os dados públicos
 * do findOneSafe — sem geoVerifiedBy (id de quem conferiu o pino), geoSource,
 * smsEnabled, e sem coluna nova entrar sozinha na resposta do app.
 */
const PUBLIC_LIST_SELECT = {
  id: true,
  name: true,
  address: true,
  city: true,
  state: true,
  zipCode: true,
  phone: true,
  email: true,
  website: true,
  logoUrl: true,
  coordinatorName: true,
  foundedAt: true,
  status: true,
  latitude: true,
  longitude: true,
  geoPrecision: true,
  laySacramentRecords: true,
  parishId: true,
  createdAt: true,
  updatedAt: true,
  ...LIST_INCLUDE,
} satisfies Prisma.CommunitySelect;

/** Lista de gestão (include completo) só de coordenador de comunidade para cima. */
const seesManagementList = (user: CurrentUser) => isRoleAtLeast(user.role, UserRole.COMMUNITY_COORDINATOR);

/** Include da comunidade devolvida pelas edições (PATCH geral e PATCH de localização). */
const UPDATED_INCLUDE = {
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
} satisfies Prisma.CommunityInclude;

/** Teto de GET /communities/my-locations (sem paginação). */
export const MY_LOCATIONS_LIMIT = 500;
/** UF diferente vinda de quem está abaixo de PARISH_ADMIN (PATCH geral e PATCH de localização). */
const UF_CHANGE_FORBIDDEN_MESSAGE =
  'O estado (UF) define o fuso dos horários e só a administração da paróquia pode alterá-lo';
/** Campos de endereço que o PATCH de localização aceita (os que o modelo Community tem). */
const LOCATION_ADDRESS_FIELDS = ['address', 'city', 'state', 'zipCode'] as const;

/**
 * Recorte do território brasileiro (com folga para Fernando de Noronha, Trindade e
 * São Pedro e São Paulo). Coordenada fora disso no cadastro comum é erro de
 * digitação ou pino "plantado" — só a plataforma grava fora do recorte.
 */
const BRASIL = { latMin: -34.0, latMax: 5.5, lngMin: -74.1, lngMax: -28.5 };

export function assertCoordinates(lat: unknown, lng: unknown, allowOutsideBrazil = false) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new BadRequestException('Informe latitude e longitude juntas');
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new BadRequestException('Coordenada inválida (latitude entre -90 e 90, longitude entre -180 e 180)');
  }
  if (!allowOutsideBrazil && (lat < BRASIL.latMin || lat > BRASIL.latMax || lng < BRASIL.lngMin || lng > BRASIL.lngMax)) {
    throw new BadRequestException('Coordenada fora do território brasileiro');
  }
}

@Injectable()
export class CommunitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
  ) {}

  async create(createCommunityDto: CreateCommunityDto, currentUser: CurrentUser) {
    const { parishId } = createCommunityDto;

    // Validar acesso à paróquia (negar por padrão: sem usuário não cria)
    const canManage = currentUser?.id
      ? await this.hierarchyService.canManageParish(currentUser.id, parishId)
      : false;
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para criar comunidades nesta paróquia');
    }

    const isSystem = currentUser.role === UserRole.SYSTEM_ADMIN;
    const data: any = { ...createCommunityDto };
    const comPino = data.latitude != null || data.longitude != null;
    if (comPino) {
      assertCoordinates(data.latitude, data.longitude, isSystem);
    }
    // Precisão do pino é declarada só pela plataforma (mapa do território)
    if (!isSystem) delete data.geoPrecision;
    // SMS sai pelo Twilio da plataforma (custo dela): só ela liga
    if (!isSystem) delete data.smsEnabled;
    // Pino posto à mão no cadastro: mesma derivação do applyPinChange (MANUAL,
    // conferido por quem criou). Sem isso a comunidade nascia "Aproximada".
    if (comPino && !isSystem) {
      Object.assign(data, {
        geoPrecision: 'MANUAL',
        geoSource: data.geoSource ?? 'manual',
        geoVerifiedAt: new Date(),
        geoVerifiedBy: `usuario:${currentUser.id}`,
      });
    } else if (!comPino) {
      delete data.geoSource;
    }

    const criada = await this.prisma.community.create({ data, include: UPDATED_INCLUDE });

    if (comPino && !isSystem) {
      await this.auditService.log({
        actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
        action: 'CREATE',
        entity: 'Community',
        entityId: criada.id,
        after: {
          parishId: criada.parishId,
          latitude: criada.latitude,
          longitude: criada.longitude,
          geoPrecision: criada.geoPrecision,
          geoSource: criada.geoSource,
          geoVerifiedBy: criada.geoVerifiedBy,
        },
        metadata: { pin: 'posto no cadastro' },
      });
    }

    return criada;
  }

  /**
   * Lista de GESTÃO (painel: seletores de comunidade de quase todas as telas).
   * Negar por padrão: fora a plataforma, conta sem escopo (fiel sem comunidade,
   * administrador diocesano sem diocese no cadastro...) recebe lista vazia — o
   * filtro de hierarquia vazio significava o país inteiro (53 mil comunidades
   * com contagens). Para escolher comunidade use a cascata (`?parishId=` ou
   * /territory).
   */
  async findAll(currentUser?: CurrentUser) {
    if (!currentUser?.id) return [];
    const hierarchyFilter = this.hierarchyService.applyCommunityFilter(currentUser);
    if (currentUser.role !== UserRole.SYSTEM_ADMIN && Object.keys(hierarchyFilter ?? {}).length === 0) {
      return [];
    }

    const where = { ...hierarchyFilter, deletedAt: null };
    const orderBy = { name: 'asc' } as const;
    if (!seesManagementList(currentUser)) {
      return this.prisma.community.findMany({ where, select: PUBLIC_LIST_SELECT, orderBy });
    }
    return this.prisma.community.findMany({ where, include: LIST_INCLUDE, orderBy });
  }

  /**
   * Lista de gestão PAGINADA (`?page=`; contrato 4): mesmo escopo do findAll,
   * busca sem acento por nome/cidade e `?parishId=` opcional como filtro
   * adicional (nunca amplia o escopo). Ids e total saem de uma consulta leve;
   * paróquia e contagens (`_count`) só para os itens da página.
   */
  async findPage(
    currentUser: CurrentUser | undefined,
    paging: ListPaging,
    filters: { parishId?: string } = {},
  ): Promise<ListPage<any>> {
    const empty = { items: [], total: 0, page: paging.page, pageSize: paging.pageSize };
    if (!currentUser?.id) return empty;
    const hierarchyFilter = this.hierarchyService.applyCommunityFilter(currentUser);
    if (currentUser.role !== UserRole.SYSTEM_ADMIN && Object.keys(hierarchyFilter ?? {}).length === 0) {
      return empty;
    }
    const scope = this.scopeSql(hierarchyFilter);
    if (!scope) return empty;

    const conditions: Prisma.Sql[] = [Prisma.sql`c."deletedAt" IS NULL`, scope];
    if (filters.parishId) conditions.push(Prisma.sql`c."parishId" = ${filters.parishId}`);
    if (paging.search) {
      const like = likePattern(paging.search);
      conditions.push(
        Prisma.sql`(${foldedColumn(Prisma.sql`c.name`)} LIKE ${like} OR ${foldedColumn(Prisma.sql`c.city`)} LIKE ${like})`,
      );
    }
    const where = Prisma.join(conditions, ' AND ');

    const [countRows, idRows] = await Promise.all([
      this.prisma.$queryRaw<{ total: number }[]>(Prisma.sql`
        SELECT COUNT(*)::int AS total
        FROM communities c JOIN parishes p ON p.id = c."parishId"
        WHERE ${where}
      `),
      this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT c.id
        FROM communities c JOIN parishes p ON p.id = c."parishId"
        WHERE ${where}
        ORDER BY c.name ASC, c.id ASC
        LIMIT ${paging.pageSize} OFFSET ${paging.skip}
      `),
    ]);
    const ids = idRows.map((row) => row.id);
    const rowsWhere = { id: { in: ids } };
    const rows = !ids.length
      ? []
      : seesManagementList(currentUser)
        ? await this.prisma.community.findMany({ where: rowsWhere, include: LIST_INCLUDE })
        : await this.prisma.community.findMany({ where: rowsWhere, select: PUBLIC_LIST_SELECT });
    return {
      items: inIdOrder(ids, rows),
      total: Number(countRows[0]?.total ?? 0),
      page: paging.page,
      pageSize: paging.pageSize,
    };
  }

  /**
   * O filtro de hierarquia (applyCommunityFilter) em SQL. Formato desconhecido
   * → `null` (o chamador nega: nunca "tudo").
   */
  private scopeSql(filter: any): Prisma.Sql | null {
    const conditions: Prisma.Sql[] = [];
    for (const key of Object.keys(filter ?? {})) {
      if (key === 'id' && typeof filter.id === 'string') {
        conditions.push(Prisma.sql`c.id = ${filter.id}`);
      } else if (key === 'id' && Array.isArray(filter.id?.in) && filter.id.in.length && Object.keys(filter.id).length === 1) {
        conditions.push(Prisma.sql`c.id IN (${Prisma.join(filter.id.in)})`);
      } else if (key === 'OR' && Array.isArray(filter.OR) && filter.OR.length) {
        // Coordenador com comunidades atribuídas: principal OU atribuídas na paróquia
        const parts = filter.OR.map((part: any) => this.scopeSql(part));
        if (parts.some((part: Prisma.Sql | null) => !part)) return null;
        conditions.push(Prisma.sql`(${Prisma.join(parts, ' OR ')})`);
      } else if (key === 'parishId' && typeof filter.parishId === 'string') {
        conditions.push(Prisma.sql`c."parishId" = ${filter.parishId}`);
      } else if (key === 'parish' && typeof filter.parish?.dioceseId === 'string' && Object.keys(filter.parish).length === 1) {
        conditions.push(Prisma.sql`p."dioceseId" = ${filter.parish.dioceseId}`);
      } else {
        return null;
      }
    }
    return conditions.length ? Prisma.join(conditions, ' AND ') : Prisma.sql`TRUE`;
  }

  /** Cascata pública (qualquer usuário logado): comunidades ativas de UMA paróquia, só id/nome/endereço. */
  async listByParish(parishId: string) {
    return this.prisma.community.findMany({
      where: { parishId, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, name: true, address: true, city: true, parishId: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Detalhe da comunidade para QUALQUER usuário logado (inclusive fiel): só dados públicos (select explícito). A rota
   * GET /communities/:id já expôs a paróquia com todas as colunas, os membros com CPF/RG/endereço e os eventos em rascunho.
   */
  async findOneSafe(id: string) {
    const community = await this.prisma.community.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true, name: true, address: true, city: true, state: true, zipCode: true, phone: true, email: true, website: true,
        logoUrl: true, coordinatorName: true, foundedAt: true, status: true, latitude: true, longitude: true, geoPrecision: true,
        parishId: true, createdAt: true, updatedAt: true,
        // Coordenador leigo registra sacramento/emite certidão nesta comunidade? (contrato 2)
        laySacramentRecords: true,
        parish: {
          select: {
            id: true, name: true, address: true, city: true, state: true, zipCode: true, phone: true, email: true, website: true,
            logoUrl: true, priestName: true, dioceseId: true,
            diocese: { select: { id: true, name: true, state: true, website: true, logoUrl: true, bishopName: true } },
          },
        },
        _count: { select: { members: true, events: true } },
      },
    });
    if (!community) throw new NotFoundException(`Comunidade com ID ${id} não encontrada`);
    return community;
  }

  async update(id: string, updateCommunityDto: UpdateCommunityDto, currentUser: CurrentUser) {
    // Negar por padrão: sem usuário não há edição (a rota sempre o injeta)
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não tem permissão para editar esta comunidade');
    }

    const community = await this.prisma.community.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        name: true,
        parishId: true,
        status: true,
        latitude: true,
        longitude: true,
        laySacramentRecords: true,
        smsEnabled: true,
        state: true,
      },
    });
    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${id} não encontrada`);
    }

    // Validar permissão para editar esta comunidade
    const canManage = await this.hierarchyService.canManageCommunity(currentUser.id, id);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para editar esta comunidade');
    }

    const isSystem = currentUser.role === UserRole.SYSTEM_ADMIN;
    const data: any = { ...updateCommunityDto };

    // Troca de paróquia: o formulário reenvia a paróquia atual (não é mudança).
    // Mudar de verdade leva membros, eventos e escalas junto — só SYSTEM_ADMIN ou
    // DIOCESAN_ADMIN com escopo nas DUAS paróquias (origem e destino).
    const mudouParoquia = data.parishId !== undefined && data.parishId !== community.parishId;
    if (data.parishId !== undefined && !mudouParoquia) delete data.parishId;
    if (mudouParoquia) {
      let pode = false;
      if (isSystem) {
        const destino = await this.prisma.parish.findUnique({ where: { id: data.parishId }, select: { id: true } });
        if (!destino) throw new NotFoundException('Paróquia de destino não encontrada');
        pode = true;
      } else if (currentUser.role === UserRole.DIOCESAN_ADMIN) {
        pode =
          (await this.hierarchyService.canManageParish(currentUser.id, community.parishId)) &&
          (await this.hierarchyService.canManageParish(currentUser.id, data.parishId));
      }
      if (!pode) {
        throw new ForbiddenException(
          'Mudar a comunidade de paróquia é da administração diocesana (dentro da própria diocese) ou da plataforma',
        );
      }
    }

    // Ativar/inativar (some do mapa público) é da administração da paróquia para cima
    if (data.status !== undefined && data.status === community.status) delete data.status;
    if (data.status !== undefined && !isRoleAtLeast(currentUser.role, UserRole.PARISH_ADMIN)) {
      throw new ForbiddenException('Ativar ou inativar a comunidade é da administração da paróquia');
    }

    // Registro sacramental por coordenador leigo (contrato 2): decisão da
    // paróquia — o coordenador não libera para si mesmo. Reenvio do mesmo valor
    // pelo formulário não é mudança.
    if (data.laySacramentRecords !== undefined && data.laySacramentRecords === community.laySacramentRecords) {
      delete data.laySacramentRecords;
    }
    const mudouRegistroLeigo = data.laySacramentRecords !== undefined;
    if (mudouRegistroLeigo && !isRoleAtLeast(currentUser.role, UserRole.PARISH_ADMIN)) {
      throw new ForbiddenException('Só a administração da paróquia define se a comunidade registra sacramentos');
    }

    // Aviso por SMS sai pelo Twilio da plataforma (custo dela, fora do plano):
    // só a plataforma liga ou desliga. Reenvio do mesmo valor não é mudança.
    if (data.smsEnabled !== undefined && data.smsEnabled === community.smsEnabled) delete data.smsEnabled;
    const mudouSms = data.smsEnabled !== undefined;
    if (mudouSms && !isSystem) {
      throw new ForbiddenException('O aviso por SMS é ligado pela equipe do Parish');
    }

    // A UF define o fuso dos horários (mesma regra do PATCH de localização)
    if (data.state !== undefined && data.state === community.state) delete data.state;
    const mudouUf = data.state !== undefined;
    if (mudouUf && !isRoleAtLeast(currentUser.role, UserRole.PARISH_ADMIN)) {
      throw new ForbiddenException(UF_CHANGE_FORBIDDEN_MESSAGE);
    }

    // Pino: regra compartilhada com o PATCH de localização (applyPinChange).
    // A plataforma declarando MANUAL (mapa do território, "Salvar pino" sem
    // arrastar) conferiu o pino no lugar: vale como o `confirmPin` da rota
    // de localização (conferência registrada, fila de revisão encerrada).
    const mexeuNoPino = this.applyPinChange(data, community, currentUser, {
      isSystem,
      confirm: isSystem && data.geoPrecision === 'MANUAL',
    });

    const atualizada = await this.prisma.community.update({
      where: { id },
      data,
      include: UPDATED_INCLUDE,
    });

    if (mexeuNoPino) await this.supersedePendingCandidates(id, currentUser.id);

    // Mudanças que mexem no mapa público ou no "dono" da comunidade ficam na trilha
    if (mudouParoquia || data.status !== undefined || mexeuNoPino || mudouRegistroLeigo || mudouSms || mudouUf) {
      await this.auditService.log({
        actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
        action: 'UPDATE',
        entity: 'Community',
        entityId: id,
        before: {
          parishId: community.parishId,
          status: community.status,
          latitude: community.latitude,
          longitude: community.longitude,
          laySacramentRecords: community.laySacramentRecords,
          smsEnabled: community.smsEnabled,
          state: community.state,
        },
        after: {
          parishId: atualizada.parishId,
          status: atualizada.status,
          latitude: atualizada.latitude,
          longitude: atualizada.longitude,
          laySacramentRecords: atualizada.laySacramentRecords,
          smsEnabled: atualizada.smsEnabled,
          state: atualizada.state,
        },
      });
    }

    return atualizada;
  }

  /**
   * Regra ÚNICA do pino (PATCH geral e PATCH /communities/:id/location). Ajusta
   * `data` no lugar e devolve se o pino mudou.
   *
   * - Só conta como mudança quando a coordenada muda DE FATO — o formulário do
   *   painel reenvia latitude/longitude a cada edição, e antes isso remarcava o
   *   pino como "conferido por gente" sem ninguém ter olhado o mapa. `confirm`
   *   (tela de localização, com `confirmPin: true`: a pessoa declarou que o
   *   pino está no lugar certo) trata a mesma coordenada como conferência.
   * - Mudou à mão → geoPrecision MANUAL, geoSource 'manual' (ou 'gps'),
   *   geoVerifiedAt/By; apagou → tudo nulo.
   * - Só a plataforma declara precisão e origem livremente.
   */
  private applyPinChange(
    data: any,
    community: { latitude: number | null; longitude: number | null },
    currentUser: CurrentUser,
    opts: { isSystem: boolean; confirm?: boolean },
  ): boolean {
    const novaLat = data.latitude !== undefined ? data.latitude : community.latitude;
    const novaLng = data.longitude !== undefined ? data.longitude : community.longitude;
    const mexeuNoPino =
      novaLat !== community.latitude ||
      novaLng !== community.longitude ||
      (opts.confirm === true && novaLat != null && novaLng != null);
    // Só a plataforma (mapa do território / fila de revisão) declara precisão e
    // origem livremente; para o gestor local elas são derivadas abaixo.
    if (!opts.isSystem) {
      delete data.geoPrecision;
      if (!mexeuNoPino) delete data.geoSource;
    }
    if (!mexeuNoPino) {
      delete data.latitude;
      delete data.longitude;
      return false;
    }
    const apagou = novaLat == null || novaLng == null;
    if (!apagou) assertCoordinates(novaLat, novaLng, opts.isSystem);
    // Quem mexe na coordenada pelo cadastro comum não envia a precisão. Mudou o
    // pino à mão → MANUAL; apagou → sem precisão. Senão um pino conferido
    // continuaria marcado como centro de cidade e ficaria fora do "missas por perto".
    if (data.geoPrecision === undefined) data.geoPrecision = apagou ? null : 'MANUAL';
    // Pino posto por gente: a origem é 'manual', ou 'gps' quando o app marcou no local
    data.geoSource = apagou ? null : data.geoSource ?? 'manual';
    // Pino posto por quem gerencia a PRÓPRIA comunidade (escopo conferido pelo
    // chamador) fica como conferido por gente — e vai para a auditoria
    Object.assign(data, {
      geoVerifiedAt: apagou ? null : new Date(),
      geoVerifiedBy: apagou ? null : `usuario:${currentUser.id}`,
    });
    return true;
  }

  /**
   * Alguém pôs o pino à mão: as sugestões automáticas que esperavam conferência
   * perderam o sentido. Saem da fila de revisão (ficam no histórico como SUPERSEDED).
   */
  private async supersedePendingCandidates(communityId: string, userId: string): Promise<number> {
    const result = await this.prisma.communityGeoCandidate.updateMany({
      where: { communityId, status: 'PENDING' },
      data: { status: 'SUPERSEDED', resolvedAt: new Date(), resolvedByUserId: userId },
    });
    return result?.count ?? 0;
  }

  /**
   * PATCH /communities/:id/location (plano grátis): a equipe ajusta o pino e o
   * endereço da PRÓPRIA comunidade. Mesmo efeito do PATCH geral ao mover o pino
   * (MANUAL, conferido por gente, sugestões pendentes SUPERSEDED, auditoria) —
   * e só isso: nome, paróquia, status e contatos não passam por aqui.
   *
   * A tela sempre reenvia o pino. Por isso a MESMA coordenada só conta como
   * conferência com `confirmPin: true` (a pessoa moveu/tocou o pino ou marcou
   * "o pino está no lugar certo"); sem isso, corrigir só o CEP não promove um
   * pino aproximado a "conferido" nem esvazia a fila de revisão.
   *
   * A UF define o fuso dos horários: só PARISH_ADMIN ou acima a altera. Para o
   * coordenador, reenviar a mesma UF é ignorado e UF diferente → 403 (antes era
   * descartada em silêncio e a tela dizia "salvo").
   */
  async updateLocation(id: string, dto: UpdateCommunityLocationDto, currentUser: CurrentUser) {
    // Negar por padrão: sem usuário não há edição (a rota sempre o injeta)
    if (!currentUser?.id) {
      throw new ForbiddenException('Você não tem permissão para ajustar a localização desta comunidade');
    }
    const community = await this.prisma.community.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        latitude: true,
        longitude: true,
        address: true,
        city: true,
        state: true,
        zipCode: true,
        geoPrecision: true,
        geoSource: true,
        geoVerifiedBy: true,
      },
    });
    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${id} não encontrada`);
    }
    const canManage = await this.hierarchyService.canManageCommunity(currentUser.id, id);
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para ajustar a localização desta comunidade');
    }

    const isSystem = currentUser.role === UserRole.SYSTEM_ADMIN;
    assertCoordinates(dto?.latitude, dto?.longitude, isSystem);
    // Só o que a rota aceita (lista fechada: nada de precisão/status/paróquia)
    const data: any = { latitude: dto.latitude, longitude: dto.longitude };
    if (dto.geoSource) data.geoSource = dto.geoSource;
    // A UF define o fuso dos horários: só a administração da paróquia para cima
    const podeMudarUf = isRoleAtLeast(currentUser.role, UserRole.PARISH_ADMIN);
    for (const field of LOCATION_ADDRESS_FIELDS) {
      if (dto[field] != null && dto[field] !== community[field]) data[field] = dto[field];
    }
    if (data.state !== undefined && !podeMudarUf) {
      throw new ForbiddenException(UF_CHANGE_FORBIDDEN_MESSAGE);
    }
    // Mesma coordenada só é conferência com `confirmPin: true`; sem mudança e
    // sem confirmação, applyPinChange tira latitude/longitude/geoSource de
    // `data` e sobra só o endereço. A precisão é sempre derivada (MANUAL),
    // inclusive para a plataforma.
    const moveu = dto.latitude !== community.latitude || dto.longitude !== community.longitude;
    const mexeuNoPino = this.applyPinChange(data, community, currentUser, {
      isSystem,
      confirm: dto.confirmPin === true,
    });

    const mudouEndereco = LOCATION_ADDRESS_FIELDS.some((f) => data[f] !== undefined);
    const atualizada = await this.prisma.community.update({ where: { id }, data, include: UPDATED_INCLUDE });
    // Nada mudou (mesmo pino sem confirmação e mesmo endereço): devolve como está
    if (!mexeuNoPino && !mudouEndereco) return atualizada;

    // A fila de revisão só é esvaziada quando alguém de fato pôs/conferiu o pino
    const superados = mexeuNoPino ? await this.supersedePendingCandidates(id, currentUser.id) : 0;

    const address = (c: Record<string, any>) =>
      Object.fromEntries(LOCATION_ADDRESS_FIELDS.filter((f) => data[f] !== undefined).map((f) => [f, c[f]]));
    const pin = (c: Record<string, any>) => ({
      latitude: c.latitude ?? null,
      longitude: c.longitude ?? null,
      geoPrecision: c.geoPrecision ?? null,
      geoSource: c.geoSource ?? null,
      geoVerifiedBy: c.geoVerifiedBy ?? null,
    });
    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'UPDATE',
      entity: 'Community',
      entityId: id,
      before: { ...pin(community), ...address(community) },
      after: { ...pin(atualizada), ...address(atualizada) },
      metadata: {
        route: 'location',
        // O que houve com o pino: movido, só confirmado no lugar, ou intocado (só endereço)
        pin: !mexeuNoPino ? 'inalterado' : moveu ? 'movido' : 'confirmado',
        geoSource: data.geoSource ?? null,
        candidatosSuperados: superados,
      },
    });

    return atualizada;
  }

  /**
   * GET /communities/my-locations: comunidades que o usuário pode GERENCIAR
   * (mesmo escopo do canManageCommunity), com endereço e pino — para a tela
   * "localização da minha comunidade". Negar por padrão: papel sem âncora
   * (diocese/paróquia/comunidade) recebe lista vazia. Sem paginação (teto 500,
   * por paróquia e nome); `parishId` opcional só estreita — exceto para a
   * plataforma (SYSTEM_ADMIN), que só recebe algo informando a paróquia.
   */
  async myLocations(currentUser: CurrentUser | undefined, filters: { parishId?: string } = {}) {
    if (!currentUser?.id) return [];
    let scope: Prisma.CommunityWhereInput | null = null;
    switch (currentUser.role) {
      case UserRole.SYSTEM_ADMIN:
        // A plataforma precisa escolher a paróquia: sem `parishId`, lista vazia
        // (não ordena as ~53 mil comunidades do país para devolver 500)
        scope = filters.parishId ? {} : null;
        break;
      case UserRole.DIOCESAN_ADMIN:
        scope = currentUser.dioceseId ? { parish: { dioceseId: currentUser.dioceseId } } : null;
        break;
      case UserRole.PARISH_ADMIN:
        scope = currentUser.parishId ? { parishId: currentUser.parishId } : null;
        break;
      case UserRole.COMMUNITY_COORDINATOR: {
        // Principal + comunidades atribuídas por um superior (mesma paróquia)
        const ids = await this.hierarchyService.getCommunityScopeIds(currentUser);
        scope = ids.length ? { id: { in: ids } } : null;
        break;
      }
      default:
        scope = null;
    }
    if (!scope) return [];

    const rows = await this.prisma.community.findMany({
      where: {
        AND: [scope, filters.parishId ? { parishId: filters.parishId } : {}],
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        parishId: true,
        parish: { select: { name: true } },
        address: true,
        city: true,
        state: true,
        zipCode: true,
        latitude: true,
        longitude: true,
        geoPrecision: true,
        geoSource: true,
        geoVerifiedAt: true,
        status: true,
      },
      orderBy: [{ parish: { name: 'asc' } }, { name: 'asc' }, { id: 'asc' }],
      take: MY_LOCATIONS_LIMIT,
    });
    return rows.map(({ parish, ...c }) => ({ ...c, parishName: parish?.name ?? null }));
  }

  async remove(id: string, currentUser: CurrentUser) {
    const community = await this.prisma.community.findFirst({
      where: { id, deletedAt: null },
      select: {
        id: true,
        communityPlan: {
          select: { status: true, billingAccountId: true, billingAccount: { select: { status: true } } },
        },
      },
    });
    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${id} não encontrada`);
    }

    // Validar permissão para excluir esta comunidade (negar por padrão: sem usuário não arquiva)
    const canManage = currentUser?.id
      ? await this.hierarchyService.canManageCommunity(currentUser.id, id)
      : false;
    if (!canManage) {
      throw new ForbiddenException('Você não tem permissão para excluir esta comunidade');
    }

    // Comunidade arquivada some de "Meu plano" e não entra numa nova contratação:
    // se ainda está na assinatura, a cobrança seguiria sem a paróquia conseguir
    // tirá-la. Primeiro sai da contratação, depois arquiva.
    const plan = community.communityPlan;
    const accountAlive = ['PENDING', 'ACTIVE', 'PAST_DUE'].includes(plan?.billingAccount?.status ?? '');
    const planPaying = ['TRIAL', 'ACTIVE', 'PAST_DUE'].includes(plan?.status ?? '');
    if (plan?.billingAccountId && (accountAlive || planPaying)) {
      throw new ConflictException(
        'Esta comunidade está na assinatura do Parish. Tire-a da contratação em Meu plano antes de arquivar.',
      );
    }

    // Soft delete (arquivamento): NUNCA excluir fisicamente — o cascade
    // apagaria membros, eventos, escalas e pastorais da comunidade.
    const archived = await this.prisma.community.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    await this.auditService.log({
      actor: currentUser
        ? { id: currentUser.id, email: currentUser.email, role: currentUser.role }
        : null,
      action: 'SOFT_DELETE',
      entity: 'Community',
      entityId: id,
      before: { name: archived.name },
    });

    return archived;
  }
}
