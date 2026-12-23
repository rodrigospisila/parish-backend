import { BadRequestException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, Optional, forwardRef } from '@nestjs/common';
import { TransactionType } from '@prisma/client';
import { randomBytes } from 'crypto';
import * as QRCode from 'qrcode';
import { PrismaService } from '../../database/prisma.service';
import { CurrentUser } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { EmailService } from '../messaging/email.service';
import { PdfService } from '../pdf/pdf.service';
import { PaymentsService } from '../payments/payments.service';
import { PAID_STATUSES, PaymentMethod, ProviderCharge } from '../payments/payment-provider.interface';
import { buildPixBrCode, normalizeAscii } from './pix-brcode';
import { TitheService, appMethodLabel, refundProgress, safeName } from './tithe.service';
import { PROVIDER_FEE_CATEGORY, PROVIDER_FEE_COST_CENTER, round2 } from '../finance/money';
import { assertLedgerDate, assertMonthOpen } from '../finance/closed-month';
import { PlanAccessService } from '../plans/plan-access.service';

const MAX_AMOUNT = 50000;
const MAX_OPEN_PER_EMAIL_DAY = 5;
// Freios da página pública (o e-mail é livre; IP e paróquia não): em 24 h
const MAX_OPEN_PER_IP_DAY = 50;
const MAX_GATEWAY_PER_IP_DAY = 20;
const MAX_GATEWAY_PER_PARISH_DAY = 200;
// Retenção (LGPD): oferta nunca paga encerra em 7 dias; "já paguei" parado há 30 dias avisa a tesouraria
const GIFT_EXPIRE_AFTER_DAYS = 7;
const DECLARED_WARN_AFTER_DAYS = 30;
const GIFT_SYNC_GIVE_UP_DAYS = 30;
const GIFT_EXPIRED_NOTE = 'Oferta expirada — não foi paga';
/**
 * Encerrada pelo prazo, mas o dinheiro pode ter caído: Pix estático em que o
 * visitante não tocou em "Já paguei", ou cobrança paga com valor divergente
 * encerrada antes desta regra. A tesouraria ainda confirma ao achar no extrato.
 */
const confirmableAfterExpiry = (gift: { status: string; method: string; note: string | null; providerStatus: string | null; confirmedAt: Date | null; refundedAmount: number }) =>
  gift.status === 'CANCELLED' &&
  gift.note === GIFT_EXPIRED_NOTE &&
  !gift.confirmedAt &&
  !(gift.refundedAmount > 0) &&
  (gift.method === 'PIX_STATIC' || gift.providerStatus === 'mismatch');
