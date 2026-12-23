import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';
import { describeProviderError, isProductionEnv, maskEmail } from './log-mask';
import { isTechnicalEmail } from '../invites/invite-token';

/**
 * Canal de e-mail transacional (roadmap 2.2).
 *
 * Configuração por ambiente (SMTP):
 * - SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, EMAIL_FROM
 * - Em desenvolvimento aponta para o MailHog (docker-compose: host `localhost`, porta 1025).
 * - Sem SMTP configurado, cai em fallback de log (nunca quebra o fluxo que originou o envio);
 *   em produção o log leva só o e-mail mascarado e o assunto, nunca o corpo.
 *
 * Para SendGrid, usar SMTP: host `smtp.sendgrid.net`, user `apikey`, pass = a chave da SendGrid.
 *
 * Conexões reaproveitadas (pool, até 3) e prazos curtos: um aviso a muitos fiéis
 * não abre uma conexão SMTP por e-mail, e um servidor lento não segura a
 * requisição por minutos (padrões do nodemailer: 2 min para conectar, 10 min
 * de socket). Com SUPPORT_EMAIL definido, a resposta do destinatário vai para
 * essa caixa (o remetente costuma ser um endereço que não recebe).
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private transporter: nodemailer.Transporter | null = null;
  private readonly from: string;
  private readonly replyTo: string | undefined;

  constructor(private readonly configService: ConfigService) {
    this.from = this.configService.get<string>('EMAIL_FROM') || 'no-reply@parish.local';
    this.replyTo = this.configService.get<string>('SUPPORT_EMAIL')?.trim() || undefined;

    const host = this.configService.get<string>('SMTP_HOST');
    const port = Number(this.configService.get<string>('SMTP_PORT'));

    if (host && port) {
      const user = this.configService.get<string>('SMTP_USER');
      const pass = this.configService.get<string>('SMTP_PASS');
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: user && pass ? { user, pass } : undefined,
        pool: true,
        maxConnections: 3,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
    }
  }

  get configured(): boolean {
    return this.transporter !== null;
  }

  /**
   * Envio best-effort: nunca lança exceção. Retorna se foi enviado.
   * Conta criada só com celular tem e-mail técnico (@sem-email.parish.invalid),
   * que não existe: devolve false sem enviar, para quem chama seguir para o SMS
   * (recuperação de senha, reserva dos avisos) em vez de dar por entregue.
   */
  async trySend(to: string, subject: string, text: string, html?: string): Promise<boolean> {
    if (isTechnicalEmail(to)) return false;
    if (!this.transporter) {
      if (isProductionEnv()) this.logger.warn(`SMTP não configurado — e-mail para ${maskEmail(to)} descartado ("${subject}")`);
      else this.logger.log(`[EMAIL DEV] para=${to} assunto="${subject}"`);
      return false;
    }

    try {
      await this.transporter.sendMail({ from: this.from, replyTo: this.replyTo, to, subject, text, html });
      return true;
    } catch (error) {
      this.logger.warn(`Falha ao enviar e-mail para ${maskEmail(to)}: ${describeProviderError(error)}`);
      return false;
    }
  }
}
