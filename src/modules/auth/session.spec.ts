import { Test } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { AuthService, hashRefreshToken, REFRESH_REUSE_GRACE_MS } from './auth.service';
import { PrismaService } from '../../database/prisma.service';
import { MembersService } from '../members/members.service';
import { OtpService } from './otp.service';
import { AuditService } from '../../common/audit.service';
import { ConsentsService } from '../consents/consents.service';
import { SessionSecurityService } from './session-security.service';
import { MessagingService } from '../messaging/messaging.service';
import { TERMS_VERSION } from '../users/terms.constants';

/**
 * Sessão por aparelho (auditoria 10/2026): refresh token só como hash (B48),
 * rotação atômica e detecção de reuso (B38/B46), logout só deste aparelho
 * (M29/B3), push do aparelho (M42) e cadastro só com celular verificado (M7/A23).
 * JwtService REAL: os tokens são assinados e conferidos de verdade.
 */
describe('AuthService — sessão por aparelho e refresh token', () => {
  let service: AuthService;
  let jwt: JwtService;
  let prisma: any;
  let security: any;
  let audit: { log: jest.Mock };
  let otp: { decodeVerifiedPhoneToken: jest.Mock };
  let members: { ensureProfileForUser: jest.Mock };

  const config: Record<string, string> = { JWT_SECRET: 'segredo-access', JWT_REFRESH_SECRET: 'segredo-refresh', JWT_EXPIRES_IN: '15m', JWT_REFRESH_EXPIRES_IN: '7d' };
  const user = { id: 'u1', email: 'maria@x.com', role: UserRole.FAITHFUL, isActive: true, dioceseId: null, parishId: null, communityId: null };

  beforeEach(async () => {
    prisma = {
      user: {
        // por celular (conferência de 'celular já tem conta' no cadastro): ninguém; pelo resto, o usuário
        findUnique: jest.fn().mockImplementation(({ where }: any) => Promise.resolve(where?.phone ? null : user)),
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      refreshToken: {
        create: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      community: { findUnique: jest.fn().mockResolvedValue({ parishId: 'p1', parish: { dioceseId: 'd1' } }) },
      $transaction: jest.fn(),
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    // Transação interativa roda com o próprio mock como `tx` (trava da linha do usuário — #39)
    prisma.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)));
    security = { revokeSessions: jest.fn() };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    otp = { decodeVerifiedPhoneToken: jest.fn() };
    members = { ensureProfileForUser: jest.fn().mockResolvedValue(null) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthService,
        JwtService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn((key: string) => config[key]) } },
        { provide: MembersService, useValue: members },
        { provide: OtpService, useValue: otp },
        { provide: AuditService, useValue: audit },
        { provide: ConsentsService, useValue: { grantInitialConsents: jest.fn() } },
        { provide: SessionSecurityService, useValue: security },
        { provide: MessagingService, useValue: { normalizePhone: (raw: string) => MessagingService.prototype.normalizePhone.call(null, raw) } },
      ],
    }).compile();

    service = moduleRef.get(AuthService);
    jwt = moduleRef.get(JwtService);
  });

  /** Emite um par como o login faria e devolve também a linha gravada. */
  const issue = async (session: { sessionId?: string; authTime?: number | null } = {}) => {
    const tokens = await (service as any).generateTokens(user.id, user.email, user.role, undefined, undefined, undefined, session);
    const row = prisma.refreshToken.create.mock.calls.at(-1)[0].data;
    return { ...tokens, row };
  };

  describe('emissão', () => {
    it('grava só o SHA-256 do refresh token, com a sessão e a expiração do próprio JWT', async () => {
      const { refreshToken, accessToken, row } = await issue();

      expect(row.token).toBe(hashRefreshToken(refreshToken));
      expect(row.token).not.toContain('.');
      const access: any = jwt.decode(accessToken);
      const refresh: any = jwt.decode(refreshToken);
      expect(row.sessionId).toBe(access.sid);
      expect(refresh.sid).toBe(access.sid);
      expect(row.expiresAt.getTime()).toBe(refresh.exp * 1000);
      // login com senha agora: `at` presente (ação sensível aceita login recente)
      expect(Math.abs(access.at - Date.now() / 1000)).toBeLessThan(5);
    });

    it('token emitido numa renovação de sessão antiga não ganha `at` (não conta como login recente)', async () => {
      const { accessToken } = await issue({ sessionId: 's-velha', authTime: null });
      const access: any = jwt.decode(accessToken);
      expect(access.sid).toBe('s-velha');
      expect(access.at).toBeUndefined();
    });
  });

  describe('refresh', () => {
    it('consome o token de forma atômica ANTES de emitir e mantém a sessão e o horário do login', async () => {
      const first = await issue({ authTime: 1_700_000_000 });
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1', rotatedAt: null });

      const next = await service.refreshToken(first.refreshToken);

      expect(prisma.refreshToken.findFirst).toHaveBeenCalledWith({
        where: { token: { in: [hashRefreshToken(first.refreshToken), first.refreshToken] } },
      });
      expect(prisma.refreshToken.updateMany).toHaveBeenCalledWith({
        where: { id: 'rt1', rotatedAt: null },
        data: { rotatedAt: expect.any(Date), sessionId: first.row.sessionId },
      });
      const access: any = jwt.decode(next.accessToken);
      expect(access.sid).toBe(first.row.sessionId);
      expect(access.at).toBe(1_700_000_000);
      expect(prisma.refreshToken.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.refreshToken.create.mock.invocationCallOrder.at(-1),
      );
    });

    it('renovação conta como acesso: grava lastLogin no máximo uma vez por dia (WPLA-16)', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1', rotatedAt: null });
      prisma.user.findUnique.mockResolvedValue({ ...user, lastLogin: new Date(Date.now() - 2 * 24 * 60 * 60_000) });

      await service.refreshToken(first.refreshToken);
      expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { lastLogin: expect.any(Date) } });

      prisma.user.update.mockClear();
      const second = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...second.row, id: 'rt2', userId: 'u1', rotatedAt: null });
      prisma.user.findUnique.mockResolvedValue({ ...user, lastLogin: new Date(Date.now() - 60_000) });

      await service.refreshToken(second.refreshToken);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('linha antiga em claro (sem sessão) ainda vale e passa a ter sessão', async () => {
      const legacy = jwt.sign({ sub: 'u1', typ: 'refresh', jti: 'x' }, { secret: config.JWT_REFRESH_SECRET, expiresIn: '7d' });
      prisma.refreshToken.findFirst.mockResolvedValue({ id: 'rt-old', token: legacy, userId: 'u1', sessionId: null, rotatedAt: null, expiresAt: new Date(Date.now() + 1e6) });

      const next = await service.refreshToken(legacy);

      const sid = prisma.refreshToken.updateMany.mock.calls[0][0].data.sessionId;
      expect(sid).toEqual(expect.any(String));
      expect((jwt.decode(next.accessToken) as any).sid).toBe(sid);
    });

    it('duas abas com o mesmo token: a que perde a corrida recebe 401 e NÃO cria refresh órfão (B38)', async () => {
      const first = await issue();
      prisma.refreshToken.create.mockClear();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1', rotatedAt: null });
      prisma.refreshToken.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('token já trocado há poucos segundos: 401 sem derrubar a sessão (concorrência legítima)', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1', rotatedAt: new Date(Date.now() - 2_000) });

      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it('REUSO de token trocado fora da janela: revoga a família inteira e audita (B46)', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({
        ...first.row,
        id: 'rt1',
        userId: 'u1',
        rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 5_000),
      });

      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', sessionId: first.row.sessionId } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ metadata: { refreshTokenReuse: true, sessionRevoked: true } }));
    });

    it('token de outra conta ou assinatura inválida → 401', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'outra', rotatedAt: null });
      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      await expect(service.refreshToken('lixo')).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('logout', () => {
    it('com sessão no access token: apaga só a sessão deste aparelho (os outros seguem)', async () => {
      await service.logout({ id: 'u1', sessionId: 's-celular' });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u1', OR: [{ sessionId: { in: ['s-celular'] } }] },
      });
    });

    it('com o refresh token no corpo: encerra a sessão dele também', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue({ id: 'rt9', userId: 'u1', sessionId: 's-aba' });
      await service.logout({ id: 'u1', sessionId: 's-celular' }, { refreshToken: 'rt-jwt' });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u1', OR: [{ sessionId: { in: ['s-celular', 's-aba'] } }] },
      });
    });

    it('refresh token de OUTRA conta no corpo é ignorado', async () => {
      prisma.refreshToken.findFirst.mockResolvedValue({ id: 'rt9', userId: 'outra', sessionId: 's-dela' });
      await service.logout({ id: 'u1', sessionId: 's-celular' }, { refreshToken: 'rt-jwt' });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({
        where: { userId: 'u1', OR: [{ sessionId: { in: ['s-celular'] } }] },
      });
    });

    it('sem corpo e com token antigo (sem sessão): comportamento antigo, todas as sessões', async () => {
      await service.logout({ id: 'u1' });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    });

    it('com pushToken: desliga o push deste aparelho na conta (só se for o mesmo token)', async () => {
      await service.logout({ id: 'u1', sessionId: 's1' }, { pushToken: 'ExponentPushToken[a]' });
      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'u1', pushToken: 'ExponentPushToken[a]' },
        data: { pushToken: null, pushTokenUpdatedAt: expect.any(Date) },
      });
    });

    it('sair de todos os aparelhos revoga tudo e desliga o push', async () => {
      await service.logoutAll('u1');
      expect(security.revokeSessions).toHaveBeenCalledWith('u1');
      expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { pushToken: null, pushTokenUpdatedAt: expect.any(Date) } });
    });
  });

  describe('revisão #39 — renovação × revogação sob a trava da linha do usuário', () => {
    it('o refresh trava a linha do usuário ANTES de ler o token e emite o par novo na mesma transação', async () => {
      const first = await issue({ authTime: 1_700_000_000 });
      prisma.refreshToken.create.mockClear();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1', rotatedAt: null });

      await service.refreshToken(first.refreshToken);

      const lock = prisma.$queryRaw.mock.calls[0];
      expect(lock[0].join('?')).toContain('FOR UPDATE');
      expect(lock.slice(1)).toEqual(['u1']);
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.refreshToken.findFirst.mock.invocationCallOrder[0]);
      expect(prisma.refreshToken.create.mock.invocationCallOrder[0]).toBeGreaterThan(prisma.refreshToken.updateMany.mock.invocationCallOrder[0]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('revogação que venceu a corrida: o refresh que esperava a trava já não acha o token → 401 sem emitir', async () => {
      const first = await issue();
      prisma.refreshToken.create.mockClear();
      // a revogação apagou o token enquanto este refresh esperava a trava
      prisma.refreshToken.findFirst.mockResolvedValue(null);
      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(prisma.refreshToken.create).not.toHaveBeenCalled();
    });

    it('reuso fora da janela: a revogação da família é gravada (a recusa sai depois do commit)', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({
        ...first.row,
        id: 'rt1',
        userId: 'u1',
        rotatedAt: new Date(Date.now() - REFRESH_REUSE_GRACE_MS - 5_000),
      });
      let committed = false;
      prisma.$transaction.mockImplementation(async (fn: any) => {
        const result = await fn(prisma);
        committed = true;
        return result;
      });
      await expect(service.refreshToken(first.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(committed).toBe(true);
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', sessionId: first.row.sessionId } });
    });

    it('logout também trava a linha antes de apagar a sessão', async () => {
      await service.logout({ id: 'u1', sessionId: 's-celular' });
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.refreshToken.deleteMany.mock.invocationCallOrder[0]);
    });
  });

  describe('revisão #37 — logout pelo refresh token (access vencido)', () => {
    it('encerra a sessão (família) do refresh token apresentado', async () => {
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue({ ...first.row, id: 'rt1', userId: 'u1' });
      await expect(service.logoutByRefreshToken(first.refreshToken)).resolves.toEqual({ message: 'Logout realizado com sucesso' });
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', sessionId: first.row.sessionId } });
    });

    it('refresh token VENCIDO ainda encerra a sessão (assinatura conferida, prazo não)', async () => {
      const expired = jwt.sign({ sub: 'u1', sid: 's-velha', typ: 'refresh', jti: 'x' }, { secret: config.JWT_REFRESH_SECRET, expiresIn: -10 });
      prisma.refreshToken.findFirst.mockResolvedValue({ id: 'rt2', userId: 'u1', sessionId: 's-velha' });
      await service.logoutByRefreshToken(expired);
      expect(prisma.refreshToken.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1', sessionId: 's-velha' } });
    });

    it('assinatura inválida ou access token no lugar do refresh → 401; sessão inexistente → resposta igual, nada apagado', async () => {
      await expect(service.logoutByRefreshToken('lixo')).rejects.toBeInstanceOf(UnauthorizedException);
      const access = jwt.sign({ sub: 'u1', sid: 's1' }, { secret: config.JWT_REFRESH_SECRET });
      await expect(service.logoutByRefreshToken(access)).rejects.toBeInstanceOf(UnauthorizedException);
      const first = await issue();
      prisma.refreshToken.findFirst.mockResolvedValue(null);
      await expect(service.logoutByRefreshToken(first.refreshToken)).resolves.toEqual({ message: 'Logout realizado com sucesso' });
      expect(prisma.refreshToken.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('validateUser (a cada requisição)', () => {
    it('com sid: sessionAlive reflete se a sessão do aparelho ainda existe', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...user, member: null, communities: [], forcePasswordChange: false });
      prisma.refreshToken.findFirst.mockResolvedValueOnce(null);
      await expect(service.validateUser('u1', 's1')).resolves.toHaveProperty('sessionAlive', false);
      prisma.refreshToken.findFirst.mockResolvedValueOnce({ id: 'rt' });
      await expect(service.validateUser('u1', 's1')).resolves.toHaveProperty('sessionAlive', true);
      expect(prisma.refreshToken.findFirst).toHaveBeenCalledWith({ where: { userId: 'u1', sessionId: 's1' }, select: { id: true } });
    });

    it('sem sid (token antigo): não consulta a sessão', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...user, member: null, communities: [] });
      await expect(service.validateUser('u1')).resolves.toHaveProperty('sessionAlive', true);
      expect(prisma.refreshToken.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('usuário devolvido no login/2FA', () => {
    it('traz a troca de senha obrigatória e o aviso de termos (versão vigente)', async () => {
      const pending: any = await (service as any).mapUserResponse({ ...user, forcePasswordChange: true, acceptedTermsAt: null, acceptedTermsVersion: null });
      expect(pending).toMatchObject({ forcePasswordChange: true, termsAcceptanceRequired: true, termsVersion: TERMS_VERSION });
      const accepted: any = await (service as any).mapUserResponse({ ...user, forcePasswordChange: false, acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION });
      expect(accepted.termsAcceptanceRequired).toBe(false);
    });
  });

  describe('cadastro público e celular (M7/A23)', () => {
    const created = { id: 'u9', email: 'nova@x.com', role: UserRole.FAITHFUL, dioceseId: 'd1', parishId: 'p1', communityId: 'c1', member: null };

    /** Transação do cadastro: candidatos à adoção vêm do $queryRaw (comparação por dígitos). */
    const makeTx = (
      candidates: Array<{ id: string; fullName: string; communityId: string; email?: string | null; phone?: string; responsibleId?: string | null; birthDate?: Date | null }> = [],
    ) => ({
      user: {
        create: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ ...created, communityId: data.communityId ?? null, acceptedTermsAt: null, acceptedTermsVersion: null }),
        ),
      },
      member: {
        // cadastro atual do candidato (lido antes da gravação condicional)
        findFirst: jest.fn().mockImplementation(({ where }: any) => {
          const found = candidates.find((candidate) => candidate.id === where.id);
          return Promise.resolve(
            found ? { fullName: found.fullName, email: found.email ?? null, phone: found.phone ?? '(42) 99999-8883' } : null,
          );
        }),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      community: { findUnique: jest.fn().mockResolvedValue({ parishId: 'p1', parish: { dioceseId: 'd1' } }) },
      $queryRaw: jest.fn().mockResolvedValue(candidates),
    });

    it('#30/#35: sem consentGiven (app 1.0.0) cria a conta com o aceite PENDENTE — sem aceite gravado nem consentimento', async () => {
      const tx = makeTx();
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      members.ensureProfileForUser.mockResolvedValue({ id: 'm9' });

      const result: any = await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', communityId: 'c1' } as any);

      const data = tx.user.create.mock.calls[0][0].data;
      expect(data.acceptedTermsAt).toBeNull();
      expect(data.acceptedTermsVersion).toBeNull();
      expect(members.ensureProfileForUser.mock.calls[0][1].consentGiven).toBeUndefined();
      // o aviso de aceite cobra no primeiro acesso
      expect(result.user.termsAcceptanceRequired).toBe(true);
      expect(result.accessToken).toBeTruthy();
    });

    it('ignora `phone` sem verifiedPhoneToken: nada de ocupar o número de outra pessoa (nem adotar)', async () => {
      const tx = makeTx([{ id: 'm-x', fullName: 'Responsável – Ana', communityId: 'c1' }]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', phone: '+5542999990000', communityId: 'c1' } as any);

      expect(tx.user.create.mock.calls[0][0].data.phone).toBeNull();
      expect(tx.$queryRaw).not.toHaveBeenCalled();
      expect(tx.member.updateMany).not.toHaveBeenCalled();
      expect(members.ensureProfileForUser.mock.calls[0][1].phone).toBeNull();
      expect(members.ensureProfileForUser.mock.calls[0][2]).toBeUndefined();
    });

    it('celular verificado que já é de outra conta (mesmos dígitos, gravado formatado) → 409 sem abrir transação', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      prisma.$queryRaw.mockResolvedValueOnce([{ id: 'u-antigo' }]);

      await expect(
        service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', communityId: 'c1', verifiedPhoneToken: 'tok' } as any),
      ).rejects.toThrow('Este celular já tem conta no Parish');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('celular verificado adota o membro cadastrado com telefone FORMATADO (comparação por dígitos)', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([{ id: 'm-imbituva', fullName: 'Responsável – Ana', communityId: 'c1' }]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', communityId: 'c1', verifiedPhoneToken: 'tok' } as any);

      expect(tx.user.create.mock.calls[0][0].data.phone).toBe('+5542999998883');
      // dígitos com e sem o 55 entram como parâmetros da consulta
      const params = tx.$queryRaw.mock.calls[0].slice(1);
      expect(params).toEqual(['5542999998883', '42999998883']);
      // gravação condicional: só adota se o membro continua sem conta (e como foi lido).
      // Nome real no lugar do "Responsável –"; e-mail vazio é preenchido; o telefone já gravado fica.
      expect(tx.member.updateMany).toHaveBeenCalledWith({
        where: { id: 'm-imbituva', userId: null, deletedAt: null, fullName: 'Responsável – Ana', email: null, phone: '(42) 99999-8883' },
        data: { userId: 'u9', fullName: 'Nova', email: 'nova@x.com' },
      });
      expect(members.ensureProfileForUser.mock.calls[0][2]).toBe('m-imbituva');
    });

    it('ux-acesso-01: SEM communityId (app) e celular verificado → adota e a conta assume a comunidade do membro', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([{ id: 'm-resp', fullName: 'Responsável – Pedro', communityId: 'c-matriz' }]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      members.ensureProfileForUser.mockResolvedValue({ id: 'm-resp' });

      const result: any = await service.register({
        email: 'nova@x.com',
        password: 'SenhaForte@123',
        name: 'Nova',
        verifiedPhoneToken: 'tok',
        consentGiven: true,
      } as any);

      const data = tx.user.create.mock.calls[0][0].data;
      // comunidade de FÉ (papel segue FAITHFUL; paróquia/diocese são localização)
      expect(data).toMatchObject({ role: UserRole.FAITHFUL, communityId: 'c-matriz', parishId: 'p1', dioceseId: 'd1' });
      expect(tx.community.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'c-matriz' } }));
      expect(tx.member.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'm-resp', userId: null, deletedAt: null }) }),
      );
      expect(members.ensureProfileForUser.mock.calls[0][1].communityId).toBe('c-matriz');
      expect(members.ensureProfileForUser.mock.calls[0][2]).toBe('m-resp');
      expect(result.user.communityId).toBe('c-matriz');
      // o REGISTER guarda a prova do telefone verificado (a auditoria pseudonimiza `phone`)
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'REGISTER',
          metadata: expect.objectContaining({ phoneVerified: true, phone: '+5542999998883' }),
        }),
      );
    });

    it('ux-acesso-01: vários candidatos sem um "Responsável –" único → não adota ninguém', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([
        { id: 'm-a', fullName: 'Maria Souza', communityId: 'c1' },
        { id: 'm-b', fullName: 'Maria S. Souza', communityId: 'c2' },
      ]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', verifiedPhoneToken: 'tok' } as any);

      expect(tx.member.updateMany).not.toHaveBeenCalled();
      // sem comunidade escolhida nem adotada: conta sem comunidade (o app pede depois)
      expect(tx.user.create.mock.calls[0][0].data.communityId).toBeUndefined();
      expect(members.ensureProfileForUser).not.toHaveBeenCalled();
      // log só com a contagem — sem nome nem telefone
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 membros sem conta'));
      expect(warn.mock.calls[0][0]).not.toMatch(/Maria|99999/);
    });

    it('ux-acesso-01: com comunidade escolhida, entre vários o único "Responsável –" é adotado', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([
        { id: 'm-cat', fullName: 'Joana Lima', communityId: 'c1' },
        { id: 'm-resp', fullName: 'Responsável – Lucas', communityId: 'c1' },
      ]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', communityId: 'c1', verifiedPhoneToken: 'tok' } as any);

      expect(tx.member.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'm-resp', userId: null, deletedAt: null }) }),
      );
      expect(members.ensureProfileForUser.mock.calls[0][2]).toBe('m-resp');
    });

    it('R11: SEM comunidade (app) e vários candidatos adultos → ninguém, mesmo havendo um "Responsável –"', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([
        { id: 'm-marido', fullName: 'Joaquim Lima', communityId: 'c1' },
        { id: 'm-resp', fullName: 'Responsável – Lucas', communityId: 'c1' },
      ]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', verifiedPhoneToken: 'tok' } as any);

      expect(tx.member.updateMany).not.toHaveBeenCalled();
      expect(members.ensureProfileForUser).not.toHaveBeenCalled();
    });

    it('R11: Imbituva sem comunidade — filho (dependente) com o mesmo celular não atrapalha: adota o "Responsável –"', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([
        { id: 'm-filho', fullName: 'Lucas Lima', communityId: 'c1', responsibleId: 'm-resp' },
        { id: 'm-resp', fullName: 'Responsável – Lucas', communityId: 'c1' },
      ]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Ana Lima', verifiedPhoneToken: 'tok' } as any);

      expect(tx.member.updateMany).toHaveBeenCalledTimes(1);
      expect(tx.member.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'm-resp' },
        data: { userId: 'u9', fullName: 'Ana Lima' },
      });
      expect(members.ensureProfileForUser.mock.calls[0][2]).toBe('m-resp');
    });

    it('R11: cadastro de outra pessoa (sem o marcador) é adotado sem trocar nome, e-mail nem telefone', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([{ id: 'm-joaquim', fullName: 'Joaquim Lima', communityId: 'c1', email: 'joaquim@x.com' }]);
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Ana Lima', verifiedPhoneToken: 'tok' } as any);

      expect(tx.member.updateMany.mock.calls[0][0].data).toEqual({ userId: 'u9' });
    });

    it('ux-acesso-01: outra conta adotou no meio do caminho (gravação condicional falha) → perfil novo', async () => {
      otp.decodeVerifiedPhoneToken.mockReturnValue('+5542999998883');
      const tx = makeTx([{ id: 'm-resp', fullName: 'Responsável – Lucas', communityId: 'c1' }]);
      tx.member.updateMany.mockResolvedValue({ count: 0 });
      prisma.$transaction.mockImplementation((fn: any) => fn(tx));

      await service.register({ email: 'nova@x.com', password: 'SenhaForte@123', name: 'Nova', verifiedPhoneToken: 'tok' } as any);

      expect(members.ensureProfileForUser.mock.calls[0][2]).toBeUndefined();
    });
  });
});
