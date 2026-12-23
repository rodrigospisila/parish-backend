import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { describeProviderError, isProductionEnv, maskPhone, normalizeBrazilianPhone } from './log-mask';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const twilio = require('twilio') as (sid: string, token: string) => {
  messages: { create(opts: { body?: string; from: string; to: string; contentSid?: string; contentVariables?: string }): Promise<unknown> };
};

/**
 * Códigos do Twilio para número que não recebe SMS (inválido, fixo, região não
 * liberada, descadastrado): erro do usuário (400), não indisponibilidade.
 */
const TWILIO_BAD_NUMBER_CODES = new Set([21211, 21214, 21217, 21408, 21610, 21612, 21614]);
const SMS_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SMS_DAILY_LIMIT = 500;

/**
 * Servico compartilhado de mensageria (SMS via Twilio).
 * Centraliza o client Twilio usado pelo OTP e pelos fallbacks de notificacao.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);
  private twilioClient: ReturnType<typeof twilio> | null = null;
  private readonly fromNumber: string | undefined;
  private readonly authToken: string | undefined;
  /** Remetente WhatsApp (ex.: whatsapp:+14155238886 no sandbox) */
  private readonly whatsappFrom: string | undefined;
  /** Templates aprovados (Content SID) para mensagens iniciadas pela paróquia fora da janela de 24h */
  private readonly whatsappContentSid: string | undefined;
  private readonly whatsappContentSids: Record<string, string | undefined> = {};
  private readonly smsDailyLimit: number;
  private smsWindowStartedAt = 0;
  private smsSentInWindow = 0;

  constructor(private readonly configService: ConfigService) {
    const dailyLimit = Number(this.configService.get<string>('SMS_DAILY_LIMIT'));
    this.smsDailyLimit = Number.isFinite(dailyLimit) && dailyLimit > 0 ? Math.floor(dailyLimit) : DEFAULT_SMS_DAILY_LIMIT;
    const accountSid = this.configService.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.configService.get<string>('TWILIO_AUTH_TOKEN');
    this.authToken = authToken;
    this.fromNumber = this.configService.get<string>('TWILIO_PHONE_NUMBER');
    const wa = this.configService.get<string>('TWILIO_WHATSAPP_FROM');
    this.whatsappFrom = wa ? (wa.startsWith('whatsapp:') ? wa : `whatsapp:${wa}`) : undefined;
    this.whatsappContentSid = this.configService.get<string>('TWILIO_WHATSAPP_CONTENT_SID') || undefined;
    this.whatsappContentSids = {
      pix: this.whatsappContentSid,
      reminder: this.configService.get<string>('TWILIO_WHATSAPP_CONTENT_SID_REMINDER') || undefined,
      thanks: this.configService.get<string>('TWILIO_WHATSAPP_CONTENT_SID_THANKS') || undefined,
    };
    if (accountSid && authToken) {
      this.twilioClient = twilio(accountSid, authToken);
    }
  }

  /** Indica se o envio de SMS esta configurado (credenciais + numero de origem). */
  get smsConfigured(): boolean {
    return !!(this.twilioClient && this.fromNumber);
  }

  /** WhatsApp configurado (credenciais + remetente WhatsApp). */
  get whatsappConfigured(): boolean {
    return !!(this.twilioClient && this.whatsappFrom);
  }

  /**
   * Envia WhatsApp em modo best-effort. Com TWILIO_WHATSAPP_CONTENT_SID
   * definido e `variables` informadas, usa o template aprovado (obrigatório
   * fora da janela de 24h em produção); senão manda texto (sandbox/janela).
   */
  async trySendWhatsApp(to: string, body: string, variables?: Record<string, string>, purpose: 'pix' | 'reminder' | 'thanks' = 'pix'): Promise<boolean> {
    const e164 = this.normalizePhone(to);
    if (!e164) return false;
    if (!this.whatsappConfigured) {
      // Produção: só o evento, com o telefone mascarado — nunca o conteúdo
      if (isProductionEnv()) this.logger.warn(`WhatsApp não configurado — mensagem para ${maskPhone(e164)} descartada`);
      else this.logger.log(`[WHATSAPP DEV] ${e164} -> ${body.slice(0, 120)}`);
      return false;
    }
    try {
      const target = `whatsapp:${e164}`;
      const contentSid = this.whatsappContentSids[purpose];
      if (contentSid && variables) {
        await this.twilioClient!.messages.create({ from: this.whatsappFrom!, to: target, contentSid, contentVariables: JSON.stringify(variables) });
      } else {
        await this.twilioClient!.messages.create({ body, from: this.whatsappFrom!, to: target });
      }
      return true;
    } catch (error) {
      this.logger.warn(`Falha ao enviar WhatsApp para ${maskPhone(e164)}: ${describeProviderError(error)}`);
      return false;
    }
  }

  /**
   * Valida a assinatura X-Twilio-Signature de um webhook: HMAC-SHA1 (auth token)
   * da URL completa + parâmetros POST ordenados por nome, em base64.
   */
  validateTwilioSignature(url: string, params: Record<string, unknown>, signature: string | undefined): boolean {
    if (!this.authToken || !signature) return false;
    const data = url + Object.keys(params).sort().map((k) => `${k}${String(params[k] ?? '')}`).join('');
    const expected = createHmac('sha1', this.authToken).update(data, 'utf8').digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Normaliza telefone brasileiro para E.164 (+5511999999999).
   * Retorna null quando o numero e invalido (nao lanca exception).
   */
  normalizePhone(raw: string): string | null {
    return normalizeBrazilianPhone(raw);
  }

  /**
   * Envia SMS e propaga erros de entrega (usado em fluxos que precisam falhar alto, ex.: OTP).
   * Sem Twilio configurado: em produção falha com 503 e loga só o evento (o
   * corpo pode ser um código de acesso); em desenvolvimento loga o conteúdo.
   */
  async sendSms(to: string, body: string): Promise<void> {
    if (!this.smsConfigured) {
      if (isProductionEnv()) {
        this.logger.error(`SMS não configurado (TWILIO_*) — envio para ${maskPhone(to)} recusado`);
        throw new ServiceUnavailableException('Envio de SMS indisponível no momento. Tente mais tarde.');
      }
      this.logger.log(`[SMS DEV] ${to} -> ${body}`);
      return;
    }

    this.reserveDailySms();
    try {
      await this.twilioClient!.messages.create({
        body,
        from: this.fromNumber!,
        to,
      });
    } catch (error) {
      const code = Number((error as { code?: unknown })?.code);
      this.logger.warn(`Twilio recusou o SMS para ${maskPhone(to)} (código ${Number.isFinite(code) ? code : '-'})`);
      if (TWILIO_BAD_NUMBER_CODES.has(code)) {
        throw new BadRequestException('Não foi possível enviar o SMS para este número. Confira o DDD e o número.');
      }
      throw new ServiceUnavailableException('Envio de SMS indisponível no momento. Tente mais tarde.');
    }
  }

  /**
   * Teto diário dos SMS de código (OTP do cadastro e reivindicação): cada
   * número novo gera um SMS pago, e o limite por IP não segura robô com vários
   * IPs. Janela de 24 h em memória (uma instância); aviso no log a 80%.
   */
  private reserveDailySms(): void {
    const now = Date.now();
    if (now - this.smsWindowStartedAt >= SMS_WINDOW_MS) {
      this.smsWindowStartedAt = now;
      this.smsSentInWindow = 0;
    }
    if (this.smsSentInWindow >= this.smsDailyLimit) {
      this.logger.error(`Teto diário de SMS atingido (${this.smsDailyLimit}, SMS_DAILY_LIMIT) — envio recusado`);
      throw new ServiceUnavailableException('Envio de SMS indisponível no momento. Tente mais tarde.');
    }
    this.smsSentInWindow += 1;
    if (this.smsSentInWindow === Math.ceil(this.smsDailyLimit * 0.8)) {
      this.logger.warn(`SMS de código: ${this.smsSentInWindow} de ${this.smsDailyLimit} nas últimas 24 h (SMS_DAILY_LIMIT)`);
    }
  }

  /**
   * Envia SMS em modo best-effort: nunca lanca exception, retorna se foi enviado.
   * Usado pelos fallbacks de notificacao.
   */
  async trySendSms(to: string, body: string): Promise<boolean> {
    if (!this.smsConfigured) {
      return false;
    }

    try {
      await this.twilioClient!.messages.create({
        body,
        from: this.fromNumber!,
        to,
      });
      return true;
    } catch (error) {
      this.logger.warn(`Falha ao enviar SMS para ${maskPhone(to)}: ${describeProviderError(error)}`);
      return false;
    }
  }
}
