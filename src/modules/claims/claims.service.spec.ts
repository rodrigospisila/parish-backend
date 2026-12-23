import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { ClaimsService, CLAIM_MAX_PER_EMAIL_24H, CLAIM_REMOVED_NAME } from './claims.service';
import {
  CLAIM_CODE_MAX_ATTEMPTS,
  claimCodeMatches,
  generateClaimCode,
  hashClaimCode,
  isBrazilianMobile,
  isClaimCodeExpired,
} from './claim-code';

/**
 * Reivindicação de paróquia (C1): código no contato OFICIAL (hash com
 * segredo, tempo constante, limites), aprovação (promove/convida, sem teste
 * automático — plano grátis —, lead WON, paróquia gerida) e corrida da revisão.
 */
describe('ClaimsService (C1)', () => {
  const SECRET = 'segredo-de-teste';
  const parishRow = {
    id: 'p1',
    name: 'Paróquia São José',
    city: 'Imbituva',
    state: 'PR',
    dioceseId: 'd1',
    phone: '(42) 99999-8888',
    email: 'secretaria@saojose.org.br',
    managedAt: null,
    diocese: { name: 'Diocese de Ponta Grossa' },
  };
  const reviewer = {
    id: 'sys',
    role: UserRole.SYSTEM_ADMIN,
    email: 'sys@x.com',
  };

  let prisma: any;
  let tx: any;
  let users: { applyGrantToExistingAccount: jest.Mock };
  let invites: {
    createClaimHolderInvite: jest.Mock;
    sendInviteEmail: jest.Mock;
    contactBlockedForInvite: jest.Mock;
  };
  let messaging: { sendSms: jest.Mock; smsConfigured: boolean };
  let email: { trySend: jest.Mock; configured: boolean };
  let audit: { log: jest.Mock; pseudonymizeSubject: jest.Mock };
  let planAccess: { invalidate: jest.Mock };
  let notifications: { notifyUser: jest.Mock; notifyUsers: jest.Mock };
  let service: ClaimsService;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const originalEnv = process.env.NODE_ENV;

  const claimRow = (over: Record<string, any> = {}) => ({
    id: 'cl1',
    parishId: 'p1',
    communityId: null,
    userId: null,
    name: 'Maria',
    email: 'maria@x.com',
    phone: null,
    role: 'secretária',
    status: 'PENDING',
    codeHash: null,
    codeSentAt: null,
    codeAttempts: 0,
    ...over,
  });

  beforeEach(() => {
    process.env.NODE_ENV = 'test';
    tx = {
      parishClaim: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { codeSends: 0 } }),
        count: jest.fn().mockResolvedValue(0),
        findUnique: jest.fn().mockResolvedValue({ status: 'PENDING' }),
        create: jest.fn().mockResolvedValue({ id: 'cl1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
        findMany: jest.fn().mockResolvedValue([]),
      },
      lead: {
        create: jest.fn().mockResolvedValue({ id: 'lead1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: { findUnique: jest.fn(), count: jest.fn().mockResolvedValue(0) },
      userInvite: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      parish: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      community: {
        findMany: jest.fn().mockResolvedValue([{ id: 'c1' }, { id: 'c2' }]),
      },
      communityPlan: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      communityPlanEvent: { create: jest.fn() },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma = {
      parish: { findUnique: jest.fn().mockResolvedValue(parishRow) },
      parishClaim: {
        findUnique: jest.fn(),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      community: { findFirst: jest.fn() },
      user: {
        count: jest.fn().mockResolvedValue(0),
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      notification: { findFirst: jest.fn().mockResolvedValue(null) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    users = {
      applyGrantToExistingAccount: jest.fn().mockResolvedValue({ memberId: null }),
    };
    invites = {
      createClaimHolderInvite: jest.fn().mockResolvedValue({
        invite: { id: 'inv-cl1', holder: true },
        url: 'https://painel/convite/tok',
        whatsappText: 'Maria, a Paróquia São José convidou você...',
        expiresAt: new Date(Date.now() + 7 * 86400_000),
      }),
      sendInviteEmail: jest.fn().mockResolvedValue(false),
      contactBlockedForInvite: jest.fn().mockResolvedValue(false),
    };
    messaging = {
      sendSms: jest.fn().mockResolvedValue(undefined),
      smsConfigured: false,
    };
    email = { trySend: jest.fn().mockResolvedValue(false), configured: false };
    audit = { log: jest.fn(), pseudonymizeSubject: jest.fn().mockResolvedValue(0) };
    planAccess = { invalidate: jest.fn() };
    notifications = {
      notifyUser: jest.fn().mockResolvedValue(null),
      notifyUsers: jest.fn().mockResolvedValue(undefined),
    };
    const config = {
      get: jest.fn((key: string) => (key === 'AUDIT_PSEUDONYM_KEY' ? SECRET : undefined)),
    };
    service = new ClaimsService(
      prisma,
      config as any,
      audit as any,
      users as any,
      invites as any,
      messaging as any,
      email as any,
      notifications as any,
      planAccess as any,
    );
  });

  afterAll(() => {
    process.env.NODE_ENV = originalEnv;
  });

  describe('código (peças puras)', () => {
    it('6 dígitos; hash com segredo e amarrado ao pedido; comparação só com 6 dígitos', () => {
      for (let i = 0; i < 50; i++) expect(generateClaimCode()).toMatch(/^\d{6}$/);
      const hash = hashClaimCode(SECRET, 'cl1', '012345');
      expect(hash).not.toContain('012345');
      expect(hashClaimCode(SECRET, 'cl2', '012345')).not.toBe(hash);
      expect(hashClaimCode('outro', 'cl1', '012345')).not.toBe(hash);
      expect(claimCodeMatches(SECRET, 'cl1', '012345', hash)).toBe(true);
      expect(claimCodeMatches(SECRET, 'cl1', '012346', hash)).toBe(false);
      expect(claimCodeMatches(SECRET, 'cl1', '12345', hash)).toBe(false);
      expect(claimCodeMatches(SECRET, 'cl1', '012345', null)).toBe(false);
    });

    it('validade de 30 min; SMS só para celular', () => {
      expect(isClaimCodeExpired(new Date(Date.now() - 29 * 60_000))).toBe(false);
      expect(isClaimCodeExpired(new Date(Date.now() - 31 * 60_000))).toBe(true);
      expect(isClaimCodeExpired(null)).toBe(true);
      expect(isBrazilianMobile('+5542999998888')).toBe(true);
      expect(isBrazilianMobile('+554232221111')).toBe(false);
    });
  });

  describe('público', () => {
    it('claim-info mascara o contato oficial e lista os canais', async () => {
      const out = await service.claimInfo('p1');
      expect(out).toMatchObject({
        parishId: 'p1',
        parishName: 'Paróquia São José',
        diocese: 'Diocese de Ponta Grossa',
        managed: false,
        officialPhoneMasked: '+55•••••••88',
        officialEmailMasked: 's•••@saojose.org.br',
        canVerifyBy: ['PHONE', 'EMAIL'],
      });
      expect(JSON.stringify(out)).not.toContain('99999');
    });

    it('produção sem Twilio/SMTP: nenhum canal oferecido; paróquia com administração = gerida', async () => {
      process.env.NODE_ENV = 'production';
      prisma.user.count.mockResolvedValueOnce(2);
      const out = await service.claimInfo('p1');
      expect(out.canVerifyBy).toEqual([]);
      expect(out.managed).toBe(true);
    });

    it('cria o pedido (com a conta do Bearer), o Lead CLAIM e avisa a plataforma', async () => {
      const out = await service.create(
        'p1',
        {
          name: 'Maria',
          email: 'Maria@X.com',
          phone: '(42) 98888-7777',
          role: 'secretária',
          consent: true,
        } as any,
        { id: 'u1', role: UserRole.FAITHFUL },
      );
      // WPUB-19: o pedido ficou ligado à conta logada
      expect(out).toEqual({ claimId: 'cl1', canVerifyBy: ['PHONE', 'EMAIL'], accountLinked: true });
      expect(tx.parishClaim.create.mock.calls[0][0].data).toMatchObject({
        userId: 'u1',
        email: 'maria@x.com',
        phone: '+5542988887777',
        method: 'MANUAL',
      });
      expect(tx.lead.create.mock.calls[0][0].data).toMatchObject({
        source: 'CLAIM',
        parishId: 'p1',
        parishName: 'Paróquia São José',
      });
      expect(tx.lead.create.mock.calls[0][0].data.consentAt).toBeInstanceOf(Date);
    });

    describe('S14 — teto de avisos por paróquia', () => {
      const body = { name: 'M', email: 'm@x.com', role: 'pároco', consent: true } as any;
      const sysAdmins = [
        { id: 'sys1', email: 's1@x.com' },
        { id: 'sys2', email: 's2@x.com' },
      ];
      const parishAdmins = [{ id: 'pa1' }, { id: 'pa2' }];

      beforeEach(() => {
        prisma.parish.findUnique.mockResolvedValue({ ...parishRow, managedAt: new Date() });
        prisma.user.findMany.mockImplementation(async ({ where }: any) =>
          where.role === UserRole.SYSTEM_ADMIN ? sysAdmins : parishAdmins,
        );
      });

      it('1º pedido da paróquia em 24 h: avisa a gestão atual e a plataforma, sem push urgente', async () => {
        prisma.parishClaim.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3); // e-mail 24 h; fila aberta
        await service.create('p1', body, null);
        await flush();
        expect(tx.$queryRaw).toHaveBeenCalled(); // trava por paróquia
        const countWhere = tx.parishClaim.count.mock.calls[0][0].where;
        expect(countWhere.parishId).toBe('p1');
        expect(Date.now() - countWhere.createdAt.gte.getTime()).toBeGreaterThanOrEqual(24 * 3600_000 - 1000);

        expect(notifications.notifyUsers).toHaveBeenCalledTimes(2);
        const [platform, current] = notifications.notifyUsers.mock.calls[0][0][0] === 'sys1'
          ? notifications.notifyUsers.mock.calls
          : [...notifications.notifyUsers.mock.calls].reverse();
        expect(platform[0]).toEqual(['sys1', 'sys2']);
        expect(platform[1]).toBe('TEAM_BROADCAST');
        expect(platform[3]).toContain('Há 3 pedidos aguardando análise');
        expect(platform[4]).toMatchObject({ kind: 'PARISH_CLAIM_QUEUE' });
        // JORN-10: sem SMTP (configured=false) a cadeia de reserva fica livre (pode chegar ao SMS)
        expect(platform[5]).toEqual({ bulk: false, skipFallback: false, essential: true });
        expect(email.trySend).toHaveBeenCalledTimes(2);
        expect(current[0]).toEqual(['pa1', 'pa2']);
        expect(current[1]).toBe('TEAM_BROADCAST');
        // BENT-15: antifraude — o opt-out de comunicações não corta
        expect(current[5]).toEqual({ bulk: true, essential: true });
        for (const call of notifications.notifyUsers.mock.calls) expect(call[1]).not.toBe('URGENT_NOTICE');
      });

      it('outro pedido da mesma paróquia em 24 h (ex.: reenvio depois da recusa): a gestão atual não é avisada de novo, a plataforma sim', async () => {
        tx.parishClaim.count.mockResolvedValueOnce(1);
        const out = await service.create('p1', { ...body, email: 'novo-descartavel@x.com' }, null);
        await flush();
        expect(out.claimId).toBe('cl1');
        expect(tx.parishClaim.create).toHaveBeenCalled();
        // BENT-01: o teto por paróquia vale só para a gestão atual (antifraude)
        expect(notifications.notifyUsers).toHaveBeenCalledTimes(1);
        expect(notifications.notifyUsers.mock.calls[0][0]).toEqual(['sys1', 'sys2']);
        expect(notifications.notifyUsers.mock.calls[0][4]).toMatchObject({ kind: 'PARISH_CLAIM_QUEUE' });
      });

      it('rotina: pedido que chegou dentro da janela do último aviso é avisado depois (agregado)', async () => {
        const now = new Date();
        const last = new Date(now.getTime() - 20 * 60_000);
        prisma.notification.findFirst.mockResolvedValueOnce({ createdAt: last });
        prisma.parishClaim.count.mockResolvedValueOnce(2).mockResolvedValueOnce(5);
        await expect(service.remindPlatform(now)).resolves.toBe(2);
        expect(prisma.parishClaim.count.mock.calls[0][0].where).toMatchObject({
          status: { in: ['PENDING', 'VERIFIED'] },
          createdAt: { gt: last },
        });
        expect(notifications.notifyUsers).toHaveBeenCalledTimes(1);
        const [ids, , title, text, data, options] = notifications.notifyUsers.mock.calls[0];
        expect(ids).toEqual(['sys1', 'sys2']);
        expect(title).toBe('Reivindicações de paróquia aguardando');
        expect(text).toContain('Chegaram 2 pedidos novos');
        expect(text).toContain('Há 5 pedidos aguardando');
        expect(data).toEqual({ kind: 'PARISH_CLAIM_QUEUE' });
        // RB-PLANO-ENTRADA-03: essencial, senão o opt-out apagava a marca do último aviso
        expect(options).toEqual({ bulk: false, skipFallback: false, essential: true });
      });

      it('JORN-10: com SMTP o e-mail sai pelo próprio fluxo — sem e-mail/SMS de reserva (S2)', async () => {
        email.configured = true;
        prisma.parishClaim.count.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
        await expect(service.remindPlatform(new Date())).resolves.toBe(1);
        expect(notifications.notifyUsers.mock.calls[0][5]).toEqual({ bulk: false, skipFallback: true, essential: true });
        expect(email.trySend).toHaveBeenCalledTimes(2);
      });

      it('rotina: aviso há menos de 15 min ou nada novo → não avisa', async () => {
        const now = new Date();
        prisma.notification.findFirst.mockResolvedValueOnce({ createdAt: new Date(now.getTime() - 5 * 60_000) });
        await expect(service.remindPlatform(now)).resolves.toBe(0);
        prisma.notification.findFirst.mockResolvedValueOnce({ createdAt: new Date(now.getTime() - 60 * 60_000) });
        prisma.parishClaim.count.mockResolvedValueOnce(0);
        await expect(service.remindPlatform(now)).resolves.toBe(0);
        expect(notifications.notifyUsers).not.toHaveBeenCalled();
      });

      it('plataforma agregada: já houve aviso de fila nos últimos 15 min → só a gestão da paróquia é avisada', async () => {
        prisma.notification.findFirst.mockResolvedValueOnce({ id: 'n1' });
        await service.create('p1', body, null);
        await flush();
        const where = prisma.notification.findFirst.mock.calls[0][0].where;
        expect(where.userId).toEqual({ in: ['sys1', 'sys2'] });
        expect(where.data).toEqual({ path: ['kind'], equals: 'PARISH_CLAIM_QUEUE' });
        expect(Date.now() - where.createdAt.gte.getTime()).toBeLessThanOrEqual(15 * 60_000 + 1000);
        expect(notifications.notifyUsers).toHaveBeenCalledTimes(1);
        expect(notifications.notifyUsers.mock.calls[0][0]).toEqual(['pa1', 'pa2']);
        expect(email.trySend).not.toHaveBeenCalled();
      });
    });

    it('limite por e-mail e pedido em aberto repetido', async () => {
      prisma.parishClaim.count.mockResolvedValueOnce(CLAIM_MAX_PER_EMAIL_24H);
      await expect(
        service.create('p1', { name: 'M', email: 'm@x.com', role: 'pároco', consent: true } as any, null),
      ).rejects.toBeInstanceOf(HttpException);
      prisma.parishClaim.findFirst.mockResolvedValueOnce({ id: 'cl0' });
      await expect(
        service.create('p1', { name: 'M', email: 'm@x.com', role: 'pároco', consent: true } as any, null),
      ).rejects.toBeInstanceOf(ConflictException);
      prisma.parish.findUnique.mockResolvedValueOnce(null);
      await expect(
        service.create('px', { name: 'M', email: 'm@x.com', role: 'pároco', consent: true } as any, null),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('envia o código ao contato OFICIAL (nunca ao de quem pediu) e grava só o hash', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ phone: '+5541911112222' }));
      const out = await service.sendCode('cl1', 'PHONE');
      expect(out).toEqual({ sentTo: '+55•••••••88' });
      expect(messaging.sendSms).toHaveBeenCalledWith('+5542999998888', expect.stringMatching(/código \d{6}/));
      const code = messaging.sendSms.mock.calls[0][1].match(/código (\d{6})/)[1];
      const data = tx.parishClaim.updateMany.mock.calls[0][0].data;
      expect(data.codeHash).toBe(hashClaimCode(SECRET, 'cl1', code));
      expect(data.method).toBe('PHONE_CODE');
      expect(data.codeSends).toEqual({ increment: 1 });
      expect(tx.parishClaim.updateMany.mock.calls[0][0].where).toEqual({
        id: 'cl1',
        status: 'PENDING',
        codeSends: { lt: 3 },
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: { codeSent: true, channel: 'PHONE', parishId: 'p1' },
        }),
      );
    });

    it('3 envios por pedido e teto por paróquia → 429', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      // 4º envio: o incremento condicional (codeSends < 3) não casa
      tx.parishClaim.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.sendCode('cl1', 'EMAIL')).rejects.toThrow(/3 códigos/);
      // pedido analisado no meio do caminho → 409
      tx.parishClaim.updateMany.mockResolvedValueOnce({ count: 0 });
      tx.parishClaim.findUnique.mockResolvedValueOnce({ status: 'APPROVED' });
      await expect(service.sendCode('cl1', 'EMAIL')).rejects.toBeInstanceOf(ConflictException);
      tx.parishClaim.aggregate.mockResolvedValueOnce({ _sum: { codeSends: 6 } });
      await expect(service.sendCode('cl1', 'EMAIL')).rejects.toThrow(/muitos códigos hoje/);
      expect(email.trySend).not.toHaveBeenCalled();
    });

    it('SMS indisponível em produção → 503 explicado, sem gastar envio; fixo → 400', async () => {
      process.env.NODE_ENV = 'production';
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      await expect(service.sendCode('cl1', 'PHONE')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(tx.parishClaim.updateMany).not.toHaveBeenCalled();

      process.env.NODE_ENV = 'test';
      prisma.parish.findUnique.mockResolvedValueOnce({
        ...parishRow,
        phone: '(42) 3222-1111',
      });
      await expect(service.sendCode('cl1', 'PHONE')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('verificar: código certo → VERIFIED; errado conta tentativa; esgotado → 429; vencido → 400', async () => {
      const codeHash = hashClaimCode(SECRET, 'cl1', '123456');
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ codeHash, codeSentAt: new Date() }));

      await expect(service.verifyCode('cl1', '654321')).rejects.toThrow(/Restam 4 tentativas/);
      expect(prisma.parishClaim.updateMany.mock.calls[0][0]).toMatchObject({
        where: {
          id: 'cl1',
          status: 'PENDING',
          codeAttempts: { lt: CLAIM_CODE_MAX_ATTEMPTS },
        },
        data: { codeAttempts: { increment: 1 } },
      });

      await expect(service.verifyCode('cl1', '123456')).resolves.toEqual({
        status: 'VERIFIED',
      });
      expect(prisma.parishClaim.updateMany.mock.calls[2][0].data).toMatchObject({ status: 'VERIFIED', codeHash: null });

      prisma.parishClaim.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.verifyCode('cl1', '123456')).rejects.toBeInstanceOf(HttpException);

      prisma.parishClaim.findUnique.mockResolvedValue(
        claimRow({ codeHash, codeSentAt: new Date(Date.now() - 31 * 60_000) }),
      );
      await expect(service.verifyCode('cl1', '123456')).rejects.toThrow(/venceu/);
    });
  });

  describe('fila (GET /platform/claims)', () => {
    const row = (over: Record<string, any> = {}) => ({
      ...claimRow(over),
      grantedUserId: null,
      parish: { id: 'p1', name: 'Paróquia São José', city: 'Imbituva', state: 'PR', phone: null, email: null, managedAt: null, diocese: null },
    });

    beforeEach(() => {
      prisma.user.groupBy = jest.fn().mockResolvedValue([]);
      prisma.userInvite = { findMany: jest.fn().mockResolvedValue([]) };
    });

    it('WPLA-13: página com total; em análise, do mais antigo para o mais novo', async () => {
      prisma.parishClaim.findMany.mockResolvedValue([row()]);
      prisma.parishClaim.count.mockResolvedValue(412);
      const out = await service.list({ status: 'PENDING' as any });
      expect(out).toMatchObject({ total: 412, limit: 300, offset: 0 });
      expect(out.items).toHaveLength(1);
      const args = prisma.parishClaim.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual({ createdAt: 'asc' });
      expect(args.take).toBe(300);
      expect(args.skip).toBe(0);
      expect(prisma.parishClaim.count.mock.calls[0][0].where).toEqual(args.where);
    });

    it('WPLA-13: busca por nome/e-mail/paróquia/cidade (e celular com 4+ dígitos); outras situações, mais novos primeiro', async () => {
      await service.list({ status: 'APPROVED' as any, search: '  São  José ', limit: 25, offset: 50 });
      const args = prisma.parishClaim.findMany.mock.calls[0][0];
      expect(args.orderBy).toEqual({ createdAt: 'desc' });
      expect(args.take).toBe(25);
      expect(args.skip).toBe(50);
      const [status, search] = args.where.AND;
      expect(status).toEqual({ status: 'APPROVED' });
      expect(search.OR).toHaveLength(4);
      expect(search.OR[2]).toEqual({ parish: { name: { contains: 'São José', mode: 'insensitive' } } });

      await service.list({ search: '(42) 9999' });
      const phoneSearch = prisma.parishClaim.findMany.mock.calls[1][0].where.AND[0];
      expect(phoneSearch.OR).toContainEqual({ phone: { contains: '429999' } });
    });

    it('RB-PLANO-ENTRADA-01: outro pedido aprovado com convite de titular pendente → os demais pedidos da paróquia vêm como geridos', async () => {
      const approved = row({ id: 'cl1', status: 'APPROVED' });
      const second = row({ id: 'cl2', email: 'joao@x.com' });
      prisma.parishClaim.findMany
        .mockResolvedValueOnce([second, approved])
        .mockResolvedValueOnce([{ id: 'cl1', parishId: 'p1', email: 'maria@x.com' }]);
      prisma.userInvite.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ parishId: 'p1', email: 'Maria@X.com' }]);
      const out: any = await service.list();

      const inviteArgs = prisma.userInvite.findMany.mock.calls[1][0];
      expect(inviteArgs.where).toMatchObject({ holder: true, acceptedAt: null, revokedAt: null });
      expect(inviteArgs.where.expiresAt.gt).toBeInstanceOf(Date);
      expect(prisma.parishClaim.findMany.mock.calls[1][0].where).toMatchObject({ status: 'APPROVED', userId: null });
      const byId = new Map(out.items.map((item: any) => [item.id, item]));
      expect(byId.get('cl2')).toMatchObject({ managed: true, pendingHolderInvite: true });
      // O próprio pedido aprovado não conta contra si mesmo
      expect(byId.get('cl1')).toMatchObject({ managed: false, pendingHolderInvite: false });
    });
  });

  describe('aprovação (SYSTEM_ADMIN)', () => {
    it('pedido com conta: promove a PARISH_ADMIN titular; SEM teste automático (plano grátis); lead WON; paróquia gerida', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ userId: 'u1', status: 'VERIFIED' }));
      tx.user.findUnique.mockResolvedValue({
        id: 'u1',
        role: UserRole.FAITHFUL,
        parishId: null,
        isActive: true,
        anonymizedAt: null,
      });
      const out: any = await service.review('cl1', { action: 'APPROVE' } as any, reviewer);

      expect(users.applyGrantToExistingAccount).toHaveBeenCalledWith(tx, 'u1', {
        role: UserRole.PARISH_ADMIN,
        dioceseId: 'd1',
        parishId: 'p1',
        communityId: null,
        holder: true,
      });
      expect(tx.parishClaim.update).toHaveBeenCalledWith(expect.objectContaining({ data: { grantedUserId: 'u1' } }));
      expect(invites.createClaimHolderInvite).not.toHaveBeenCalled();
      // Lançamento (11/11/2026): aprovar NÃO cria mais TRIAL — a paróquia entra no grátis
      expect(tx.communityPlan.createMany).not.toHaveBeenCalled();
      expect(tx.communityPlanEvent.create).not.toHaveBeenCalled();
      expect(out.trialCommunityIds).toEqual([]);
      expect(planAccess.invalidate).not.toHaveBeenCalled();
      // O aviso explica o plano grátis e o botão de teste (nada de "ganharam 30 dias")
      const [, , body] = email.trySend.mock.calls[0];
      expect(body).toMatch(/plano grátis/i);
      expect(body).toMatch(/Testar por 30 dias/);
      expect(body).not.toMatch(/ganharam/);
      expect(tx.parish.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'p1', managedAt: null } }),
      );
      expect(tx.lead.updateMany.mock.calls[0][0]).toMatchObject({
        where: { source: 'CLAIM', parishId: 'p1' },
        data: { status: 'WON' },
      });
    });

    it('pedido sem conta: cria o convite de titular e devolve url + texto do WhatsApp', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      const out: any = await service.review('cl1', { action: 'APPROVE' } as any, reviewer);
      expect(invites.createClaimHolderInvite).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          parish: expect.objectContaining({ id: 'p1' }),
          email: 'maria@x.com',
          invitedByUserId: 'sys',
        }),
      );
      expect(out.inviteUrl).toBe('https://painel/convite/tok');
      expect(out.whatsappText).toContain('convidou você');
      expect(invites.sendInviteEmail).toHaveBeenCalled();
      // BENT-10: a paróquia só vira gerida quando o convite for aceito
      expect(tx.parish.updateMany).not.toHaveBeenCalled();
      expect(invites.contactBlockedForInvite).toHaveBeenCalledWith(
        { role: UserRole.PARISH_ADMIN, holder: true, parishId: 'p1' },
        'maria@x.com',
        null,
      );
    });

    it('RB-PLANO-ENTRADA-01: outro pedido aprovado com convite de titular pendente → 409 sob a trava da paróquia; convite vencido não trava', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ id: 'cl2', email: 'joao@x.com' }));
      tx.parishClaim.findMany.mockResolvedValue([{ id: 'cl1', parishId: 'p1', email: 'maria@x.com' }]);
      tx.userInvite.findMany.mockResolvedValueOnce([{ parishId: 'p1', email: 'maria@x.com' }]);
      await expect(service.review('cl2', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(tx.$queryRaw).toHaveBeenCalled();
      expect(tx.parishClaim.updateMany).not.toHaveBeenCalled();
      expect(invites.createClaimHolderInvite).not.toHaveBeenCalled();

      // Convite do outro pedido vencido/aceito/revogado (fora da busca de pendentes): aprova
      tx.userInvite.findMany.mockResolvedValueOnce([]);
      const out: any = await service.review('cl2', { action: 'APPROVE' } as any, reviewer);
      expect(out.action).toBe('APPROVE');
      expect(invites.createClaimHolderInvite).toHaveBeenCalled();
    });

    it('BENT-11: pedido sem conta com contato de conta que não aceitaria o convite → 409, nada gravado', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      invites.contactBlockedForInvite.mockResolvedValueOnce(true);
      await expect(service.review('cl1', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(invites.createClaimHolderInvite).not.toHaveBeenCalled();
    });

    it('conta de nível superior ou de outra paróquia não é rebaixada/movida → 409 (nada gravado)', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ userId: 'u1' }));
      tx.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        role: UserRole.DIOCESAN_ADMIN,
        isActive: true,
        anonymizedAt: null,
      });
      await expect(service.review('cl1', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      tx.user.findUnique.mockResolvedValueOnce({
        id: 'u1',
        role: UserRole.PARISH_ADMIN,
        parishId: 'p9',
        isActive: true,
        anonymizedAt: null,
      });
      await expect(service.review('cl1', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(users.applyGrantToExistingAccount).not.toHaveBeenCalled();
    });

    it('revisão concorrente (troca condicional) ou pedido já analisado → 409', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      tx.parishClaim.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.review('cl1', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(tx.communityPlan.createMany).not.toHaveBeenCalled();

      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ status: 'APPROVED' }));
      await expect(service.review('cl1', { action: 'APPROVE' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ status: 'REJECTED' }));
      await expect(service.review('cl1', { action: 'REJECT' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('S12: REJECT num pedido APROVADO desfaz a aprovação e revoga o convite de titular pendente', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ status: 'APPROVED', email: 'Maria@X.com' }));
      tx.userInvite.updateMany.mockResolvedValueOnce({ count: 1 });
      const out: any = await service.review('cl1', { action: 'REJECT', note: 'fraude' } as any, reviewer);
      expect(tx.parishClaim.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'cl1', status: 'APPROVED' },
        data: { status: 'REJECTED', reviewNote: 'fraude', reviewedByUserId: 'sys' },
      });
      expect(tx.userInvite.updateMany.mock.calls[0][0]).toMatchObject({
        where: {
          holder: true,
          parishId: 'p1',
          email: { equals: 'Maria@X.com', mode: 'insensitive' },
          acceptedAt: null,
          revokedAt: null,
        },
      });
      expect(tx.userInvite.updateMany.mock.calls[0][0].data.revokedAt).toBeInstanceOf(Date);
      expect(tx.lead.updateMany.mock.calls[0][0].data).toEqual({ status: 'LOST' });
      expect(out).toMatchObject({ action: 'REJECT', approvalUndone: true, revokedInvites: 1 });
      expect(out.warning).toBeUndefined();
      expect(users.applyGrantToExistingAccount).not.toHaveBeenCalled();
    });

    it('BENT-10: desfazer sem ninguém na gestão tira a marca de gerida posta pela aprovação; com administração ativa, mantém', async () => {
      const reviewedAt = new Date('2026-12-01T12:00:00Z');
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ status: 'APPROVED', reviewedAt }));
      await service.review('cl1', { action: 'REJECT' } as any, reviewer);
      expect(tx.parish.updateMany).toHaveBeenCalledWith({
        where: { id: 'p1', managedAt: { gte: reviewedAt } },
        data: { managedAt: null },
      });

      tx.parish.updateMany.mockClear();
      tx.user.count.mockResolvedValueOnce(1);
      await service.review('cl1', { action: 'REJECT' } as any, reviewer);
      expect(tx.parish.updateMany).not.toHaveBeenCalled();
    });

    it('S12: desfazer com conta já promovida avisa para ajustar na tela de Usuários; corrida → 409', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ status: 'APPROVED', grantedUserId: 'u9' }));
      const account = { id: 'u9', name: 'Pedro', email: 'pedro@x.com', phone: null, role: 'PARISH_ADMIN', parishId: 'p1', isActive: true };
      prisma.user.findUnique.mockResolvedValueOnce(account);
      const out: any = await service.review('cl1', { action: 'REJECT' } as any, reviewer);
      expect(out.grantedUserId).toBe('u9');
      expect(out.warning).toContain('tela de Usuários');
      // WPLA-01: quem continua com a gestão vem na resposta (alerta fixo no painel)
      expect(out.grantedAccount).toEqual(account);
      expect(prisma.user.findUnique.mock.calls[0][0].where).toEqual({ id: 'u9' });

      tx.parishClaim.updateMany.mockResolvedValueOnce({ count: 0 });
      await expect(service.review('cl1', { action: 'REJECT' } as any, reviewer)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('S2: aviso de aprovado/rejeitado à conta de quem pediu vai sem e-mail de reserva (o e-mail sai pelo fluxo)', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ userId: 'u1' }));
      await service.review('cl1', { action: 'REJECT' } as any, reviewer);
      expect(email.trySend).toHaveBeenCalledWith('maria@x.com', 'Pedido de gestão não aprovado', expect.any(String));
      expect(notifications.notifyUser).toHaveBeenCalledWith(
        'u1',
        'TEAM_BROADCAST',
        'Pedido de gestão não aprovado',
        expect.any(String),
        expect.objectContaining({ kind: 'PARISH_CLAIM' }),
        { skipFallback: true, essential: true },
      );
    });

    it('rejeitar: status REJECTED com a nota; ninguém promovido', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      await service.review('cl1', { action: 'REJECT', note: 'sem documento' } as any, reviewer);
      expect(prisma.parishClaim.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'cl1' },
        data: {
          status: 'REJECTED',
          reviewNote: 'sem documento',
          reviewedByUserId: 'sys',
        },
      });
      expect(users.applyGrantToExistingAccount).not.toHaveBeenCalled();
    });

    it('rejeitar: o aviso leva o motivo e diz se chegou a alguém (texto pronto para o aviso manual)', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow());
      const out: any = await service.review('cl1', { action: 'REJECT', note: 'falta o documento' } as any, reviewer);
      const [, , body] = email.trySend.mock.calls[0];
      expect(body).toContain('Motivo: falta o documento');
      expect(body).toContain('fale com o suporte do Parish');
      expect(body).not.toContain('responda a este contato');
      // sem SMTP e sem conta: nada chegou — o painel oferece WhatsApp/e-mail manual
      expect(out).toMatchObject({ notified: false, emailSent: false, noticeText: body });

      email.trySend.mockResolvedValueOnce(true);
      const sent: any = await service.review('cl1', { action: 'REJECT' } as any, reviewer);
      expect(sent).toMatchObject({ notified: true, emailSent: true });
      expect(sent.noticeText).not.toContain('Motivo:');
    });

    it('aprovar conta existente: o aviso leva o endereço do painel e a resposta diz se o e-mail saiu', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue(claimRow({ userId: 'u1' }));
      tx.user.findUnique.mockResolvedValue({
        id: 'u1',
        role: UserRole.FAITHFUL,
        parishId: null,
        isActive: true,
        anonymizedAt: null,
      });
      const out: any = await service.review('cl1', { action: 'APPROVE' } as any, reviewer);
      expect(out.emailSent).toBe(false);
      expect(out.noticeText).toContain('https://parish-web-three.vercel.app/login');
      expect(email.trySend.mock.calls[0][2]).toBe(out.noticeText);
    });
  });

  describe('apagar dados (LGPD)', () => {
    it('pedido recusado: anonimiza o pedido e o Lead CLAIM do mesmo contato; registra na auditoria', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue({
        id: 'cl1',
        parishId: 'p1',
        email: 'maria@x.com',
        status: 'REJECTED',
        name: 'Maria',
      });
      const out = await service.anonymize('cl1', reviewer);
      expect(out).toEqual({ anonymized: true, leads: 1 });
      const claimUpdate = tx.parishClaim.updateMany.mock.calls[0][0];
      expect(claimUpdate.where).toEqual({ id: 'cl1', status: { in: ['REJECTED', 'CANCELED'] } });
      expect(claimUpdate.data).toEqual({
        name: CLAIM_REMOVED_NAME,
        email: 'removido-cl1@sem-email.parish.invalid',
        phone: null,
        message: null,
        evidenceUrl: null,
        reviewNote: null,
      });
      expect(tx.lead.updateMany.mock.calls[0][0]).toMatchObject({
        where: { source: 'CLAIM', parishId: 'p1', email: { equals: 'maria@x.com', mode: 'insensitive' } },
        data: { name: CLAIM_REMOVED_NAME, email: null, phone: null },
      });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ANONYMIZE', entity: 'ParishClaim' }));
      // e-mail/celular gravados na trilha da criação do pedido também saem
      expect(audit.pseudonymizeSubject).toHaveBeenCalledWith({ memberId: 'cl1' });
    });

    it('lead do cliente fica quando o mesmo contato tem pedido aprovado; pedido em análise/aprovado → 409', async () => {
      prisma.parishClaim.findUnique.mockResolvedValue({
        id: 'cl1',
        parishId: 'p1',
        email: 'maria@x.com',
        status: 'CANCELED',
        name: 'Maria',
      });
      tx.parishClaim.count.mockResolvedValueOnce(1);
      await expect(service.anonymize('cl1', reviewer)).resolves.toEqual({ anonymized: true, leads: 0 });
      expect(tx.lead.updateMany).not.toHaveBeenCalled();

      prisma.parishClaim.findUnique.mockResolvedValue({ id: 'cl2', parishId: 'p1', email: 'a@x.com', status: 'APPROVED', name: 'A' });
      await expect(service.anonymize('cl2', reviewer)).rejects.toBeInstanceOf(ConflictException);
      prisma.parishClaim.findUnique.mockResolvedValue(null);
      await expect(service.anonymize('x', reviewer)).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
