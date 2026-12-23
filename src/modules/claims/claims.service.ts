import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import {
  ClaimVerificationMethod,
  LeadStatus,
  NotificationType,
  ParishClaimStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../../common/audit.service';
import { runExclusiveJob } from '../../common/scheduled-job-lock';
import { UsersService } from '../users/users.service';
import { InvitesService } from '../invites/invites.service';
import { inviteStatus, inviteStatusWhere, publicWebBase, TECHNICAL_EMAIL_DOMAIN } from '../invites/invite-token';
import { MessagingService } from '../messaging/messaging.service';
import { EmailService } from '../messaging/email.service';
import { isProductionEnv, maskEmail, maskPhone, normalizeBrazilianPhone } from '../messaging/log-mask';
import { NotificationsService } from '../notifications/notifications.service';
import { PlanAccessService } from '../plans/plan-access.service';
import { ProductEventsService } from '../product-events/product-events.service';
import { DEFAULT_TRIAL_DAYS } from '../plans/plan-transitions';
import { emailInsensitive, normalizeEmail } from '../auth/email-lookup';
import { CLAIMS_PAGE_MAX, CreateClaimDto, ReviewClaimDto } from './dto/claims.dto';
import {
  CLAIM_CODE_MAX_ATTEMPTS,
  CLAIM_CODE_MAX_SENDS,
  CLAIM_CODE_MAX_SENDS_PER_PARISH_24H,
  claimCodeMatches,
  generateClaimCode,
  hashClaimCode,
  isBrazilianMobile,
  isClaimCodeExpired,
  looksLikeEmail,
} from './claim-code';

export type ClaimChannel = 'PHONE' | 'EMAIL';

/** Pedidos com o mesmo e-mail em 24 h (qualquer paróquia) — freio durável, além do limite por IP. */
export const CLAIM_MAX_PER_EMAIL_24H = 5;

/**
 * Avisos de pedido novo (S14): a administração atual de uma paróquia gerida
 * recebe no máximo UM aviso por paróquia nesta janela (antifraude) — os
 * pedidos seguintes da mesma paróquia ficam só na fila. Durável: a decisão
 * conta os pedidos já gravados (sob trava por paróquia), não a memória do processo.
 */
export const CLAIM_ALERT_WINDOW_HOURS = 24;
/**
 * A plataforma é avisada de TODO pedido novo, agregado ("N pedidos
 * aguardando"): no máximo um aviso nesta janela, qualquer que seja a
 * paróquia. O pedido que chega dentro da janela é avisado pela rotina
 * `claims-platform-alert` (BENT-01) — nunca fica sem aviso.
 */
export const CLAIM_PLATFORM_ALERT_MINUTES = 15;
/** `data.kind` do aviso agregado à plataforma (é por ele que a janela acima é conferida). */
export const CLAIM_PLATFORM_ALERT_KIND = 'PARISH_CLAIM_QUEUE';

const OPEN_STATUSES: ParishClaimStatus[] = [ParishClaimStatus.PENDING, ParishClaimStatus.VERIFIED];
/** Pedidos cujos dados pessoais podem ser apagados (DELETE /platform/claims/:id). */
const ANONYMIZABLE_STATUSES: ParishClaimStatus[] = [ParishClaimStatus.REJECTED, ParishClaimStatus.CANCELED];
/** O que fica no lugar do nome de quem pediu depois de apagar os dados (LGPD). */
export const CLAIM_REMOVED_NAME = 'Dados removidos';
const DAY_MS = 24 * 3600 * 1000;

/** Campos da reivindicação para o painel da plataforma — nunca o hash do código. */
const CLAIM_SELECT = {
  id: true,
  parishId: true,
  communityId: true,
  userId: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  message: true,
  evidenceUrl: true,
  method: true,
  codeSentTo: true,
  codeSentAt: true,
  codeAttempts: true,
  verifiedAt: true,
  status: true,
  reviewedByUserId: true,
  reviewedAt: true,
  reviewNote: true,
  grantedUserId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ParishClaimSelect;

type ClaimRow = Prisma.ParishClaimGetPayload<{ select: typeof CLAIM_SELECT }>;

type OfficialParish = {
  id: string;
  name: string;
  city: string;
  state: string;
  dioceseId: string;
  phone: string | null;
  email: string | null;
  managedAt: Date | null;
  diocese: { name: string } | null;
};

/**
 * "Esta paróquia é minha" (C1 — saas-implantacao-02 / ux-acesso-24).
 * Sempre aprovada pelo SYSTEM_ADMIN; o código no contato OFICIAL do território
 * é só evidência (VERIFIED). A aprovação promove a conta de quem pediu (ou
 * cria um convite de titular), marca a paróquia como gerida e fecha o lead.
 * A paróquia aprovada entra no PLANO GRÁTIS: o teste de 30 dias deixou de ser
 * automático (11/11/2026) — é pedido uma vez pelo botão em Plano e assinatura
 * (POST /billing/trial).
 */
@Injectable()
export class ClaimsService {
  private readonly logger = new Logger(ClaimsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly audit: AuditService,
    private readonly users: UsersService,
    private readonly invites: InvitesService,
    private readonly messaging: MessagingService,
    private readonly email: EmailService,
    private readonly notifications: NotificationsService,
    // Global (PlansModule). Sem uso desde que a aprovação deixou de iniciar teste;
    // mantido para não mudar a assinatura do construtor (specs/DI)
    @Optional() private readonly planAccess?: PlanAccessService,
    // Funil de implantação (BENT-14); opcional para as specs
    @Optional() private readonly productEvents?: ProductEventsService,
  ) {}

  private get codeSecret(): string {
    return (
      this.config.get<string>('AUDIT_PSEUDONYM_KEY') || this.config.get<string>('JWT_SECRET') || 'parish-claim-code'
    );
  }

  // ------------------------------------------------------------------
  // Público
  // ------------------------------------------------------------------

  /** GET /public/parishes/:parishId/claim-info — sem dado pessoal (contato oficial mascarado). */
  async claimInfo(parishId: string) {
    const parish = await this.loadParish(parishId);
    const managed = await this.isManaged(parish);
    const official = this.officialContacts(parish);
    return {
      parishId: parish.id,
      parishName: parish.name,
      city: parish.city,
      state: parish.state,
      diocese: parish.diocese?.name ?? null,
      managed,
      officialPhoneMasked: official.phone ? maskPhone(official.phone) : null,
      officialEmailMasked: official.email ? maskEmail(official.email) : null,
      canVerifyBy: this.availableChannels(official),
    };
  }

  /**
   * POST /public/parishes/:parishId/claims. Sem login; com Bearer, grava a
   * conta de quem pediu (a aprovação promove ESSA conta). Cria o Lead
   * (source CLAIM) e avisa o SYSTEM_ADMIN. Paróquia já gerida: aceita, mas a
   * fila mostra `managed: true` e a administração atual é avisada (sem dados
   * de quem pediu).
   */
  async create(parishId: string, dto: CreateClaimDto, actor: any | null) {
    const parish = await this.loadParish(parishId);

    let communityId: string | null = null;
    if (dto.communityId?.trim()) {
      const community = await this.prisma.community.findFirst({
        where: {
          id: dto.communityId.trim(),
          parishId: parish.id,
          deletedAt: null,
        },
        select: { id: true },
      });
      if (!community) throw new BadRequestException('A comunidade informada não é desta paróquia');
      communityId = community.id;
    }

    const email = normalizeEmail(dto.email);
    let phone: string | null = null;
    if (dto.phone?.trim()) {
      phone = normalizeBrazilianPhone(dto.phone);
      if (!phone)
        throw new BadRequestException('Celular inválido — informe o DDD e o número, por exemplo (42) 99999-8888');
    }

    const since = new Date(Date.now() - DAY_MS);
    const recentByEmail = await this.prisma.parishClaim.count({
      where: { email: emailInsensitive(email), createdAt: { gte: since } },
    });
    if (recentByEmail >= CLAIM_MAX_PER_EMAIL_24H) {
      throw new HttpException(
        'Recebemos muitos pedidos com este e-mail hoje. Aguarde a nossa resposta ou tente amanhã.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const open = await this.prisma.parishClaim.findFirst({
      where: {
        parishId: parish.id,
        email: emailInsensitive(email),
        status: { in: OPEN_STATUSES },
      },
      select: { id: true },
    });
    if (open) {
      throw new ConflictException(
        'Já existe um pedido em análise com este e-mail para esta paróquia. A equipe do Parish vai responder no seu e-mail.',
      );
    }

    const managed = await this.isManaged(parish);
    const now = new Date();
    const { claim, firstInWindow } = await this.prisma.$transaction(async (tx) => {
      // Trava por paróquia: dois pedidos simultâneos não "são o primeiro" juntos
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`parish:claim-alert:${parish.id}`}))::text`;
      const recentForParish = await tx.parishClaim.count({
        where: {
          parishId: parish.id,
          createdAt: { gte: new Date(now.getTime() - CLAIM_ALERT_WINDOW_HOURS * 3600_000) },
        },
      });
      const created = await tx.parishClaim.create({
        data: {
          parishId: parish.id,
          communityId,
          userId: actor?.id ?? null,
          name: dto.name.trim(),
          email,
          phone,
          role: dto.role.trim(),
          message: dto.message?.trim() || null,
          evidenceUrl: dto.evidenceUrl?.trim() || null,
          method: dto.evidenceUrl ? ClaimVerificationMethod.DOCUMENT : ClaimVerificationMethod.MANUAL,
        },
        select: { id: true },
      });
      // Lead criado aqui (o módulo de leads é de outro agente): funil comercial com consentimento
      await tx.lead.create({
        data: {
          source: 'CLAIM',
          name: dto.name.trim(),
          email,
          phone,
          role: dto.role.trim(),
          parishName: parish.name,
          city: parish.city,
          state: parish.state,
          parishId: parish.id,
          communityId,
          message: dto.message?.trim() || null,
          consentAt: now,
        },
        select: { id: true },
      });
      return { claim: created, firstInWindow: recentForParish === 0 };
    });

    await this.audit.log({
      actor: actor?.id ? { id: actor.id, role: actor.role } : null,
      action: 'CREATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      after: {
        parishId: parish.id,
        communityId,
        role: dto.role.trim(),
        managed,
        email,
        phone,
      },
    });

    this.productEvents?.record('claim_sent', 'web', { userId: actor?.id ?? null, role: actor?.role ?? null }, communityId);

    // Plataforma: todo pedido (agregado a cada 15 min; o reenvio depois de uma
    // recusa também). Gestão atual: só o 1º pedido da paróquia em 24 h (S14)
    void this.alertPlatform(parish, claim.id, managed).catch(() => undefined);
    if (firstInWindow && managed) void this.alertCurrentAdmins(parish).catch(() => undefined);

    return {
      claimId: claim.id,
      canVerifyBy: this.availableChannels(this.officialContacts(parish)),
      // true = o pedido ficou ligado à conta logada: aprovado, ESSA conta passa
      // a administrar (sem convite). A tela final usa isto (WPUB-19)
      accountLinked: !!actor?.id,
    };
  }

  /**
   * POST /public/claims/:claimId/send-code — código de 6 dígitos ao contato
   * OFICIAL (hash no banco, 3 envios por pedido, expira em 30 min). Sem o
   * canal configurado (SMS em produção, SMTP) → 503 explicado.
   */
  async sendCode(claimId: string, channel: ClaimChannel) {
    const claim = await this.prisma.parishClaim.findUnique({
      where: { id: claimId },
      select: { id: true, status: true, parishId: true, codeAttempts: true },
    });
    if (!claim) throw new NotFoundException('Pedido não encontrado');
    if (claim.status === ParishClaimStatus.VERIFIED) {
      throw new ConflictException('Este pedido já foi confirmado. Agora é só aguardar a análise da equipe do Parish.');
    }
    if (claim.status !== ParishClaimStatus.PENDING) {
      throw new ConflictException('Este pedido já foi analisado.');
    }
    if (claim.codeAttempts >= CLAIM_CODE_MAX_ATTEMPTS) {
      throw new HttpException(
        'As tentativas de código acabaram. A equipe do Parish vai conferir o seu pedido de outra forma.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const parish = await this.loadParish(claim.parishId);
    const official = this.officialContacts(parish);
    const destination = channel === 'PHONE' ? official.phone : official.email;
    if (!destination) {
      throw new BadRequestException(
        channel === 'PHONE'
          ? 'A paróquia não tem um celular oficial no cadastro. Use o e-mail oficial ou aguarde a análise da equipe do Parish.'
          : 'A paróquia não tem um e-mail oficial no cadastro. Use o celular oficial ou aguarde a análise da equipe do Parish.',
      );
    }
    if (!this.channelConfigured(channel)) {
      throw new ServiceUnavailableException(
        channel === 'PHONE'
          ? 'O envio de SMS está indisponível no momento. Use o e-mail oficial da paróquia ou aguarde: a equipe do Parish confere o seu pedido mesmo sem o código.'
          : 'O envio de e-mail está indisponível no momento. Use o celular oficial da paróquia ou aguarde: a equipe do Parish confere o seu pedido mesmo sem o código.',
      );
    }

    const code = generateClaimCode();
    const sentTo = channel === 'PHONE' ? maskPhone(destination) : maskEmail(destination);
    const now = new Date();

    // Trava por paróquia: a soma dos envios da paróquia e o incremento do
    // pedido não se cruzam com outro envio simultâneo (do mesmo pedido ou não)
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`parish:claim-code:${claim.parishId}`}))::text`;
      const parishSends = await tx.parishClaim.aggregate({
        where: { parishId: claim.parishId, codeSentAt: { gte: new Date(now.getTime() - DAY_MS) } },
        _sum: { codeSends: true },
      });
      if ((parishSends._sum.codeSends ?? 0) >= CLAIM_CODE_MAX_SENDS_PER_PARISH_24H) {
        throw new HttpException(
          'O contato oficial desta paróquia já recebeu muitos códigos hoje. Tente amanhã ou aguarde a análise da equipe do Parish.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      // Incremento condicional: o 4º envio do pedido não passa
      const { count } = await tx.parishClaim.updateMany({
        where: { id: claim.id, status: ParishClaimStatus.PENDING, codeSends: { lt: CLAIM_CODE_MAX_SENDS } },
        data: {
          codeSends: { increment: 1 },
          codeHash: hashClaimCode(this.codeSecret, claim.id, code),
          codeSentTo: sentTo,
          codeSentAt: now,
          method: channel === 'PHONE' ? ClaimVerificationMethod.PHONE_CODE : ClaimVerificationMethod.EMAIL_CODE,
        },
      });
      if (count === 0) {
        const current = await tx.parishClaim.findUnique({ where: { id: claim.id }, select: { status: true } });
        if (current?.status !== ParishClaimStatus.PENDING) throw new ConflictException('Este pedido já foi analisado.');
        throw new HttpException(
          'Já enviamos 3 códigos para este pedido. Use o último código recebido ou aguarde a análise da equipe do Parish.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    });

    // Trilha (não é contador)
    await this.audit.log({
      action: 'UPDATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      metadata: { codeSent: true, channel, parishId: claim.parishId },
    });
    await this.deliverCode(channel, destination, parish.name, code);
    return { sentTo };
  }

  /** POST /public/claims/:claimId/verify — 5 tentativas no total; acerto → VERIFIED (ainda aguarda aprovação). */
  async verifyCode(claimId: string, code: string) {
    const claim = await this.prisma.parishClaim.findUnique({
      where: { id: claimId },
      select: {
        id: true,
        status: true,
        codeHash: true,
        codeSentAt: true,
        codeAttempts: true,
      },
    });
    if (!claim) throw new NotFoundException('Pedido não encontrado');
    if (claim.status === ParishClaimStatus.VERIFIED) return { status: ParishClaimStatus.VERIFIED };
    if (claim.status !== ParishClaimStatus.PENDING) throw new ConflictException('Este pedido já foi analisado.');
    if (!claim.codeHash || !claim.codeSentAt) {
      throw new BadRequestException('Peça o código primeiro.');
    }
    if (isClaimCodeExpired(claim.codeSentAt)) {
      throw new BadRequestException('O código venceu (vale 30 minutos). Peça um código novo.');
    }

    // Conta a tentativa ANTES de conferir, com gravação condicional: tentativas
    // em paralelo não passam do limite
    const { count } = await this.prisma.parishClaim.updateMany({
      where: {
        id: claim.id,
        status: ParishClaimStatus.PENDING,
        codeAttempts: { lt: CLAIM_CODE_MAX_ATTEMPTS },
      },
      data: { codeAttempts: { increment: 1 } },
    });
    if (count === 0) {
      throw new HttpException(
        'As tentativas de código acabaram. A equipe do Parish vai conferir o seu pedido de outra forma.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!claimCodeMatches(this.codeSecret, claim.id, code, claim.codeHash)) {
      const left = Math.max(0, CLAIM_CODE_MAX_ATTEMPTS - (claim.codeAttempts + 1));
      throw new BadRequestException(
        left > 0
          ? `Código incorreto. ${left === 1 ? 'Resta 1 tentativa' : `Restam ${left} tentativas`}.`
          : 'Código incorreto. As tentativas acabaram — a equipe do Parish vai conferir o seu pedido de outra forma.',
      );
    }

    const verified = await this.prisma.parishClaim.updateMany({
      where: {
        id: claim.id,
        status: ParishClaimStatus.PENDING,
        codeHash: claim.codeHash,
      },
      data: {
        status: ParishClaimStatus.VERIFIED,
        verifiedAt: new Date(),
        codeHash: null,
      },
    });
    if (verified.count === 0) {
      const now = await this.prisma.parishClaim.findUnique({
        where: { id: claim.id },
        select: { status: true },
      });
      if (now?.status === ParishClaimStatus.VERIFIED) return { status: ParishClaimStatus.VERIFIED };
      throw new ConflictException('O pedido mudou agora há pouco. Peça um código novo.');
    }
    await this.audit.log({
      action: 'UPDATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      metadata: { verified: true },
    });
    return { status: ParishClaimStatus.VERIFIED };
  }

  // ------------------------------------------------------------------
  // Plataforma (SYSTEM_ADMIN)
  // ------------------------------------------------------------------

  /**
   * GET /platform/claims?status=&search=&limit=&offset= — fila de
   * reivindicações em páginas, com o total (WPLA-13). Em análise
   * (PENDING/VERIFIED): do mais antigo para o mais novo — quem espera há mais
   * tempo nunca fica de fora da página; demais situações: mais novos primeiro.
   */
  async list(query: { status?: ParishClaimStatus; search?: string; limit?: number; offset?: number } = {}) {
    const and: Prisma.ParishClaimWhereInput[] = [];
    if (query.status) and.push({ status: query.status });
    const search = String(query.search ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (search) {
      const digits = search.replace(/\D/g, '');
      and.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { parish: { name: { contains: search, mode: 'insensitive' } } },
          { parish: { city: { contains: search, mode: 'insensitive' } } },
          ...(digits.length >= 4 ? [{ phone: { contains: digits } }] : []),
        ],
      });
    }
    const where: Prisma.ParishClaimWhereInput = and.length ? { AND: and } : {};
    const limit = Math.min(Math.max(Math.trunc(Number(query.limit) || CLAIMS_PAGE_MAX), 1), CLAIMS_PAGE_MAX);
    const offset = Math.max(Math.trunc(Number(query.offset) || 0), 0);
    const oldestFirst = !!query.status && OPEN_STATUSES.includes(query.status);

    const [rows, total] = await Promise.all([
      this.prisma.parishClaim.findMany({
        where,
        orderBy: { createdAt: oldestFirst ? 'asc' : 'desc' },
        take: limit,
        skip: offset,
        select: {
          ...CLAIM_SELECT,
          parish: {
            select: {
              id: true,
              name: true,
              city: true,
              state: true,
              phone: true,
              email: true,
              managedAt: true,
              diocese: { select: { id: true, name: true } },
            },
          },
        },
      }),
      this.prisma.parishClaim.count({ where }),
    ]);

    const parishIds = [...new Set(rows.map((row) => row.parishId))];
    const userIds = [
      ...new Set(rows.flatMap((row) => [row.userId, row.grantedUserId]).filter((id): id is string => !!id)),
    ];
    const [admins, accounts, invites, pendingHolders] = await Promise.all([
      this.prisma.user.groupBy({
        by: ['parishId'],
        where: {
          role: UserRole.PARISH_ADMIN,
          parishId: { in: parishIds },
          isActive: true,
          anonymizedAt: null,
        },
        _count: { _all: true },
      }),
      this.prisma.user.findMany({
        where: { id: { in: userIds } },
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          parishId: true,
          isActive: true,
        },
      }),
      // Convite de titular da aprovação sem conta: mesma paróquia + e-mail do pedido
      this.prisma.userInvite.findMany({
        where: {
          holder: true,
          parishId: { in: parishIds },
          email: { in: [...new Set(rows.map((row) => row.email.toLowerCase()))] },
        },
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          parishId: true,
          email: true,
          acceptedAt: true,
          revokedAt: true,
          expiresAt: true,
          lastSentAt: true,
        },
      }),
      this.pendingHolderClaims(this.prisma, parishIds),
    ]);
    const adminCount = new Map(admins.map((row) => [row.parishId, row._count._all]));
    const accountById = new Map(accounts.map((row) => [row.id, row]));
    // O mais recente vence (ordem crescente: a última gravação fica no mapa)
    const inviteKey = (parishId: string | null, email: string | null) =>
      `${parishId}|${String(email ?? '').toLowerCase()}`;
    const inviteByClaim = new Map(invites.map((row) => [inviteKey(row.parishId, row.email), row]));

    const items = rows.map((row) => {
      // Só pedidos aprovados sem conta geram convite
      const invite =
        row.status === ParishClaimStatus.APPROVED && !row.userId
          ? inviteByClaim.get(inviteKey(row.parishId, row.email))
          : undefined;
      const parishAdmins = adminCount.get(row.parishId) ?? 0;
      // Outro pedido da paróquia já aprovado, com o convite de titular à espera do aceite
      const pendingHolderInvite = (pendingHolders.get(row.parishId) ?? []).some((claimId) => claimId !== row.id);
      return {
        ...row,
        parish: {
          id: row.parish.id,
          name: row.parish.name,
          city: row.parish.city,
          state: row.parish.state,
          diocese: row.parish.diocese?.name ?? null,
          officialPhone: row.parish.phone,
          officialEmail: row.parish.email,
          managedAt: row.parish.managedAt,
          activeParishAdmins: parishAdmins,
        },
        // Paróquia já gerida (ou com administração ativa, ou com titular a caminho): revisar com cuidado
        managed: !!row.parish.managedAt || parishAdmins > 0 || pendingHolderInvite,
        pendingHolderInvite,
        account: row.userId ? (accountById.get(row.userId) ?? null) : null,
        grantedAccount: row.grantedUserId ? (accountById.get(row.grantedUserId) ?? null) : null,
        invite: invite
          ? {
              id: invite.id,
              status: inviteStatus(invite),
              expiresAt: invite.expiresAt,
              lastSentAt: invite.lastSentAt,
            }
          : null,
      };
    });
    return { items, total, limit, offset };
  }

  /**
   * PATCH /platform/claims/:id — APPROVE ou REJECT (só pedidos PENDING/VERIFIED;
   * troca condicional: dois cliques não aprovam duas vezes). REJECT num pedido
   * já APROVADO desfaz a aprovação (S12: pedido fraudulento descoberto depois).
   */
  async review(id: string, dto: ReviewClaimDto, reviewer: { id: string; email?: string; role?: string }) {
    const claim = await this.prisma.parishClaim.findUnique({
      where: { id },
      select: CLAIM_SELECT,
    });
    if (!claim) throw new NotFoundException('Pedido não encontrado');
    if (claim.status === ParishClaimStatus.APPROVED && dto.action === 'REJECT') {
      return this.undoApproval(claim, dto.note?.trim() || null, reviewer);
    }
    if (!OPEN_STATUSES.includes(claim.status)) {
      throw new ConflictException('Este pedido já foi analisado.');
    }
    const note = dto.note?.trim() || null;
    if (dto.action === 'REJECT') return this.reject(claim, note, reviewer);
    return this.approve(claim, note, reviewer);
  }

  private async reject(claim: ClaimRow, note: string | null, reviewer: { id: string; email?: string; role?: string }) {
    const now = new Date();
    const { count } = await this.prisma.parishClaim.updateMany({
      where: { id: claim.id, status: { in: OPEN_STATUSES } },
      data: {
        status: ParishClaimStatus.REJECTED,
        reviewedByUserId: reviewer.id,
        reviewedAt: now,
        reviewNote: note,
      },
    });
    if (count === 0) throw new ConflictException('Este pedido já foi analisado.');

    await this.audit.log({
      actor: { id: reviewer.id, email: reviewer.email, role: reviewer.role },
      action: 'UPDATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      before: { status: claim.status },
      after: { status: ParishClaimStatus.REJECTED },
    });

    const parish = await this.prisma.parish.findUnique({
      where: { id: claim.parishId },
      select: { name: true },
    });
    const title = 'Pedido de gestão não aprovado';
    // A nota da recusa vai para quem pediu (o painel avisa que ela é enviada)
    const body =
      `O seu pedido para administrar a ${parish?.name ?? 'paróquia'} no Parish não foi aprovado.` +
      (note ? `\n\nMotivo: ${note}` : '') +
      `\n\nSe quiser, ${this.supportHint()} ou envie um novo pedido com um documento que comprove a sua função.`;
    const emailSent = await this.email.trySend(claim.email, title, body).catch(() => false);
    if (claim.userId) {
      void this.notifications
        // O e-mail já saiu acima: sem e-mail/SMS de reserva (S2)
        .notifyUser(
          claim.userId,
          NotificationType.TEAM_BROADCAST,
          title,
          body,
          { kind: 'PARISH_CLAIM', claimId: claim.id },
          // Decisão sobre o pedido: o opt-out de comunicações não corta (BENT-15)
          { skipFallback: true, essential: true },
        )
        .catch(() => undefined);
    }

    const updated = await this.prisma.parishClaim.findUnique({
      where: { id: claim.id },
      select: CLAIM_SELECT,
    });
    return {
      claim: updated,
      action: 'REJECT' as const,
      // false = nada chegou a quem pediu: o painel oferece o aviso manual com `noticeText`
      notified: emailSent || !!claim.userId,
      emailSent,
      noticeText: body,
    };
  }

  /**
   * Desfaz uma aprovação (S12): o pedido vira REJECTED e o convite de titular
   * ainda PENDENTE nascido dele (mesma paróquia + e-mail do pedido) é revogado
   * na mesma transação — o aceite concorrente encontra o convite cancelado.
   * Conta que JÁ recebeu a gestão não é rebaixada aqui (papel/sessões são da
   * tela de Usuários): a resposta traz `grantedUserId` e o aviso. Nada é
   * apagado (paróquia gerida, testes e dados ficam como estão).
   */
  private async undoApproval(
    claim: ClaimRow,
    note: string | null,
    reviewer: { id: string; email?: string; role?: string },
  ) {
    const now = new Date();
    const revokedInvites = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.parishClaim.updateMany({
        where: { id: claim.id, status: ParishClaimStatus.APPROVED },
        data: {
          status: ParishClaimStatus.REJECTED,
          reviewedByUserId: reviewer.id,
          reviewedAt: now,
          reviewNote: note,
        },
      });
      if (count === 0) throw new ConflictException('O pedido mudou agora há pouco — atualize a fila.');
      const revoked = await tx.userInvite.updateMany({
        where: {
          holder: true,
          parishId: claim.parishId,
          email: emailInsensitive(claim.email),
          acceptedAt: null,
          revokedAt: null,
        },
        data: { revokedAt: now },
      });
      await tx.lead.updateMany({
        where: { source: 'CLAIM', parishId: claim.parishId, email: emailInsensitive(claim.email) },
        data: { status: LeadStatus.LOST },
      });
      // Ninguém ficou na gestão: a paróquia deixa de constar como gerida, se foi
      // marcada por esta aprovação ou depois dela (BENT-10). Marca anterior
      // (implantação, piloto) fica.
      if (claim.reviewedAt) {
        const [admins, otherApproved] = await Promise.all([
          tx.user.count({
            where: { role: UserRole.PARISH_ADMIN, parishId: claim.parishId, isActive: true, anonymizedAt: null },
          }),
          tx.parishClaim.count({ where: { parishId: claim.parishId, status: ParishClaimStatus.APPROVED } }),
        ]);
        if (admins === 0 && otherApproved === 0) {
          await tx.parish.updateMany({
            where: { id: claim.parishId, managedAt: { gte: claim.reviewedAt } },
            data: { managedAt: null },
          });
        }
      }
      return revoked.count;
    });

    await this.audit.log({
      actor: { id: reviewer.id, email: reviewer.email, role: reviewer.role },
      action: 'UPDATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      before: { status: ParishClaimStatus.APPROVED },
      after: { status: ParishClaimStatus.REJECTED },
      metadata: { approvalUndone: true, revokedInvites, grantedUserId: claim.grantedUserId },
    });

    const updated = await this.prisma.parishClaim.findUnique({
      where: { id: claim.id },
      select: CLAIM_SELECT,
    });
    // Quem continua com a gestão, para o painel mostrar num alerta fixo (WPLA-01)
    const grantedAccount = claim.grantedUserId
      ? await this.prisma.user.findUnique({
          where: { id: claim.grantedUserId },
          select: { id: true, name: true, email: true, phone: true, role: true, parishId: true, isActive: true },
        })
      : null;
    return {
      claim: updated,
      action: 'REJECT' as const,
      approvalUndone: true,
      revokedInvites,
      grantedUserId: claim.grantedUserId,
      grantedAccount,
      ...(claim.grantedUserId
        ? {
            warning:
              'A conta que recebeu a gestão por este pedido continua com o acesso: tire o papel de administração (ou desative a conta) na tela de Usuários.',
          }
        : {}),
    };
  }

  private async approve(claim: ClaimRow, note: string | null, reviewer: { id: string; email?: string; role?: string }) {
    const parish = await this.loadParish(claim.parishId);
    const managedBefore = await this.isManaged(parish);
    const now = new Date();

    // Sem conta no pedido, mas o contato já é de uma conta que não aceitaria o
    // convite de titular (diocese, sistema, administração de outra paróquia):
    // o link seria um beco sem saída (BENT-11)
    if (
      !claim.userId &&
      (await this.invites.contactBlockedForInvite(
        { role: UserRole.PARISH_ADMIN, holder: true, parishId: parish.id },
        claim.email,
        claim.phone,
      ))
    ) {
      throw new ConflictException(
        'O e-mail ou o celular deste pedido já é de uma conta da administração diocesana, do sistema ou de outra paróquia, que não teria como aceitar o convite. Defina o acesso dessa conta pela tela de Usuários.',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Trava por paróquia: duas aprovações simultâneas não geram dois titulares
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`parish:claim-approve:${parish.id}`}))::text`;
      // Outro pedido aprovado ainda com o convite de titular pendente: a
      // paróquia não consta como gerida até o aceite, mas já tem titular a
      // caminho (RB-PLANO-ENTRADA-01)
      const pendingHolder = (await this.pendingHolderClaims(tx, [parish.id], now)).get(parish.id) ?? [];
      if (pendingHolder.some((claimId) => claimId !== claim.id)) {
        throw new ConflictException(
          'Esta paróquia já tem outro pedido aprovado, com o convite de administração ainda não aceito. Reenvie aquele convite ou, se este pedido é o certo, desfaça antes a aprovação do outro na fila.',
        );
      }
      const { count } = await tx.parishClaim.updateMany({
        where: { id: claim.id, status: { in: OPEN_STATUSES } },
        data: {
          status: ParishClaimStatus.APPROVED,
          reviewedByUserId: reviewer.id,
          reviewedAt: now,
          reviewNote: note,
        },
      });
      if (count === 0) throw new ConflictException('Este pedido já foi analisado.');

      let grantedUserId: string | null = null;
      let invite: Awaited<ReturnType<InvitesService['createClaimHolderInvite']>> | null = null;

      if (claim.userId) {
        // Pedido feito logado: a PRÓPRIA conta vira PARISH_ADMIN titular
        const account = await tx.user.findUnique({
          where: { id: claim.userId },
          select: {
            id: true,
            role: true,
            parishId: true,
            isActive: true,
            anonymizedAt: true,
          },
        });
        if (!account || !account.isActive || account.anonymizedAt) {
          throw new ConflictException(
            'A conta de quem pediu não está mais ativa. Rejeite o pedido e peça para a pessoa enviar outro.',
          );
        }
        if (account.role === UserRole.SYSTEM_ADMIN || account.role === UserRole.DIOCESAN_ADMIN) {
          throw new ConflictException(
            'A conta de quem pediu já é da administração diocesana ou do sistema. Defina o acesso pela tela de Usuários.',
          );
        }
        if (account.role === UserRole.PARISH_ADMIN && account.parishId && account.parishId !== parish.id) {
          throw new ConflictException(
            'A conta de quem pediu já administra outra paróquia. Ajuste o acesso pela tela de Usuários.',
          );
        }
        await this.users.applyGrantToExistingAccount(tx, account.id, {
          role: UserRole.PARISH_ADMIN,
          dioceseId: parish.dioceseId,
          parishId: parish.id,
          communityId: claim.communityId,
          holder: true,
        });
        await tx.parishClaim.update({
          where: { id: claim.id },
          data: { grantedUserId: account.id },
          select: { id: true },
        });
        grantedUserId = account.id;
      } else {
        // Sem conta: convite de titular (PARISH_ADMIN) com o contato informado
        invite = await this.invites.createClaimHolderInvite(tx, {
          parish: {
            id: parish.id,
            name: parish.name,
            dioceseId: parish.dioceseId,
          },
          name: claim.name,
          email: claim.email,
          phone: claim.phone,
          invitedByUserId: reviewer.id,
        });
      }

      // Gerida só quando alguém entrou de fato: no caminho do convite, o aceite
      // marca (finishAcceptance) — convite vencido sem uso não deixa a paróquia
      // "com equipe" na página pública (BENT-10)
      if (grantedUserId) {
        await tx.parish.updateMany({
          where: { id: parish.id, managedAt: null },
          data: { managedAt: now },
        });
      }
      // Lançamento (11/11/2026): a aprovação NÃO inicia mais teste. A paróquia
      // entra no plano grátis e pede o teste de 30 dias uma vez (POST /billing/trial).
      await tx.lead.updateMany({
        where: {
          source: 'CLAIM',
          parishId: parish.id,
          email: emailInsensitive(claim.email),
          status: { not: LeadStatus.WON },
        },
        data: { status: LeadStatus.WON },
      });
      return { grantedUserId, invite };
    });

    await this.audit.log({
      actor: { id: reviewer.id, email: reviewer.email, role: reviewer.role },
      action: 'UPDATE',
      entity: 'ParishClaim',
      entityId: claim.id,
      before: { status: claim.status },
      after: {
        status: ParishClaimStatus.APPROVED,
        grantedUserId: result.grantedUserId,
        inviteId: result.invite?.invite.id ?? null,
        managedBefore,
      },
    });

    // Aviso a quem pediu (best-effort)
    let inviteEmailSent = false;
    let emailSent = false;
    let noticeText: string | null = null;
    if (result.invite) {
      inviteEmailSent = await this.invites
        .sendInviteEmail(claim.email, result.invite.whatsappText, result.invite.expiresAt)
        .catch(() => false);
      emailSent = inviteEmailSent;
    } else {
      const title = 'Pedido de gestão aprovado';
      const loginUrl = `${publicWebBase(this.config.get<string>('PUBLIC_WEB_URL'))}/login`;
      const body =
        `Você agora administra a ${parish.name} no Parish. Entre no painel com a sua conta do Parish: ${loginUrl}\n\n` +
        'O plano grátis já está valendo: cadastro de membros, horários de missa e de confissão e o endereço das comunidades no mapa. ' +
        `Para experimentar os demais recursos, use o botão "Testar por ${DEFAULT_TRIAL_DAYS} dias" em Plano e assinatura (uma vez por paróquia).`;
      noticeText = body;
      emailSent = await this.email.trySend(claim.email, title, body).catch(() => false);
      if (result.grantedUserId) {
        void this.notifications
          // O e-mail já saiu acima: sem e-mail/SMS de reserva (S2)
          .notifyUser(
            result.grantedUserId,
            NotificationType.TEAM_BROADCAST,
            title,
            body,
            { kind: 'PARISH_CLAIM', claimId: claim.id },
            // Decisão sobre o pedido: o opt-out de comunicações não corta (BENT-15)
            { skipFallback: true, essential: true },
          )
          .catch(() => undefined);
      }
    }

    const updated = await this.prisma.parishClaim.findUnique({
      where: { id: claim.id },
      select: CLAIM_SELECT,
    });
    return {
      claim: updated,
      action: 'APPROVE' as const,
      managed: managedBefore,
      grantedUserId: result.grantedUserId,
      // false = o aviso não saiu por e-mail: o painel oferece WhatsApp/e-mail manual
      emailSent,
      ...(noticeText ? { noticeText } : {}),
      ...(result.invite
        ? {
            invite: result.invite.invite,
            inviteUrl: result.invite.url,
            whatsappText: result.invite.whatsappText,
            inviteExpiresAt: result.invite.expiresAt,
            inviteEmailSent,
          }
        : {}),
      // Compatibilidade com o painel: a aprovação não inicia mais teste (sempre vazio)
      trialCommunityIds: [] as string[],
    };
  }

  /**
   * DELETE /platform/claims/:id — apaga os dados pessoais de um pedido
   * RECUSADO ou CANCELADO (LGPD art. 18, VI; pedido fraudulento com dados de
   * terceiros). Anonimiza, não exclui: status, paróquia, cargo e datas ficam
   * para os números do funil. O Lead CLAIM do mesmo contato vai junto, salvo
   * se ainda houver pedido em aberto ou aprovado com ele (é o do cliente).
   * Pedido aprovado ou em análise → 409 (o e-mail liga o pedido ao convite).
   */
  async anonymize(id: string, actor: { id: string; email?: string; role?: string }) {
    const claim = await this.prisma.parishClaim.findUnique({
      where: { id },
      select: { id: true, parishId: true, email: true, status: true, name: true },
    });
    if (!claim) throw new NotFoundException('Pedido não encontrado');
    if (!ANONYMIZABLE_STATUSES.includes(claim.status)) {
      throw new ConflictException(
        'Só é possível apagar os dados de um pedido recusado ou cancelado. Recuse o pedido antes de apagar.',
      );
    }
    if (claim.name === CLAIM_REMOVED_NAME) return { anonymized: true, leads: 0 };

    const leads = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.parishClaim.updateMany({
        where: { id: claim.id, status: { in: ANONYMIZABLE_STATUSES } },
        data: {
          name: CLAIM_REMOVED_NAME,
          // E-mail é obrigatório no modelo: endereço não roteável, único por pedido
          email: `removido-${claim.id}@${TECHNICAL_EMAIL_DOMAIN}`,
          phone: null,
          message: null,
          evidenceUrl: null,
          reviewNote: null,
        },
      });
      if (count === 0) throw new ConflictException('O pedido mudou agora há pouco — atualize a fila.');
      const stillUsed = await tx.parishClaim.count({
        where: {
          parishId: claim.parishId,
          email: emailInsensitive(claim.email),
          status: { notIn: ANONYMIZABLE_STATUSES },
        },
      });
      if (stillUsed > 0) return 0;
      const removed = await tx.lead.updateMany({
        where: { source: 'CLAIM', parishId: claim.parishId, email: emailInsensitive(claim.email) },
        data: { name: CLAIM_REMOVED_NAME, email: null, phone: null, role: null, message: null, notes: null },
      });
      return removed.count;
    });

    // A trilha da criação do pedido (entityId = pedido) guarda e-mail/celular:
    // a mesma redação da exclusão de conta (o id vai no campo de alvo genérico)
    await this.audit.pseudonymizeSubject({ memberId: claim.id });
    await this.audit.log({
      actor: { id: actor.id, email: actor.email, role: actor.role },
      action: 'ANONYMIZE',
      entity: 'ParishClaim',
      entityId: claim.id,
      metadata: { parishId: claim.parishId, status: claim.status, leadsAnonymized: leads },
    });
    return { anonymized: true, leads };
  }

  /**
   * Rotina a cada 15 min (BENT-01): pedido que chegou dentro da janela de um
   * aviso já dado (e por isso não avisou na hora) gera o aviso agregado
   * assim que a janela passa. Uma réplica por vez.
   */
  @Cron('*/15 * * * *', { name: 'claims-platform-alert' })
  async remindPlatformCron() {
    try {
      await runExclusiveJob(this.prisma, 'claims-platform-alert', () => this.remindPlatform(), {
        logger: this.logger,
        record: 'activity',
      });
    } catch (error) {
      this.logger.warn(`Aviso de reivindicações aguardando: ${String(error)}`);
    }
  }

  /** Quantos pedidos novos (depois do último aviso à plataforma) foram avisados agora. */
  async remindPlatform(now: Date = new Date()): Promise<number> {
    const admins = await this.platformAdmins();
    if (!admins.length) return 0;
    const lastAlert = await this.prisma.notification.findFirst({
      where: {
        userId: { in: admins.map((admin) => admin.id) },
        data: { path: ['kind'], equals: CLAIM_PLATFORM_ALERT_KIND },
      },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (lastAlert && now.getTime() - lastAlert.createdAt.getTime() < CLAIM_PLATFORM_ALERT_MINUTES * 60_000) return 0;
    const unseen = await this.prisma.parishClaim.count({
      where: {
        status: { in: OPEN_STATUSES },
        ...(lastAlert ? { createdAt: { gt: lastAlert.createdAt } } : {}),
      },
    });
    if (!unseen) return 0;
    const pending = await this.prisma.parishClaim.count({ where: { status: { in: OPEN_STATUSES } } });
    const title = 'Reivindicações de paróquia aguardando';
    const news = unseen === 1 ? 'Chegou 1 pedido novo' : `Chegaram ${unseen} pedidos novos`;
    const body = `${news} para administrar uma paróquia no Parish. Há ${pending} ${pending === 1 ? 'pedido aguardando' : 'pedidos aguardando'} análise. Veja a fila de reivindicações no painel da plataforma.`;
    await this.sendPlatformAlert(admins, title, body, {});
    return unseen;
  }

  // ------------------------------------------------------------------
  // Apoio
  // ------------------------------------------------------------------

  private async loadParish(parishId: string): Promise<OfficialParish> {
    const parish = await this.prisma.parish.findUnique({
      where: { id: String(parishId ?? '') },
      select: {
        id: true,
        name: true,
        city: true,
        state: true,
        dioceseId: true,
        phone: true,
        email: true,
        managedAt: true,
        diocese: { select: { name: true } },
      },
    });
    if (!parish) throw new NotFoundException('Paróquia não encontrada');
    return parish;
  }

  /** Gerida = reivindicação aprovada/implantação (managedAt) ou administração paroquial ativa. */
  private async isManaged(parish: { id: string; managedAt: Date | null }): Promise<boolean> {
    if (parish.managedAt) return true;
    const admins = await this.prisma.user.count({
      where: {
        role: UserRole.PARISH_ADMIN,
        parishId: parish.id,
        isActive: true,
        anonymizedAt: null,
      },
    });
    return admins > 0;
  }

  /**
   * Pedidos APROVADOS sem conta cujo convite de titular ainda está pendente,
   * por paróquia. Alguém já vai entrar na gestão, mas a paróquia só vira
   * gerida no aceite (BENT-10): para a revisão, conta como gerida
   * (RB-PLANO-ENTRADA-01). Convite e pedido se ligam por paróquia + e-mail.
   */
  private async pendingHolderClaims(
    db: Pick<PrismaService, 'parishClaim' | 'userInvite'>,
    parishIds: string[],
    now: Date = new Date(),
  ): Promise<Map<string, string[]>> {
    const byParish = new Map<string, string[]>();
    if (!parishIds.length) return byParish;
    const approved = await db.parishClaim.findMany({
      where: { parishId: { in: parishIds }, status: ParishClaimStatus.APPROVED, userId: null },
      select: { id: true, parishId: true, email: true },
    });
    if (!approved.length) return byParish;
    const invites = await db.userInvite.findMany({
      where: {
        holder: true,
        parishId: { in: [...new Set(approved.map((claim) => claim.parishId))] },
        ...inviteStatusWhere('PENDING', now),
      },
      select: { parishId: true, email: true },
    });
    const key = (parishId: string | null, email: string | null) => `${parishId}|${String(email ?? '').toLowerCase()}`;
    const pending = new Set(invites.map((invite) => key(invite.parishId, invite.email)));
    for (const claim of approved) {
      if (!pending.has(key(claim.parishId, claim.email))) continue;
      byParish.set(claim.parishId, [...(byParish.get(claim.parishId) ?? []), claim.id]);
    }
    return byParish;
  }

  /** Contato oficial utilizável: celular (SMS) e e-mail válidos do território. */
  private officialContacts(parish: { phone: string | null; email: string | null }) {
    const phone = normalizeBrazilianPhone(parish.phone);
    const email = looksLikeEmail(parish.email) ? String(parish.email).trim() : null;
    return { phone: phone && isBrazilianMobile(phone) ? phone : null, email };
  }

  /** Em produção, só canal configurado (SMS dá 503 sem Twilio); em desenvolvimento o código vai para o log. */
  private channelConfigured(channel: ClaimChannel): boolean {
    if (!isProductionEnv()) return true;
    return channel === 'PHONE' ? this.messaging.smsConfigured : this.email.configured;
  }

  private availableChannels(official: { phone: string | null; email: string | null }): ClaimChannel[] {
    const channels: ClaimChannel[] = [];
    if (official.phone && this.channelConfigured('PHONE')) channels.push('PHONE');
    if (official.email && this.channelConfigured('EMAIL')) channels.push('EMAIL');
    return channels;
  }

  private async deliverCode(channel: ClaimChannel, destination: string, parishName: string, code: string) {
    const text = `Parish: alguém pediu para administrar a ${parishName} no Parish. Se foi a equipe da paróquia, informe o código ${code} (vale 30 minutos). Se não reconhece o pedido, ignore.`;
    if (channel === 'PHONE') {
      try {
        await this.messaging.sendSms(destination, text);
      } catch (error) {
        if (error instanceof ServiceUnavailableException) {
          throw new ServiceUnavailableException(
            'O envio de SMS está indisponível no momento. Use o e-mail oficial da paróquia ou aguarde a análise da equipe do Parish.',
          );
        }
        this.logger.warn(`Falha ao enviar o código da reivindicação por SMS para ${maskPhone(destination)}: ${error}`);
        throw new ServiceUnavailableException(
          'Não conseguimos enviar o SMS para o celular oficial da paróquia. Tente o e-mail oficial ou aguarde a análise da equipe do Parish.',
        );
      }
      return;
    }
    const sent = await this.email.trySend(destination, 'Código para confirmar a gestão da paróquia no Parish', text);
    if (!sent) {
      if (!isProductionEnv()) {
        this.logger.log(`[CLAIM DEV] código ${code} para ${destination}`);
        return;
      }
      throw new ServiceUnavailableException(
        'Não conseguimos enviar o e-mail para o endereço oficial da paróquia. Tente o celular oficial ou aguarde a análise da equipe do Parish.',
      );
    }
  }

  /**
   * SYSTEM_ADMIN: aviso no app + e-mail (best-effort), sem o código. Agregado
   * (S14): no máximo um a cada 15 min para a plataforma inteira, com quantos
   * pedidos aguardam na fila; sem push urgente.
   */
  private async alertPlatform(parish: OfficialParish, claimId: string, managed: boolean) {
    const admins = await this.platformAdmins();
    if (!admins.length) return;
    const recentAlert = await this.prisma.notification.findFirst({
      where: {
        userId: { in: admins.map((admin) => admin.id) },
        createdAt: { gte: new Date(Date.now() - CLAIM_PLATFORM_ALERT_MINUTES * 60_000) },
        data: { path: ['kind'], equals: CLAIM_PLATFORM_ALERT_KIND },
      },
      select: { id: true },
    });
    // Já houve aviso na janela: este pedido entra no próximo aviso da rotina
    if (recentAlert) return;
    const pending = await this.prisma.parishClaim.count({ where: { status: { in: OPEN_STATUSES } } });
    const title = managed ? 'Reivindicação de paróquia já gerida' : 'Nova reivindicação de paróquia';
    const queue = pending > 1 ? ` Há ${pending} pedidos aguardando análise.` : '';
    const body = `Pedido para administrar a ${parish.name} (${parish.city}/${parish.state}).${managed ? ' A paróquia já tem gestão: revise com cuidado.' : ''}${queue} Veja a fila de reivindicações no painel da plataforma.`;
    await this.sendPlatformAlert(admins, title, body, { claimId });
  }

  private platformAdmins() {
    return this.prisma.user.findMany({
      where: {
        role: UserRole.SYSTEM_ADMIN,
        isActive: true,
        anonymizedAt: null,
      },
      select: { id: true, email: true },
    });
  }

  private async sendPlatformAlert(
    admins: Array<{ id: string; email: string }>,
    title: string,
    body: string,
    data: Record<string, string>,
  ) {
    await this.notifications.notifyUsers(
      admins.map((admin) => admin.id),
      NotificationType.TEAM_BROADCAST,
      title,
      body,
      { kind: CLAIM_PLATFORM_ALERT_KIND, ...data },
      // Poucos destinatários: não é difusão (`bulk` cortaria o SMS). Com SMTP o
      // e-mail sai logo abaixo, sem reserva (S2); sem SMTP o e-mail abaixo não
      // sai, e a cadeia de reserva fica livre para chegar ao SMS (JORN-10).
      // Essencial: aviso operacional da plataforma. Com o opt-out cortando a
      // Notification, a rotina perdia a marca do último aviso e reenviava o
      // e-mail a cada 15 min (RB-PLANO-ENTRADA-03)
      { bulk: false, skipFallback: this.email.configured, essential: true },
    );
    await Promise.all(admins.map((admin) => this.email.trySend(admin.email, title, body).catch(() => false)));
  }

  /** "fale com o suporte do Parish", com o e-mail de SUPPORT_EMAIL quando ele está definido. */
  private supportHint(): string {
    const inbox = String(this.config.get<string>('SUPPORT_EMAIL') ?? '').trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inbox)
      ? `fale com o suporte do Parish (${inbox})`
      : 'fale com o suporte do Parish';
  }

  /**
   * Paróquia já gerida: a administração atual fica sabendo (antifraude), sem os
   * dados de quem pediu. Chamado só no 1º pedido da paróquia em 24 h (S14).
   */
  private async alertCurrentAdmins(parish: OfficialParish) {
    const admins = await this.prisma.user.findMany({
      where: {
        role: UserRole.PARISH_ADMIN,
        parishId: parish.id,
        isActive: true,
        anonymizedAt: null,
      },
      select: { id: true },
    });
    if (!admins.length) return;
    await this.notifications.notifyUsers(
      admins.map((admin) => admin.id),
      NotificationType.TEAM_BROADCAST,
      'Pedido de gestão da paróquia',
      `Alguém pediu para administrar a ${parish.name} no Parish. A equipe do Parish confere com a paróquia antes de qualquer mudança; se você não reconhece o pedido, avise o suporte.`,
      { kind: 'PARISH_CLAIM_NOTICE' },
      // Sem SMS de fallback; no máximo 1 por paróquia a cada 24 h. Antifraude:
      // o opt-out de comunicações não corta este aviso (BENT-15)
      { bulk: true, essential: true },
    );
  }
}
