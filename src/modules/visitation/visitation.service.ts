import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Optional } from '@nestjs/common';
import { VisitReason, VisitRequestStatus, UserRole } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService, CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import {
  SessionUser,
  communityScopeWhere,
  memberOfParishWhere,
  resolveCoordinatedPastoralIds,
} from '../pastorals/coordination-scope';
import { parseDayInput } from '../pastorals/civil-day';
import { PlanAccessService } from '../plans/plan-access.service';
import { planMark } from '../../common/plan-list';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { UpdateVisitRequestDto } from './dto/update-visit-request.dto';

/** Dados operacionais do pedido (sem as anotações das visitas). */
const REQUEST_OPERATIONAL_SELECT = {
  id: true,
  personName: true,
  memberId: true,
  address: true,
  contactPhone: true,
  reason: true,
  status: true,
  communityId: true,
  communityPastoralId: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * Pastoral da Visitação / Enfermos (roadmap 4.5).
 *
 * PRIVACIDADE RÍGIDA: o motivo (saúde/luto) é dado SENSÍVEL (LGPD). As anotações
 * pastorais de uma visita só são visíveis ao coordenador da pastoral de visitação
 * e aos visitadores designados — nem PARISH_ADMIN por padrão. Exige consentimento
 * explícito do visitado/família. Não registrar conteúdo íntimo/confissão.
 */
@Injectable()
export class VisitationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly hierarchyService: HierarchyService,
    private readonly auditService: AuditService,
    // Plano por comunidade nas listas (M35). Opcional: specs montam sem ele
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  private auditActor(user: CurrentUser) {
    return { id: user.id, email: user.email, role: user.role };
  }

  /** Coordenador da pastoral (do request) ou visitador designado numa das visitas. */
  private async canSeeNotes(user: SessionUser, request: { communityPastoralId: string | null; id: string }) {
    if (user.role === UserRole.SYSTEM_ADMIN) return true;

    // Coordenador ATUAL da pastoral de visitação — ser só membro dela
    // (pastoralIds = participação) não abre as anotações de saúde/luto
    if (request.communityPastoralId) {
      const coordinated = await resolveCoordinatedPastoralIds(this.prisma, user);
      if (coordinated.includes(request.communityPastoralId)) return true;
    }

    // Visitador designado em alguma visita deste pedido (member vinculado ao user)
    const member = await this.prisma.member.findFirst({ where: { userId: user.id }, select: { id: true } });
    if (member) {
      const visits = await this.prisma.visit.findMany({
        where: { visitRequestId: request.id },
        select: { visitorMemberIds: true },
      });
      const isVisitor = visits.some((v) => (v.visitorMemberIds ?? '').split(',').includes(member.id));
      if (isVisitor) return true;
    }
    return false;
  }

  async createRequest(
    dto: {
      communityId: string;
      communityPastoralId?: string;
      memberId?: string;
      personName?: string;
      address?: string;
      contactPhone?: string;
      reason: VisitReason;
      consentGiven: boolean;
    },
    user: CurrentUser,
  ) {
    const inScope = await this.hierarchyService.isCommunityInScope(user, dto.communityId);
    if (!inScope) throw new ForbiddenException('Comunidade fora do seu escopo');
    if (!dto.memberId && !dto.personName) {
      throw new BadRequestException('Informe o membro ou o nome da pessoa a visitar');
    }
    if (!dto.consentGiven) {
      throw new BadRequestException('Consentimento explícito do visitado/família é obrigatório');
    }
    // Sem pastoral o pedido não teria dono: ninguém (nem a secretaria) abriria
    // o acompanhamento nem registraria a visita
    if (!dto.communityPastoralId) {
      throw new BadRequestException('Escolha a pastoral responsável pela visita');
    }
    // Ids do body: a pastoral precisa ser DESTA comunidade (o pedido entraria
    // na fila — e nas anotações — da coordenação de outra paróquia) e o
    // membro visitado, da comunidade ou do escopo do ator
    await this.assertPastoralOfCommunity(dto.communityPastoralId, dto.communityId);
    if (dto.memberId) {
      await this.assertVisitedMember(dto.memberId, dto.communityId, user);
    }

    const request = await this.prisma.visitRequest.create({
      data: {
        communityId: dto.communityId,
        communityPastoralId: dto.communityPastoralId ?? null,
        memberId: dto.memberId ?? null,
        personName: dto.personName ?? null,
        address: dto.address ?? null,
        contactPhone: dto.contactPhone ?? null,
        reason: dto.reason,
        consentGiven: dto.consentGiven,
        requesterUserId: user.id,
      },
    });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'VisitRequest', entityId: request.id, metadata: { reason: dto.reason } });
    return request;
  }

  private async assertPastoralOfCommunity(communityPastoralId: string, communityId: string) {
    const pastoral = await this.prisma.communityPastoral.findFirst({
      where: { id: communityPastoralId, deletedAt: null },
      select: { communityId: true },
    });
    if (!pastoral || pastoral.communityId !== communityId) {
      throw new ForbiddenException('A pastoral informada não é desta comunidade');
    }
  }

  /**
   * Corrigir ou excluir o pedido: quem o registrou, a coordenação da
   * comunidade (escopo de gestão já conferido no loadRequest) ou o coordenador
   * da pastoral responsável. Trocar a pastoral de pedido já visitado tem regra
   * própria (assertCanMovePastoral), porque a pastoral nova passa a ver as anotações.
   */
  private async assertCanManageRequest(
    request: { requesterUserId: string | null; communityPastoralId: string | null },
    user: SessionUser,
  ) {
    if (request.requesterUserId === user.id) return;
    if (isRoleAtLeast(user.role, UserRole.COMMUNITY_COORDINATOR)) return;
    if (request.communityPastoralId) {
      const coordinated = await resolveCoordinatedPastoralIds(this.prisma, user);
      if (coordinated.includes(request.communityPastoralId)) return;
    }
    throw new ForbiddenException(
      'Só quem registrou o pedido, a coordenação da comunidade ou a da pastoral responsável pode alterá-lo',
    );
  }

  /**
   * Trocar a pastoral de pedido que já tem visitas é só da coordenação ATUAL:
   * a coordenação da pastoral nova passa a ver as anotações (canSeeNotes).
   * O visitador designado não entra aqui, para não levar as anotações a uma
   * pastoral de sua escolha. Pedido sem visitas segue livre (destravar pedido
   * antigo sem pastoral).
   */
  private async assertCanMovePastoral(
    request: { id: string; communityPastoralId: string | null },
    user: SessionUser,
  ) {
    if (user.role === UserRole.SYSTEM_ADMIN) return;
    const visits = await this.prisma.visit.count({ where: { visitRequestId: request.id } });
    if (!visits) return;
    if (request.communityPastoralId) {
      const coordinated = await resolveCoordinatedPastoralIds(this.prisma, user);
      if (coordinated.includes(request.communityPastoralId)) return;
    }
    throw new ForbiddenException(
      'Só a coordenação da pastoral responsável pode mudar a pastoral de um pedido que já tem visitas registradas',
    );
  }

  /**
   * Membro visitado: existe, não foi excluído e é da comunidade do pedido
   * (principal ou vínculo ATIVO) ou de outra comunidade do escopo do ator
   * (secretaria paroquial). O painel escolhe o membro na lista geral do
   * escopo, por isso a segunda via.
   */
  private async assertVisitedMember(memberId: string, communityId: string, user: CurrentUser) {
    const member = await this.prisma.member.findFirst({
      where: { id: memberId, deletedAt: null },
      select: { id: true, communityId: true },
    });
    if (!member) throw new NotFoundException('Membro não encontrado');
    if (member.communityId === communityId) return;
    const link = await this.prisma.memberCommunity.findFirst({
      where: { memberId, communityId, isActive: true },
      select: { id: true },
    });
    if (link) return;
    if (member.communityId && (await this.hierarchyService.isCommunityInScope(user, member.communityId))) return;
    throw new ForbiddenException('Membro fora do seu escopo');
  }

  /** Lista pedidos SEM as anotações sensíveis (apenas dados operacionais). */
  async listRequests(user: SessionUser, status?: VisitRequestStatus) {
    const where: any = { deletedAt: null };
    if (status) where.status = status;
    if (user.role === UserRole.PASTORAL_COORDINATOR) {
      // Coordenador de pastoral vê apenas os pedidos da(s) pastoral(is) que
      // COORDENA; sem coordenação vigente, nada (o motivo é dado sensível)
      const coordinated = await resolveCoordinatedPastoralIds(this.prisma, user);
      if (!coordinated.length) return [];
      where.communityPastoralId = { in: coordinated };
    } else {
      // Escopo hierárquico com ramo de diocese; sem escopo resolvido
      // (ex.: diocesano sem diocese, coordenador sem comunidade) → vazio
      const scope = communityScopeWhere(user);
      if (!scope) return [];
      if (Object.keys(scope).length) where.community = scope;
    }
    const requests = await this.prisma.visitRequest.findMany({
      where,
      select: {
        id: true,
        personName: true,
        memberId: true,
        reason: true,
        status: true,
        communityId: true,
        communityPastoralId: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    // Nome do membro visitado: a tela não precisa baixar a lista de membros
    const names = await this.memberNames(requests.map((request) => request.memberId));
    const withMember = requests.map((request) => ({
      ...request,
      member: request.memberId && names.has(request.memberId)
        ? { id: request.memberId, fullName: names.get(request.memberId)! }
        : null,
    }));
    // Pedido de comunidade sem o plano vem com o cadeado (M35)
    return planMark(this.planAccess, user, withMember, (request) => request.communityId);
  }

  /** Nomes dos membros (não excluídos) pelos ids, numa consulta só. */
  private async memberNames(ids: Array<string | null | undefined>) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (!unique.length) return new Map<string, string>();
    const members = await this.prisma.member.findMany({
      where: { id: { in: unique }, deletedAt: null },
      select: { id: true, fullName: true },
    });
    return new Map(members.map((member) => [member.id, member.fullName]));
  }

  private async loadRequest(id: string, user: CurrentUser) {
    const request = await this.prisma.visitRequest.findFirst({ where: { id, deletedAt: null } });
    if (!request) throw new NotFoundException('Pedido de visita não encontrado');
    const inScope = await this.hierarchyService.isCommunityInScope(user, request.communityId);
    if (!inScope) throw new ForbiddenException('Fora do seu escopo');
    return request;
  }

  /**
   * Acompanhamento e registro de visita: quem pode ver as anotações entra
   * mesmo fora do escopo de gestão — o visitador designado costuma ser fiel
   * ou voluntário (sem escopo) e o coordenador pode ser de outra comunidade.
   * Os demais recebem 403 (fora do escopo ou sem direito às anotações).
   */
  private async loadRequestForNotes(id: string, user: CurrentUser, deniedMessage: string) {
    const request = await this.prisma.visitRequest.findFirst({ where: { id, deletedAt: null } });
    if (!request) throw new NotFoundException('Pedido de visita não encontrado');
    if (await this.canSeeNotes(user, request)) return request;
    const inScope = await this.hierarchyService.isCommunityInScope(user, request.communityId);
    throw new ForbiddenException(inScope ? deniedMessage : 'Fora do seu escopo');
  }

  async registerVisit(
    requestId: string,
    dto: { date: string; visitorMemberIds?: string[]; notes?: string },
    user: CurrentUser,
  ) {
    // Só coordenador da pastoral/visitador pode registrar (e ver) anotações
    const request = await this.loadRequestForNotes(
      requestId,
      user,
      'Apenas o coordenador da pastoral ou os visitadores podem registrar visitas',
    );

    // Visitador designado passa a ver as anotações (canSeeNotes): só membros
    // da paróquia do pedido — id de fora (ou inexistente) é recusado
    const visitorMemberIds = [...new Set((dto.visitorMemberIds ?? []).filter((id) => typeof id === 'string' && id))];
    if (visitorMemberIds.length) {
      const community = await this.prisma.community.findUnique({
        where: { id: request.communityId },
        select: { parishId: true },
      });
      const valid = community?.parishId
        ? await this.prisma.member.count({ where: memberOfParishWhere(visitorMemberIds, community.parishId) })
        : 0;
      if (valid !== visitorMemberIds.length) {
        throw new ForbiddenException('Visitador fora da paróquia do pedido');
      }
    }

    const date = parseDayInput(dto.date, 'Data da visita');
    if (!date) throw new BadRequestException('Informe a data da visita');

    const visit = await this.prisma.visit.create({
      data: {
        visitRequestId: requestId,
        date,
        visitorMemberIds: visitorMemberIds.length ? visitorMemberIds.join(',') : null,
        notes: dto.notes ?? null,
        createdByUserId: user.id,
      },
    });
    await this.prisma.visitRequest.update({ where: { id: requestId }, data: { status: VisitRequestStatus.DONE } });
    await this.auditService.log({ actor: this.auditActor(user), action: 'CREATE', entity: 'Visit', entityId: visit.id });
    return visit;
  }

  /**
   * Corrige o pedido (pastoral responsável, pessoa, endereço, telefone) ou muda
   * a situação para Agendado/Cancelado. "Atendido" continua só pelo registro da
   * visita. Também destrava pedidos antigos sem pastoral. Nunca devolve anotações.
   */
  async updateRequest(id: string, dto: UpdateVisitRequestDto, user: SessionUser) {
    const request = await this.loadRequest(id, user);
    await this.assertCanManageRequest(request, user);

    const data: Record<string, unknown> = {};
    if (dto.communityPastoralId !== undefined && dto.communityPastoralId !== request.communityPastoralId) {
      await this.assertCanMovePastoral(request, user);
      await this.assertPastoralOfCommunity(dto.communityPastoralId, request.communityId);
      data.communityPastoralId = dto.communityPastoralId;
    }
    if (dto.personName !== undefined) {
      if (!dto.personName.trim() && !request.memberId) {
        throw new BadRequestException('Informe o nome da pessoa a visitar');
      }
      data.personName = dto.personName.trim() || null;
    }
    if (dto.address !== undefined) data.address = dto.address.trim() || null;
    if (dto.contactPhone !== undefined) data.contactPhone = dto.contactPhone.trim() || null;
    if (dto.status !== undefined && dto.status !== request.status) {
      if (request.status === VisitRequestStatus.DONE) {
        throw new BadRequestException('Este pedido já foi atendido');
      }
      data.status = dto.status;
    }

    if (!Object.keys(data).length) {
      return this.prisma.visitRequest.findUnique({ where: { id }, select: REQUEST_OPERATIONAL_SELECT });
    }

    const updated = await this.prisma.visitRequest.update({
      where: { id },
      data,
      select: REQUEST_OPERATIONAL_SELECT,
    });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'UPDATE',
      entity: 'VisitRequest',
      entityId: id,
      metadata: { fields: Object.keys(data), ...(data.status ? { status: data.status } : {}) },
    });
    return updated;
  }

  /** Exclusão lógica (pedido lançado por engano): some das listas; as visitas ficam guardadas. */
  async removeRequest(id: string, user: SessionUser) {
    const request = await this.loadRequest(id, user);
    await this.assertCanManageRequest(request, user);

    await this.prisma.visitRequest.update({ where: { id }, data: { deletedAt: new Date() } });
    await this.auditService.log({
      actor: this.auditActor(user),
      action: 'SOFT_DELETE',
      entity: 'VisitRequest',
      entityId: id,
      before: { status: request.status, communityId: request.communityId },
    });
    return { id, removed: true };
  }

  /** Detalhe COM anotações — apenas quem tem direito de ver. */
  async getRequestWithVisits(id: string, user: CurrentUser) {
    await this.loadRequestForNotes(
      id,
      user,
      'Anotações da visita são restritas ao coordenador da pastoral e aos visitadores',
    );
    await this.auditService.log({ actor: this.auditActor(user), action: 'READ_SENSITIVE', entity: 'VisitRequest', entityId: id });
    const request = await this.prisma.visitRequest.findUnique({
      where: { id },
      include: { visits: { orderBy: { date: 'desc' } } },
    });
    if (!request) return null;
    // Visitadores com nome (visitorMemberIds é csv de ids de membros)
    const idsOf = (visit: { visitorMemberIds: string | null }) =>
      (visit.visitorMemberIds ?? '').split(',').filter(Boolean);
    const visits = request.visits ?? [];
    const names = await this.memberNames(visits.flatMap(idsOf));
    return {
      ...request,
      visits: visits.map((visit) => ({
        ...visit,
        visitors: idsOf(visit)
          .filter((memberId) => names.has(memberId))
          .map((memberId) => ({ id: memberId, fullName: names.get(memberId)! })),
      })),
    };
  }
}