const money = (value: number) => `R$ ${value.toFixed(2).replace('.', ',')}`;
const day = (value: Date | null | undefined) => (value ? value.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '—');
const text = (value: unknown, max: number) => (typeof value === 'string' ? value.replace(/[\r\n\t]+/g, ' ').trim().slice(0, max) : '');
const isEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value) && value.length <= 120;
const validCpf = (digits: string) => {
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return false;
  const calc = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += Number(digits[i]) * (len + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return calc(9) === Number(digits[9]) && calc(10) === Number(digits[10]);
};
const escapeHtml = (value: string) => value.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * Oferta de visitante (Dízimo D4.6): quem não tem cadastro no Parish doa pela
 * página pública da paróquia — nome, e-mail (e CPF, se quiser cartão/boleto ou
 * confirmação automática) — recebe o Pix/QR e um comprovante por e-mail assim
 * que a oferta é confirmada (webhook do provedor ou tesouraria).
 */
@Injectable()
export class TitheGuestService {
  private readonly logger = new Logger(TitheGuestService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Ciclo TitheService ⇄ TitheGuestService: forwardRef dos DOIS lados
    @Inject(forwardRef(() => TitheService)) private readonly tithe: TitheService,
    private readonly auditService: AuditService,
    private readonly emailService: EmailService,
    private readonly pdfService: PdfService,
    private readonly paymentsService: PaymentsService,
    // Opcional: specs montam o service à mão; no app vem do PlansModule (global)
    @Optional() private readonly planAccess?: PlanAccessService,
  ) {}

  /**
   * Dízimo é recurso PAGO de nível paróquia. A página pública não passa pelo
   * guard (não há usuário), então a regra fica aqui: só com
   * PLAN_ENFORCEMENT=on e NENHUMA comunidade da paróquia com acesso a oferta
   * nova fica indisponível. Em off/log nada muda. Consulta, "já paguei" e
   * recibo de oferta já criada nunca passam por aqui (dinheiro em trânsito).
   * Falha ao consultar o plano libera — cobrança não derruba a oferta.
   */
  private async offersBlockedByPlan(parishId: string): Promise<boolean> {
    if (!this.planAccess || this.planAccess.enforcement() !== 'on') return false;
    try {
      return !(await this.planAccess.targetHasAccess({ parishId }));
    } catch (error) {
      this.logger.error(`Falha ao verificar o plano (tithe) da paróquia ${parishId} — liberado: ${error}`);
      return false;
    }
  }

  private newTxid() {
    return `VS${randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 22)}`.slice(0, 25);
  }

  private publicWebUrl() {
    return (process.env.PUBLIC_WEB_URL ?? '').replace(/\/$/, '') || null;
  }

  /** Dados públicos da paróquia para a página de doação. */
  async parishPage(parishId: string) {
    const parish = await this.tithe.parishFor(parishId);
    if (!parish) throw new NotFoundException('Paróquia não encontrada');
    // Sem plano (modo on): mesma resposta de "paróquia ainda não recebe ofertas" (available: false)
    const usable = this.tithe.parishUsable(parish) && !(await this.offersBlockedByPlan(parish.id));
    const gateway = usable && this.paymentsService.hasProvider(parish);
    const now = new Date();
    const campaigns = usable
      ? await this.prisma.titheCampaign.findMany({
          where: {
            parishId: parish.id,
            communityId: null,
            status: 'ACTIVE',
            AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }, { OR: [{ startsAt: null }, { startsAt: { lte: now } }] }],
          },
          select: { id: true, name: true, description: true, goalAmount: true, endsAt: true, suggestedAmounts: true, kind: true },
          orderBy: [{ endsAt: 'asc' }, { createdAt: 'desc' }],
          take: 10,
        })
      : [];
    return {
      parish: { id: parish.id, name: parish.name, city: parish.city, logoUrl: parish.logoUrl, message: parish.titheMessage },
      available: usable,
      gateway: {
        available: gateway,
        provider: gateway ? parish.paymentProvider : null,
        methods: gateway && parish.paymentProvider === 'ASAAS' ? ['PIX', 'CARD', 'BOLETO'] : gateway ? ['PIX'] : ['PIX'],
        needsCpfForAuto: gateway && parish.paymentProvider === 'ASAAS',
      },
      campaigns: campaigns.map((c) => ({ ...c, suggestedAmounts: Array.isArray(c.suggestedAmounts) ? c.suggestedAmounts : [] })),
      suggestedAmounts: [20, 50, 100, 200],
      recipient: usable ? { merchantName: parish.pixMerchantName, pixKey: parish.pixKey } : null,
    };
  }

  private async presentPublic(gift: any, parishData?: { id: string; name: string; logoUrl: string | null } | null) {
    const open = gift.status === 'CREATED' || gift.status === 'DECLARED';
    const qrDataUrl = open && gift.brCode ? await QRCode.toDataURL(gift.brCode, { margin: 1, width: 360, errorCorrectionLevel: 'M' }) : null;
    // Dado público (o mesmo de /public/tithe/:parishId): a página do recibo mostra para quem foi a oferta e leva de volta à doação
    const parish = gift.parish ?? parishData ?? null;
    return {
      token: gift.receiptToken,
      parish: parish ? { id: parish.id, name: parish.name, logoUrl: parish.logoUrl ?? null } : null,
      status: gift.status,
      amount: gift.amount,
      amountPaid: gift.amountPaid ?? null,
      name: gift.name,
      campaign: gift.campaign ? { id: gift.campaign.id, name: gift.campaign.name } : null,
      method: gift.method,
      paymentMethod: gift.paymentMethod,
      txid: gift.txid,
      brCode: open ? gift.brCode : null,
      qrDataUrl,
      paymentUrl: open ? gift.paymentUrl : null,
      boletoUrl: open ? gift.boletoUrl : null,
      boletoLine: open ? gift.boletoLine : null,
      qrExpiresAt: gift.qrExpiresAt,
      declaredAt: gift.declaredAt,
      confirmedAt: gift.confirmedAt,
      receiptSentAt: gift.receiptSentAt,
      createdAt: gift.createdAt,
      note: gift.status === 'CANCELLED' ? gift.note : null,
    };
  }

  /** Cria a oferta (público). Pix estático da paróquia ou cobrança no provedor. */
  async create(
    parishId: string,
    dto: { name?: unknown; email?: unknown; cpf?: unknown; amount?: unknown; campaignId?: unknown; message?: unknown; paymentMethod?: unknown; website?: unknown },
    ip: string | null,
  ) {
    // Honeypot: campo invisível preenchido = robô
    if (typeof dto.website === 'string' && dto.website.trim()) throw new BadRequestException('Não foi possível registrar a oferta');
    const parish = await this.tithe.parishFor(parishId);
    if (!parish || !this.tithe.parishUsable(parish)) throw new BadRequestException('Esta paróquia ainda não recebe ofertas pelo Parish');
    // Oferta NOVA é recurso pago da paróquia (as já criadas seguem pelo token)
    if (await this.offersBlockedByPlan(parish.id)) throw new BadRequestException('Esta paróquia ainda não recebe ofertas pelo Parish');
    const name = text(dto.name, 80);
    if (name.length < 2) throw new BadRequestException('Informe seu nome');
    const email = text(dto.email, 120).toLowerCase();
    if (!isEmail(email)) throw new BadRequestException('Informe um e-mail válido para receber o comprovante');
    const cpfDigits = text(dto.cpf, 20).replace(/\D/g, '');
    if (cpfDigits && !validCpf(cpfDigits)) throw new BadRequestException('CPF inválido');
    const amount = Math.round(Number(dto.amount) * 100) / 100;
    if (!Number.isFinite(amount) || amount < 1 || amount > MAX_AMOUNT) throw new BadRequestException(`Informe um valor entre R$ 1,00 e R$ ${MAX_AMOUNT.toLocaleString('pt-BR')}`);
    const message = text(dto.message, 200) || null;
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // Por e-mail só nesta paróquia e desta conexão: o e-mail não é verificado, e
    // ofertas criadas por outra pessoa com o e-mail de alguém não podem travá-lo
    const [openCount, ipOpenCount, parishGatewayCount] = await Promise.all([
      this.prisma.titheGuestGift.count({
        where: { email, parishId: parish.id, ...(ip ? { createdByIp: ip } : {}), createdAt: { gte: since }, status: { in: ['CREATED', 'DECLARED'] } },
      }),
      ip ? this.prisma.titheGuestGift.count({ where: { parishId: parish.id, createdByIp: ip, createdAt: { gte: since }, status: { in: ['CREATED', 'DECLARED'] } } }) : 0,
      this.prisma.titheGuestGift.count({ where: { parishId: parish.id, method: 'GATEWAY', createdAt: { gte: since } } }),
    ]);
    if (openCount >= MAX_OPEN_PER_EMAIL_DAY) throw new BadRequestException('Você já tem ofertas em aberto — pague uma delas ou tente amanhã');
    if (ipOpenCount >= MAX_OPEN_PER_IP_DAY) throw new BadRequestException('Muitas ofertas em aberto a partir desta conexão — pague uma delas ou tente amanhã');
    // Acima do teto, a oferta sai no Pix da própria paróquia: nada de cliente/cobrança novos na conta do provedor
    const providerCapped = ipOpenCount >= MAX_GATEWAY_PER_IP_DAY || parishGatewayCount >= MAX_GATEWAY_PER_PARISH_DAY;
    let campaign: { id: string; name: string } | null = null;
    if (typeof dto.campaignId === 'string' && dto.campaignId) {
      const now = new Date();
      campaign = await this.prisma.titheCampaign.findFirst({
        where: {
          id: dto.campaignId,
          parishId: parish.id,
          communityId: null,
          status: 'ACTIVE',
          AND: [{ OR: [{ endsAt: null }, { endsAt: { gte: now } }] }, { OR: [{ startsAt: null }, { startsAt: { lte: now } }] }],
        },
        select: { id: true, name: true },
      });
      if (!campaign) throw new BadRequestException('Campanha encerrada ou indisponível');
    }
    const wanted = String(dto.paymentMethod ?? 'PIX').toUpperCase();
    const paymentMethod: PaymentMethod = wanted === 'CARD' ? 'CARD' : wanted === 'BOLETO' ? 'BOLETO' : 'PIX';
    const gatewayOk = this.paymentsService.hasProvider(parish) && (parish.paymentProvider !== 'ASAAS' || !!cpfDigits) && !providerCapped;
    if (paymentMethod !== 'PIX' && providerCapped) throw new BadRequestException('Cartão e boleto estão indisponíveis no momento — faça a oferta por Pix');
    if (paymentMethod !== 'PIX' && (!gatewayOk || parish.paymentProvider !== 'ASAAS')) {
      throw new BadRequestException(cpfDigits ? 'Cartão e boleto não estão disponíveis nesta paróquia' : 'Para cartão ou boleto, informe o CPF');
    }
    const txid = this.newTxid();
    const description = campaign ? normalizeAscii(campaign.name, 20) || 'Oferta' : 'Oferta';
    const token = randomBytes(24).toString('base64url');
    let gift = await this.prisma.titheGuestGift.create({
      data: {
        parishId: parish.id,
        campaignId: campaign?.id ?? null,
        name,
        email,
        cpf: cpfDigits || null,
        amount,
        message,
        method: gatewayOk ? 'GATEWAY' : 'PIX_STATIC',
        paymentMethod,
        txid,
        brCode: gatewayOk
          ? null
          : buildPixBrCode({ key: parish.pixKey!, merchantName: parish.pixMerchantName!, merchantCity: parish.pixMerchantCity!, amount, txid, description }),
        receiptToken: token,
        createdByIp: ip,
      },
      include: { campaign: { select: { id: true, name: true } } },
    });
    if (gatewayOk) {
      try {
        const provider = this.paymentsService.forParish(parish);
        // M11: cliente PRÓPRIO desta oferta — o CPF foi digitado por um anônimo;
        // reaproveitar o cliente do CPF poria o nome do titular real (talvez um
        // dizimista da paróquia) na página de pagamento e no boleto devolvidos aqui
        const customer = await provider.ensureCustomer({ cpfCnpj: cpfDigits || null, name, email, externalRef: `guest-${gift.id}`, reuseExisting: false });
        const dueDays = paymentMethod === 'BOLETO' ? 5 : 3;
        const charge = await provider.createCharge({
          providerCustomerId: customer.providerCustomerId,
          method: paymentMethod,
          amount,
          dueDate: this.plusDays(dueDays),
          description: `${description} - ${parish.name}`.slice(0, 120),
          externalRef: `guest-${gift.id}`,
          idempotencyKey: `guest-${gift.id}`,
          payerEmail: email,
          payerCpf: cpfDigits || null,
          expiresInSec: dueDays * 24 * 60 * 60,
        });
        gift = await this.prisma.titheGuestGift.update({
          where: { id: gift.id },
          data: {
            providerRef: charge.providerRef,
            providerStatus: charge.status,
            brCode: charge.qrPayload ?? null,
            paymentUrl: charge.paymentUrl ?? null,
            boletoUrl: charge.boletoUrl ?? null,
            boletoLine: charge.boletoLine ?? null,
            qrExpiresAt: this.providerExpiry(charge.expiresAt, new Date(`${this.plusDays(dueDays)}T23:59:59.000-03:00`)),
          },
          include: { campaign: { select: { id: true, name: true } } },
        });
      } catch (error) {
        if (paymentMethod !== 'PIX') {
          // Oferta que nem chegou a existir para o visitante: não guarda CPF/e-mail dela
          await this.prisma.titheGuestGift.update({ where: { id: gift.id }, data: { status: 'CANCELLED', note: 'Provedor indisponível', cpf: null, message: null } });
          throw new BadRequestException(this.publicProviderError(error));
        }
        // Provedor fora do ar: Pix estático da paróquia
        gift = await this.prisma.titheGuestGift.update({
          where: { id: gift.id },
          data: {
            method: 'PIX_STATIC',
            brCode: buildPixBrCode({ key: parish.pixKey!, merchantName: parish.pixMerchantName!, merchantCity: parish.pixMerchantCity!, amount, txid, description }),
          },
          include: { campaign: { select: { id: true, name: true } } },
        });
      }
    }
    await this.auditService.log({ actor: null, action: 'CREATE', entity: 'TitheGuestGift', entityId: gift.id, metadata: { parishId: parish.id, amount, method: gift.method, paymentMethod, campaignId: campaign?.id ?? null, ip } });
    return this.presentPublic(gift, parish);
  }

  private plusDays(days: number): string {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + days * 24 * 60 * 60 * 1000));
  }

  /**
   * Validade informada pelo provedor. O Asaas devolve "AAAA-MM-DD HH:mm:ss" no
   * horário de Brasília, sem fuso — lido como UTC, o Pix "expiraria" 3 h antes.
   */
  private providerExpiry(raw: string | null | undefined, fallback: Date): Date {
    if (!raw) return fallback;
    const value = String(raw).trim();
    const hasZone = /(Z|[+-]\d{2}:?\d{2})$/.test(value);
    const parsed = new Date(hasZone ? value : `${value.replace(' ', 'T')}-03:00`);
    return Number.isNaN(parsed.getTime()) ? fallback : parsed;
  }

  /** Mensagens do provedor podem carregar detalhes internos — o público recebe um texto neutro. */
  private publicProviderError(error: unknown): string {
    this.logger.warn(`Provedor falhou ao criar cobrança de visitante: ${String((error as Error)?.message ?? error)}`);
    return 'Não foi possível gerar a cobrança agora. Tente de novo em alguns minutos ou escolha Pix.';
  }

  private async byToken(token: string) {
    if (!token || token.length < 16) throw new NotFoundException('Oferta não encontrada');
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { receiptToken: token }, include: { campaign: { select: { id: true, name: true } }, parish: { select: { id: true, name: true, logoUrl: true, dioceseId: true } } } });
    if (!gift) throw new NotFoundException('Oferta não encontrada');
    return gift;
  }

  /**
   * Situação da oferta (público, pelo token); com provedor, sincroniza — no
   * máximo uma consulta ao provedor a cada 20 s por oferta (o webhook é o
   * caminho principal; a página pública faz polling e não pode virar
   * amplificador contra a cota da API da paróquia).
   */
  async status(token: string) {
    let gift = await this.byToken(token);
    const recentlySynced = Date.now() - gift.updatedAt.getTime() < 20_000;
    if (gift.method === 'GATEWAY' && gift.providerRef && (gift.status === 'CREATED' || gift.status === 'DECLARED') && !recentlySynced) {
      const parish = await this.tithe.parishFor(gift.parishId);
      if (parish && this.paymentsService.hasProvider(parish)) {
        try {
          const charge = await this.paymentsService.forParish(parish).getCharge(gift.providerRef);
          await this.applyCharge(gift.id, charge);
          // Marca a consulta (updatedAt) mesmo sem mudança de estado — é o relógio do cooldown
          await this.prisma.titheGuestGift.update({ where: { id: gift.id }, data: { updatedAt: new Date() } });
          gift = await this.byToken(token);
        } catch {
          // provedor fora do ar: estado local
        }
      }
    }
    return this.presentPublic(gift);
  }

  /** Visitante avisa que pagou (Pix estático) — a tesouraria confere. */
  async declare(token: string) {
    const gift = await this.byToken(token);
    if (gift.status !== 'CREATED') return this.presentPublic(gift);
    if (gift.method === 'GATEWAY') return this.status(token);
    await this.prisma.titheGuestGift.updateMany({ where: { id: gift.id, status: 'CREATED' }, data: { status: 'DECLARED', declaredAt: new Date() } });
    await this.tithe.notifyTreasury(
      { communityId: null, parishId: gift.parishId },
      'Oferta de visitante a conferir',
      `${safeName(gift.name)} (visitante) informou um Pix de ${money(gift.amount)}${gift.campaign ? ` para ${gift.campaign.name}` : ''} (id ${gift.txid}). Confira no extrato e confirme em Financeiro › Visitantes.`,
      { kind: 'tithe-guest', giftId: gift.id },
    );
    return this.presentPublic(await this.byToken(token));
  }

  /** Liquidação (tesouraria ou provedor): lançamento + recibo por e-mail. */
  private async settle(
    giftId: string,
    opts: {
      paidAmount: number;
      paidAt: Date;
      byUserId: string | null;
      source: 'treasury' | 'provider';
      /** Taxa real do provedor (valor − líquido) */ feeAmount?: number | null;
      /** Tesouraria confirmando oferta encerrada pelo prazo (confirmableAfterExpiry) */ afterExpiry?: boolean;
    },
  ) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id: giftId }, include: { campaign: { select: { id: true, name: true } }, parish: { select: { id: true, name: true, dioceseId: true } } } });
    if (!gift) return null;
    // Oferta de visitante não repassa taxa: o custo inteiro é da paróquia
    const fee = opts.source === 'provider' && opts.feeAmount ? round2(Math.max(0, opts.feeAmount)) : 0;
    const settled = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.titheGuestGift.updateMany({
        where: opts.afterExpiry
          ? { id: giftId, status: 'CANCELLED', note: GIFT_EXPIRED_NOTE, confirmedAt: null, refundedAmount: 0, OR: [{ method: 'PIX_STATIC' }, { providerStatus: 'mismatch' }] }
          : { id: giftId, status: { in: opts.source === 'provider' ? ['CREATED', 'DECLARED', 'CANCELLED'] : ['CREATED', 'DECLARED'] } },
        data: {
          status: 'CONFIRMED',
          confirmedAt: new Date(),
          confirmedByUserId: opts.byUserId,
          amountPaid: opts.paidAmount,
          note: null,
          ...(opts.source === 'provider' ? { providerStatus: 'paid', ...(fee > 0 ? { feeAmount: fee } : {}) } : {}),
        },
      });
      if (moved.count !== 1) return false;
      const financial = await tx.financialTransaction.create({
        data: {
          type: TransactionType.INCOME,
          category: 'Ofertas',
          amount: opts.paidAmount,
          description: `${gift.campaign ? `Campanha ${gift.campaign.name}` : 'Oferta de visitante'} — ${safeName(gift.name)} (${appMethodLabel(gift.paymentMethod)} ${opts.source === 'provider' ? 'provedor' : 'visitante'} ${gift.txid})`,
          date: opts.paidAt,
          communityId: null,
          parishId: gift.parishId,
          dioceseId: gift.parish.dioceseId,
          campaignId: gift.campaignId,
          guestGiftId: giftId,
        },
      });
      // Taxa do provedor (M46): despesa ligada à oferta, no mesmo passo atômico, fora da campanha
      if (fee > 0) {
        await tx.financialTransaction.create({
          data: {
            type: TransactionType.EXPENSE,
            category: PROVIDER_FEE_CATEGORY,
            costCenter: PROVIDER_FEE_COST_CENTER,
            amount: fee,
            description: `Taxa do provedor — oferta de visitante ${gift.txid}`,
            date: opts.paidAt,
            communityId: null,
            parishId: gift.parishId,
            dioceseId: gift.parish.dioceseId,
            guestGiftId: giftId,
          },
        });
      }
      await tx.titheGuestGift.update({ where: { id: giftId }, data: { financialTransactionId: financial.id } });
      return true;
    });
    if (!settled) return gift;
    await this.auditService.log({ actor: opts.byUserId ? { id: opts.byUserId } as any : null, action: 'UPDATE', entity: 'TitheGuestGift', entityId: giftId, before: { status: gift.status }, after: { status: 'CONFIRMED' }, metadata: { source: opts.source, paidAmount: opts.paidAmount, feeAmount: fee } });
    await this.sendReceipt(giftId);
    return this.prisma.titheGuestGift.findUnique({ where: { id: giftId } });
  }

  /** Aplica o estado do provedor (webhook/consulta). */
  async applyCharge(giftId: string, charge: ProviderCharge) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id: giftId } });
    if (!gift) return;
    // Estornada e encerrada: o provedor pode seguir dizendo "recebido" — nunca liquida de novo
    const refundedAway = gift.status === 'CANCELLED' && (gift.providerStatus === 'refunded' || gift.refundedAmount > 0);
    if (PAID_STATUSES.has(charge.status) && gift.status !== 'CONFIRMED' && !refundedAway) {
      const expected = gift.amount;
      if (typeof charge.value === 'number' && Math.abs(charge.value - expected) > 0.01) {
        await this.prisma.titheGuestGift.update({ where: { id: giftId }, data: { providerStatus: 'mismatch', note: `Provedor informa ${money(charge.value)}; esperado ${money(expected)}` } });
        return;
      }
      const feeAmount = typeof charge.value === 'number' && typeof charge.netValue === 'number' ? round2(charge.value - charge.netValue) : null;
      await this.settle(giftId, { paidAmount: expected, paidAt: this.tithe['civilDate'](charge.paidAt), byUserId: null, source: 'provider', feeAmount });
      return;
    }
    if (gift.status === 'CONFIRMED') {
      // Estorno total ou parcial (B20): só o que ainda não foi revertido.
      // R4#16: troca condicional perdida para outro processo → relê e recalcula;
      // persistindo, o erro devolve o evento ao reprocessamento
      let current = gift;
      let touched = false;
      for (let attempt = 0; ; attempt += 1) {
        const refund = refundProgress({ chargeValue: current.amountPaid ?? current.amount, refundedAmount: current.refundedAmount }, charge);
        if (!refund) break;
        touched = true;
        if (await this.reverse(current, refund)) break;
        if (attempt >= 2) throw new Error(`Estorno concorrente na oferta ${giftId} — reprocessar`);
        const fresh = await this.prisma.titheGuestGift.findUnique({ where: { id: giftId } });
        if (!fresh || fresh.status !== 'CONFIRMED') break;
        current = fresh;
      }
      if (touched) return;
    }
    if (charge.status === 'disputed' && gift.status === 'CONFIRMED' && gift.providerStatus !== 'disputed') {
      // Chargeback/contestação em andamento: o dinheiro pode voltar — tesouraria precisa saber (uma vez)
      await this.prisma.titheGuestGift.update({ where: { id: giftId }, data: { providerStatus: 'disputed' } });
      await this.tithe.notifyTreasury(
        { communityId: null, parishId: gift.parishId },
        'Oferta de visitante contestada',
        `A oferta ${gift.txid} (${money(gift.amountPaid ?? gift.amount)}, ${safeName(gift.name)}) está em contestação/chargeback no provedor. Se o estorno se confirmar, o lançamento será revertido automaticamente.`,
        { kind: 'tithe-guest-disputed', giftId: gift.id },
      );
      return;
    }
    if (charge.status === 'cancelled' && gift.status === 'CREATED') {
      await this.prisma.titheGuestGift.updateMany({ where: { id: giftId, status: 'CREATED' }, data: { status: 'CANCELLED', note: 'Cobrança cancelada no provedor', providerStatus: charge.status } });
    } else if (charge.status !== gift.providerStatus && !(gift.refundedAmount > 0 && PAID_STATUSES.has(charge.status))) {
      await this.prisma.titheGuestGift.update({ where: { id: giftId }, data: { providerStatus: charge.status } });
    }
  }

  /**
   * Estorno/chargeback confirmado pelo provedor de uma oferta já liquidada.
   * Total: a oferta volta a CANCELLED, a entrada é anulada por uma saída
   * (rastro contábil) e o comprovante deixa de valer. Parcial (B20): sai só a
   * diferença ainda não revertida e a oferta segue confirmada pelo líquido.
   * refundedAmount (total já estornado) é o controle idempotente.
   */
  private async reverse(
    gift: { id: string; parishId: string; campaignId: string | null; name: string; txid: string; paymentMethod: string; amount: number; amountPaid: number | null; refundedAmount: number; financialTransactionId: string | null },
    refund: { total: number; full: boolean },
  ): Promise<boolean> {
    const paid = round2(gift.amountPaid ?? gift.amount);
    const before = gift.refundedAmount ?? 0;
    const full = refund.full || refund.total >= paid - 0.005;
    const target = full ? paid : Math.min(refund.total, paid);
    let amount = round2(target - Math.min(round2(before), paid));
    if (amount <= 0) return true;
    const parish = await this.prisma.parish.findUnique({ where: { id: gift.parishId }, select: { dioceseId: true } });
    const campaign = gift.campaignId ? await this.prisma.titheCampaign.findUnique({ where: { id: gift.campaignId }, select: { name: true } }) : null;
    const reversed = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.titheGuestGift.updateMany({
        where: { id: gift.id, status: 'CONFIRMED', refundedAmount: before },
        data: full
          ? { status: 'CANCELLED', note: 'Estornado pelo provedor', providerStatus: 'refunded', refundedAmount: refund.total }
          : { providerStatus: 'partially_refunded', refundedAmount: refund.total },
      });
      if (moved.count !== 1) return false;
      // R4#17: a entrada já pode ter sido estornada à mão na campanha (antes da
      // correção): a saída só completa o que falta até o total estornado — o
      // estado da oferta acompanha o provedor mesmo sem lançamento novo
      if (gift.financialTransactionId) {
        const booked = await tx.financialTransaction.findMany({
          where: { reversalOfId: gift.financialTransactionId, type: TransactionType.EXPENSE },
          select: { amount: true },
        });
        const alreadyOut = round2(booked.reduce((sum, r) => sum + r.amount, 0));
        amount = Math.min(amount, round2(target - alreadyOut));
        if (amount <= 0) return true;
      }
      await tx.financialTransaction.create({
        data: {
          type: TransactionType.EXPENSE,
          category: 'Ofertas',
          amount,
          description: `Estorno${full ? '' : ' parcial'} ${campaign ? `campanha ${campaign.name}` : 'oferta de visitante'} — ${safeName(gift.name)} (${appMethodLabel(gift.paymentMethod)} provedor ${gift.txid})`,
          date: this.tithe['civilDate'](null),
          communityId: null,
          parishId: gift.parishId,
          dioceseId: parish?.dioceseId ?? null,
          campaignId: gift.campaignId,
          reversalOfId: gift.financialTransactionId,
          guestGiftId: gift.id,
        },
      });
      return true;
    });
    if (!reversed) return false;
    await this.auditService.log({
      actor: null,
      action: 'UPDATE',
      entity: 'TitheGuestGift',
      entityId: gift.id,
      before: { status: 'CONFIRMED', refundedAmount: before },
      after: full ? { status: 'CANCELLED', providerStatus: 'refunded', refundedAmount: refund.total } : { status: 'CONFIRMED', providerStatus: 'partially_refunded', refundedAmount: refund.total },
      metadata: { source: 'provider', reversedAmount: Math.max(0, amount), partial: !full },
    });
    await this.tithe.notifyTreasury(
      { communityId: null, parishId: gift.parishId },
      full ? 'Oferta de visitante estornada' : 'Estorno parcial de oferta de visitante',
      amount <= 0
        ? `A oferta ${gift.txid} (${money(paid)}, ${safeName(gift.name)}) foi estornada no provedor; a entrada já tinha sido estornada à mão na campanha, então nenhum lançamento novo foi criado.`
        : full
          ? `A oferta ${gift.txid} (${money(paid)}, ${safeName(gift.name)}) foi estornada no provedor: um lançamento de saída anulou a entrada e o comprovante deixou de valer.`
          : `A oferta ${gift.txid} (${money(paid)}, ${safeName(gift.name)}) teve ${money(amount)} estornados no provedor: um lançamento de saída desse valor foi criado.`,
      { kind: 'tithe-guest-refunded', giftId: gift.id },
    );
    return true;
  }

  /** Chamado pelo webhook quando a cobrança não é de um TitheIntent: devolve true se era oferta de visitante. */
  async settleByProvider(parishId: string, providerRef: string, charge: ProviderCharge): Promise<boolean> {
    const gift = await this.prisma.titheGuestGift.findFirst({ where: { parishId, providerRef } });
    if (!gift) return false;
    await this.applyCharge(gift.id, charge);
    return true;
  }

  /**
   * Job diário (LGPD): oferta nunca paga não guarda dado pessoal sem prazo.
   * Aberta há mais de 7 dias (e com o QR/boleto já vencido) é encerrada — a do
   * provedor é conferida antes (o webhook pode ter falhado) e cancelada lá; a
   * liquidação tardia pelo provedor continua valendo (settle aceita CANCELLED).
   * Encerrada sem pagamento perde CPF, mensagem e IP. "Já paguei" sem
   * conferência há 30 dias vira aviso à tesouraria (uma vez). Paga com valor
   * divergente (mismatch) não expira: espera a conciliação manual.
   */
  async expireStale(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - GIFT_EXPIRE_AFTER_DAYS * 24 * 60 * 60 * 1000);
    const scrub = { cpf: null, message: null, createdByIp: null };
    // `not` do Prisma não casa NULL: a situação vazia precisa entrar explícita
    const notMismatch = { OR: [{ providerStatus: null }, { providerStatus: { not: 'mismatch' } }] };
    const stale = await this.prisma.titheGuestGift.findMany({
      where: { status: 'CREATED', createdAt: { lt: cutoff }, OR: [{ qrExpiresAt: null }, { qrExpiresAt: { lt: now } }], AND: [notMismatch] },
      select: { id: true, parishId: true, method: true, providerRef: true, createdAt: true },
      take: 500,
    });
    const giveUpBefore = new Date(now.getTime() - GIFT_SYNC_GIVE_UP_DAYS * 24 * 60 * 60 * 1000);
    let count = 0;
    for (const gift of stale) {
      if (gift.method === 'GATEWAY' && gift.providerRef) {
        const parish = await this.tithe.parishFor(gift.parishId);
        if (parish && this.paymentsService.hasProvider(parish)) {
          const provider = this.paymentsService.forParish(parish);
          try {
            await this.applyCharge(gift.id, await provider.getCharge(gift.providerRef));
          } catch (error) {
            // Provedor fora do ar: tenta de novo amanhã — até a cobrança ficar velha demais para seguir esperando
            this.logger.warn(`Expiração da oferta ${gift.id}: ${String(error)}`);
            if (gift.createdAt >= giveUpBefore) continue;
          }
          const fresh = await this.prisma.titheGuestGift.findUnique({ where: { id: gift.id }, select: { status: true, providerStatus: true } });
          if (fresh?.status !== 'CREATED') continue;
          // Cartão em análise de risco ou cobrança em disputa: o provedor decide, não o prazo.
          // Paga com valor divergente: vai à conciliação manual, não expira
          if (fresh.providerStatus === 'in_review' || fresh.providerStatus === 'disputed' || fresh.providerStatus === 'mismatch') continue;
          await provider.cancelCharge(gift.providerRef).catch(() => undefined);
        }
      }
      const moved = await this.prisma.titheGuestGift.updateMany({
        where: { id: gift.id, status: 'CREATED', AND: [notMismatch] },
        data: { status: 'CANCELLED', note: GIFT_EXPIRED_NOTE, ...scrub },
      });
      count += moved.count;
    }
    // Encerradas sem pagamento (recusadas, canceladas no provedor) também não guardam CPF/IP
    await this.prisma.titheGuestGift.updateMany({
      where: {
        status: 'CANCELLED',
        confirmedAt: null,
        refundedAmount: 0,
        updatedAt: { lt: cutoff },
        OR: [{ cpf: { not: null } }, { message: { not: null } }, { createdByIp: { not: null } }],
      },
      data: scrub,
    });
    // Um aviso por paróquia no dia em que o "já paguei" completa 30 dias sem conferência
    const declaredFrom = new Date(now.getTime() - (DECLARED_WARN_AFTER_DAYS + 1) * 24 * 60 * 60 * 1000);
    const declaredTo = new Date(now.getTime() - DECLARED_WARN_AFTER_DAYS * 24 * 60 * 60 * 1000);
    const pending = await this.prisma.titheGuestGift.groupBy({
      by: ['parishId'],
      where: { status: 'DECLARED', declaredAt: { gte: declaredFrom, lt: declaredTo } },
      _count: { _all: true },
    });
    for (const row of pending) {
      await this.tithe.notifyTreasury(
        { communityId: null, parishId: row.parishId },
        'Ofertas de visitante esperando conferência',
        `${row._count._all === 1 ? 'Uma oferta de visitante está' : `${row._count._all} ofertas de visitante estão`} há ${DECLARED_WARN_AFTER_DAYS} dias com "já paguei" sem conferência. Confira no extrato e confirme ou recuse em Financeiro > Visitantes.`,
        { kind: 'tithe-guest-declared-stale' },
      );
    }
    return count;
  }

  private async sendReceipt(giftId: string): Promise<boolean> {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id: giftId }, include: { campaign: { select: { name: true } }, parish: { select: { name: true } } } });
    if (!gift || gift.status !== 'CONFIRMED') return false;
    const value = money(gift.amountPaid ?? gift.amount);
    const web = this.publicWebUrl();
    const link = web ? `${web}/doar/recibo/${gift.receiptToken}` : null;
    const apiBase = (process.env.PUBLIC_API_URL ?? 'https://parish-backend-production.up.railway.app/api/v1').replace(/\/$/, '');
    const pdfLink = `${apiBase}/public/tithe/gifts/${gift.receiptToken}/receipt.pdf`;
    const subject = `Recibo da sua oferta — ${gift.parish.name}`;
    const textBody = [
      `Olá, ${gift.name}!`,
      '',
      `Recebemos sua oferta de ${value}${gift.campaign ? ` para a campanha "${gift.campaign.name}"` : ''} em ${day(gift.confirmedAt)}.`,
      `Identificador: ${gift.txid}`,
      '',
      `Comprovante em PDF: ${pdfLink}`,
      ...(link ? [`Acompanhe: ${link}`] : []),
      '',
      'Deus lhe pague pela generosidade!',
      gift.parish.name,
    ].join('\n');
    const html = `<p>Olá, ${escapeHtml(gift.name)}!</p><p>Recebemos sua oferta de <strong>${escapeHtml(value)}</strong>${gift.campaign ? ` para a campanha <strong>${escapeHtml(gift.campaign.name)}</strong>` : ''} em ${day(gift.confirmedAt)}.<br>Identificador: <code>${escapeHtml(gift.txid)}</code></p><p><a href="${pdfLink}">Baixar comprovante (PDF)</a>${link ? ` · <a href="${link}">Acompanhar</a>` : ''}</p><p>Deus lhe pague pela generosidade!<br>${escapeHtml(gift.parish.name)}</p>`;
    try {
      const sent = await this.emailService.trySend(gift.email, subject, textBody, html);
      if (sent) await this.prisma.titheGuestGift.update({ where: { id: giftId }, data: { receiptSentAt: new Date() } });
      return sent;
    } catch (error) {
      this.logger.warn(`Recibo por e-mail falhou (${giftId}): ${String(error)}`);
      return false;
    }
  }

  /** Comprovante em PDF (público, pelo token — só depois de confirmada). */
  async receiptPdf(token: string): Promise<Buffer> {
    const gift = await this.byToken(token);
    if (gift.status !== 'CONFIRMED') {
      throw new BadRequestException(gift.providerStatus === 'refunded' ? 'Esta oferta foi estornada — o comprovante não é mais válido' : 'Comprovante disponível depois da confirmação');
    }
    return this.pdfService.renderCertificateDocument({
      logo: await this.tithe.fetchLogo(gift.parish.logoUrl),
      title: 'Comprovante de Oferta',
      organization: gift.parish.name,
      subtitle: gift.campaign ? `Campanha ${gift.campaign.name}` : 'Oferta',
      orientation: 'portrait',
      pages: [
        {
          recipientName: safeName(gift.name),
          bodyParagraphs: [
            // Estorno parcial: o comprovante vale pelo que ficou com a paróquia
            `Contribuiu com ${money(round2((gift.amountPaid ?? gift.amount) - (gift.refundedAmount ?? 0)))}`,
            gift.campaign ? `para a campanha “${gift.campaign.name}”,` : 'como oferta,',
            `via ${appMethodLabel(gift.paymentMethod).toLowerCase()} (id ${gift.txid}), confirmado em ${day(gift.confirmedAt)}.`,
            'Deus lhe pague pela generosidade.',
          ],
          signatureLines: ['Tesouraria Paroquial'],
        },
      ],
      footer: `Emitido pelo Parish em ${day(new Date())}`,
    });
  }

  // ===== TESOURARIA =====

  private async assertParish(user: CurrentUser, parishId: string) {
    if (!this.tithe.canManage(user.role)) throw new ForbiddenException('Sem permissão financeira');
    const scope = await this.tithe.financeScope(user);
    if (scope.parishIds && !scope.parishIds.includes(parishId)) throw new ForbiddenException('Paróquia fora do seu escopo');
    if (scope.communityIds) {
      // Coordenação de comunidade: ofertas de visitante são da paróquia — só a administração paroquial concilia
      throw new ForbiddenException('Ofertas de visitante são conciliadas pela administração paroquial');
    }
  }

  async list(user: CurrentUser, filters: { parishId?: string; status?: string; month?: string; q?: string }) {
    const parishId = filters.parishId || user.parishId;
    if (!parishId) throw new BadRequestException('Informe a paróquia');
    await this.assertParish(user, parishId);
    const status = (filters.status ?? 'DECLARED').toUpperCase();
    const where: any = { parishId };
    if (status !== 'ALL') where.status = ['CREATED', 'DECLARED', 'CONFIRMED', 'CANCELLED'].includes(status) ? status : 'DECLARED';
    // Mês da oferta (AAAA-MM, pelo dia em Brasília)
    const month = typeof filters.month === 'string' ? filters.month.trim() : '';
    if (month) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BadRequestException('Mês inválido (use AAAA-MM)');
      const [year, mm] = month.split('-').map(Number);
      const next = mm === 12 ? `${year + 1}-01` : `${year}-${String(mm + 1).padStart(2, '0')}`;
      where.createdAt = { gte: new Date(`${month}-01T00:00:00.000-03:00`), lt: new Date(`${next}-01T00:00:00.000-03:00`) };
    }
    // Busca por nome, e-mail ou id do Pix
    const q = text(filters.q, 80);
    if (q.length >= 2) {
      where.OR = [{ name: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }, { txid: { contains: q, mode: 'insensitive' } }];
    }
    const gifts = await this.prisma.titheGuestGift.findMany({ where, orderBy: [{ status: 'asc' }, { createdAt: 'desc' }], include: { campaign: { select: { id: true, name: true } } }, take: 300 });
    return gifts.map((g) => ({
      id: g.id,
      name: safeName(g.name),
      email: g.email,
      cpfMasked: g.cpf ? `***.${g.cpf.slice(3, 6)}.${g.cpf.slice(6, 9)}-**` : null,
      amount: g.amount,
      amountPaid: g.amountPaid,
      feeAmount: g.feeAmount,
      refundedAmount: g.refundedAmount,
      message: g.message,
      campaign: g.campaign,
      status: g.status,
      method: g.method,
      paymentMethod: g.paymentMethod,
      providerStatus: g.providerStatus,
      txid: g.txid,
      note: g.note,
      receiptSentAt: g.receiptSentAt,
      declaredAt: g.declaredAt,
      confirmedAt: g.confirmedAt,
      createdAt: g.createdAt,
      confirmableAfterExpiry: confirmableAfterExpiry(g),
    }));
  }

  async confirm(user: CurrentUser, id: string, dto: { date?: string; amountPaid?: number }) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id } });
    if (!gift) throw new NotFoundException('Oferta não encontrada');
    await this.assertParish(user, gift.parishId);
    if (gift.status === 'CONFIRMED') throw new BadRequestException('Já confirmada');
    const afterExpiry = confirmableAfterExpiry(gift);
    if (gift.status === 'CANCELLED' && !afterExpiry) throw new BadRequestException('Oferta cancelada');
    if (gift.method === 'GATEWAY' && gift.providerRef && gift.providerStatus !== 'mismatch') throw new BadRequestException('Cobrança do provedor: a confirmação é automática — use “Consultar provedor”');
    const informed = dto.amountPaid !== undefined && dto.amountPaid !== null && String(dto.amountPaid).trim() !== '';
    // Divergência: o provedor informou outro valor — vale o que caiu na conta, nunca o esperado por omissão
    if (gift.providerStatus === 'mismatch' && !informed) throw new BadRequestException('Informe o valor que realmente caiu na conta (o provedor informou um valor diferente)');
    const paidAmount = informed ? Math.round(Number(dto.amountPaid) * 100) / 100 : gift.amount;
    if (!Number.isFinite(paidAmount) || paidAmount <= 0 || paidAmount > MAX_AMOUNT) throw new BadRequestException('Valor pago inválido');
    let paidAt = new Date(`${this.plusDays(0)}T12:00:00.000Z`);
    if (dto.date) {
      const raw = String(dto.date).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) throw new BadRequestException('Data inválida (use AAAA-MM-DD)');
      paidAt = new Date(`${raw}T12:00:00.000Z`);
      if (Number.isNaN(paidAt.getTime()) || paidAt.getTime() > Date.now() + 24 * 60 * 60 * 1000) throw new BadRequestException('Data inválida');
      assertLedgerDate(paidAt);
      await assertMonthOpen(this.prisma, { parishId: gift.parishId, date: paidAt });
    }
    const settled = await this.settle(id, { paidAmount, paidAt, byUserId: user.id, source: 'treasury', afterExpiry });
    return settled ? { id, status: settled.status, receiptSentAt: settled.receiptSentAt } : { id, status: gift.status };
  }

  async reject(user: CurrentUser, id: string, rawReason?: string) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id } });
    if (!gift) throw new NotFoundException('Oferta não encontrada');
    await this.assertParish(user, gift.parishId);
    if (gift.status === 'CONFIRMED') throw new BadRequestException('Já confirmada');
    const reason = text(rawReason, 200) || 'Pix não localizado no extrato';
    const moved = await this.prisma.titheGuestGift.updateMany({ where: { id, status: { in: ['CREATED', 'DECLARED'] } }, data: { status: 'CANCELLED', note: reason } });
    if (moved.count !== 1) throw new BadRequestException('Esta oferta já foi encerrada');
    await this.auditService.log({ actor: this.tithe.auditActor(user), action: 'UPDATE', entity: 'TitheGuestGift', entityId: id, before: { status: gift.status }, after: { status: 'CANCELLED', note: reason } });
    return { id, status: 'CANCELLED' };
  }

  async syncForFinance(user: CurrentUser, id: string) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id } });
    if (!gift) throw new NotFoundException('Oferta não encontrada');
    await this.assertParish(user, gift.parishId);
    if (gift.method !== 'GATEWAY' || !gift.providerRef) throw new BadRequestException('Esta oferta não é do provedor — confira no extrato');
    const parish = await this.tithe.parishFor(gift.parishId);
    if (!parish || !this.paymentsService.hasProvider(parish)) throw new BadRequestException('Provedor não configurado');
    const provider = this.paymentsService.forParish(parish);
    let charge = await provider.getCharge(gift.providerRef);
    // Já confirmada: a consulta é como a tesouraria descobre estorno (total ou parcial)
    if (gift.status === 'CONFIRMED') charge = await this.tithe.withRefundTotal(provider, charge);
    await this.applyCharge(gift.id, charge);
    const fresh = await this.prisma.titheGuestGift.findUnique({ where: { id } });
    return { id, status: fresh?.status, providerStatus: fresh?.providerStatus };
  }

  async resendReceipt(user: CurrentUser, id: string) {
    const gift = await this.prisma.titheGuestGift.findUnique({ where: { id } });
    if (!gift) throw new NotFoundException('Oferta não encontrada');
    await this.assertParish(user, gift.parishId);
    if (gift.status !== 'CONFIRMED') throw new BadRequestException('Recibo só depois da confirmação');
    const sent = await this.sendReceipt(id);
    return { id, sent };
  }
}
