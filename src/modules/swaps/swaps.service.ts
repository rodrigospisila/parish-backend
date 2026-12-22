import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ConflictException, Logger, Optional } from '@nestjs/common';
import { Prisma, SwapStatus, NotificationType, UserRole, ScheduleStatus } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { CurrentUser, HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ScheduleConflictsService } from '../../common/schedule-conflicts.service';
import { isRoleAtLeast } from '../auth/constants/role-hierarchy';
import { PlanAccessService } from '../plans/plan-access.service';
import { planFilter } from '../../common/plan-list';
import { ScheduleTimeInput, scheduleStart } from '../../common/schedule-time';

/**
 * Troca de escala entre membros / swap (roadmap 4.6).
 * A troca combinada ("cobre pra mim domingo?") é o fluxo social mais comum e
 * hoje acontece fora do sistema. Aqui é modelado com validação de conflito.
 */
@Injectable()
export class SwapsService {
  private readonly logger = new Logger(SwapsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notificationsService: NotificationsService,
    private readonly conflictsService: ScheduleConflictsService,
    private readonly hierarchyService: HierarchyService,
    // Plano por comunidade na rota "minhas" (A21). Opcional: specs montam sem ele
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  private async resolveMember(userId: string) {
    return this.prisma.member.findFirst({ where: { userId }, select: { id: true, fullName: true } });
  }

  /**
   * Payload dos avisos de troca. SEM scheduleId de propósito: o app instalado
   * (sem OTA) manda todo push com scheduleId para a tela de coordenação, que o
   * voluntário não acessa. A tela de trocas do app novo só precisa do swapId.
   */
  private swapPushData(kind: string, swapId: string, assignmentId: string) {
    return { type: NotificationType.TEAM_BROADCAST, kind, swapId, assignmentId };
  }

  /**
   * Colegas que podem assumir a atribuição: membros ATIVOS da mesma pastoral
   * (ou do mesmo grupo), com vínculo com a comunidade da escala, exceto o dono.
   * Sem pastoral/grupo ou sem comunidade: null (negar por padrão).
   */
  private colleaguesWhere(assignment: {
    memberId: string;
    communityPastoralId: string | null;
    pastoralGroupId: string | null;
    schedule: {
      communityId: string | null;
      deletedAt: Date | null;
      event: { communityId: string } | null;
    } | null;
  }): Prisma.PastoralMemberWhereInput | null {
    const communityId = assignment.schedule?.event?.communityId ?? assignment.schedule?.communityId ?? null;
    if (assignment.schedule?.deletedAt || !communityId) return null;
    const groupFilter = assignment.pastoralGroupId
      ? { pastoralGroupId: assignment.pastoralGroupId }
      : assignment.communityPastoralId
        ? { communityPastoralId: assignment.communityPastoralId }
        : null;
    if (!groupFilter) return null;

    return {
      ...groupFilter,
      isActive: true,
      leftAt: null,
      member: {
        id: { not: assignment.memberId },
        deletedAt: null,
        status: 'ACTIVE',
        OR: [{ communityId }, { communityLinks: { some: { communityId, isActive: true } } }],
      },
    };
  }

  /** Troca ABERTA: avisa os colegas que podem assumir (os mesmos do convite). */
  private async notifyOpenSwap(
    assignment: Parameters<SwapsService['colleaguesWhere']>[0] & { id: string },
    scheduleTitle: string | null,
    swapId: string,
  ) {
    try {
      const where = this.colleaguesWhere(assignment);
      if (!where) return;
      const memberships = await this.prisma.pastoralMember.findMany({
        where,
        select: { member: { select: { userId: true } } },
      });
      const userIds = [
        ...new Set(memberships.map((m) => m.member.userId).filter((id): id is string => !!id)),
      ];
      if (!userIds.length) return;
      await this.notificationsService.notifyUsers(
        userIds,
        NotificationType.TEAM_BROADCAST,
        'Pedido de troca de escala',
        scheduleTitle
          ? `Um colega precisa de alguém para cobrir a escala "${scheduleTitle}". Veja no app se você pode assumir.`
          : 'Um colega precisa de alguém para cobrir uma escala. Veja no app se você pode assumir.',
        this.swapPushData('swap-requested', swapId, assignment.id),
      );
    } catch (error) {
      this.logger.warn(`Aviso da troca aberta ${swapId} falhou: ${(error as Error).message}`);
    }
  }

  /**
   * Avisa um membro envolvido na troca (quem pediu, no aceite/recusa; o
   * convidado, no cancelamento). Nunca derruba a operação já concluída.
   */
  private async notifyRequester(requesterId: string, title: string, body: string, data: Record<string, unknown>) {
    try {
      const requester = await this.prisma.member.findUnique({
        where: { id: requesterId },
        select: { userId: true },
      });
      if (requester?.userId) {
        await this.notificationsService.notifyUser(requester.userId, NotificationType.TEAM_BROADCAST, title, body, data);
      }
    } catch (error) {
      this.logger.warn(`Aviso ao solicitante da troca falhou: ${(error as Error).message}`);
    }
  }

  /**
   * Coordenação com escopo sobre a atribuição: COMMUNITY_COORDINATOR+ com
   * acesso à escala; coordenador de pastoral só se COORDENA a pastoral da
   * atribuição. Fiel/voluntário: nunca. Negar por padrão.
   */
  private async canModerateAssignment(
    user: CurrentUser,
    assignment: { scheduleId: string; communityPastoralId: string | null },
  ): Promise<boolean> {
    if (!user?.id || !user.role || !isRoleAtLeast(user.role, UserRole.PASTORAL_COORDINATOR)) {
      return false;
    }
    if (user.role === UserRole.PASTORAL_COORDINATOR) {
      const coordinated = Array.isArray(user.coordinatedPastoralIds) ? user.coordinatedPastoralIds : [];
      if (!assignment.communityPastoralId || !coordinated.includes(assignment.communityPastoralId)) {
        return false;
      }
    }
    return this.hierarchyService.hasAccessToSchedule(user.id, assignment.scheduleId);
  }

  /**
   * Candidatos para o convite de troca (GET /swaps/candidates): membros ATIVOS
   * da mesma pastoral (ou do mesmo grupo) da atribuição, com vínculo com a
   * comunidade da escala, exceto o dono da atribuição. Só nome — sem contato.
   * Acesso: o dono da atribuição ou a coordenação com escopo.
   */
  async listCandidates(assignmentId: string, user: CurrentUser) {
    if (!assignmentId) throw new BadRequestException('Informe a atribuição');

    const assignment = await this.prisma.scheduleAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        memberId: true,
        scheduleId: true,
        communityPastoralId: true,
        pastoralGroupId: true,
        schedule: {
          select: { communityId: true, deletedAt: true, event: { select: { communityId: true } } },
        },
      },
    });
    if (!assignment) throw new NotFoundException('Atribuição não encontrada');

    const self = await this.resolveMember(user.id);
    const isOwner = !!self && self.id === assignment.memberId;
    if (!isOwner && !(await this.canModerateAssignment(user, assignment))) {
      throw new ForbiddenException('Você só pode convidar colegas para as suas próprias escalas');
    }

    // Sem pastoral/grupo ou sem comunidade não há a quem convidar (negar por padrão)
    const where = this.colleaguesWhere(assignment);
    if (!where) return [];

    const memberships = await this.prisma.pastoralMember.findMany({
      where,
      select: { member: { select: { id: true, fullName: true } } },
      orderBy: { member: { fullName: 'asc' } },
    });

    const seen = new Set<string>();
    const candidates: Array<{ memberId: string; fullName: string }> = [];
    for (const membership of memberships) {
      if (seen.has(membership.member.id)) continue;
      seen.add(membership.member.id);
      candidates.push({ memberId: membership.member.id, fullName: membership.member.fullName });
    }
    return candidates;
  }

  /** Comunidades onde o membro tem vínculo ativo (principal + secundárias). */
  private async memberCommunityIds(memberId: string): Promise<string[]> {
    const member = await this.prisma.member.findUnique({
      where: { id: memberId },
      select: {
        communityId: true,
        communityLinks: { where: { isActive: true }, select: { communityId: true } },
      },
    });
    if (!member) return [];
    return [
      ...new Set([member.communityId, ...member.communityLinks.map((link) => link.communityId)]),
    ];
  }

  /**
   * Escala que ainda aceita troca: não excluída, não cancelada, sem check-in e
   * antes do início EFETIVO (a Missa fixa de hoje à noite grava 00:00Z e
   * continua trocável durante o dia).
   */
  private assertScheduleOpenForSwap(
    schedule: ScheduleTimeInput & { status: ScheduleStatus; deletedAt: Date | null },
    checkedIn: boolean,
  ) {
    if (schedule.deletedAt || schedule.status === ScheduleStatus.CANCELLED) {
      throw new BadRequestException('Esta escala foi cancelada e não pode mais ser trocada');
    }
    if (checkedIn) {
      throw new BadRequestException('Esta escala já teve presença registrada e não pode mais ser trocada');
    }
    if (scheduleStart(schedule).getTime() < Date.now()) {
      throw new BadRequestException('Esta escala já começou ou já passou');
    }
  }

  /**
   * Convite direcionado: só colegas que poderiam assumir (os mesmos de
   * GET /swaps/candidates). Sem pastoral/grupo, vale o vínculo com a
   * comunidade da escala (a mesma regra do aceite).
   */
  private async assertCanBeInvited(
    assignment: Parameters<SwapsService['colleaguesWhere']>[0],
    targetMemberId: string,
  ) {
    const where = this.colleaguesWhere(assignment);
    let allowed = false;
    if (where) {
      allowed = !!(await this.prisma.pastoralMember.findFirst({
        where: { ...where, memberId: targetMemberId },
        select: { id: true },
      }));
    } else if (!assignment.communityPastoralId && !assignment.pastoralGroupId) {
      const communityId = assignment.schedule?.event?.communityId ?? assignment.schedule?.communityId ?? null;
      allowed =
        !!communityId &&
        targetMemberId !== assignment.memberId &&
        (await this.memberCommunityIds(targetMemberId)).includes(communityId);
    }
    if (!allowed) {
      throw new BadRequestException('Escolha um colega da mesma pastoral para cobrir a escala');
    }
  }

  /** Membro solicita repassar sua atribuição (direcionada a alguém ou aberta). */
  async requestSwap(
    dto: { assignmentId: string; targetMemberId?: string; message?: string },
    user: CurrentUser,
  ) {
    const requester = await this.resolveMember(user.id);
    if (!requester) throw new BadRequestException('Usuário não possui cadastro de membro');

    const assignment = await this.prisma.scheduleAssignment.findUnique({
      where: { id: dto.assignmentId },
      include: {
        schedule: {
          select: {
            date: true,
            startTime: true,
            endTime: true,
            status: true,
            deletedAt: true,
            title: true,
            communityId: true,
            event: { select: { communityId: true, startDate: true, endDate: true } },
          },
        },
      },
    });
    if (!assignment) throw new NotFoundException('Atribuição não encontrada');
    if (assignment.memberId !== requester.id) {
      throw new ForbiddenException('Você só pode pedir troca das suas próprias escalas');
    }
    this.assertScheduleOpenForSwap(assignment.schedule, assignment.checkedIn);

    // Um pedido aberto por escala: pedidos repetidos confundiam os colegas e um
    // pedido esquecido podia transferir a escala de novo depois de outro aceite
    const openSwap = await this.prisma.assignmentSwapRequest.findFirst({
      where: { assignmentId: assignment.id, status: SwapStatus.PENDING },
      select: { id: true },
    });
    if (openSwap) {
      throw new ConflictException(
        'Você já pediu troca desta escala. Cancele o pedido anterior se quiser fazer outro.',
      );
    }

    if (dto.targetMemberId) {
      await this.assertCanBeInvited(assignment, dto.targetMemberId);
    }

    const swap = await this.prisma.assignmentSwapRequest.create({
      data: {
        assignmentId: dto.assignmentId,
        requesterId: requester.id,
        targetId: dto.targetMemberId ?? null,
        message: dto.message ?? null,
      },
    });
    await this.auditService.log({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'CREATE',
      entity: 'AssignmentSwapRequest',
      entityId: swap.id,
    });

    // Notifica o convidado (troca direcionada), se houver conta de usuário
    if (dto.targetMemberId) {
      const target = await this.prisma.member.findUnique({
        where: { id: dto.targetMemberId },
        select: { userId: true },
      });
      if (target?.userId) {
        await this.notificationsService.notifyUser(
          target.userId,
          NotificationType.TEAM_BROADCAST,
          'Pedido de troca de escala',
          'Um colega pediu que você cubra uma escala. Veja no app.',
          this.swapPushData('swap-requested', swap.id, assignment.id),
        );
      }
    } else {
      await this.notifyOpenSwap(assignment, assignment.schedule.title ?? null, swap.id);
    }
    return swap;
  }

  async listMine(user: CurrentUser) {
    const member = await this.resolveMember(user.id);
    if (!member) return { requested: [], invited: [], memberId: null };

    const include = {
      assignment: {
        include: {
          // communityId (da escala ou do evento): plano por comunidade (A21)
          // startTime/endTime: escala sem evento grava `date` só-dia (00:00Z) e a hora aqui
          schedule: {
            select: {
              id: true,
              title: true,
              date: true,
              startTime: true,
              endTime: true,
              communityId: true,
              event: { select: { communityId: true } },
            },
          },
        },
      },
    };
    const linkedCommunityIds = await this.memberCommunityIds(member.id);
    // Pendentes sempre; as já resolvidas, só dos últimos 90 dias (a lista
    // é recarregada a cada abertura da tela no app)
    const recentOrPending = {
      OR: [{ status: SwapStatus.PENDING }, { createdAt: { gte: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) } }],
    };
    const [allRequested, allInvited] = await Promise.all([
      this.prisma.assignmentSwapRequest.findMany({
        where: { requesterId: member.id, ...recentOrPending },
        include,
        orderBy: { createdAt: 'desc' },
        // Os 100 mais recentes: a lista cresce a cada troca e não tem paginação
        take: 100,
      }),
      this.prisma.assignmentSwapRequest.findMany({
        where: {
          OR: [
            { targetId: member.id, ...recentOrPending },
            {
              // Trocas ABERTAS: só da mesma pastoral OU de comunidade com vínculo
              targetId: null,
              status: SwapStatus.PENDING,
              assignment: {
                OR: [
                  {
                    communityPastoral: {
                      members: { some: { memberId: member.id, isActive: true } },
                    },
                  },
                  {
                    // Sem pastoral definida: vale o vínculo com a comunidade
                    // (com pastoral, só quem participa dela pode aceitar)
                    communityPastoralId: null,
                    schedule: {
                      OR: [
                        { communityId: { in: linkedCommunityIds } },
                        { event: { communityId: { in: linkedCommunityIds } } },
                      ],
                    },
                  },
                ],
              },
            },
          ],
          NOT: { requesterId: member.id },
        },
        include,
        orderBy: { createdAt: 'desc' },
        // Os 100 mais recentes: a lista cresce a cada troca e não tem paginação
        take: 100,
      }),
    ]);

    // Rota "minhas" (A21): só as trocas de escalas de comunidade com o plano
    const swapCommunity = (swap: (typeof allRequested)[number]) =>
      swap.assignment?.schedule?.communityId ?? swap.assignment?.schedule?.event?.communityId ?? null;
    const requested = await planFilter(this.planAccess, user, allRequested, swapCommunity);
    const invited = await planFilter(this.planAccess, user, allInvited, swapCommunity);

    // Resolve os nomes (requesterId/targetId não têm relação declarada no schema)
    const memberIds = new Set<string>();
    for (const swap of [...requested, ...invited]) {
      memberIds.add(swap.requesterId);
      if (swap.targetId) memberIds.add(swap.targetId);
    }
    const names = memberIds.size
      ? await this.prisma.member.findMany({
          where: { id: { in: Array.from(memberIds) } },
          select: { id: true, fullName: true },
        })
      : [];
    const nameMap = new Map(names.map((m) => [m.id, m.fullName]));
    const decorate = (swap: (typeof requested)[number]) => ({
      ...swap,
      requesterName: nameMap.get(swap.requesterId) ?? null,
      targetName: swap.targetId ? (nameMap.get(swap.targetId) ?? null) : null,
    });

    return {
      requested: requested.map(decorate),
      invited: invited.map(decorate),
      memberId: member.id,
    };
  }

  /** O convidado aceita: valida conflito e transfere a atribuição. */
  async accept(swapId: string, user: CurrentUser, overrideConflict = false) {
    const member = await this.resolveMember(user.id);
    if (!member) throw new BadRequestException('Usuário não possui cadastro de membro');

    const swap = await this.prisma.assignmentSwapRequest.findUnique({
      where: { id: swapId },
      include: {
        assignment: {
          include: {
            schedule: { include: { event: { select: { startDate: true, endDate: true } } } },
          },
        },
      },
    });
    if (!swap) throw new NotFoundException('Pedido de troca não encontrado');
    if (swap.status !== SwapStatus.PENDING) throw new BadRequestException('Pedido não está mais pendente');
    if (swap.targetId && swap.targetId !== member.id) {
      throw new ForbiddenException('Este pedido de troca é direcionado a outro membro');
    }
    if (swap.requesterId === member.id) {
      throw new BadRequestException('Você não pode aceitar seu próprio pedido');
    }
    if (swap.assignment.memberId !== swap.requesterId) {
      throw new ConflictException('Esta escala já mudou de dono. O pedido de troca não vale mais.');
    }
    this.assertScheduleOpenForSwap(swap.assignment.schedule, swap.assignment.checkedIn);

    // Conflito: o novo membro já está escalado nesta mesma escala?
    const existing = await this.prisma.scheduleAssignment.findFirst({
      where: { scheduleId: swap.assignment.scheduleId, memberId: member.id },
    });
    if (existing) throw new BadRequestException('Você já está escalado nesta escala');

    // Sem pastoral na atribuição: exige vínculo ativo com a comunidade da escala
    if (!swap.assignment.communityPastoralId) {
      const schedule = swap.assignment.schedule as any;
      let scheduleCommunityId: string | null = schedule.communityId ?? null;
      if (!scheduleCommunityId && schedule.eventId) {
        const event = await this.prisma.event.findUnique({
          where: { id: schedule.eventId },
          select: { communityId: true },
        });
        scheduleCommunityId = event?.communityId ?? null;
      }
      if (scheduleCommunityId) {
        const allowed = (await this.memberCommunityIds(member.id)).includes(scheduleCommunityId);
        if (!allowed) {
          throw new ForbiddenException(
            'Esta troca é de uma comunidade com a qual você não tem vínculo',
          );
        }
      }
    }

    // O aceitante precisa participar da pastoral da atribuição (quando houver)
    if (swap.assignment.communityPastoralId) {
      const pastoralMember = await this.prisma.pastoralMember.findFirst({
        where: {
          memberId: member.id,
          communityPastoralId: swap.assignment.communityPastoralId,
          isActive: true,
        },
      });
      if (!pastoralMember) {
        throw new BadRequestException(
          'Você não participa da pastoral desta escala, então não pode assumir esta função',
        );
      }
    }

    // Conflito GLOBAL: o aceitante já serve em outra escala no mesmo dia/horário?
    const conflicts = await this.conflictsService.findConflicts(
      [member.id],
      swap.assignment.scheduleId,
    );
    if (conflicts.length > 0 && !overrideConflict) {
      throw new ConflictException({
        message: this.conflictsService.summarize(conflicts),
        code: 'GLOBAL_CONFLICT',
        conflicts,
      });
    }

    // Compare-and-set: dois aceites (ou aceite e cancelamento) quase juntos não
    // tiram ninguém da escala em silêncio — o segundo recebe 409 e nada muda
    const resolvedAt = new Date();
    const resolved = await this.prisma.$transaction(async (prisma) => {
      const closed = await prisma.assignmentSwapRequest.updateMany({
        where: { id: swapId, status: SwapStatus.PENDING },
        data: { status: SwapStatus.ACCEPTED, resolvedAt },
      });
      if (closed.count === 0) {
        throw new ConflictException('Pedido não está mais pendente');
      }
      const moved = await prisma.scheduleAssignment.updateMany({
        where: { id: swap.assignmentId, memberId: swap.requesterId, checkedIn: false },
        data: { memberId: member.id, status: 'PENDING', respondedAt: null, respondedByUserId: null },
      });
      if (moved.count === 0) {
        throw new ConflictException('Esta escala já mudou de dono. O pedido de troca não vale mais.');
      }
      // Outros pedidos abertos da mesma atribuição perdem o sentido
      await prisma.assignmentSwapRequest.updateMany({
        where: { assignmentId: swap.assignmentId, status: SwapStatus.PENDING, id: { not: swapId } },
        data: { status: SwapStatus.CANCELLED, resolvedAt },
      });
      return prisma.assignmentSwapRequest.findUnique({ where: { id: swapId } });
    });

    await this.auditService.log({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'UPDATE',
      entity: 'AssignmentSwapRequest',
      entityId: swapId,
      metadata: {
        accepted: true,
        newMemberId: member.id,
        ...(conflicts.length > 0 ? { conflictOverridden: true } : {}),
      },
    });

    const scheduleTitle = swap.assignment.schedule?.title;
    await this.notifyRequester(
      swap.requesterId,
      'Sua troca de escala foi aceita',
      `${member.fullName || 'Um colega'} assumiu ${scheduleTitle ? `a escala "${scheduleTitle}"` : 'a sua escala'}. Você não está mais escalado(a) nela.`,
      this.swapPushData('swap-accepted', swapId, swap.assignmentId),
    );
    await this.notifyCoordinationOfSwap(swap.assignment, member.fullName, swap.requesterId, member.id, swapId);
    return resolved;
  }

  /**
   * Avisa a coordenação de que a pessoa escalada mudou: coordenador(es)
   * vigente(s) da pastoral da atribuição ou, sem eles, os coordenadores da
   * comunidade (mesma regra do aviso de recusa). Nunca derruba o aceite.
   */
  private async notifyCoordinationOfSwap(
    assignment: {
      communityPastoralId: string | null;
      schedule: { title: string; communityId: string | null; eventId: string | null };
    },
    newMemberName: string,
    requesterId: string,
    newMemberId: string,
    swapId: string,
  ) {
    try {
      let userIds: string[] = [];
      if (assignment.communityPastoralId) {
        const coordinators = await this.prisma.pastoralCoordinator.findMany({
          where: { communityPastoralId: assignment.communityPastoralId, isCurrent: true },
          select: { member: { select: { userId: true } } },
        });
        userIds = coordinators.map((c) => c.member.userId).filter((id): id is string => !!id);
      }
      if (!userIds.length) {
        let communityId = assignment.schedule.communityId;
        if (!communityId && assignment.schedule.eventId) {
          const event = await this.prisma.event.findUnique({
            where: { id: assignment.schedule.eventId },
            select: { communityId: true },
          });
          communityId = event?.communityId ?? null;
        }
        if (communityId) {
          const communityCoordinators = await this.prisma.user.findMany({
            where: { communityId, role: UserRole.COMMUNITY_COORDINATOR, isActive: true },
            select: { id: true },
          });
          userIds = communityCoordinators.map((u) => u.id);
        }
      }
      // Quem pediu e quem assumiu já sabem da troca
      const involved = await this.prisma.member.findMany({
        where: { id: { in: [requesterId, newMemberId] } },
        select: { userId: true, fullName: true, id: true },
      });
      const involvedUserIds = new Set(involved.map((m) => m.userId).filter(Boolean));
      const recipients = [...new Set(userIds)].filter((id) => !involvedUserIds.has(id));
      if (!recipients.length) return;
      const requesterName = involved.find((m) => m.id === requesterId)?.fullName || 'um colega';
      await this.notificationsService.notifyUsers(
        recipients,
        NotificationType.TEAM_BROADCAST,
        'Troca de escala',
        `${newMemberName || 'Um colega'} assumiu a escala "${assignment.schedule.title}" no lugar de ${requesterName}.`,
        { type: NotificationType.TEAM_BROADCAST, kind: 'swap-accepted', swapId },
      );
    } catch (error) {
      this.logger.warn(`Aviso da troca ${swapId} à coordenação falhou: ${(error as Error).message}`);
    }
  }

  /**
   * Fecha o pedido só se ainda estiver PENDENTE (compare-and-set): um aceite
   * concorrente não pode ser sobrescrito por recusa/cancelamento.
   */
  private async closePending(swapId: string, status: SwapStatus) {
    const { count } = await this.prisma.assignmentSwapRequest.updateMany({
      where: { id: swapId, status: SwapStatus.PENDING },
      data: { status, resolvedAt: new Date() },
    });
    if (count === 0) throw new BadRequestException('Pedido não está mais pendente');
    return this.prisma.assignmentSwapRequest.findUnique({ where: { id: swapId } });
  }

  /**
   * Recusa: só pedido PENDENTE; quem recusa é o convidado (troca direcionada)
   * ou a coordenação com escopo. Troca ABERTA não tem convidado — antes,
   * qualquer logado a "recusava" e o pedido sumia para todos.
   */
  async reject(swapId: string, user: CurrentUser) {
    const swap = await this.prisma.assignmentSwapRequest.findUnique({
      where: { id: swapId },
      include: { assignment: { select: { scheduleId: true, communityPastoralId: true } } },
    });
    if (!swap) throw new NotFoundException('Pedido de troca não encontrado');
    if (swap.status !== SwapStatus.PENDING) throw new BadRequestException('Pedido não está mais pendente');

    const member = await this.resolveMember(user.id);
    const isTarget = !!swap.targetId && !!member && swap.targetId === member.id;
    if (!isTarget && !(await this.canModerateAssignment(user, swap.assignment))) {
      throw new ForbiddenException(
        swap.targetId
          ? 'Somente o convidado ou a coordenação pode recusar este pedido'
          : 'Troca aberta: basta não assumir a escala. Somente a coordenação pode encerrar o pedido',
      );
    }

    const resolved = await this.closePending(swapId, SwapStatus.REJECTED);
    await this.auditService.log({
      actor: { id: user.id, email: user.email, role: user.role },
      action: 'UPDATE',
      entity: 'AssignmentSwapRequest',
      entityId: swapId,
      metadata: { rejected: true, byTarget: isTarget },
    });

    await this.notifyRequester(
      swap.requesterId,
      'Pedido de troca de escala encerrado',
      isTarget
        ? 'O colega convidado não pode cobrir a sua escala. Você continua escalado(a).'
        : 'A coordenação encerrou o seu pedido de troca. Você continua escalado(a).',
      this.swapPushData('swap-rejected', swapId, swap.assignmentId),
    );
    return resolved;
  }

  async cancel(swapId: string, user: CurrentUser) {
    const member = await this.resolveMember(user.id);
    const swap = await this.prisma.assignmentSwapRequest.findUnique({ where: { id: swapId } });
    if (!swap) throw new NotFoundException('Pedido de troca não encontrado');
    if (!member || swap.requesterId !== member.id) {
      throw new ForbiddenException('Só o solicitante pode cancelar');
    }
    if (swap.status !== SwapStatus.PENDING) throw new BadRequestException('Pedido não está mais pendente');
    const resolved = await this.closePending(swapId, SwapStatus.CANCELLED);

    // Troca direcionada: o convidado não precisa mais responder
    if (swap.targetId) {
      await this.notifyRequester(
        swap.targetId,
        'Pedido de troca cancelado',
        `${member.fullName || 'O colega'} cancelou o pedido para você cobrir a escala. Nada muda para você.`,
        this.swapPushData('swap-cancelled', swapId, swap.assignmentId),
      );
    }
    return resolved;
  }
}
