import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { NotificationType, UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as QRCode from 'qrcode';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../../database/prisma.service';
import { AuditService } from '../../common/audit.service';
import { EmailService } from '../messaging/email.service';
import { NotificationsService } from '../notifications/notifications.service';
import { decryptSecret, encryptSecret, isPaymentsCryptoConfigured, keyedHash } from '../payments/payment-crypto';
import { isRoleAtLeast } from './constants/role-hierarchy';
import { newTotpSecret, otpauthUrl, verifyTotp } from './totp';
import { LoginAttemptsService, loginAccountKey } from './login-attempts.service';
import { lockUserRow } from './session-lock';
import { isTechnicalEmail } from '../invites/invite-token';

export interface LoginMeta {
  ip?: string | null;
  userAgent?: string | null;
  deviceId?: string | null;
  deviceName?: string | null;
}

export interface ChallengeClaims {
  userId: string;
  jti: string;
  /** expiração em ms */
  exp: number;
}

/** Papéis para os quais o 2FA é recomendado (mexem com dinheiro/dados sensíveis). */
export const TWO_FACTOR_RECOMMENDED: UserRole[] = [UserRole.SYSTEM_ADMIN, UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR];
/**
 * Códigos estáveis dos erros do 2FA (CAPP-12): o app 1.2.0 decide pelo TEXTO
 * (/expirad/, /desafio/, /muitas tentativas/) — os textos ficam; clientes novos
 * passam a decidir pelo `code`.
 */
export const TWO_FACTOR_CHALLENGE_EXPIRED = 'TWO_FACTOR_CHALLENGE_EXPIRED';
export const TWO_FACTOR_LOCKED = 'TWO_FACTOR_LOCKED';
const BACKUP_CODES = 8;
const ISSUER = 'Parish';
const CHALLENGE_TTL = '5m';
const SETUP_TTL_MS = 15 * 60_000;
const MAX_CODE_FAILURES = 5;
const CODE_LOCK_MS = 15 * 60_000;
/**
 * Login com senha "recente" para ativar o 2FA sem redigitar a senha (app
 * 1.1.0, que não manda a senha). Igual à validade do QR (revisão #38): com
 * 5 min, quem lia o QR com calma no app antigo nunca conseguia ativar.
 */
const RECENT_AUTH_MS = SETUP_TTL_MS;
/** Exclusão da própria conta sem a senha (app 1.1.0 não a manda): só login de até 5 min. */
export const ACCOUNT_DELETION_RECENT_AUTH_MS = 5 * 60_000;

const normalizeCode = (code: string) => String(code ?? '').replace(/[\s-]/g, '').toUpperCase();
/** Códigos de recuperação novos, no formato XXXXX-XXXXX (40 bits cada). */
const newBackupCodes = () => Array.from({ length: BACKUP_CODES }, () => randomBytes(5).toString('hex').toUpperCase().replace(/(.{5})(.{5})/, '$1-$2'));
/** Códigos de recuperação: HMAC sob a chave do servidor — um dump do banco não permite força bruta dos 40 bits. */
const hashCode = (code: string) => keyedHash('2fa-backup', normalizeCode(code));
/**
 * Instante de revogação truncado ao segundo: o `iat` dos JWTs tem essa
 * granularidade, então tokens emitidos no mesmo segundo (a sessão reemitida
 * logo em seguida) continuam válidos e todos os anteriores caem.
 */
const revocationInstant = () => new Date(Math.floor(Date.now() / 1000) * 1000);
const deviceLabel = (ua: string | null | undefined, deviceName: string | null | undefined) => {
  if (deviceName) return deviceName.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  const text = String(ua ?? '');
  const os = /iPhone|iPad/.test(text) ? 'iPhone/iPad' : /Android/.test(text) ? 'Android' : /Windows/.test(text) ? 'Windows' : /Mac OS/.test(text) ? 'Mac' : /Linux/.test(text) ? 'Linux' : 'Aparelho';
  const browser = /Edg\//.test(text) ? 'Edge' : /Chrome\//.test(text) ? 'Chrome' : /Firefox\//.test(text) ? 'Firefox' : /Safari\//.test(text) ? 'Safari' : /okhttp|CFNetwork|Expo/.test(text) ? 'app Parish' : '';
  return [os, browser].filter(Boolean).join(' · ') || 'Aparelho desconhecido';
};
/**
 * O aparelho em palavras simples para o aviso de novo acesso (VAFI-12). O app
 * manda o modelo ou só a plataforma ("ios", "android", "web"); o painel manda
 * "Chrome em Windows (web)". O rótulo técnico fica na lista de aparelhos.
 */
export const friendlyDevice = (ua: string | null | undefined, deviceName: string | null | undefined) => {
  const name = String(deviceName ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
  const platform = name.toLowerCase();
  if (platform === 'ios') return 'um iPhone';
  if (platform === 'android') return 'um celular Android';
  if (platform === 'web') return 'um navegador';
  if (/\(web\)$/i.test(name)) return `o navegador ${name.replace(/\s*\(web\)$/i, '')}`;
  if (name) return `o aparelho ${name}`;
  const text = String(ua ?? '');
  if (/iPhone|iPad/.test(text)) return 'um iPhone ou iPad';
  if (/Android/.test(text)) return 'um celular Android';
  if (/okhttp|CFNetwork|Expo/.test(text)) return 'o app Parish';
  if (/Windows|Mac OS|Linux/.test(text)) return 'um navegador no computador';
  return 'um aparelho';
};

/**
 * Governança de acesso (D4.7): segundo fator (TOTP) recomendado para quem
 * administra finanças, alerta de acesso em aparelho novo e dispositivos
 * conhecidos. O segredo TOTP fica cifrado em repouso.
 */
@Injectable()
export class SessionSecurityService {
  private readonly logger = new Logger(SessionSecurityService.name);
  /** Desafios já usados (jti → expiração em ms) — uso único até expirarem. */
  private readonly consumedChallenges = new Map<string, number>();
  /** Falhas de código por usuário: 5 erros travam a conferência por 15 min (freio por conta, além do limite por IP). */
  private readonly codeFailures = new Map<string, { count: number; lockedUntil: number }>();
  /**
   * QR do 2FA gerado nesta sessão (usuário → sessão + instante). Sessão sem a
   * claim `at` (token de antes do deploy) não prova login recente; vale então
   * ter gerado o QR nesta mesma sessão há até 15 min (revisão #38/#58).
   */
  private readonly setupSessions = new Map<string, { sessionId: string | null; at: number }>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly emailService: EmailService,
    private readonly notificationsService: NotificationsService,
    // Freio de senha por conta (revisão #42); opcional só para specs antigos
    @Optional() private readonly loginAttempts?: LoginAttemptsService,
  ) {}

  // ===== desafio 2FA no login =====

  /** Segredo próprio do desafio: nem com o JWT_SECRET igual um desafio passa na JwtStrategy. */
  private challengeSecret(): string {
    return `${this.configService.get('JWT_SECRET')}:2fa-challenge`;
  }

  challenge(user: { id: string; email: string; name: string }) {
    const challengeToken = this.jwtService.sign(
      { sub: user.id, purpose: '2fa', jti: randomUUID() },
      { secret: this.challengeSecret(), expiresIn: CHALLENGE_TTL },
    );
    return { requiresTwoFactor: true as const, challengeToken, user: { id: user.id, email: user.email, name: user.name } };
  }

  verifyChallenge(token: string): ChallengeClaims {
    let payload: any;
    try {
      payload = this.jwtService.verify(token, { secret: this.challengeSecret() });
    } catch {
      throw new UnauthorizedException({ statusCode: 401, code: TWO_FACTOR_CHALLENGE_EXPIRED, message: 'Desafio expirado — entre com e-mail e senha de novo' });
    }
    if (payload?.purpose !== '2fa' || !payload.sub || !payload.jti) throw new UnauthorizedException({ statusCode: 401, code: TWO_FACTOR_CHALLENGE_EXPIRED, message: 'Desafio inválido' });
    this.sweepChallenges();
    if (this.consumedChallenges.has(String(payload.jti))) throw new UnauthorizedException({ statusCode: 401, code: TWO_FACTOR_CHALLENGE_EXPIRED, message: 'Desafio já utilizado — entre com e-mail e senha de novo' });
    return { userId: String(payload.sub), jti: String(payload.jti), exp: Number(payload.exp ?? 0) * 1000 };
  }

  /** Marca o desafio como usado (depois da sessão emitida). */
  consumeChallenge(challenge: ChallengeClaims) {
    this.consumedChallenges.set(challenge.jti, challenge.exp || Date.now() + 5 * 60_000);
  }

  private sweepChallenges() {
    const now = Date.now();
    for (const [jti, exp] of this.consumedChallenges) if (exp <= now) this.consumedChallenges.delete(jti);
  }

  private assertNotLocked(userId: string) {
    const failures = this.codeFailures.get(userId);
    if (failures && failures.lockedUntil > Date.now()) {
      throw new UnauthorizedException({ statusCode: 401, code: TWO_FACTOR_LOCKED, message: 'Muitas tentativas de código — a conferência fica bloqueada por 15 minutos' });
    }
  }

  private noteCodeFailure(userId: string) {
    const failures = this.codeFailures.get(userId) ?? { count: 0, lockedUntil: 0 };
    if (failures.lockedUntil && failures.lockedUntil <= Date.now()) {
      failures.count = 0;
      failures.lockedUntil = 0;
    }
    failures.count += 1;
    if (failures.count >= MAX_CODE_FAILURES) {
      failures.count = 0;
      failures.lockedUntil = Date.now() + CODE_LOCK_MS;
      this.logger.warn(`2FA bloqueado por 15 min após ${MAX_CODE_FAILURES} códigos errados (usuário ${userId})`);
      void this.auditService
        .log({ actor: { id: userId } as any, action: 'UPDATE', entity: 'User', entityId: userId, metadata: { twoFactorLocked: true } })
        .catch(() => undefined);
    }
    this.codeFailures.set(userId, failures);
  }

  /** Confere código TOTP (com anti-replay) ou um código de recuperação (consumido). Ambos atômicos no banco. */
  async verifySecondFactor(userId: string, code: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, twoFactorSecret: true, twoFactorLastStep: true, twoFactorBackupCodes: true } });
    if (!user?.twoFactorEnabled) return true;
    this.assertNotLocked(userId);
    const clean = normalizeCode(code);
    const looksLikeTotp = /^\d{6}$/.test(clean);

    let secret: string | null = null;
    let cryptoProblem: string | null = null;
    if (user.twoFactorSecret) {
      try {
        secret = decryptSecret(user.twoFactorSecret);
      } catch (error) {
        cryptoProblem = String((error as Error)?.message ?? error);
        this.logger.error(`Segredo TOTP do usuário ${userId} não pôde ser decifrado: ${cryptoProblem}`);
      }
    }

    if (secret && looksLikeTotp) {
      const step = verifyTotp(secret, clean, { lastStep: user.twoFactorLastStep });
      if (step != null) {
        // Anti-replay atômico: só grava se ninguém avançou o intervalo entre a leitura e a escrita
        const { count } = await this.prisma.user.updateMany({ where: { id: userId, twoFactorLastStep: user.twoFactorLastStep }, data: { twoFactorLastStep: step } });
        if (count === 1) {
          this.codeFailures.delete(userId);
          return true;
        }
        this.noteCodeFailure(userId);
        return false;
      }
    }

    // Código de recuperação (uma vez)
    if (clean.length >= 8) {
      let hashed: string | null = null;
      try {
        hashed = hashCode(clean);
      } catch (error) {
        cryptoProblem = cryptoProblem ?? String((error as Error)?.message ?? error);
      }
      if (hashed && user.twoFactorBackupCodes.includes(hashed)) {
        // Consumo atômico: a segunda requisição concorrente já não encontra o código
        const { count } = await this.prisma.user.updateMany({
          where: { id: userId, twoFactorBackupCodes: { has: hashed } },
          data: { twoFactorBackupCodes: user.twoFactorBackupCodes.filter((c) => c !== hashed) },
        });
        if (count === 1) {
          this.codeFailures.delete(userId);
          await this.auditService.log({ actor: { id: userId } as any, action: 'TWO_FACTOR_BACKUP_USED', entity: 'User', entityId: userId, metadata: { remaining: user.twoFactorBackupCodes.length - 1 } });
          return true;
        }
        this.noteCodeFailure(userId);
        return false;
      }
    }

    if (cryptoProblem) {
      // Não é culpa do usuário nem do relógio: a chave de cifra do servidor sumiu ou mudou
      throw new ServiceUnavailableException(
        'O servidor não conseguiu conferir o autenticador (chave de cifra ausente ou trocada). Use um código de recuperação ou peça à administração para redefinir o segundo fator.',
      );
    }
    this.noteCodeFailure(userId);
    return false;
  }

  // ===== reautenticação =====

  /**
   * Confere a senha da própria conta (400 "Senha atual incorreta" se não
   * bater). Revisão #42: as falhas contam no freio de senha do login
   * (LoginAttemptsService, por conta + IP — a mesma chave do e-mail no
   * login): com um access token roubado, esta conferência não vira um
   * oráculo para testar senhas sem limite. 429 enquanto aquele IP estiver barrado.
   */
  async assertPassword(userId: string, password: string, meta: { ip?: string | null } = {}) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { password: true, email: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    const account = loginAccountKey({ email: user.email });
    const ip = meta.ip ?? undefined;
    this.loginAttempts?.assertCanTry(account, ip);
    const ok = await bcrypt.compare(String(password ?? ''), user.password);
    if (!ok) {
      this.loginAttempts?.recordFailure(account, ip);
      throw new BadRequestException('Senha atual incorreta');
    }
    this.loginAttempts?.recordSuccess(account, ip);
  }

  /** Login COM SENHA desta sessão (claim `at`, atravessa as renovações) há no máximo `windowMs`. */
  isRecentAuth(authTime: number | null | undefined, windowMs: number): boolean {
    const at = typeof authTime === 'number' ? authTime * 1000 : 0;
    return !!at && Date.now() - at <= windowMs;
  }

  /**
   * Ação sensível com um access token na mão (M5): exige a senha atual. Sem
   * a senha, só aceita se o login COM SENHA desta sessão foi há até 15 min
   * (`authTime`, claim `at` — atravessa as renovações, então um token roubado
   * de uma sessão antiga não serve). Sessão sem a claim (token de antes do
   * deploy): aceita se o QR foi gerado NESTA sessão há até 15 min. Cobre o
   * app 1.1.0, que não manda a senha.
   */
  async assertRecentAuth(
    user: { id: string; authTime?: number | null; sessionId?: string | null },
    password?: string | null,
    meta: { ip?: string | null } = {},
  ) {
    if (password) return this.assertPassword(user.id, password, meta);
    if (this.isRecentAuth(user.authTime, RECENT_AUTH_MS)) return;
    if (typeof user.authTime !== 'number' && this.setupStartedInSession(user.id, user.sessionId ?? null)) return;
    throw new BadRequestException(
      'Por segurança, confirme a sua senha atual para ativar — sem a senha, só até 15 minutos depois de entrar com e-mail e senha. ' +
        'No app, atualize-o ou saia, entre de novo e ative em seguida.',
    );
  }

  /** QR gerado por esta sessão (mesmo `sid`) há até 15 min. */
  private setupStartedInSession(userId: string, sessionId: string | null): boolean {
    const entry = this.setupSessions.get(userId);
    if (!entry || Date.now() - entry.at > SETUP_TTL_MS) return false;
    return entry.sessionId === sessionId;
  }

  // ===== configuração do 2FA pelo próprio usuário =====

  async status(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true, twoFactorEnabled: true, twoFactorEnabledAt: true, twoFactorBackupCodes: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    return {
      enabled: user.twoFactorEnabled,
      enabledAt: user.twoFactorEnabled ? user.twoFactorEnabledAt : null,
      recommended: TWO_FACTOR_RECOMMENDED.includes(user.role),
      backupCodesLeft: user.twoFactorEnabled ? user.twoFactorBackupCodes.length : 0,
      serverReady: isPaymentsCryptoConfigured(),
    };
  }

  /** Gera um segredo pendente (não ativa): o app autenticador lê o QR e o usuário confirma com um código em até 15 min. */
  async setup(userId: string, sessionId: string | null = null) {
    if (!isPaymentsCryptoConfigured()) throw new BadRequestException('Servidor sem PAYMENTS_ENCRYPTION_KEY — o segredo do 2FA precisa ser cifrado');
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, twoFactorEnabled: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (user.twoFactorEnabled) throw new BadRequestException('O segundo fator já está ativo — desative antes de configurar outro');
    const secret = newTotpSecret();
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorSecret: encryptSecret(secret), twoFactorLastStep: null, twoFactorSetupAt: new Date() } });
    if (this.setupSessions.size > 10_000) {
      for (const [id, entry] of this.setupSessions) if (Date.now() - entry.at > SETUP_TTL_MS) this.setupSessions.delete(id);
    }
    this.setupSessions.set(userId, { sessionId, at: Date.now() });
    const url = otpauthUrl(ISSUER, user.email, secret);
    const qrDataUrl = await QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' });
    void this.auditService.log({ actor: { id: userId, email: user.email } as any, action: 'TWO_FACTOR_SETUP', entity: 'User', entityId: userId }).catch(() => undefined);
    return { secret, otpauthUrl: url, qrDataUrl };
  }

  /**
   * Ativa depois de um código válido; devolve os códigos de recuperação (só
   * desta vez). As demais sessões da conta caem — só quem passa pelo segundo
   * fator continua — e o chamador recebe uma sessão nova (controller).
   */
  async enable(userId: string, code: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, twoFactorSecret: true, twoFactorSetupAt: true, email: true, name: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (user.twoFactorEnabled) throw new BadRequestException('O segundo fator já está ativo');
    let secret: string | null = null;
    try {
      secret = user.twoFactorSecret ? decryptSecret(user.twoFactorSecret) : null;
    } catch (error) {
      this.logger.error(`Segredo pendente do usuário ${userId} não pôde ser decifrado: ${String(error)}`);
    }
    if (!secret) throw new BadRequestException('Gere o QR do autenticador antes de ativar');
    if (!user.twoFactorSetupAt || Date.now() - user.twoFactorSetupAt.getTime() > SETUP_TTL_MS) {
      throw new BadRequestException('O QR expirou — gere outro e leia de novo no autenticador');
    }
    const step = verifyTotp(secret, code);
    if (step == null) throw new BadRequestException('Código inválido — confira o horário do celular e tente de novo');
    const codes = newBackupCodes();
    // Revogação sob a trava da linha do usuário (#39): um refresh em andamento não sobrevive
    await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, userId);
      await tx.user.update({
        where: { id: userId },
        data: {
          twoFactorEnabled: true,
          twoFactorEnabledAt: new Date(),
          twoFactorLastStep: step,
          twoFactorBackupCodes: codes.map(hashCode),
          twoFactorSetupAt: null,
          sessionsRevokedAt: revocationInstant(),
        },
      });
      await tx.refreshToken.deleteMany({ where: { userId } });
    });
    this.setupSessions.delete(userId);
    await this.auditService.log({ actor: { id: userId, email: user.email } as any, action: 'TWO_FACTOR_ENABLED', entity: 'User', entityId: userId, metadata: { sessionsRevoked: true } });
    this.notifyAccount(
      user,
      'Verificação em duas etapas ativada',
      'A verificação em duas etapas foi ativada na sua conta Parish e as outras sessões abertas foram encerradas. Se não foi você, troque a senha agora e avise a secretaria.',
    );
    return { enabled: true, backupCodes: codes, sessionsRevoked: true };
  }

  /** Desativa com senha (no freio de senha da conta, BAUT-15) + código do autenticador ou de recuperação. */
  async disable(userId: string, password: string, code: string, meta: { ip?: string | null } = {}) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, email: true, name: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (!user.twoFactorEnabled) return { enabled: false };
    await this.assertPassword(userId, password, meta);
    if (!(await this.verifySecondFactor(userId, code))) throw new BadRequestException('Código inválido');
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorEnabledAt: null, twoFactorLastStep: null, twoFactorSetupAt: null, twoFactorBackupCodes: [] } });
    await this.auditService.log({ actor: { id: userId, email: user.email } as any, action: 'TWO_FACTOR_DISABLED', entity: 'User', entityId: userId });
    this.notifyAccount(user, 'Verificação em duas etapas desativada', 'A verificação em duas etapas foi desativada na sua conta Parish. Se não foi você, troque a senha agora e avise a secretaria.');
    return { enabled: false };
  }

  /**
   * Troca os códigos de recuperação por 8 novos (WACE-07): os antigos, usados
   * ou não, deixam de valer. Exige a senha (no freio de senha da conta) e um
   * código do autenticador — ou um de recuperação ainda válido. Os novos são
   * mostrados só desta vez.
   */
  async regenerateBackupCodes(userId: string, password: string, code: string, meta: { ip?: string | null } = {}) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { twoFactorEnabled: true, email: true, name: true } });
    if (!user) throw new NotFoundException('Usuário não encontrado');
    if (!user.twoFactorEnabled) throw new BadRequestException('A verificação em duas etapas não está ativa nesta conta');
    await this.assertPassword(userId, password, meta);
    if (!(await this.verifySecondFactor(userId, code))) throw new BadRequestException('Código inválido');
    const codes = newBackupCodes();
    await this.prisma.user.update({ where: { id: userId }, data: { twoFactorBackupCodes: codes.map(hashCode) } });
    await this.auditService.log({ actor: { id: userId, email: user.email } as any, action: 'UPDATE', entity: 'User', entityId: userId, metadata: { backupCodesRegenerated: true } });
    this.notifyAccount(
      user,
      'Novos códigos de recuperação',
      'Foram gerados novos códigos de recuperação da verificação em duas etapas da sua conta Parish; os anteriores deixaram de valer. Se não foi você, troque a senha agora e avise a secretaria.',
    );
    return { backupCodes: codes, backupCodesLeft: codes.length };
  }

  /**
   * Administração zera o 2FA de alguém do seu escopo (perdeu o celular). Só
   * um papel ACIMA do alvo pode fazê-lo — pares não se redefinem, e ninguém
   * usa esta rota na própria conta (para isso existe "desativar" com senha + código).
   */
  async resetByAdmin(actor: { id: string; email?: string; role: UserRole; parishId?: string | null; dioceseId?: string | null }, targetUserId: string) {
    const target = await this.prisma.user.findUnique({ where: { id: targetUserId }, select: { id: true, email: true, name: true, parishId: true, dioceseId: true, role: true, twoFactorEnabled: true } });
    if (!target) throw new NotFoundException('Usuário não encontrado');
    if (target.id === actor.id) throw new BadRequestException('Para a própria conta, desative o segundo fator com senha e código');
    const inScope =
      actor.role === UserRole.SYSTEM_ADMIN ||
      (actor.role === UserRole.DIOCESAN_ADMIN && !!actor.dioceseId && target.dioceseId === actor.dioceseId) ||
      (actor.role === UserRole.PARISH_ADMIN && !!actor.parishId && target.parishId === actor.parishId);
    if (!inScope) throw new ForbiddenException('Usuário fora do seu escopo');
    const outranks = actor.role === UserRole.SYSTEM_ADMIN || !isRoleAtLeast(target.role, actor.role);
    if (!outranks) throw new ForbiddenException('Só um papel acima do usuário pode redefinir o segundo fator dele');
    await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, targetUserId);
      await tx.user.update({
        where: { id: targetUserId },
        data: { twoFactorEnabled: false, twoFactorSecret: null, twoFactorEnabledAt: null, twoFactorLastStep: null, twoFactorSetupAt: null, twoFactorBackupCodes: [], sessionsRevokedAt: revocationInstant() },
      });
      await tx.refreshToken.deleteMany({ where: { userId: targetUserId } });
    });
    this.codeFailures.delete(targetUserId);
    await this.auditService.log({ actor: actor as any, action: 'TWO_FACTOR_RESET', entity: 'User', entityId: targetUserId, metadata: { wasEnabled: target.twoFactorEnabled, sessionsRevoked: true } });
    this.notifyAccount(
      target,
      'Seu segundo fator foi redefinido',
      'Um administrador redefiniu o segundo fator (2FA) da sua conta Parish e encerrou as sessões abertas. Se você não pediu isso, fale com a secretaria imediatamente.',
    );
    return { reset: true, wasEnabled: target.twoFactorEnabled };
  }

  // ===== dispositivos conhecidos =====

  private fingerprint(meta: LoginMeta): string {
    const base = meta.deviceId ? `id:${meta.deviceId}` : `ua:${String(meta.userAgent ?? '').slice(0, 300)}`;
    return createHash('sha256').update(base).digest('hex');
  }

  /**
   * Registra o aparelho do login e avisa o dono da conta quando ele é novo.
   * O primeiro aparelho da conta é a referência (sem alarme). Clientes sem
   * `X-Device-Id` (app anterior à D4.7, scripts) não podem ser reconhecidos:
   * cada acesso deles avisa — avisar demais é mais seguro que silenciar.
   */
  async registerDevice(user: { id: string; email: string; name: string }, meta: LoginMeta): Promise<{ isNew: boolean; alerted: boolean }> {
    try {
      const label = deviceLabel(meta.userAgent, meta.deviceName);
      const ip = meta.ip ? String(meta.ip).slice(0, 64) : null;
      const friendly = friendlyDevice(meta.userAgent, meta.deviceName);
      if (!meta.deviceId) {
        this.alertNewDevice(user, `${label} (aparelho não identificado)`, ip, friendly);
        return { isNew: true, alerted: true };
      }
      const fingerprint = this.fingerprint(meta);
      const [existing, count] = await Promise.all([
        this.prisma.userDevice.findUnique({ where: { userId_fingerprint: { userId: user.id, fingerprint } } }),
        this.prisma.userDevice.count({ where: { userId: user.id } }),
      ]);
      if (existing) {
        await this.prisma.userDevice.update({ where: { id: existing.id }, data: { lastSeenAt: new Date(), lastIp: ip, label: existing.label ?? label, revokedAt: null } });
        return { isNew: false, alerted: false };
      }
      await this.prisma.userDevice.create({ data: { userId: user.id, fingerprint, label, lastIp: ip } });
      if (count === 0) return { isNew: false, alerted: false };
      this.alertNewDevice(user, label, ip, friendly);
      return { isNew: true, alerted: true };
    } catch (error) {
      this.logger.warn(`Registro de dispositivo falhou: ${String(error)}`);
      return { isNew: false, alerted: false };
    }
  }

  /**
   * Push + e-mail + auditoria em segundo plano — o login não espera o SMTP.
   * O push fala só do aparelho em palavras simples (VAFI-12); o rótulo técnico
   * e o IP vão no e-mail e na auditoria.
   */
  private alertNewDevice(user: { id: string; email: string; name: string }, label: string, ip: string | null, friendly = 'um aparelho') {
    const when = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    const body = `Sua conta Parish foi acessada por ${friendly} (${when}). Se foi você, pode ignorar este aviso. Se não foi, troque a senha agora e avise a secretaria.`;
    const details = `Detalhes do acesso: ${label}${ip ? `, IP ${ip}` : ''}.`;
    void Promise.allSettled([
      // Aviso de segurança: o opt-out de comunicações não corta (LGPD-08)
      this.notificationsService.notifyUsers([user.id], NotificationType.URGENT_NOTICE, 'Novo acesso à sua conta', body, { kind: 'security-new-device' }, { essential: true }),
      isTechnicalEmail(user.email)
        ? Promise.resolve(false)
        : this.emailService.trySend(user.email, 'Novo acesso à sua conta Parish', `Olá, ${user.name}.\n\n${body}\n\n${details}\n\nEquipe Parish`),
      this.auditService.log({ actor: { id: user.id, email: user.email } as any, action: 'UPDATE', entity: 'User', entityId: user.id, metadata: { newDevice: label, alerted: true } }),
    ]).catch(() => undefined);
  }

  /** Aviso de segurança ao titular (e-mail best-effort, sem travar a requisição). */
  private notifyAccount(user: { email: string; name?: string | null }, subject: string, body: string) {
    if (isTechnicalEmail(user.email)) return;
    void this.emailService.trySend(user.email, subject, `Olá, ${user.name ?? ''}.\n\n${body}\n\nEquipe Parish`).catch(() => undefined);
  }

  /**
   * Mudança sensível na conta (senha, e-mail, celular, remoção — BAUT-06): push
   * e e-mail ao titular em segundo plano. `emailTo` leva o aviso ao endereço
   * ANTIGO quando o e-mail foi trocado (o novo pode ser de quem tomou a conta);
   * `push: false` quando a conta já não tem aparelho (remoção).
   */
  notifyAccountChange(
    user: { id: string; email: string | null; name?: string | null },
    subject: string,
    body: string,
    options: { emailTo?: string | null; push?: boolean } = {},
  ) {
    const address = options.emailTo ?? user.email;
    void Promise.allSettled([
      options.push === false
        ? Promise.resolve()
        : this.notificationsService.notifyUsers([user.id], NotificationType.URGENT_NOTICE, subject, body, { kind: 'security-account-change' }, { essential: true }),
      address && !isTechnicalEmail(address)
        ? this.emailService.trySend(address, `${subject} — Parish`, `Olá, ${user.name ?? ''}.\n\n${body}\n\nEquipe Parish`)
        : Promise.resolve(false),
    ]).catch(() => undefined);
  }

  async listDevices(userId: string, currentMeta?: LoginMeta) {
    const current = currentMeta?.deviceId ? this.fingerprint(currentMeta) : null;
    const devices = await this.prisma.userDevice.findMany({ where: { userId }, orderBy: { lastSeenAt: 'desc' }, take: 50 });
    return devices.map((d) => ({ id: d.id, label: d.label, lastIp: d.lastIp, firstSeenAt: d.firstSeenAt, lastSeenAt: d.lastSeenAt, revokedAt: d.revokedAt, current: d.fingerprint === current }));
  }

  /**
   * Esquece um aparelho (o próximo login nele avisa de novo) e encerra TODAS
   * as sessões da conta — inclusive os access tokens ainda válidos. Se o
   * aparelho esquecido não é o atual, o controller reemite a sessão de quem pediu.
   */
  async forgetDevice(userId: string, deviceId: string, currentMeta?: LoginMeta) {
    const device = await this.prisma.userDevice.findFirst({ where: { id: deviceId, userId } });
    if (!device) throw new NotFoundException('Dispositivo não encontrado');
    const current = !!currentMeta?.deviceId && device.fingerprint === this.fingerprint(currentMeta);
    await this.prisma.userDevice.delete({ where: { id: device.id } });
    await this.revokeSessions(userId);
    await this.auditService.log({ actor: { id: userId } as any, action: 'UPDATE', entity: 'User', entityId: userId, metadata: { deviceForgotten: device.label, sessionsRevoked: true } });
    return { forgotten: true, current, sessionsRevoked: true };
  }

  /**
   * Derruba todas as sessões da conta: refresh tokens somem e access tokens
   * anteriores são recusados. Sob a trava da linha do usuário (#39): um
   * refresh em andamento termina antes (e o token novo dele cai aqui) ou
   * começa depois (e já não encontra o token).
   */
  async revokeSessions(userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockUserRow(tx, userId);
      await tx.user.update({ where: { id: userId }, data: { sessionsRevokedAt: revocationInstant() } });
      await tx.refreshToken.deleteMany({ where: { userId } });
    });
  }

  /**
   * Auditoria de segurança da própria conta (últimos eventos): tudo o que foi
   * feito NA conta — logins, senha, 2FA, aparelhos, inclusive pela gestão
   * (senha provisória, troca de e-mail — BAUT-06) — e as mudanças de
   * consentimento da pessoa. O trabalho dela em outros cadastros fica de fora
   * (WACE-08): senão 30 ações de secretaria empurravam o login estranho para
   * fora da lista. Nos registros de outro autor, IP e aparelho não saem.
   */
  async myActivity(userId: string) {
    const pageSize = 30;
    const where = { OR: [{ entity: 'User', entityId: userId }, { actorUserId: userId, action: 'CONSENT_CHANGE' }] };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, take: pageSize }),
    ]);
    const otherActorIds = [
      ...new Set(items.map((item) => item.actorUserId).filter((id): id is string => !!id && id !== userId)),
    ];
    const self = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    const others = otherActorIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: otherActorIds }, anonymizedAt: null }, select: { id: true, email: true } })
      : [];
    const emailById = new Map(others.map((u) => [u.id, u.email]));
    if (self) emailById.set(userId, self.email);
    return {
      total,
      page: 1,
      pageSize,
      items: items.map((item) => {
        const byOther = item.actorUserId !== userId;
        const metadata =
          byOther && item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)
            ? Object.fromEntries(Object.entries(item.metadata).filter(([key]) => key !== 'userAgent'))
            : item.metadata;
        return {
          ...item,
          ip: byOther ? null : item.ip,
          metadata,
          actorEmail: (item.actorUserId && emailById.get(item.actorUserId)) || item.actorEmail,
        };
      }),
    };
  }
}
