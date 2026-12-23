import {
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { TitheScheduleCancellationService } from '../tithe/tithe-schedule-cancellation.service';
import { CreateMemberDto } from './dto/create-member.dto';
import { UpdateMemberDto } from './dto/update-member.dto';
import { UpdateMemberAvailabilityDto } from './dto/update-member-availability.dto';
import {
  AssignmentStatus,
  CatechesisEnrollmentStatus,
  MemberStatus,
  Prisma,
  SacramentRecordKind,
  TitheScheduleStatus,
  UserRole,
} from '@prisma/client';
import { HierarchyService, CurrentUser, isNoAccessWhere } from '../../common/hierarchy.service';
import { ListPage, ListPaging, foldSearch, foldedColumn, likePattern } from '../communities/list-paging';
import { AuditService } from '../../common/audit.service';
import { isRoleAtLeast, ROLE_HIERARCHY } from '../auth/constants/role-hierarchy';
import { normalizeBrazilianPhone } from '../messaging/log-mask';
import { buildPersonSnapshot } from '../sacraments/sacrament-record';
import { withMemberConsentFlags } from './member-consent-flags';
import { isValidCpf } from './br-documents';

/**
 * Roles que representam "pessoas da congregação" e por isso ganham um Member
 * automaticamente quando o User correspondente tem uma comunidade definida.
 * Papeis puramente administrativos (SYSTEM_ADMIN, DIOCESAN_ADMIN, PARISH_ADMIN)
 * ficam de fora propositalmente.
 */
export const MEMBER_ELIGIBLE_ROLES: UserRole[] = [
  UserRole.COMMUNITY_COORDINATOR,
  UserRole.PASTORAL_COORDINATOR,
  UserRole.VOLUNTEER,
  UserRole.FAITHFUL,
];

/** Texto que substitui o conteúdo pessoal limpo na anonimização (pedidos de oração assinados). */
export const ANONYMIZED_TEXT = '[removido]';

/**
 * O que a anonimização do cadastro (anonymizePersonalData) NÃO apaga, por
 * retenção legítima (LGPD art. 16 I/II — obrigação legal/regulatória e
 * exercício regular de direitos) — revisão #27. Mudar é decisão jurídica.
 * - FinancialTransaction.description / dízimo e ofertas: lançamento contábil
 *   da paróquia (guarda fiscal; o membro some do cadastro, o lançamento fica).
 * - Sacrament / livro de sacramentos (e SacramentProcess.involved): registro
 *   canônico permanente — certidões de batismo, crisma e matrimônio são
 *   emitidas a partir dele (cân. 535 do Código de Direito Canônico). Os
 *   assentos (RECORD) guardam a pessoa em `personSnapshot` antes da limpeza.
 * - Pedidos de oração ANÔNIMOS: não identificam a pessoa.
 * Ainda em aberto (decisão do Rodrigo): CatechesisAssessment.notes
 * (avaliação pedagógica) e TitheRetentionAction.note (anotação da equipe do dízimo).
 */
export const ANONYMIZATION_RETAINED = [
  'FinancialTransaction.description',
  'Sacrament',
  'SacramentProcess.involved',
  'PrayerRequest (isAnonymous)',
] as const;

/** Dízimo automático ainda vivo (no provedor ou aguardando o fiel autorizar). */
const OPEN_TITHE_SCHEDULE_STATUSES: TitheScheduleStatus[] = [
  TitheScheduleStatus.PENDING_AUTHORIZATION,
  TitheScheduleStatus.ACTIVE,
  TitheScheduleStatus.PAUSED,
];

export const OPEN_TITHE_SCHEDULE_MESSAGE =
  'Este membro tem dízimo automático ativo. Peça ao fiel para cancelar no app, ou anonimize o cadastro (o que cancela o dízimo automático), antes de excluir.';

export const INVALID_CPF_MESSAGE = 'CPF inválido — confira os 11 dígitos';

export const ANONYMIZE_BY_ACTION_MESSAGE =
  'A situação "Anonimizado" não pode ser escolhida no cadastro. Use a ação Anonimizar na ficha do membro.';

/** Mesmo texto da troca pelo app (users.service updateMyCommunity). */
export const TITHE_PARISH_CHANGE_MESSAGE =
  'Você tem dízimo registrado na sua paróquia atual. Para passar a sua comunidade principal para outra paróquia, fale com a secretaria.';

/**
 * Teto de GET /members SEM página (o painel deve usar `?page=`). Passou do
 * teto: a resposta leva o cabeçalho `X-Truncated: true`.
 */
export const MEMBER_LIST_LIMIT = 5000;

export interface EnsureProfileForUserParams {
  userId: string;
  role: UserRole;
  name: string;
  email: string;
  phone?: string | null;
  communityId?: string | null;
  consentGiven?: boolean;
}

@Injectable()
export class MembersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    // Opcional: specs antigos montam o serviço sem ele
    @Optional() private readonly titheSchedules?: TitheScheduleCancellationService,
  ) {}

  /**
   * Gestão de cadastro (coordenação de pastoral ou acima). Fiel e voluntário
   * não listam nem buscam o cadastro da comunidade (LGPD): só o próprio e os
   * dependentes, e sem as colunas sensíveis.
   */
  private isMemberManager(currentUser?: CurrentUser): boolean {
    return !!currentUser && isRoleAtLeast(currentUser.role, UserRole.PASTORAL_COORDINATOR);
  }

  /**
   * Garante `member.id` no usuário para o filtro do fiel/voluntário (o
   * JwtStrategy já o carrega; aqui cobre chamadas internas sem ele).
   */
  private async withSelfMember(currentUser: CurrentUser): Promise<CurrentUser> {
    if (this.isMemberManager(currentUser) || currentUser.member?.id) {
      return currentUser;
    }
    const self = await this.resolveMemberFromUser(currentUser.id);
    return { ...currentUser, member: self ? { id: self.id } : null };
  }

  /** Relações da lista de gestão (GET /members) — a mesma na lista paginada. */
  private readonly managerListInclude = {
    community: {
      select: {
        id: true,
        name: true,
      },
    },
    spouse: {
      select: {
        id: true,
        fullName: true,
      },
    },
    responsible: {
      select: {
        id: true,
        fullName: true,
      },
    },
    communityLinks: {
      where: { isActive: true },
      select: {
        id: true,
        communityId: true,
        isPrimary: true,
        community: { select: { id: true, name: true } },
      },
    },
    pastoralMemberships: {
      include: {
        communityPastoral: {
          include: {
            globalPastoral: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
        pastoralGroup: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    },
    _count: {
      select: {
        sacraments: true,
        // prayerRequests fora: a contagem incluía os anônimos (desanonimização)
        scheduleAssignments: true,
      },
    },
  } as const;

  /** Colunas devolvidas a quem NÃO gerencia cadastro (o próprio e dependentes). */
  private readonly basicMemberSelect = {
    id: true,
    fullName: true,
    status: true,
    communityId: true,
    responsibleId: true,
    community: { select: { id: true, name: true } },
  } as const;

  /** Seletor da gestão (`GET /members?fields=basic`): distingue homônimos sem dados sensíveis. */
  private readonly pickerMemberSelect = {
    ...this.basicMemberSelect,
    birthDate: true,
    responsible: { select: { id: true, fullName: true } },
  } as const;

  private auditActor(currentUser?: CurrentUser) {
    return currentUser
      ? { id: currentUser.id, email: currentUser.email, role: currentUser.role }
      : null;
  }

  /**
   * Garante que o usuário atual pode acessar os dados deste membro:
   * o próprio titular (member.userId), SYSTEM_ADMIN, ou gestor com escopo
   * hierárquico (canManageMember). Lança 403 caso contrário.
   */
  private async assertMemberAccess(
    currentUser: CurrentUser,
    member: { id: string; userId?: string | null },
    message = 'Você não tem permissão para acessar os dados deste membro',
    opts: { allowGuardian?: boolean } = {},
  ): Promise<{ isSelf: boolean; isGuardian: boolean }> {
    const isSelf = !!member.userId && member.userId === currentUser.id;

    if (isSelf || currentUser.role === UserRole.SYSTEM_ADMIN) {
      return { isSelf, isGuardian: false };
    }

    const canManage = await this.hierarchyService.canManageMember(currentUser.id, member.id);
    if (canManage) {
      return { isSelf, isGuardian: false };
    }

    // Responsável (pai/mãe) exerce os direitos do dependente (LGPD art. 14)
    if (opts.allowGuardian && (await this.isGuardianOf(currentUser.id, member.id))) {
      return { isSelf, isGuardian: true };
    }

    throw new ForbiddenException(message);
  }

  /**
   * A conta é a do responsável (pai/mãe) cadastrado deste membro, e ele ainda é
   * menor de idade? O art. 14 só vale para criança e adolescente: dependente que
   * fez 18 anos, sem data de nascimento ou com ano 1900 (só dia/mês) não entra.
   */
  private async isGuardianOf(userId: string, memberId: string): Promise<boolean> {
    const adulthoodCutoff = new Date();
    adulthoodCutoff.setUTCFullYear(adulthoodCutoff.getUTCFullYear() - 18);
    const dependent = await this.prisma.member.findFirst({
      where: { id: memberId, responsible: { userId, deletedAt: null }, birthDate: { gt: adulthoodCutoff } },
      select: { id: true },
    });
    return !!dependent;
  }

  private normalizeOptionalString(value?: string | null) {
    const normalized = value?.trim();
    return normalized ? normalized : null;
  }

  private normalizeCpf(value?: string | null) {
    const normalized = this.normalizeOptionalString(value);
    if (!normalized) {
      return null;
    }

    const digits = normalized.replace(/\D/g, '');
    return digits || null;
  }

  private normalizeEmail(value?: string | null) {
    const normalized = this.normalizeOptionalString(value);
    return normalized ? normalized.toLowerCase() : null;
  }

  /**
   * Celular em E.164 (+55…) sempre que der para normalizar (ux-acesso-18): o
   * login e a adoção do cadastro pelo app comparam com o formato E.164. Número
   * que não normaliza (estrangeiro, incompleto) fica como digitado; vazio = null.
   */
  private normalizePhone(value?: string | null) {
    const normalized = this.normalizeOptionalString(value);
    return normalized ? (normalizeBrazilianPhone(normalized) ?? normalized) : null;
  }

  private handleUniqueConstraint(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const target = Array.isArray(error.meta?.target) ? error.meta.target : [];

      // Duplicidade no SEU escopo já foi respondida antes com a mensagem clara;
      // chegar aqui = CPF de alguém fora do escopo do ator. Não confirmar onde
      // (nem que) a pessoa está cadastrada — o índice único é nacional.
      if (target.includes('cpf')) {
        throw new ConflictException(
          'Não foi possível salvar com este CPF — confira o número ou procure a secretaria da paróquia',
        );
      }

      if (target.includes('email')) {
        throw new ConflictException('E-mail já cadastrado em outro membro');
      }

      throw new ConflictException('Já existe um membro com estes dados. Confira o CPF e o e-mail.');
    }

    throw error;
  }

  private sanitizeAvailabilityPayload(payload: UpdateMemberAvailabilityDto) {
    const rules = (payload.rules || []).map((rule) => ({
      dayOfWeek: Number(rule.dayOfWeek),
      startMinutes: Number(rule.startMinutes),
      endMinutes: Number(rule.endMinutes),
      isActive: rule.isActive ?? true,
      notes: rule.notes?.trim() || null,
    }));
    const exceptions = (payload.exceptions || []).map((item) => ({
      startDate: new Date(item.startDate),
      endDate: new Date(item.endDate),
      notes: item.notes?.trim() || null,
    }));

    for (const rule of rules) {
      if (rule.endMinutes <= rule.startMinutes) {
        throw new BadRequestException('A disponibilidade semanal precisa ter horário final maior que o inicial');
      }
    }

    for (const item of exceptions) {
      if (Number.isNaN(item.startDate.getTime()) || Number.isNaN(item.endDate.getTime())) {
        throw new BadRequestException('Período de indisponibilidade inválido');
      }

      if (item.endDate.getTime() <= item.startDate.getTime()) {
        throw new BadRequestException('O período de indisponibilidade precisa terminar após o início');
      }
    }

    return { rules, exceptions };
  }

  private async resolveMemberFromUser(userId: string) {
    return this.prisma.member.findFirst({
      where: { userId, deletedAt: null },
      select: {
        id: true,
        fullName: true,
        communityId: true,
      },
    });
  }

  /**
   * Garante o perfil de Member de um User, chamado a partir de Auth/Users sempre que
   * uma conta e criada/atualizada com uma comunidade definida.
   *
   * Regras (ver docs da decisao em PARISH - User vs Member):
   * - Só cria/sincroniza para roles em MEMBER_ELIGIBLE_ROLES; SYSTEM_ADMIN/DIOCESAN_ADMIN/
   *   PARISH_ADMIN nunca ganham Member por aqui.
   * - fullName/email/phone só são copiados do User na CRIACAO do Member. Em chamadas
   *   seguintes (Member ja existe) so sincroniza communityId/status - a identidade
   *   pessoal passa a ser de responsabilidade exclusiva da tela de Membros.
   * - consentGiven só pode ser concedido por aqui (quando vier true explicitamente),
   *   nunca revogado. Revogar consentimento é uma ação deliberada via /members/:id/consent.
   */
  /**
   * Mantém member_communities espelhando a comunidade principal do membro
   * (multi-comunidade Fase 0): rebaixa a principal antiga e ativa/insere a nova.
   */
  private async syncPrimaryCommunityLink(db: any, memberId: string, communityId: string) {
    // O vínculo principal herda o consentimento (LGPD) registrado no cadastro
    const member = await db.member.findUnique({
      where: { id: memberId },
      select: { consentGiven: true, consentDate: true },
    });
    await db.memberCommunity.updateMany({
      where: { memberId, isPrimary: true, communityId: { not: communityId } },
      data: { isPrimary: false },
    });
    await db.memberCommunity.upsert({
      where: { memberId_communityId: { memberId, communityId } },
      create: {
        memberId,
        communityId,
        isPrimary: true,
        consentGiven: member?.consentGiven ?? false,
        consentDate: member?.consentDate ?? null,
      },
      // Vínculo existente promovido: preserva o consentimento próprio do vínculo
      update: { isPrimary: true, isActive: true, leftAt: null },
    });
  }

  // ===== Vínculos multi-comunidade do membro (Fase 2) =====

  private readonly communityLinkInclude = {
    community: {
      select: { id: true, name: true, parish: { select: { id: true, name: true } } },
    },
  } as const;

  /** Dependentes (menores sob responsabilidade) do usuário logado. */
  async listMyDependents(userId: string) {
    const member = await this.prisma.member.findFirst({
      where: { userId, deletedAt: null },
      select: { id: true },
    });
    if (!member) return [];
    return this.prisma.member.findMany({
      where: { responsibleId: member.id, deletedAt: null },
      select: { id: true, fullName: true, birthDate: true },
      orderBy: { fullName: 'asc' },
    });
  }

  /** Resolve o Member do usuário logado (self-service de vínculos). */
  async requireMemberForUser(userId: string) {
    const member = await this.prisma.member.findFirst({
      where: { userId, deletedAt: null },
      select: { id: true, communityId: true },
    });
    if (!member) {
      throw new NotFoundException('Usuário não possui cadastro de membro');
    }
    return member;
  }

  /** Lista os vínculos de comunidade do membro (principal + secundárias). */
  async listCommunityLinks(memberId: string) {
    return this.prisma.memberCommunity.findMany({
      where: { memberId },
      include: this.communityLinkInclude,
      orderBy: [{ isPrimary: 'desc' }, { joinedAt: 'asc' }],
    });
  }

  /**
   * Cria (ou reativa) um vínculo SECUNDÁRIO. Exige consentimento LGPD —
   * o vínculo torna o membro visível/escalável na comunidade.
   */
  async addCommunityLink(
    memberId: string,
    communityId: string,
    consentGiven: boolean,
    currentUser: CurrentUser,
    opts: { requireScope?: boolean } = {},
  ) {
    if (consentGiven !== true) {
      throw new BadRequestException(
        'O consentimento (LGPD) é obrigatório para vincular a comunidade',
      );
    }

    // Gestão: o ator precisa ter o membro no seu escopo de leitura (evita
    // anexar/expor membros de outras paróquias sem autoridade sobre eles)
    if (opts.requireScope) {
      await this.findOne(memberId, currentUser);
    }

    const member = await this.prisma.member.findFirst({
      where: { id: memberId, deletedAt: null },
      select: { id: true, communityId: true, fullName: true },
    });
    if (!member) {
      throw new NotFoundException('Membro não encontrado');
    }
    if (member.communityId === communityId) {
      throw new BadRequestException('Esta já é a comunidade principal do membro');
    }

    const community = await this.prisma.community.findFirst({
      where: { id: communityId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!community) {
      throw new NotFoundException('Comunidade não encontrada');
    }

    if (opts.requireScope) {
      const inScope = await this.hierarchyService.isCommunityInScope(currentUser, communityId);
      if (!inScope) {
        throw new ForbiddenException('Comunidade fora do seu escopo');
      }
    }

    const link = await this.prisma.memberCommunity.upsert({
      where: { memberId_communityId: { memberId, communityId } },
      create: {
        memberId,
        communityId,
        isPrimary: false,
        consentGiven: true,
        consentDate: new Date(),
      },
      update: { isActive: true, leftAt: null, consentGiven: true, consentDate: new Date() },
      include: this.communityLinkInclude,
    });

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'CREATE',
      entity: 'MemberCommunity',
      entityId: link.id,
      metadata: { memberId, communityId, communityName: community.name, consentGiven: true },
    });

    return link;
  }

  /** Desativa um vínculo secundário (leftAt — preserva a trilha LGPD). */
  async removeCommunityLink(
    memberId: string,
    communityId: string,
    currentUser: CurrentUser,
    opts: { requireScope?: boolean } = {},
  ) {
    const link = await this.prisma.memberCommunity.findUnique({
      where: { memberId_communityId: { memberId, communityId } },
    });
    if (!link || !link.isActive) {
      throw new NotFoundException('Vínculo não encontrado');
    }
    if (link.isPrimary) {
      throw new BadRequestException(
        'Não é possível remover o vínculo principal — defina outra comunidade principal antes',
      );
    }

    if (opts.requireScope) {
      await this.findOne(memberId, currentUser); // membro precisa estar no escopo do ator
      const inScope = await this.hierarchyService.isCommunityInScope(currentUser, communityId);
      if (!inScope) {
        throw new ForbiddenException('Comunidade fora do seu escopo');
      }
    }

    // Revogar o vínculo CESSA a exposição: sai também das pastorais e grupos
    // daquela comunidade (o consentimento revogado cobre a comunidade inteira).
    const [updated] = await this.prisma.$transaction([
      this.prisma.memberCommunity.update({
        where: { id: link.id },
        data: { isActive: false, isPrimary: false, leftAt: new Date() },
      }),
      this.prisma.pastoralMember.updateMany({
        where: {
          memberId,
          isActive: true,
          OR: [
            { communityPastoral: { communityId } },
            { pastoralGroup: { communityPastoral: { communityId } } },
          ],
        },
        data: { isActive: false, leftAt: new Date() },
      }),
    ]);

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'DELETE',
      entity: 'MemberCommunity',
      entityId: link.id,
      metadata: { memberId, communityId },
    });

    return updated;
  }

  /**
   * Papéis cujo escopo administrativo (role/diocese/paróquia/comunidade do
   * User) NUNCA muda por vínculo de comunidade: tudo acima de VOLUNTEER — e
   * papel desconhecido (negar por padrão). Para eles a troca de principal mexe
   * só no vínculo de FÉ do cadastro de membro; escopo muda só via /users.
   */
  private isManagementRole(role?: UserRole | null): boolean {
    return role !== UserRole.FAITHFUL && role !== UserRole.VOLUNTEER;
  }

  /**
   * O ator pode cadastrar/mover membros PARA esta comunidade? (negar por padrão)
   * SYSTEM_ADMIN: qualquer; admin diocesano/paroquial e coordenador de
   * comunidade: canManageCommunity (diocese/paróquia/comunidade do cadastro);
   * coordenador de pastoral: só a própria comunidade; demais: nunca.
   */
  async canManageMembersIn(currentUser: CurrentUser, communityId: string): Promise<boolean> {
    if (!currentUser?.id || !currentUser.role || !communityId) {
      return false;
    }
    if (currentUser.role === UserRole.SYSTEM_ADMIN) {
      return true;
    }
    if (currentUser.role === UserRole.PASTORAL_COORDINATOR) {
      return !!currentUser.communityId && currentUser.communityId === communityId;
    }
    if (!isRoleAtLeast(currentUser.role, UserRole.COMMUNITY_COORDINATOR)) {
      return false;
    }
    return this.hierarchyService.canManageCommunity(currentUser.id, communityId);
  }

  /**
   * Cônjuge/responsável informado precisa ser um membro que o ator GERENCIA —
   * senão o vínculo recíproco altera a ficha de alguém de outra paróquia.
   */
  private async assertRelatedMemberManageable(
    currentUser: CurrentUser | undefined,
    relatedMemberId: string,
    label: string,
  ) {
    if (!currentUser || currentUser.role === UserRole.SYSTEM_ADMIN) {
      return;
    }
    const canManage = await this.hierarchyService.canManageMember(currentUser.id, relatedMemberId);
    if (!canManage) {
      throw new ForbiddenException(`O ${label} informado não está no seu escopo de gestão`);
    }
  }

  /**
   * Duplicidade (CPF/e-mail) procurada SÓ no escopo de leitura do ator: fora
   * dele, a resposta não pode revelar que a pessoa existe em outra paróquia.
   * Sem ator (chamada interna): busca global.
   */
  private async findMemberInActorScope(
    where: Prisma.MemberWhereInput,
    currentUser?: CurrentUser,
    excludeId?: string,
  ) {
    const scope = currentUser
      ? this.hierarchyService.applyMemberFilter(await this.withSelfMember(currentUser))
      : {};
    return this.prisma.member.findFirst({
      where: { AND: [scope, where, ...(excludeId ? [{ id: { not: excludeId } }] : [])] },
      select: { id: true, deletedAt: true },
    });
  }

  /**
   * CPF repetido no escopo do ator. O índice do CPF é único (inclusive com o
   * cadastro excluído), então o excluído também barra — com o caminho para
   * restaurá-lo, em vez de "já cadastrado" sem mostrar onde.
   */
  private async assertCpfAvailable(cpf: string, currentUser?: CurrentUser, excludeId?: string) {
    const duplicate = await this.findMemberInActorScope({ cpf }, currentUser, excludeId);
    if (!duplicate) return;
    if (duplicate.deletedAt) {
      throw new ConflictException(
        'Este CPF pertence a um cadastro excluído. Restaure o cadastro em Membros › Excluídos em vez de cadastrar de novo.',
      );
    }
    throw new ConflictException(excludeId ? 'CPF já cadastrado para outro membro' : 'CPF já cadastrado');
  }

  /**
   * Troca EXPLÍCITA e não-destrutiva da comunidade principal: a antiga vira
   * secundária (permanece ativa — é o que o app e o painel anunciam) e
   * Member.communityId passa a ser a nova. Exige vínculo ativo prévio.
   *
   * SEGURANÇA: o escopo administrativo do usuário vinculado (role/diocese/
   * paróquia/comunidade e UserCommunity) só é espelhado para FIEL/VOLUNTÁRIO.
   * Gestor (acima de VOLUNTEER) muda só o vínculo de fé do cadastro de membro —
   * antes um coordenador se mudava para qualquer comunidade do país
   * (POST /members/me/communities + este PATCH no próprio cadastro).
   * Alvo terceiro: autoridade sobre o membro (origem), canManageCommunity no
   * DESTINO e papel do usuário vinculado estritamente abaixo do ator.
   */
  async setPrimaryCommunity(memberId: string, communityId: string, currentUser: CurrentUser) {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, deletedAt: null },
      select: { id: true, communityId: true, userId: true },
    });
    if (!member) {
      throw new NotFoundException('Membro não encontrado');
    }

    const isSelf = !!member.userId && member.userId === currentUser.id;
    if (!isSelf) {
      // Autoridade de GESTÃO sobre o membro (comunidade principal atual no escopo)
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, memberId);
      if (!canManage) {
        throw new ForbiddenException(
          'Você não tem permissão para alterar a comunidade principal deste membro',
        );
      }
    }

    if (member.communityId === communityId) {
      throw new BadRequestException('Esta já é a comunidade principal do membro');
    }

    const linkedUser = await this.linkedUserForPrimaryMove(member.userId, currentUser, isSelf);

    if (!isSelf && currentUser.role !== UserRole.SYSTEM_ADMIN) {
      const canManageDestination = await this.hierarchyService.canManageCommunity(
        currentUser.id,
        communityId,
      );
      if (!canManageDestination) {
        throw new ForbiddenException('A nova comunidade principal está fora do seu escopo');
      }
    }

    const link = await this.prisma.memberCommunity.findUnique({
      where: { memberId_communityId: { memberId, communityId } },
    });
    if (!link || !link.isActive) {
      throw new BadRequestException(
        'Vincule o membro a esta comunidade antes de torná-la principal',
      );
    }

    const community = await this.prisma.community.findFirst({
      where: { id: communityId, deletedAt: null },
      select: { id: true, name: true, parishId: true, parish: { select: { dioceseId: true } } },
    });
    if (!community) {
      throw new NotFoundException('Comunidade não encontrada');
    }

    if (isSelf) {
      await this.assertTitheAllowsParishChange(memberId, communityId);
    }

    const mirrorUserScope = await this.prisma.$transaction(async (tx) => {
      await tx.member.update({ where: { id: memberId }, data: { communityId } });
      // Rebaixa a principal antiga (continua ativa como secundária) e promove a nova
      await this.syncPrimaryCommunityLink(tx, memberId, communityId);
      return this.mirrorLinkedUserScope(tx, linkedUser, community);
    });

    await this.auditService.log({
      actor: { id: currentUser.id, email: currentUser.email, role: currentUser.role },
      action: 'UPDATE',
      entity: 'MemberCommunity',
      entityId: link.id,
      metadata: {
        memberId,
        newPrimaryCommunityId: communityId,
        previousPrimaryCommunityId: member.communityId,
        userScopeMirrored: mirrorUserScope,
      },
    });

    return this.listCommunityLinks(memberId);
  }

  /**
   * Travas da troca de comunidade principal, comuns ao "Tornar principal" e à
   * edição da ficha (PATCH /members/:id com communityId novo): coordenador de
   * pastoral fica na comunidade das pastorais que coordena; terceiro só move
   * quem tem papel estritamente abaixo do seu (SYSTEM_ADMIN livre). Devolve o
   * usuário ligado ao cadastro, para o espelho do escopo.
   */
  private async linkedUserForPrimaryMove(
    userId: string | null | undefined,
    currentUser: CurrentUser,
    isSelf: boolean,
  ) {
    const linkedUser = userId
      ? await this.prisma.user.findUnique({
          where: { id: userId },
          select: { id: true, role: true },
        })
      : null;

    if (linkedUser?.role === UserRole.PASTORAL_COORDINATOR) {
      throw new BadRequestException(
        'Coordenador de pastoral não pode ter a comunidade principal trocada — as pastorais coordenadas ficam na comunidade atual',
      );
    }

    if (linkedUser && !isSelf && currentUser.role !== UserRole.SYSTEM_ADMIN) {
      const actorLevel = ROLE_HIERARCHY[currentUser.role];
      const targetLevel = ROLE_HIERARCHY[linkedUser.role];
      if (actorLevel === undefined || targetLevel === undefined || targetLevel <= actorLevel) {
        throw new ForbiddenException(
          'Você só pode trocar a comunidade principal de quem tem papel abaixo do seu',
        );
      }
    }
    return linkedUser;
  }

  /**
   * Espelha a nova comunidade principal no usuário ligado — só para
   * fiel/voluntário (vínculo aberto, decisão de produto): eventos, escalas,
   * mural e plano do app usam user.communityId. Preserva os demais vínculos.
   * Devolve se espelhou.
   */
  private async mirrorLinkedUserScope(
    tx: Pick<PrismaService, 'user' | 'userCommunity'>,
    linkedUser: { id: string; role: UserRole } | null,
    community: { id: string; parishId: string; parish: { dioceseId: string } },
  ): Promise<boolean> {
    if (!linkedUser || this.isManagementRole(linkedUser.role)) {
      return false;
    }
    const communityId = community.id;
    await tx.user.update({
      where: { id: linkedUser.id },
      data: {
        communityId,
        parishId: community.parishId,
        dioceseId: community.parish.dioceseId,
      },
    });
    await tx.userCommunity.updateMany({
      where: { userId: linkedUser.id, isPrimary: true, communityId: { not: communityId } },
      data: { isPrimary: false },
    });
    await tx.userCommunity.upsert({
      where: { userId_communityId: { userId: linkedUser.id, communityId } },
      create: { userId: linkedUser.id, communityId, role: linkedUser.role, isPrimary: true },
      update: { isActive: true, isPrimary: true, leftAt: null },
    });
    return true;
  }

  async ensureProfileForUser(
    tx: Prisma.TransactionClient,
    params: EnsureProfileForUserParams,
    existingMemberId?: string,
  ) {
    if (!MEMBER_ELIGIBLE_ROLES.includes(params.role) || !params.communityId) {
      return null;
    }

    const grantConsent = params.consentGiven === true;
    // Aceite já registrado não é regravado: trocar de comunidade não renova a
    // data do consentimento (AACE-12)
    const consentData = (alreadyGiven?: boolean | null) =>
      grantConsent && !alreadyGiven ? { consentGiven: true, consentDate: new Date() } : {};

    if (existingMemberId) {
      const current = grantConsent
        ? await tx.member.findUnique({ where: { id: existingMemberId }, select: { consentGiven: true } })
        : null;
      const member = await tx.member.update({
        where: { id: existingMemberId },
        data: {
          communityId: params.communityId,
          status: 'ACTIVE',
          ...consentData(current?.consentGiven),
        },
      });
      await this.syncPrimaryCommunityLink(tx, member.id, params.communityId);
      return member;
    }

    const existingMember = await tx.member.findUnique({
      where: { userId: params.userId },
    });

    if (existingMember?.deletedAt) {
      // Cadastro excluído pela secretaria: a conta perde o vínculo com ele (fica
      // excluído, restaurável pela gestão) e ganha um cadastro novo abaixo —
      // antes ficava presa a um cadastro que nenhuma tela mostra
      await tx.member.update({ where: { id: existingMember.id }, data: { userId: null } });
    } else if (existingMember) {
      const member = await tx.member.update({
        where: { id: existingMember.id },
        data: {
          communityId: params.communityId,
          status: 'ACTIVE',
          ...consentData(existingMember.consentGiven),
        },
      });
      await this.syncPrimaryCommunityLink(tx, member.id, params.communityId);
      return member;
    }

    const created = await tx.member.create({
      data: {
        fullName: params.name,
        email: params.email,
        phone: this.normalizePhone(params.phone),
        userId: params.userId,
        communityId: params.communityId,
        status: 'ACTIVE',
        consentGiven: grantConsent,
        consentDate: grantConsent ? new Date() : null,
      },
    });
    await this.syncPrimaryCommunityLink(tx, created.id, params.communityId);
    return created;
  }

  /**
   * Sincroniza o vínculo de cônjuge nos DOIS sentidos (A↔B), desfazendo
   * vínculos anteriores de ambos os lados. `spouseId` é @unique, então as
   * limpezas acontecem antes das novas gravações, numa transação.
   */
  private async syncSpouseLink(memberId: string, desiredSpouseId: string | null) {
    if (desiredSpouseId === memberId) {
      throw new BadRequestException('O cônjuge não pode ser o próprio membro');
    }

    await this.prisma.$transaction(async (tx) => {
      const me = await tx.member.findUnique({
        where: { id: memberId },
        select: { id: true, spouseId: true },
      });
      if (!me) return;

      // Limpa o vínculo atual dos dois lados
      if (me.spouseId && me.spouseId !== desiredSpouseId) {
        await tx.member.updateMany({ where: { id: me.spouseId }, data: { spouseId: null } });
      }
      await tx.member.updateMany({ where: { id: memberId }, data: { spouseId: null } });

      if (!desiredSpouseId) return;

      const target = await tx.member.findUnique({
        where: { id: desiredSpouseId },
        select: { id: true, spouseId: true, deletedAt: true },
      });
      if (!target || target.deletedAt) {
        throw new BadRequestException('Cônjuge informado não encontrado');
      }

      // Desfaz o casamento anterior do alvo (se houver, com outra pessoa)
      if (target.spouseId && target.spouseId !== memberId) {
        await tx.member.updateMany({ where: { id: target.spouseId }, data: { spouseId: null } });
      }
      await tx.member.updateMany({ where: { id: target.id }, data: { spouseId: null } });

      // Grava o vínculo recíproco
      await tx.member.update({ where: { id: memberId }, data: { spouseId: target.id } });
      await tx.member.update({ where: { id: target.id }, data: { spouseId: memberId } });
    });
  }

  /** Responsável (pai/mãe) precisa existir como membro vivo e não ser a própria pessoa. */
  private async assertValidResponsible(responsibleId: string, selfId?: string) {
    if (selfId && responsibleId === selfId) {
      throw new BadRequestException('O membro não pode ser responsável por si mesmo');
    }
    const responsible = await this.prisma.member.findFirst({
      where: { id: responsibleId, deletedAt: null },
      select: { id: true },
    });
    if (!responsible) {
      throw new NotFoundException('Responsável não encontrado — cadastre o pai/mãe como membro primeiro');
    }
  }

  async create(createMemberDto: CreateMemberDto, currentUser?: CurrentUser) {
    const { cpf, email, communityId, spouseId, responsibleId, ...rest } = createMemberDto;
    // Vincular a ficha a uma CONTA é fluxo próprio (cadastro/adoção por
    // telefone) — nunca pelo corpo do POST (religaria a conta de outra pessoa)
    delete (rest as any).userId;
    // ANONYMIZED só pela ação própria (apaga os dados pessoais); o rótulo sozinho
    // deixaria CPF/endereço intactos e travaria a anonimização real
    if (rest.status === MemberStatus.ANONYMIZED) {
      throw new BadRequestException(ANONYMIZE_BY_ACTION_MESSAGE);
    }
    const normalizedCpf = this.normalizeCpf(cpf);
    // Dígitos verificadores (a importação já confere): CPF errado gravado
    // depois impede achar a pessoa e barra o dono verdadeiro
    if (normalizedCpf && !isValidCpf(normalizedCpf)) {
      throw new BadRequestException(INVALID_CPF_MESSAGE);
    }
    const normalizedEmail = this.normalizeEmail(email);

    // Verificar se a comunidade existe
    const community = await this.prisma.community.findUnique({
      where: { id: communityId },
    });

    if (!community) {
      throw new NotFoundException(`Comunidade com ID ${communityId} não encontrada`);
    }

    // Destino dentro do escopo de GESTÃO do ator (negar por padrão). Antes o
    // applyCommunityFilter não restringia o admin diocesano: POST /members
    // aceitava communityId de qualquer paróquia do país.
    if (currentUser && !(await this.canManageMembersIn(currentUser, communityId))) {
      throw new ForbiddenException('Você não tem permissão para criar membros nesta comunidade');
    }

    if (responsibleId) {
      await this.assertValidResponsible(responsibleId);
      await this.assertRelatedMemberManageable(currentUser, responsibleId, 'responsável');
    }
    if (spouseId) {
      await this.assertRelatedMemberManageable(currentUser, spouseId, 'cônjuge');
    }

    // Duplicidade de CPF/e-mail só no escopo do ator (fora dele, não revelar)
    if (normalizedCpf) {
      await this.assertCpfAvailable(normalizedCpf, currentUser);
    }

    // E-mail não tem índice único: cadastro excluído não o prende
    if (
      normalizedEmail &&
      (await this.findMemberInActorScope({ email: normalizedEmail, deletedAt: null }, currentUser))
    ) {
      throw new ConflictException('E-mail já cadastrado em outro membro');
    }

    try {
      const member = await this.prisma.member.create({
        data: {
          ...rest,
          ...(rest.phone !== undefined ? { phone: this.normalizePhone(rest.phone) } : {}),
          responsibleId: responsibleId || null,
          cpf: normalizedCpf,
          email: normalizedEmail,
          communityId,
          communityLinks: {
            create: {
              communityId,
              isPrimary: true,
              consentGiven: createMemberDto.consentGiven === true,
              consentDate: createMemberDto.consentGiven ? new Date() : null,
            },
          },
          consentDate: createMemberDto.consentGiven ? new Date() : null,
        },
        include: {
          community: {
            select: {
              id: true,
              name: true,
            },
          },
          user: {
            select: {
              id: true,
              email: true,
              name: true,
            },
          },
        },
      });

      // Vínculo de cônjuge (recíproco)
      if (spouseId) {
        await this.syncSpouseLink(member.id, spouseId);
      }

      await this.auditService.log({
        actor: this.auditActor(currentUser),
        action: 'CREATE',
        entity: 'Member',
        entityId: member.id,
        after: { fullName: member.fullName, communityId: member.communityId },
      });

      return member;
    } catch (error) {
      this.handleUniqueConstraint(error);
    }
  }

  async findAll(
    currentUser?: CurrentUser,
    communityId?: string,
    status?: MemberStatus,
    opts: { basic?: boolean } = {},
  ) {
    return (await this.findAllCapped(currentUser, communityId, status, opts)).rows;
  }

  /**
   * GET /members SEM página. Teto de MEMBER_LIST_LIMIT (por nome): numa
   * diocese ou na plataforma a lista inteira com pastorais e vínculos travava
   * o painel; `truncated` avisa que ficou gente de fora (use `?page=`).
   * `basic` (`?fields=basic`): só o necessário para um seletor (nome,
   * comunidade, nascimento e responsável), sem CPF/RG/endereço/contatos.
   */
  async findAllCapped(
    currentUser?: CurrentUser,
    communityId?: string,
    status?: MemberStatus,
    opts: { basic?: boolean } = {},
  ): Promise<{ rows: any[]; truncated: boolean }> {
    const rows = await this.findAllRows(currentUser, communityId, status, opts);
    const truncated = rows.length > MEMBER_LIST_LIMIT;
    return { rows: truncated ? rows.slice(0, MEMBER_LIST_LIMIT) : rows, truncated };
  }

  private async findAllRows(
    currentUser: CurrentUser | undefined,
    communityId: string | undefined,
    status: MemberStatus | undefined,
    opts: { basic?: boolean },
  ): Promise<any[]> {
    // Aplicar filtros de hierarquia usando o serviço centralizado. Fiel e
    // voluntário recebem só o próprio cadastro e os dependentes (os seletores
    // da catequese/trocas do painel usam esta lista); escopo não resolvido = nada.
    const hierarchyFilter = currentUser
      ? this.hierarchyService.applyMemberFilter(await this.withSelfMember(currentUser))
      : {};

    const where: any = { ...hierarchyFilter, deletedAt: null };

    if (communityId) {
      // O parâmetro não amplia o escopo: entra como filtro ADICIONAL (AND),
      // considerando também membros com vínculo secundário na comunidade.
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            { communityId },
            { communityLinks: { some: { communityId, isActive: true } } },
          ],
        },
      ];
    }

    if (status) {
      where.status = status;
    }

    // Quem não gerencia cadastro: select explícito, sem CPF/RG/contatos/endereço
    // Uma linha além do teto: é como se sabe que a lista foi cortada
    const take = MEMBER_LIST_LIMIT + 1;
    if (currentUser && !this.isMemberManager(currentUser)) {
      return this.prisma.member.findMany({
        where,
        select: this.basicMemberSelect,
        orderBy: { fullName: 'asc' },
        take,
      });
    }

    if (opts.basic) {
      return this.prisma.member.findMany({
        where,
        select: this.pickerMemberSelect,
        orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
        take,
      });
    }

    const rows = await this.prisma.member.findMany({
      where,
      include: this.managerListInclude,
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
      take,
    });
    return withMemberConsentFlags(this.prisma, rows.map((row) => this.hideAnonymizedAccount(row)));
  }

  /**
   * Lista de gestão PAGINADA (C5 / ux-web-04): `GET /members?page=` →
   * `{ items, total, page, pageSize }`. Mesmo escopo do findAll (o filtro do
   * HierarchyService é sempre a palavra final); `search` sem acento por nome,
   * telefone (só dígitos) e CPF; `communityId`/`status` como filtros
   * ADICIONAIS. Cada item ganha `access`: ACTIVE (tem conta), INVITED (convite
   * pendente — não aceito, não revogado, não vencido) ou NONE — em lote.
   *
   * Com `search` (S20): busca, contagem e paginação no MESMO recorte SQL
   * (escopo + filtros + termo), com ORDER BY estável (nome, id) e COUNT
   * separado — sem teto de ids nem total limitado. Os ids da página passam de
   * novo pelo filtro do Prisma (palavra final do escopo).
   *
   * `basic` (`?fields=basic`, seletores com busca): a gestão recebe só o
   * necessário para escolher a pessoa (o mesmo da lista sem página), sem
   * CPF/RG/endereço/contatos/pastorais.
   */
  async findPage(
    currentUser: CurrentUser,
    paging: ListPaging,
    filters: { communityId?: string; status?: MemberStatus } = {},
    opts: { basic?: boolean } = {},
  ): Promise<ListPage<any>> {
    const empty: ListPage<any> = { items: [], total: 0, page: paging.page, pageSize: paging.pageSize };
    if (filters.status && !Object.values(MemberStatus).includes(filters.status)) {
      throw new BadRequestException('Situação (status) inválida');
    }
    const actor = await this.withSelfMember(currentUser);
    const scope = this.hierarchyService.applyMemberFilter(actor);
    if (isNoAccessWhere(scope)) return empty;

    const and: Prisma.MemberWhereInput[] = [scope, { deletedAt: null }];
    if (filters.communityId) {
      const communityId = filters.communityId;
      and.push({ OR: [{ communityId }, { communityLinks: { some: { communityId, isActive: true } } }] });
    }
    if (filters.status) and.push({ status: filters.status });
    let searchTotal: number | null = null;
    if (paging.search) {
      const found = await this.searchMemberPage(actor, paging, filters);
      if (!found.ids.length) return { ...empty, total: found.total };
      searchTotal = found.total;
      and.push({ id: { in: found.ids } });
    }
    const where: Prisma.MemberWhereInput = { AND: and };
    const orderBy: Prisma.MemberOrderByWithRelationInput[] = [{ fullName: 'asc' }, { id: 'asc' }];
    const manager = this.isMemberManager(currentUser);
    const fullRecord = manager && !opts.basic;
    // Na busca os ids JÁ são a página (o SQL fez skip/take na mesma ordem)
    const window = { skip: searchTotal === null ? paging.skip : 0, take: paging.pageSize };

    const [total, rows] = await Promise.all([
      searchTotal === null ? this.prisma.member.count({ where }) : Promise.resolve(searchTotal),
      fullRecord
        ? this.prisma.member.findMany({
            where,
            include: this.managerListInclude,
            orderBy,
            ...window,
          })
        : this.prisma.member.findMany({
            where,
            select: { ...(manager ? this.pickerMemberSelect : this.basicMemberSelect), userId: true },
            orderBy,
            ...window,
          }),
    ]);

    const anonymizedHidden = (rows as any[]).map((row) => this.hideAnonymizedAccount(row));
    // Selos de consentimento (LGPD-09) só na ficha completa da gestão
    const visible = fullRecord ? await withMemberConsentFlags(this.prisma, anonymizedHidden) : anonymizedHidden;
    const access = await this.accessByMember(visible);
    const items = visible.map((row) => {
      const item = fullRecord ? { ...row } : (({ userId: _userId, ...rest }) => rest)(row);
      return { ...item, access: access.get(row.id) ?? { state: 'NONE' } };
    });
    return { items, total, page: paging.page, pageSize: paging.pageSize };
  }

  /**
   * Página da busca textual (S20): total pelo COUNT do mesmo recorte e os ids
   * da página em ORDER BY "fullName", id (a mesma ordem do findMany) com
   * LIMIT/OFFSET — estável entre páginas e sem corte silencioso.
   */
  private async searchMemberPage(
    user: CurrentUser,
    paging: ListPaging,
    filters: { communityId?: string; status?: MemberStatus },
  ): Promise<{ ids: string[]; total: number }> {
    const conditions = await this.searchConditions(user, paging.search, filters);
    if (!conditions) return { ids: [], total: 0 };
    const where = Prisma.join(conditions, ' AND ');

    const [counted, rows] = await Promise.all([
      this.prisma.$queryRaw<{ total: number }[]>(Prisma.sql`
        SELECT COUNT(*)::int AS total FROM members m WHERE ${where}
      `),
      this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
        SELECT m.id FROM members m
        WHERE ${where}
        ORDER BY m."fullName" ASC, m.id ASC
        LIMIT ${paging.pageSize} OFFSET ${paging.skip}
      `),
    ]);
    return { ids: rows.map((row) => row.id), total: Number(counted[0]?.total ?? 0) };
  }

  /**
   * Condições SQL da busca (nome sem acento; telefone/CPF por dígitos) DENTRO
   * do escopo do papel — o mesmo recorte do applyMemberFilter, que ainda é
   * reaplicado pelo Prisma no chamador. `communityId`/`status` como filtros
   * ADICIONAIS. `null` = papel sem acesso.
   */
  private async searchConditions(
    user: CurrentUser,
    folded: string,
    filters: { communityId?: string; status?: MemberStatus } = {},
  ): Promise<Prisma.Sql[] | null> {
    const conditions = await this.memberScopeConditions(user);
    if (!conditions) return null;
    if (filters.communityId) {
      const communityId = filters.communityId;
      conditions.push(Prisma.sql`(m."communityId" = ${communityId} OR EXISTS (
        SELECT 1 FROM member_communities mc
        WHERE mc."memberId" = m.id AND mc."isActive" = true AND mc."communityId" = ${communityId}))`);
    }
    if (filters.status) conditions.push(Prisma.sql`m.status::text = ${filters.status}`);

    const match: Prisma.Sql[] = [Prisma.sql`${foldedColumn(Prisma.sql`m."fullName"`)} LIKE ${likePattern(folded)}`];
    const digits = folded.replace(/\D/g, '');
    if (digits.length >= 3) {
      const digitsLike = likePattern(digits);
      match.push(Prisma.sql`regexp_replace(COALESCE(m.phone, ''), '[^0-9]', '', 'g') LIKE ${digitsLike}`);
      match.push(Prisma.sql`COALESCE(m.cpf, '') LIKE ${digitsLike}`);
    }
    conditions.push(Prisma.sql`(${Prisma.join(match, ' OR ')})`);
    return conditions;
  }

  /**
   * Escopo de leitura do papel em SQL (cadastros vivos, alias `m`) — o mesmo
   * recorte do applyMemberFilter, que o chamador ainda reaplica pelo Prisma.
   * `null` = papel sem acesso.
   */
  private async memberScopeConditions(user: CurrentUser): Promise<Prisma.Sql[] | null> {
    const conditions: Prisma.Sql[] = [Prisma.sql`m."deletedAt" IS NULL`];
    switch (user.role) {
      case UserRole.SYSTEM_ADMIN:
        break;
      case UserRole.DIOCESAN_ADMIN:
        if (!user.dioceseId) return null;
        conditions.push(Prisma.sql`m."communityId" IN (
          SELECT c.id FROM communities c JOIN parishes p ON p.id = c."parishId" WHERE p."dioceseId" = ${user.dioceseId})`);
        break;
      case UserRole.PARISH_ADMIN:
        if (!user.parishId) return null;
        conditions.push(Prisma.sql`m."communityId" IN (SELECT c.id FROM communities c WHERE c."parishId" = ${user.parishId})`);
        break;
      case UserRole.COMMUNITY_COORDINATOR:
      case UserRole.PASTORAL_COORDINATOR: {
        const ids = await this.hierarchyService.getCommunityScopeIds(user);
        if (!ids.length) return null;
        conditions.push(Prisma.sql`(m."communityId" = ANY(${ids}::text[]) OR EXISTS (
          SELECT 1 FROM member_communities mc
          WHERE mc."memberId" = m.id AND mc."isActive" = true AND mc."communityId" = ANY(${ids}::text[])))`);
        break;
      }
      case UserRole.VOLUNTEER:
      case UserRole.FAITHFUL: {
        const self = user.member?.id;
        if (!self) return null;
        conditions.push(Prisma.sql`(m.id = ${self} OR m."responsibleId" = ${self})`);
        break;
      }
      default:
        return null;
    }
    return conditions;
  }

  /** Acesso ao app de cada membro (sem N+1: uma consulta de convites para a página). */
  private async accessByMember(
    rows: Array<{ id: string; userId?: string | null }>,
    now: Date = new Date(),
  ): Promise<Map<string, { state: 'NONE' | 'INVITED' | 'ACTIVE'; invitedAt?: Date }>> {
    const access = new Map<string, { state: 'NONE' | 'INVITED' | 'ACTIVE'; invitedAt?: Date }>();
    const withoutAccount: string[] = [];
    for (const row of rows) {
      if (row.userId) access.set(row.id, { state: 'ACTIVE' });
      else withoutAccount.push(row.id);
    }
    if (withoutAccount.length) {
      const invites = await this.prisma.userInvite.findMany({
        where: { memberId: { in: withoutAccount }, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } },
        select: { memberId: true, createdAt: true, lastSentAt: true },
      });
      for (const invite of invites) {
        if (!invite.memberId) continue;
        const invitedAt = invite.lastSentAt ?? invite.createdAt;
        const current = access.get(invite.memberId);
        if (!current?.invitedAt || current.invitedAt < invitedAt) {
          access.set(invite.memberId, { state: 'INVITED', invitedAt });
        }
      }
    }
    for (const id of withoutAccount) {
      if (!access.has(id)) access.set(id, { state: 'NONE' });
    }
    return access;
  }

  /**
   * Revisão #24: cadastro ANONIMIZADO nunca devolve a conta ligada a ele
   * (`user` com e-mail/nome, nem o `userId` — pelo GET /users/:id a gestão
   * chegaria ao e-mail): sem isso, a anonimização feita pela gestão seguia
   * reidentificável. O vínculo fica no banco (desligar ou anonimizar a conta
   * junto é decisão de produto); só a resposta o esconde.
   */
  private hideAnonymizedAccount<T>(member: T): T {
    const row = member as any;
    if (!row || typeof row !== 'object' || row.status !== MemberStatus.ANONYMIZED) return member;
    return { ...row, userId: null, ...('user' in row ? { user: null } : {}) } as T;
  }

  async findOne(id: string, currentUser?: CurrentUser) {
    return this.hideAnonymizedAccount(await this.loadMember(id, currentUser));
  }

  /** Ficha de GET /members/:id: a de findOne com os selos de consentimento (LGPD-09). */
  async findProfile(id: string, currentUser: CurrentUser) {
    const [member] = await withMemberConsentFlags(this.prisma, [await this.findOne(id, currentUser)]);
    return member;
  }

  /** Ficha completa SEM esconder a conta: só para uso interno (exportação do titular). */
  private async loadMember(id: string, currentUser?: CurrentUser) {
    const member = await this.prisma.member.findFirst({
      where: { id, deletedAt: null },
      // Relações com select enxuto (B52): a ficha não carrega a comunidade
      // inteira (smsEnabled, geoVerifiedBy...) nem o evento completo
      include: {
        community: { select: { id: true, name: true, parishId: true } },
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            role: true,
          },
        },
        spouse: {
          select: {
            id: true,
            fullName: true,
          },
        },
        pastoralMemberships: {
          include: {
            communityPastoral: {
              select: {
                id: true,
                communityId: true,
                globalPastoral: { select: { id: true, name: true } },
                community: { select: { id: true, name: true } },
              },
            },
            pastoralGroup: { select: { id: true, name: true } },
          },
        },
        sacraments: {
          orderBy: {
            date: 'asc',
          },
        },
        // Pedidos de oração NÃO entram na ficha: incluíam os anônimos e
        // expunham a intenção a qualquer gestor do escopo. O titular os recebe
        // (só os não anônimos) na exportação LGPD.
        scheduleAssignments: {
          include: {
            schedule: {
              include: {
                event: { select: { id: true, title: true, startDate: true, endDate: true, location: true } },
              },
            },
          },
          orderBy: {
            createdAt: 'desc',
          },
          take: 10,
        },
        availabilityRules: {
          orderBy: [
            { dayOfWeek: 'asc' },
            { startMinutes: 'asc' },
          ],
        },
        availabilityExceptions: {
          orderBy: {
            startDate: 'asc',
          },
        },
      },
    });

    if (!member) {
      throw new NotFoundException(`Membro com ID ${id} não encontrado`);
    }

    // Verificação de escopo: somente o próprio titular, SYSTEM_ADMIN ou
    // gestor com acesso hierárquico podem ler o cadastro completo (LGPD).
    if (currentUser) {
      const { isSelf } = await this.assertMemberAccess(currentUser, member);

      if (!isSelf) {
        await this.auditService.log({
          actor: this.auditActor(currentUser),
          action: 'READ_SENSITIVE',
          entity: 'Member',
          entityId: id,
        });
      }
    }

    return member;
  }

  async update(id: string, updateMemberDto: UpdateMemberDto, currentUser?: CurrentUser) {
    const member = await this.findOne(id); // Verifica se existe

    // Validar permissão para editar este membro
    if (currentUser) {
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, id);
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para editar este membro');
      }
    }

    const { cpf, email, spouseId, responsibleId, communityId, ...rest } = updateMemberDto;
    // Religar a ficha a outra CONTA não é edição de cadastro (fluxo próprio)
    delete (rest as any).userId;

    // Situação ANONYMIZED: só entra pela ação Anonimizar e não sai mais (voltar
    // a ACTIVE reexporia a conta ligada). Reenviar a mesma situação é ignorado.
    if (rest.status !== undefined && rest.status !== member.status) {
      if (rest.status === MemberStatus.ANONYMIZED) {
        throw new BadRequestException(ANONYMIZE_BY_ACTION_MESSAGE);
      }
      if (member.status === MemberStatus.ANONYMIZED) {
        throw new BadRequestException('Cadastro anonimizado não pode mudar de situação');
      }
    }

    // Mudança de comunidade principal: o DESTINO também precisa estar no
    // escopo de gestão do ator (antes a ficha ia para qualquer paróquia) e
    // valem as travas do "Tornar principal" (papel do usuário ligado, dízimo
    // na troca de paróquia do próprio cadastro) e o espelho na conta do app
    const movingCommunity = !!communityId && communityId !== member.communityId;
    let destination: { id: string; parishId: string; parish: { dioceseId: string } } | null = null;
    let linkedUser: { id: string; role: UserRole } | null = null;
    if (movingCommunity) {
      destination = await this.prisma.community.findFirst({
        where: { id: communityId, deletedAt: null },
        select: { id: true, parishId: true, parish: { select: { dioceseId: true } } },
      });
      if (!destination) {
        throw new NotFoundException(`Comunidade com ID ${communityId} não encontrada`);
      }
      if (currentUser && !(await this.canManageMembersIn(currentUser, communityId))) {
        throw new ForbiddenException('Você não tem permissão para mover membros para esta comunidade');
      }
      if (currentUser) {
        const isSelf = !!member.userId && member.userId === currentUser.id;
        linkedUser = await this.linkedUserForPrimaryMove(member.userId, currentUser, isSelf);
        if (isSelf) {
          await this.assertTitheAllowsParishChange(id, communityId);
        }
      }
    }

    // Responsável/cônjuge: só quando MUDA (o painel reenvia os atuais) e só
    // membros que o ator gerencia
    const responsibleChanged =
      responsibleId !== undefined && (responsibleId || null) !== (member.responsibleId ?? null);
    if (responsibleChanged && responsibleId) {
      await this.assertValidResponsible(responsibleId, id);
      await this.assertRelatedMemberManageable(currentUser, responsibleId, 'responsável');
    }
    const spouseChanged = spouseId !== undefined && (spouseId || null) !== (member.spouseId ?? null);
    if (spouseChanged && spouseId) {
      if (spouseId === id) {
        throw new BadRequestException('O cônjuge não pode ser o próprio membro');
      }
      await this.assertRelatedMemberManageable(currentUser, spouseId, 'cônjuge');
    }

    const normalizedCpf = this.normalizeCpf(cpf);
    // Só o CPF NOVO é conferido: o painel reenvia o atual, e cadastro antigo
    // com CPF fora da regra continua editável
    if (normalizedCpf && normalizedCpf !== member.cpf && !isValidCpf(normalizedCpf)) {
      throw new BadRequestException(INVALID_CPF_MESSAGE);
    }
    const normalizedEmail = this.normalizeEmail(email);

    // Duplicidade só no escopo do ator (fora dele, não revelar)
    if (normalizedCpf) {
      await this.assertCpfAvailable(normalizedCpf, currentUser, id);
    }

    if (
      normalizedEmail &&
      (await this.findMemberInActorScope({ email: normalizedEmail, deletedAt: null }, currentUser, id))
    ) {
      throw new ConflictException('E-mail já cadastrado em outro membro');
    }

    // Vínculo de cônjuge (recíproco): só mexe quando o valor muda
    if (spouseChanged) {
      await this.syncSpouseLink(id, spouseId || null);
    }

    const saveMember = (db: Pick<PrismaService, 'member'>) =>
      db.member.update({
        where: { id },
        data: {
          ...rest,
          // O DTO já normaliza; aqui também cobre chamadas internas
          ...(rest.phone !== undefined ? { phone: this.normalizePhone(rest.phone) } : {}),
          ...(movingCommunity ? { communityId } : {}),
          // undefined preserva; '' / null remove o vínculo
          ...(responsibleId !== undefined ? { responsibleId: responsibleId || null } : {}),
          cpf: normalizedCpf,
          email: normalizedEmail,
        },
        include: {
          community: { select: { id: true, name: true, parishId: true } },
          responsible: { select: { id: true, fullName: true } },
          user: {
            select: {
              id: true,
              email: true,
              name: true,
            },
          },
        },
      });

    try {
      let userScopeMirrored = false;
      let updatedMember: Awaited<ReturnType<typeof saveMember>>;
      if (movingCommunity && communityId && destination) {
        const target = destination;
        updatedMember = await this.prisma.$transaction(async (tx) => {
          await this.syncPrimaryCommunityLink(tx, id, communityId);
          const saved = await saveMember(tx);
          userScopeMirrored = await this.mirrorLinkedUserScope(tx, linkedUser, target);
          return saved;
        });
      } else {
        updatedMember = await saveMember(this.prisma);
      }

      await this.auditService.log({
        actor: this.auditActor(currentUser),
        action: 'UPDATE',
        entity: 'Member',
        entityId: id,
        metadata: {
          changedFields: Object.keys(updateMemberDto),
          ...(movingCommunity
            ? { previousCommunityId: member.communityId, newCommunityId: communityId, userScopeMirrored }
            : {}),
        },
      });

      return this.hideAnonymizedAccount(updatedMember);
    } catch (error) {
      this.handleUniqueConstraint(error);
    }
  }

  async remove(id: string, currentUser?: CurrentUser) {
    const existing = await this.findOne(id); // Verifica se existe (e se não está excluído)

    // Validar permissão para excluir este membro
    if (currentUser) {
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, id);
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para excluir este membro');
      }
    }

    await this.assertNoOpenTitheSchedule(id);

    // Soft delete: preserva histórico (escalas passadas, sacramentos) e permite
    // restaurar em caso de exclusão acidental (POST /members/:id/restore).
    const now = new Date();
    const removedMember = await this.prisma.$transaction(async (tx) => {
      // Mesmo lock por membro das transições da catequese (matrícula concorrente)
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'parish:member:' + id}))::text`;
      // Cônjuge: o outro lado deixa de apontar para um cadastro excluído
      await tx.member.updateMany({ where: { spouseId: id }, data: { spouseId: null } });
      // O CPF é liberado: o índice dele é único no país INCLUSIVE entre os
      // excluídos, e a pessoa não podia mais ser cadastrada (em outra paróquia,
      // nem aqui sem restaurar). Restaurar devolve o cadastro sem o CPF.
      const removed = await tx.member.update({
        where: { id },
        data: { deletedAt: now, spouseId: null, cpf: null },
      });

      // Sai das pastorais, coordenações, comunidades secundárias e das escalas
      // FUTURAS (a coordenação vê a vaga); a restauração não os refaz
      await tx.pastoralMember.updateMany({
        where: { memberId: id, isActive: true },
        data: { isActive: false, leftAt: now },
      });
      await tx.pastoralCoordinator.updateMany({
        where: { memberId: id, isCurrent: true },
        data: { isCurrent: false, endDate: now },
      });
      await tx.memberCommunity.updateMany({
        where: { memberId: id, isActive: true, isPrimary: false },
        data: { isActive: false, leftAt: now },
      });
      await tx.scheduleAssignment.updateMany({
        where: {
          memberId: id,
          status: { in: [AssignmentStatus.PENDING, AssignmentStatus.CONFIRMED] },
          schedule: { date: { gte: now } },
        },
        data: { status: AssignmentStatus.DECLINED, declineReason: 'Cadastro excluído', respondedAt: now },
      });
      // Catequese: matrícula ativa, pendente ou na fila vira desistência (sai
      // da chamada, dos avisos da turma e das cobranças; libera a vaga). A
      // restauração não a reativa — a rematrícula reativa o mesmo registro.
      await tx.catechesisEnrollment.updateMany({
        where: {
          memberId: id,
          status: {
            in: [
              CatechesisEnrollmentStatus.ACTIVE,
              CatechesisEnrollmentStatus.PENDING_APPROVAL,
              CatechesisEnrollmentStatus.WAITLISTED,
            ],
          },
        },
        data: {
          status: CatechesisEnrollmentStatus.DROPPED_OUT,
          waitlistedAt: null,
          rejectionReason: 'Cadastro excluído',
        },
      });

      // Retenção mínima (LGPD): o que veio de documentos e atestados da
      // catequese morre junto com o cadastro — binários das certidões, o que a
      // leitura automática extraiu delas e o atestado anexado à falta (dado de
      // saúde). A frequência (presença/falta) fica.
      await tx.catechesisDocument.updateMany({
        where: { enrollment: { memberId: id } },
        data: { data: null, autoCheckNotes: null, extractedName: null, extractedBirthDate: null },
      });
      await tx.catechesisAttendance.updateMany({
        where: {
          enrollment: { memberId: id },
          OR: [{ certificateName: { not: null } }, { certificateData: { not: null } }],
        },
        data: { certificateData: null, certificateName: null, certificateMime: null, certificateSize: null },
      });
      return removed;
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'SOFT_DELETE',
      entity: 'Member',
      entityId: id,
      // Só o fato (o número não vai para a trilha)
      metadata: { cpfReleased: !!existing.cpf },
    });

    return this.hideAnonymizedAccount(removedMember);
  }

  /**
   * Cadastros EXCLUÍDOS (soft delete) do escopo de quem consulta, para a aba
   * "Excluídos" — os mais recentes primeiro, sem CPF/RG/endereço. Anonimizados
   * ficam fora (não há o que restaurar).
   */
  async findDeleted(currentUser: CurrentUser) {
    const scope = this.hierarchyService.applyMemberFilter(await this.withSelfMember(currentUser));
    if (isNoAccessWhere(scope)) return [];
    return this.prisma.member.findMany({
      where: {
        AND: [scope, { deletedAt: { not: null } }, { status: { not: MemberStatus.ANONYMIZED } }],
      },
      select: {
        id: true,
        fullName: true,
        birthDate: true,
        phone: true,
        email: true,
        deletedAt: true,
        community: { select: { id: true, name: true } },
      },
      orderBy: [{ deletedAt: 'desc' }, { id: 'asc' }],
      take: 500,
    });
  }

  /**
   * Desfaz a exclusão (soft delete) de um cadastro — mesmo escopo do remove.
   * Pastorais, comunidades secundárias e escalas encerradas na exclusão não
   * voltam sozinhas; anonimizado não volta.
   */
  async restore(id: string, currentUser?: CurrentUser) {
    const member = await this.prisma.member.findFirst({
      where: { id, deletedAt: { not: null } },
      select: { id: true, status: true, community: { select: { deletedAt: true } } },
    });
    if (!member) {
      throw new NotFoundException('Cadastro excluído não encontrado');
    }

    if (currentUser) {
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, id);
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para restaurar este membro');
      }
    }

    if (member.status === MemberStatus.ANONYMIZED) {
      throw new BadRequestException('Cadastro anonimizado não pode ser restaurado');
    }
    if (member.community?.deletedAt) {
      throw new BadRequestException(
        'A comunidade deste cadastro foi excluída. Restaure a comunidade antes, ou cadastre a pessoa em outra comunidade.',
      );
    }

    const restored = await this.prisma.member.update({
      where: { id },
      data: { deletedAt: null },
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'UPDATE',
      entity: 'Member',
      entityId: id,
      metadata: { restored: true },
    });

    return this.hideAnonymizedAccount(restored);
  }

  /**
   * Exportação em massa (CSV do painel): só as colunas da planilha, mesmo
   * escopo e filtros da lista, e registrada na auditoria com a contagem —
   * a lista comum não deixa trilha. `search`: a MESMA busca da lista paginada
   * (nome sem acento, telefone e CPF por dígitos), para o arquivo sair igual
   * ao que a tela mostra.
   */
  async findForExport(
    currentUser: CurrentUser,
    filters: { communityId?: string; status?: MemberStatus; search?: string } = {},
  ) {
    if (filters.status && !Object.values(MemberStatus).includes(filters.status)) {
      throw new BadRequestException('Situação (status) inválida');
    }
    const actor = await this.withSelfMember(currentUser);
    const scope = this.hierarchyService.applyMemberFilter(actor);
    if (isNoAccessWhere(scope)) return [];

    const and: Prisma.MemberWhereInput[] = [scope, { deletedAt: null }];
    if (filters.communityId) {
      const communityId = filters.communityId;
      and.push({ OR: [{ communityId }, { communityLinks: { some: { communityId, isActive: true } } }] });
    }
    if (filters.status) and.push({ status: filters.status });
    const search = foldSearch(filters.search);
    if (search) {
      const conditions = await this.searchConditions(actor, search, filters);
      if (!conditions) return [];
      const found = await this.prisma.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT m.id FROM members m WHERE ${Prisma.join(conditions, ' AND ')}`,
      );
      and.push({ id: { in: found.map((row) => row.id) } });
    }

    const rows = await this.prisma.member.findMany({
      where: { AND: and },
      select: {
        id: true,
        fullName: true,
        cpf: true,
        birthDate: true,
        gender: true,
        maritalStatus: true,
        email: true,
        phone: true,
        status: true,
        memberType: true,
        city: true,
        state: true,
        createdAt: true,
        communityId: true,
        community: { select: { id: true, name: true } },
      },
      orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'EXPORT',
      entity: 'Member',
      metadata: {
        bulkExport: true,
        rows: rows.length,
        communityId: filters.communityId ?? null,
        status: filters.status ?? null,
        // Só se houve busca: o termo pode ser CPF/telefone
        search: !!search,
      },
    });

    return rows;
  }

  // LGPD: Exportar dados do membro (portabilidade)
  // Permitido ao próprio titular, ao responsável (dependente) ou a gestor com escopo hierárquico.
  async exportMemberData(id: string, currentUser?: CurrentUser) {
    // Ficha sem esconder a conta: o titular é reconhecido pelo userId (escondido na saída)
    const member = await this.loadMember(id);

    let isSelf = false;
    let isGuardian = false;
    if (currentUser) {
      ({ isSelf, isGuardian } = await this.assertMemberAccess(
        currentUser,
        member,
        'Você não tem permissão para exportar os dados deste membro',
        { allowGuardian: true },
      ));
    }

    // Remover campos sensíveis internos
    const { createdAt, updatedAt, ...memberData } = member;

    // Portabilidade: os pedidos de oração vão só para o PRÓPRIO titular e só
    // os não anônimos — gestor nenhum recebe a intenção pela exportação
    const prayerRequests = isSelf
      ? await this.prisma.prayerRequest.findMany({
          where: { memberId: id, isAnonymous: false },
          orderBy: { createdAt: 'desc' },
        })
      : undefined;

    // Consentimentos e vínculos de comunidade: titular e gestão
    const [consents, allCommunityLinks] = await Promise.all([
      this.prisma.consent.findMany({
        where: { memberId: id },
        select: { type: true, granted: true, policyVersion: true, grantedAt: true, revokedAt: true },
        orderBy: { type: 'asc' },
      }),
      this.prisma.memberCommunity.findMany({
        where: { memberId: id },
        select: {
          isPrimary: true,
          isActive: true,
          consentGiven: true,
          joinedAt: true,
          leftAt: true,
          community: { select: { id: true, name: true } },
        },
      }),
    ]);

    // Revisão #31: a gestão só vê os vínculos com comunidades do SEU escopo
    // (o titular, todos) — o vínculo com outra paróquia não é dela
    const communityLinks =
      isSelf || isGuardian || !currentUser || currentUser.role === UserRole.SYSTEM_ADMIN
        ? allCommunityLinks
        : await this.filterLinksInScope(currentUser, allCommunityLinks);

    // Só para o titular (B62): catequese, dízimo e notificações recebidas. O
    // responsável recebe os do dependente, sem as notificações de conta alguma
    const ownExtras = isSelf
      ? await this.loadOwnExportExtras(id, member.userId ?? null)
      : isGuardian
        ? await this.loadOwnExportExtras(id, null)
        : {};

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'EXPORT',
      entity: 'Member',
      entityId: id,
    });

    return {
      exportedAt: new Date().toISOString(),
      member: {
        // Anonimizado: sem a conta ligada (#24)
        ...this.hideAnonymizedAccount(memberData),
        ...(prayerRequests ? { prayerRequests } : {}),
        consents,
        communityLinks,
        ...ownExtras,
      },
    };
  }

  /** Vínculos de comunidade dentro do escopo de leitura de quem exporta (#31). */
  private async filterLinksInScope<T extends { community: { id: string } | null }>(
    currentUser: CurrentUser,
    links: T[],
  ): Promise<T[]> {
    const inScope = await Promise.all(
      links.map((link) =>
        link.community?.id ? this.hierarchyService.isCommunityInScope(currentUser, link.community.id) : false,
      ),
    );
    return links.filter((_, index) => inScope[index]);
  }

  /**
   * Portabilidade do PRÓPRIO titular (B62): matrículas da catequese (sem os
   * binários dos documentos), dízimo (contribuições e Pix programado, sem os
   * dados de autorização do provedor) e as notificações recebidas.
   */
  private async loadOwnExportExtras(memberId: string, userId: string | null) {
    const [catechesisEnrollments, tither, titheSchedules, notifications] = await Promise.all([
      this.prisma.catechesisEnrollment.findMany({
        where: { memberId },
        select: {
          status: true,
          enrolledAt: true,
          completedAt: true,
          unbaptized: true,
          imageConsent: true,
          imageConsentAt: true,
          class: { select: { name: true, year: true } },
          documents: {
            select: { kind: true, fileName: true, status: true, createdAt: true, reviewedAt: true },
          },
        },
        orderBy: { enrolledAt: 'desc' },
      }),
      this.prisma.tither.findUnique({
        where: { memberId },
        select: {
          registrationNumber: true,
          joinedAt: true,
          status: true,
          contributions: {
            select: { amount: true, date: true, referenceMonth: true, method: true, receiptNumber: true },
            orderBy: { date: 'desc' },
          },
        },
      }),
      this.prisma.titheSchedule.findMany({
        where: { memberId },
        select: { amount: true, dayOfMonth: true, mode: true, status: true, nextDueDate: true, cancelledAt: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
      userId
        ? this.prisma.notification.findMany({
            where: { userId },
            select: { title: true, body: true, type: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
            take: 500,
          })
        : Promise.resolve([]),
    ]);

    return { catechesisEnrollments, tither, titheSchedules, notifications };
  }

  // LGPD: Direito ao esquecimento (anonimizar dados)
  // O esquecimento é um direito do titular e NÃO depende de consentimento
  // prévio — vale inclusive (e principalmente) para quem revogou o consentimento.
  async anonymizeMember(id: string, currentUser?: CurrentUser) {
    const member = await this.findForAnonymization(id);

    // Escopo: apenas gestor com acesso hierárquico ao membro
    if (currentUser) {
      const canManage =
        currentUser.role === UserRole.SYSTEM_ADMIN ||
        (await this.hierarchyService.canManageMember(currentUser.id, id));
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para anonimizar este membro');
      }
    }

    if (member.status === MemberStatus.ANONYMIZED) {
      throw new BadRequestException('Membro já foi anonimizado');
    }

    const anonymized = await this.prisma.$transaction((tx) =>
      this.anonymizePersonalData(tx, id, { label: 'Usuário Anônimo' }),
    );
    // Só agora, com a transação confirmada, o provedor é chamado
    void this.cancelTitheAtProviderAfterCommit(id);
    const fieldsCleared = MembersService.ANONYMIZED_FIELDS;

    // Auditoria SEM dados pessoais em claro (registrar o "antes" com PII
    // derrotaria o propósito da anonimização).
    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'ANONYMIZE',
      entity: 'Member',
      entityId: id,
      metadata: { fieldsCleared },
    });
    // Registros anteriores sobre este membro perdem os dados pessoais (M49)
    await this.auditService.pseudonymizeSubject({ memberId: id });

    return this.hideAnonymizedAccount(anonymized);
  }

  /**
   * Cadastro a anonimizar — inclusive o já EXCLUÍDO (soft delete): a exclusão
   * guarda os dados pessoais, e o pedido de eliminação (LGPD art. 18 VI) tem de
   * poder ser atendido depois dela. O escopo segue com canManageMember.
   */
  private async findForAnonymization(id: string): Promise<{ id: string; status: MemberStatus }> {
    try {
      return await this.findOne(id);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
      const removed = await this.prisma.member.findFirst({
        where: { id, deletedAt: { not: null } },
        select: { id: true, status: true },
      });
      if (!removed) throw error;
      return removed;
    }
  }

  /** Campos pessoais apagados na anonimização — lista única dos dois caminhos (M16). */
  static readonly ANONYMIZED_FIELDS = [
    'fullName',
    'birthDate',
    'cpf',
    'rg',
    'gender',
    'maritalStatus',
    'occupation',
    'photoUrl',
    'email',
    'phone',
    'zipCode',
    'street',
    'number',
    'complement',
    'neighborhood',
    'city',
    'state',
    'notes',
    'emergencyContactName',
    'emergencyContactPhone',
    'emergencyContactRelation',
    'fatherName',
    'motherName',
    'spouseId',
    'consentGiven',
    'consentDate',
    'whatsappOptIn',
    'whatsappOptInAt',
    'titheReminderDay',
  ];

  /**
   * Anonimização ÚNICA do cadastro (M16), usada pela gestão (POST
   * /members/:id/anonymize) e pela exclusão da própria conta (DELETE
   * /users/me), dentro da transação de quem chama:
   * - limpa todos os campos pessoais (ANONYMIZED_FIELDS) e marca ANONYMIZED;
   * - encerra os vínculos: pastorais, coordenações, comunidades e pedidos de
   *   entrada em pastoral; as escalas FUTURAS viram recusa (a coordenação vê
   *   a vaga) — o histórico passado fica, sem identificar a pessoa;
   * - apaga disponibilidade, consentimentos, clientes no provedor de
   *   pagamento, os binários/dados extraídos dos documentos da catequese, os
   *   atestados das faltas e o texto das mensagens da família na catequese.
   * A pseudonimização da auditoria fica com quem chama (fora da transação).
   */
  async anonymizePersonalData(
    db: Prisma.TransactionClient,
    memberId: string,
    opts: { label?: string } = {},
  ) {
    const now = new Date();

    // Assento sacramental retido (cân. 535 — cat-gestao-09): ANTES de limpar o
    // cadastro, os assentos (RECORD) sem snapshot guardam nome, nascimento e
    // filiação — senão a certidão sairia de "Usuário Anônimo" sem pais
    const person = await db.member.findUnique({
      where: { id: memberId },
      select: { fullName: true, birthDate: true, fatherName: true, motherName: true, status: true },
    });
    const snapshot = buildPersonSnapshot(person, now);
    if (snapshot) {
      await db.sacrament.updateMany({
        where: { memberId, recordKind: SacramentRecordKind.RECORD, personSnapshot: { equals: Prisma.AnyNull } },
        data: { personSnapshot: snapshot },
      });
    }

    // Cônjuge: desfaz o vínculo dos dois lados (spouseId é @unique)
    await db.member.updateMany({ where: { spouseId: memberId }, data: { spouseId: null } });

    const anonymized = await db.member.update({
      where: { id: memberId },
      data: {
        fullName: opts.label ?? 'Usuário Anônimo',
        birthDate: null,
        cpf: null,
        rg: null,
        gender: null,
        maritalStatus: null,
        occupation: null,
        photoUrl: null,
        email: null,
        phone: null,
        zipCode: null,
        street: null,
        number: null,
        complement: null,
        neighborhood: null,
        city: null,
        state: null,
        notes: null,
        emergencyContactName: null,
        emergencyContactPhone: null,
        emergencyContactRelation: null,
        fatherName: null,
        motherName: null,
        spouseId: null,
        status: MemberStatus.ANONYMIZED,
        consentGiven: false,
        consentDate: null,
        whatsappOptIn: false,
        whatsappOptInAt: null,
        titheReminderDay: null,
      },
    });

    // Vínculos ativos encerrados: o "Usuário Anônimo" deixa de aparecer nas
    // listas de pastoral, coordenação e comunidade
    await db.pastoralMember.updateMany({
      where: { memberId, isActive: true },
      data: { isActive: false, leftAt: now },
    });
    await db.pastoralCoordinator.updateMany({
      where: { memberId, isCurrent: true },
      data: { isCurrent: false, endDate: now },
    });
    await db.memberCommunity.updateMany({
      where: { memberId, isActive: true },
      data: { isActive: false, leftAt: now, consentGiven: false, consentDate: null },
    });
    await db.pastoralJoinRequest.deleteMany({ where: { memberId, status: 'PENDING' } });
    await db.pastoralJoinRequest.updateMany({ where: { memberId }, data: { message: null } });

    // Escalas futuras ainda abertas: recusa registrada pelo sistema
    await db.scheduleAssignment.updateMany({
      where: {
        memberId,
        status: { in: [AssignmentStatus.PENDING, AssignmentStatus.CONFIRMED] },
        schedule: { date: { gte: now } },
      },
      data: {
        status: AssignmentStatus.DECLINED,
        declineReason: 'Cadastro removido (LGPD)',
        respondedAt: now,
      },
    });

    await db.memberAvailabilityRule.deleteMany({ where: { memberId } });
    await db.memberAvailabilityException.deleteMany({ where: { memberId } });
    await db.consent.deleteMany({ where: { memberId } });
    // Dízimo automático vivo no provedor: aqui só a marcação local (CANCELLED +
    // cancelamento pendente no provedor), antes de soltar o vínculo do cliente —
    // o cliente no provedor fica (histórico fiscal). A chamada ao provedor é de
    // quem chama, DEPOIS do commit: cancelTitheAtProviderAfterCommit()
    await this.titheSchedules?.cancelSchedulesForMember(memberId, db);
    await db.memberProviderCustomer.deleteMany({ where: { memberId } });

    // Catequese: certidões, o que a leitura automática extraiu delas e as
    // anotações (citam nome/nascimento lidos); o nome do arquivo costuma ser o
    // da criança. Atestados anexados às faltas (dado de saúde, LGPD art. 11) e a
    // justificativa escrita; a frequência (presença/falta) fica. Mensagens da
    // FAMÍLIA na matrícula perdem o texto (as da equipe ficam).
    await db.catechesisDocument.updateMany({
      where: { enrollment: { memberId } },
      data: {
        data: null,
        extractedName: null,
        extractedBirthDate: null,
        autoCheckNotes: null,
        reviewNotes: null,
        fileName: ANONYMIZED_TEXT,
      },
    });
    await db.catechesisAttendance.updateMany({
      where: { enrollment: { memberId } },
      data: {
        justification: null,
        certificateData: null,
        certificateName: null,
        certificateMime: null,
        certificateSize: null,
      },
    });
    await db.catechesisMessage.updateMany({
      where: { enrollment: { memberId }, fromTeam: false },
      data: { body: ANONYMIZED_TEXT },
    });

    // Revisão #27: visitas pastorais (anotações sensíveis — saúde, família) e
    // os dados avulsos de contato do pedido de visita ao titular
    await db.visit.updateMany({ where: { visitRequest: { memberId } }, data: { notes: null } });
    await db.visitRequest.updateMany({
      where: { memberId },
      data: { personName: null, address: null, contactPhone: null },
    });
    // Pedidos de oração ASSINADOS (não anônimos): o texto identifica a pessoa
    // no mural. Os anônimos já não a identificam e ficam como estão.
    await db.prayerRequest.updateMany({
      where: { memberId, isAnonymous: false },
      data: { title: ANONYMIZED_TEXT, description: ANONYMIZED_TEXT },
    });
    // O que FICA por retenção legítima: ver ANONYMIZATION_RETAINED

    return anonymized;
  }

  /**
   * Pós-commit da anonimização: cancela no provedor o dízimo automático que a
   * transação marcou como pendente. Nunca lança (roda sem prender a resposta);
   * o que falhar fica marcado e o job diário tenta de novo.
   */
  async cancelTitheAtProviderAfterCommit(memberId: string): Promise<void> {
    try {
      await this.titheSchedules?.cancelPendingAtProvider({ memberId });
    } catch {
      // registrado no próprio dízimo automático (ou o job pega amanhã)
    }
    try {
      // Cobranças avulsas abertas (Pix/boleto do provedor): cancela lá e encerra
      await this.titheSchedules?.cancelOpenChargesForMember?.(memberId);
    } catch {
      // ficam abertas; a expiração diária confere e cancela no provedor
    }
  }

  /**
   * Dízimo automático ainda vivo barra a exclusão do cadastro (ou da conta): o
   * soft delete não o cancela no provedor, e depois dele o fiel não acha mais o
   * próprio cadastro para cancelar pelo app. 409 com o caminho; a anonimização
   * cancela de verdade. Também usado pela remoção de conta (users).
   */
  async assertNoOpenTitheSchedule(
    memberId: string,
    message: string = OPEN_TITHE_SCHEDULE_MESSAGE,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const open = await db.titheSchedule.findFirst({
      where: { memberId, status: { in: OPEN_TITHE_SCHEDULE_STATUSES } },
      select: { id: true },
    });
    if (open) {
      throw new ConflictException(message);
    }
  }

  /**
   * Troca de comunidade principal feita pelo PRÓPRIO fiel para outra paróquia
   * leva o cadastro inteiro — e o relatório do dízimo apura as contribuições
   * pela comunidade ATUAL do membro (até meses fechados mudariam de paróquia).
   * Com contribuição registrada ou dízimo automático aberto: 409, a mudança de
   * paróquia fica com a secretaria. Dentro da mesma paróquia segue livre. A
   * troca pelo app (PATCH /users/me/community) tem o mesmo guarda em users.
   */
  async assertTitheAllowsParishChange(
    memberId: string,
    targetCommunityId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const member = await db.member.findUnique({
      where: { id: memberId },
      select: { community: { select: { parishId: true } } },
    });
    if (!member?.community) return;
    const target = await db.community.findUnique({
      where: { id: targetCommunityId },
      select: { parishId: true },
    });
    if (!target || member.community.parishId === target.parishId) {
      return;
    }
    const [contribution, schedule] = await Promise.all([
      db.titheContribution.findFirst({ where: { tither: { memberId } }, select: { id: true } }),
      db.titheSchedule.findFirst({
        where: { memberId, status: { in: OPEN_TITHE_SCHEDULE_STATUSES } },
        select: { id: true },
      }),
    ]);
    if (contribution || schedule) {
      throw new ConflictException(TITHE_PARISH_CHANGE_MESSAGE);
    }
  }

  // LGPD: Atualizar consentimento
  // Permitido ao próprio titular ou a gestor com escopo hierárquico.
  async updateConsent(id: string, consentGiven: boolean, currentUser?: CurrentUser) {
    const member = await this.findOne(id);

    if (currentUser) {
      await this.assertMemberAccess(
        currentUser,
        member,
        'Você não tem permissão para alterar o consentimento deste membro',
      );
    }

    const updated = await this.prisma.member.update({
      where: { id },
      data: {
        consentGiven,
        consentDate: consentGiven ? new Date() : null,
      },
    });

    await this.auditService.log({
      actor: this.auditActor(currentUser),
      action: 'CONSENT_CHANGE',
      entity: 'Member',
      entityId: id,
      before: { consentGiven: member.consentGiven },
      after: { consentGiven },
    });

    return updated;
  }

  async getAvailability(id: string, currentUser?: CurrentUser) {
    const member = await this.prisma.member.findUnique({
      where: { id },
      select: {
        id: true,
        fullName: true,
        availabilityRules: {
          orderBy: [
            { dayOfWeek: 'asc' },
            { startMinutes: 'asc' },
          ],
        },
        availabilityExceptions: {
          orderBy: {
            startDate: 'asc',
          },
        },
      },
    });

    if (!member) {
      throw new NotFoundException(`Membro com ID ${id} não encontrado`);
    }

    if (currentUser) {
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, id);
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para consultar a disponibilidade deste membro');
      }
    }

    return {
      memberId: member.id,
      memberName: member.fullName,
      hasMember: true,
      rules: member.availabilityRules,
      exceptions: member.availabilityExceptions,
    };
  }

  async updateAvailability(id: string, payload: UpdateMemberAvailabilityDto, currentUser?: CurrentUser) {
    const member = await this.prisma.member.findUnique({
      where: { id },
      select: {
        id: true,
        fullName: true,
      },
    });

    if (!member) {
      throw new NotFoundException(`Membro com ID ${id} não encontrado`);
    }

    if (currentUser) {
      const canManage = await this.hierarchyService.canManageMember(currentUser.id, id);
      if (!canManage) {
        throw new ForbiddenException('Você não tem permissão para editar a disponibilidade deste membro');
      }
    }

    const { rules, exceptions } = this.sanitizeAvailabilityPayload(payload);

    await this.prisma.$transaction(async (tx) => {
      await tx.memberAvailabilityRule.deleteMany({
        where: { memberId: id },
      });
      await tx.memberAvailabilityException.deleteMany({
        where: { memberId: id },
      });

      if (rules.length > 0) {
        await tx.memberAvailabilityRule.createMany({
          data: rules.map((rule) => ({
            memberId: id,
            ...rule,
          })),
        });
      }

      if (exceptions.length > 0) {
        await tx.memberAvailabilityException.createMany({
          data: exceptions.map((item) => ({
            memberId: id,
            ...item,
          })),
        });
      }
    });

    return this.getAvailability(id, currentUser);
  }

  async getMyAvailability(userId: string) {
    const member = await this.resolveMemberFromUser(userId);

    if (!member) {
      return {
        hasMember: false,
        memberId: null,
        memberName: null,
        rules: [],
        exceptions: [],
      };
    }

    return this.getAvailability(member.id);
  }

  async updateMyAvailability(userId: string, payload: UpdateMemberAvailabilityDto) {
    const member = await this.resolveMemberFromUser(userId);

    if (!member) {
      throw new NotFoundException('Usuário não possui cadastro de membro');
    }

    return this.updateAvailability(member.id, payload);
  }

  private normalizeName(value: string) {
    return value
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Detecta possíveis duplicados dentro do escopo do usuário, sem depender de CPF.
   * Cruza nome normalizado (acentos/caixa) com data de nascimento ou telefone.
   */
  async findPotentialDuplicates(
    input: { fullName: string; birthDate?: string; phone?: string; communityId?: string; cpf?: string },
    currentUser?: CurrentUser,
    excludeId?: string,
  ) {
    // Detecção de duplicados é ferramenta de cadastro: só para a gestão
    if (currentUser && !this.isMemberManager(currentUser)) {
      return [];
    }

    const hierarchyFilter = currentUser
      ? this.hierarchyService.applyMemberFilter(currentUser)
      : {};

    const targetName = this.normalizeName(input.fullName ?? '');
    const targetCpf = input.cpf ? this.normalizeCpf(input.cpf) : null;
    // Todo motivo exige o mesmo nome ou o mesmo CPF: o banco já filtra por eles
    // (antes vinham TODOS os cadastros do escopo para comparar aqui)
    const ids = await this.duplicateCandidateIds(targetName, targetCpf, currentUser, {
      communityId: input.communityId,
      excludeId,
    });
    if (!ids.length) return [];

    const candidates = await this.prisma.member.findMany({
      where: {
        ...hierarchyFilter,
        deletedAt: null,
        status: { not: MemberStatus.ANONYMIZED },
        // Condições extras em AND: um `id` solto aqui sobrescreveria o filtro
        // de escopo (que pode ser o impossível `{ id: '__none__' }`)
        AND: [
          { id: { in: ids } },
          ...(input.communityId ? [{ communityId: input.communityId }] : []),
          ...(excludeId ? [{ id: { not: excludeId } }] : []),
        ],
      },
      select: {
        id: true,
        fullName: true,
        birthDate: true,
        phone: true,
        cpf: true,
        community: { select: { id: true, name: true } },
      },
    });

    // Telefone por dígitos, com e sem o 55 (o cadastro guarda E.164; antigos, como digitado)
    const targetPhone = input.phone ? this.normalizeCpf(input.phone) : null;
    const phoneKeys = targetPhone
      ? new Set(
          targetPhone.startsWith('55') && targetPhone.length >= 12
            ? [targetPhone, targetPhone.slice(2)]
            : [targetPhone, `55${targetPhone}`],
        )
      : null;
    const targetBirth = input.birthDate ? input.birthDate.slice(0, 10) : null;

    return candidates
      .map((candidate) => {
        const reasons: string[] = [];
        const sameName = this.normalizeName(candidate.fullName) === targetName;

        if (sameName && targetBirth && candidate.birthDate) {
          if (candidate.birthDate.toISOString().slice(0, 10) === targetBirth) {
            reasons.push('mesmo nome e data de nascimento');
          }
        }
        if (sameName && phoneKeys && candidate.phone) {
          if (phoneKeys.has(this.normalizeCpf(candidate.phone) ?? '')) {
            reasons.push('mesmo nome e telefone');
          }
        }
        // C5: mesmo CPF é duplicado mesmo com o nome escrito diferente
        if (targetCpf && candidate.cpf && candidate.cpf === targetCpf) {
          reasons.push('mesmo CPF');
        }
        if (sameName && !targetBirth && !targetPhone) {
          reasons.push('mesmo nome');
        }

        return { candidate, reasons };
      })
      .filter((item) => item.reasons.length > 0)
      .map((item) => ({
        id: item.candidate.id,
        fullName: item.candidate.fullName,
        community: item.candidate.community,
        reasons: item.reasons,
      }));
  }

  /**
   * Ids (até 50) dos cadastros do escopo com o MESMO nome (sem acento, sem
   * caixa, espaços colapsados — a regra do normalizeName) ou o mesmo CPF.
   */
  private async duplicateCandidateIds(
    targetName: string,
    targetCpf: string | null,
    currentUser: CurrentUser | undefined,
    filters: { communityId?: string; excludeId?: string },
  ): Promise<string[]> {
    const match: Prisma.Sql[] = [];
    if (targetName) {
      const folded = foldedColumn(Prisma.sql`m."fullName"`);
      match.push(Prisma.sql`btrim(regexp_replace(${folded}, ${'\\s+'}, ' ', 'g')) = ${targetName}`);
    }
    if (targetCpf) match.push(Prisma.sql`m.cpf = ${targetCpf}`);
    if (!match.length) return [];

    const conditions = currentUser
      ? await this.memberScopeConditions(currentUser)
      : [Prisma.sql`m."deletedAt" IS NULL`];
    if (!conditions) return [];
    conditions.push(Prisma.sql`m.status::text <> ${MemberStatus.ANONYMIZED}`);
    if (filters.communityId) conditions.push(Prisma.sql`m."communityId" = ${filters.communityId}`);
    if (filters.excludeId) conditions.push(Prisma.sql`m.id <> ${filters.excludeId}`);
    conditions.push(Prisma.sql`(${Prisma.join(match, ' OR ')})`);

    const rows = await this.prisma.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT m.id FROM members m
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY m."fullName" ASC, m.id ASC
      LIMIT 50
    `);
    return rows.map((row) => row.id);
  }

  // Importação de planilhas: MemberImportService (member-import.service.ts)

  // Buscar membros por nome
  // O filtro de hierarquia é SEMPRE aplicado: cada usuário só busca dentro
  // do próprio escopo (comunidade/paróquia/diocese/pastorais). Fiel/voluntário
  // (se chegar aqui por chamada interna) só encontra o próprio e os dependentes.
  async searchByName(name: string, communityId?: string, currentUser?: CurrentUser) {
    const hierarchyFilter = currentUser
      ? this.hierarchyService.applyMemberFilter(await this.withSelfMember(currentUser))
      : {};

    const where: any = {
      ...hierarchyFilter,
      deletedAt: null,
      fullName: {
        contains: name,
        mode: 'insensitive',
      },
    };

    if (communityId) {
      // O parâmetro não pode AMPLIAR o escopo: se a hierarquia já fixa outra
      // comunidade, a interseção é vazia.
      if (where.communityId && where.communityId !== communityId) {
        return [];
      }
      where.communityId = communityId;
    }

    if (currentUser && !this.isMemberManager(currentUser)) {
      return this.prisma.member.findMany({
        where,
        select: this.basicMemberSelect,
        take: 20,
        orderBy: { fullName: 'asc' },
      });
    }

    // Busca da coordenação: identifica a pessoa (nome, foto, contato) sem o
    // cadastro completo — CPF, RG, endereço e notas ficam na ficha (B52)
    return this.prisma.member.findMany({
      where,
      select: {
        ...this.basicMemberSelect,
        photoUrl: true,
        phone: true,
        email: true,
      },
      take: 20,
      orderBy: {
        fullName: 'asc',
      },
    });
  }
}
