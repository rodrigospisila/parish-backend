import { BadRequestException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { randomBytes, createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../database/prisma.service';
import { MessagingService } from '../messaging/messaging.service';
import { EmailService } from '../messaging/email.service';
import { AuditService } from '../../common/audit.service';
import { emailInsensitive, pickEmailMatch } from './email-lookup';
import { isProductionEnv } from '../messaging/log-mask';
import { lockUserRowQuery } from './session-lock';
import { findUniqueUserIdByPhoneDigits } from './phone-lookup';
import { isTechnicalEmail, publicWebBase } from '../invites/invite-token';
import { SessionSecurityService } from './session-security.service';

const RESET_TTL_MINUTES = 30;
/** O token emitido: 64 caracteres hexadecimais (32 bytes). */
const RESET_TOKEN_PATTERN = /[a-f0-9]{64}/i;

/**
 * Tira o token do que a pessoa colou: no celular, "Copiar" numa mensagem de
 * SMS leva a frase inteira ("Código de redefinição Parish: … (válido por 30 min).").
 */
export const extractResetToken = (raw: string): string => {
  const match = RESET_TOKEN_PATTERN.exec(raw);
  return match ? match[0].toLowerCase() : raw.trim();
};

/**
 * Mensagem de entrega: o código continua no texto (o app 1.2.0 pede para
 * colá-lo) e o link abre o painel já na etapa da nova senha. O token vai no
 * fragmento (#), que não chega ao servidor nem a logs de acesso e Referer.
 */
export const resetMessage = (token: string, webBase: string | null | undefined): string =>
  `Código de redefinição Parish: ${token} (vale por ${RESET_TTL_MINUTES} min). ` +
  `Ou abra o link: ${publicWebBase(webBase)}/forgot-password#token=${token}`;
/** Truncado ao segundo, como o `iat` dos JWTs (mesma regra do session-security). */
const revocationInstant = () => new Date(Math.floor(Date.now() / 1000) * 1000);

/**
 * Recuperação de senha por autoatendimento (roadmap 1.4).
 *
 * Princípios de segurança:
 * - Sem enumeração de contas: `forgotPassword` responde sempre igual, exista ou não o usuário.
 * - Token de uso único, alta entropia (32 bytes), com validade curta.
 * - Guardamos apenas o SHA-256 do token; o valor em claro só viaja no canal de entrega.
 * - Entrega por e-mail (SMTP) com SMS de reserva. Só em DESENVOLVIMENTO, sem
 *   canal, o token vai para o log; em produção o log registra apenas o evento.
 * - Tempo de resposta igual exista ou não a conta: a emissão e o envio correm
 *   em segundo plano (o SMTP lento denunciaria as contas existentes).
 */
@Injectable()
export class PasswordResetService implements OnModuleInit {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly messagingService: MessagingService,
    private readonly emailService: EmailService,
    private readonly auditService: AuditService,
    // Aviso ao titular da senha redefinida (BAUT-06); opcional só para specs
    @Optional() private readonly security?: SessionSecurityService,
  ) {}

  /** Produção sem nenhum canal de entrega: o "esqueci a senha" não funciona — avisa já no boot. */
  onModuleInit() {
    if (isProductionEnv() && !this.emailService.configured && !this.messagingService.smsConfigured) {
      this.logger.error('Nenhum canal de recuperação de senha configurado (SMTP_* ou TWILIO_*): os códigos não chegam a ninguém');
    }
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  async forgotPassword(params: { email?: string; phone?: string }): Promise<{ message: string }> {
    const genericResponse = {
      message: 'Se houver uma conta com esses dados, enviaremos as instruções de redefinição.',
    };

    if (!params.email && !params.phone) {
      throw new BadRequestException('Informe e-mail ou telefone');
    }

    // App 1.2.0: o campo "E-mail" manda o celular digitado nele (sem "@") — vale como celular
    const typedValue = params.email?.trim() || null;
    const emailIsPhone = !!typedValue && !typedValue.includes('@');
    const rawPhone = params.phone || (emailIsPhone ? typedValue : null);
    const normalizedPhone = rawPhone ? this.messagingService.normalizePhone(rawPhone) : null;

    const typedEmail = emailIsPhone ? null : typedValue;
    if (!typedEmail && !normalizedPhone) {
      return genericResponse;
    }

    // E-mail sem diferença de caixa (mesma regra do login): conta antiga
    // gravada como "Maria@Gmail.com" recupera a senha digitando em minúsculas
    const candidates = await this.prisma.user.findMany({
      where: {
        isActive: true,
        OR: [
          ...(typedEmail ? [{ email: emailInsensitive(typedEmail) }] : []),
          ...(normalizedPhone ? [{ phone: normalizedPhone }] : []),
        ],
      },
      select: { id: true, email: true, phone: true },
      orderBy: { createdAt: 'asc' },
      take: 5,
    });
    // Se o e-mail casar com mais de uma conta (diferem só na caixa), prefere o igual exato
    const byEmail = typedEmail ? pickEmailMatch(candidates, typedEmail) : null;
    const user =
      byEmail ??
      candidates.find((candidate) => !!normalizedPhone && candidate.phone === normalizedPhone) ??
      (normalizedPhone ? await this.findLegacyPhoneUser(normalizedPhone) : null);

    // Nunca revela se a conta existe
    if (!user) {
      return genericResponse;
    }

    // Segundo plano: a resposta sai já, no mesmo tempo do caso "conta inexistente".
    // Achada pelo celular: a pessoa espera o SMS, que vai primeiro
    void this.issueAndDeliver(user, !byEmail).catch((error) =>
      this.logger.error(`Falha ao emitir a redefinição de senha (usuário ${user.id}): ${String(error)}`),
    );

    return genericResponse;
  }

  /**
   * Conta antiga com o celular gravado fora do padrão ("(42) 99999-8888"):
   * casa pelos dígitos, só se for a única conta ativa com eles (ux-acesso-18).
   */
  private async findLegacyPhoneUser(phone: string) {
    const id = await findUniqueUserIdByPhoneDigits(this.prisma, phone, { activeOnly: true });
    if (!id) return null;
    return this.prisma.user.findUnique({ where: { id }, select: { id: true, email: true, phone: true } });
  }

  /** Emite o token (invalidando os anteriores), entrega e audita. */
  private async issueAndDeliver(
    user: { id: string; email: string | null; phone: string | null },
    smsFirst = false,
  ): Promise<void> {
    // Invalida tokens anteriores ainda válidos
    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: user.id, usedAt: null },
    });

    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000);

    await this.prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: this.hashToken(token), expiresAt },
    });

    const delivered = await this.deliverToken(user.id, user.email, user.phone, token, smsFirst);

    await this.auditService.log({
      actor: { id: user.id },
      action: 'PASSWORD_RESET',
      entity: 'User',
      entityId: user.id,
      metadata: { stage: 'requested', delivered },
    });
  }

  async resetPassword(token: string, newPassword: string): Promise<{ message: string }> {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: this.hashToken(extractResetToken(token)) },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new BadRequestException('O código de redefinição está errado ou já venceu. Confira o código ou peça outro.');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.prisma.$transaction([
      // Trava da linha do usuário (#39): um refresh em andamento não grava o token novo depois da revogação
      lockUserRowQuery(this.prisma, record.userId),
      this.prisma.user.update({
        where: { id: record.userId },
        // sessionsRevokedAt: access tokens já emitidos (inclusive o de um invasor) caem na hora
        data: { password: hashedPassword, forcePasswordChange: false, sessionsRevokedAt: revocationInstant() },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      // Invalida sessões existentes: força novo login com a nova senha
      this.prisma.refreshToken.deleteMany({ where: { userId: record.userId } }),
    ]);

    await this.auditService.log({
      actor: { id: record.userId },
      action: 'PASSWORD_RESET',
      entity: 'User',
      entityId: record.userId,
      metadata: { stage: 'completed' },
    });
    const owner = await this.prisma.user.findUnique({
      where: { id: record.userId },
      select: { id: true, email: true, name: true },
    });
    if (owner) {
      this.security?.notifyAccountChange(
        owner,
        'Sua senha foi redefinida',
        'A senha da sua conta Parish foi redefinida pelo "Esqueci a senha" e as sessões abertas foram encerradas. Se não foi você, peça um novo código agora e avise a secretaria.',
      );
    }

    return { message: 'Senha redefinida com sucesso. Faça login com a nova senha.' };
  }

  /**
   * Entrega o token; devolve se algum canal aceitou. Canal preferencial: e-mail,
   * com SMS de reserva — ou o contrário quando o pedido veio pelo celular. O
   * e-mail técnico de quem entrou só com o celular (convite) não é roteável e
   * nunca é usado.
   */
  private async deliverToken(
    userId: string,
    email: string | null,
    phone: string | null,
    token: string,
    smsFirst = false,
  ): Promise<boolean> {
    const message = resetMessage(token, process.env.PUBLIC_WEB_URL);

    const viaEmail = async (): Promise<boolean> =>
      !!email &&
      !isTechnicalEmail(email) &&
      this.emailService.configured &&
      this.emailService.trySend(email, 'Redefinição de senha — Parish', message);

    const viaSms = async (): Promise<boolean> => {
      if (!phone || !this.messagingService.smsConfigured) return false;
      const normalized = this.messagingService.normalizePhone(phone);
      return !!normalized && this.messagingService.trySendSms(normalized, message);
    };

    const channels = smsFirst ? [viaSms, viaEmail] : [viaEmail, viaSms];
    for (const send of channels) {
      if (await send()) {
        return true;
      }
    }

    // Produção: nunca o token no log (quem lê o log tomaria a conta) — só o evento
    if (isProductionEnv()) {
      this.logger.error(`Redefinição de senha do usuário ${userId} não foi entregue: nenhum canal disponível`);
    } else {
      this.logger.log(`[RESET DEV] token de redefinição gerado: ${token}`);
    }
    return false;
  }
}
