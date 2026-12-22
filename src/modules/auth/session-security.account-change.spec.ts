import { SessionSecurityService, friendlyDevice } from './session-security.service';

/**
 * BAUT-06: mudança sensível na conta avisa o titular, e a "Atividade da conta"
 * mostra também o que a gestão fez nela (sem IP/aparelho de quem fez).
 */
describe('SessionSecurityService — aviso de mudança na conta e atividade (BAUT-06)', () => {
  let prisma: any;
  let email: { trySend: jest.Mock };
  let notifications: { notifyUsers: jest.Mock };
  let service: SessionSecurityService;

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    prisma = {
      auditLog: { count: jest.fn(), findMany: jest.fn() },
      user: { findUnique: jest.fn(), findMany: jest.fn() },
      $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    email = { trySend: jest.fn().mockResolvedValue(true) };
    notifications = { notifyUsers: jest.fn().mockResolvedValue(undefined) };
    service = new SessionSecurityService(prisma, {} as any, {} as any, {} as any, email as any, notifications as any);
  });

  it('avisa por push e no e-mail ANTIGO quando indicado', async () => {
    service.notifyAccountChange({ id: 'u1', email: 'novo@x.com', name: 'Maria' }, 'Dados de acesso alterados', 'Corpo', {
      emailTo: 'antigo@x.com',
    });
    await flush();

    // Essencial: o opt-out de comunicações não corta aviso de segurança (LGPD-08)
    expect(notifications.notifyUsers).toHaveBeenCalledWith(['u1'], expect.anything(), 'Dados de acesso alterados', 'Corpo', expect.anything(), { essential: true });
    expect(email.trySend).toHaveBeenCalledWith('antigo@x.com', 'Dados de acesso alterados — Parish', expect.stringContaining('Corpo'));
  });

  it('não manda e-mail para o endereço técnico de quem entrou só com o celular', async () => {
    service.notifyAccountChange({ id: 'u1', email: 'tel-5542999998888@sem-email.parish.invalid' }, 'Sua senha foi alterada', 'Corpo');
    await flush();

    expect(email.trySend).not.toHaveBeenCalled();
    expect(notifications.notifyUsers).toHaveBeenCalled();
  });

  describe('códigos de recuperação novos (WACE-07)', () => {
    let audit: { log: jest.Mock };

    beforeEach(() => {
      process.env.PAYMENTS_ENCRYPTION_KEY ??= 'ab'.repeat(32);
      prisma.user.update = jest.fn().mockResolvedValue({});
      audit = { log: jest.fn().mockResolvedValue(undefined) };
      service = new SessionSecurityService(prisma, {} as any, {} as any, audit as any, email as any, notifications as any);
    });

    it('com senha e código certos, troca os 8 códigos e avisa o titular', async () => {
      prisma.user.findUnique.mockResolvedValue({ twoFactorEnabled: true, email: 'maria@x.com', name: 'Maria' });
      jest.spyOn(service, 'assertPassword').mockResolvedValue(undefined);
      jest.spyOn(service, 'verifySecondFactor').mockResolvedValue(true);

      const res = await service.regenerateBackupCodes('u1', 'senha-certa', '123456');

      expect(res.backupCodes).toHaveLength(8);
      expect(res.backupCodes[0]).toMatch(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
      const saved = prisma.user.update.mock.calls[0][0];
      expect(saved.where).toEqual({ id: 'u1' });
      expect(saved.data.twoFactorBackupCodes).toHaveLength(8);
      expect(saved.data.twoFactorBackupCodes).not.toContain(res.backupCodes[0]);
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ entity: 'User', entityId: 'u1', metadata: { backupCodesRegenerated: true } }));
      await flush();
      expect(email.trySend).toHaveBeenCalledWith('maria@x.com', 'Novos códigos de recuperação', expect.any(String));
    });

    it('código errado não troca nada', async () => {
      prisma.user.findUnique.mockResolvedValue({ twoFactorEnabled: true, email: 'maria@x.com', name: 'Maria' });
      jest.spyOn(service, 'assertPassword').mockResolvedValue(undefined);
      jest.spyOn(service, 'verifySecondFactor').mockResolvedValue(false);

      await expect(service.regenerateBackupCodes('u1', 'senha-certa', '000000')).rejects.toThrow('Código inválido');
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('sem 2FA ativo: 400 sem conferir a senha', async () => {
      prisma.user.findUnique.mockResolvedValue({ twoFactorEnabled: false, email: 'maria@x.com', name: 'Maria' });
      const assertPassword = jest.spyOn(service, 'assertPassword');

      await expect(service.regenerateBackupCodes('u1', 'x', '123456')).rejects.toThrow('não está ativa');
      expect(assertPassword).not.toHaveBeenCalled();
    });
  });

  it('aviso de aparelho novo passa pelo opt-out (essencial) e não vai ao e-mail técnico', async () => {
    service = new SessionSecurityService(prisma, {} as any, {} as any, { log: jest.fn().mockResolvedValue(undefined) } as any, email as any, notifications as any);
    (service as any).alertNewDevice({ id: 'u1', email: 'tel-5542999998888@sem-email.parish.invalid', name: 'Maria' }, 'Android', null);
    await flush();

    expect(notifications.notifyUsers).toHaveBeenCalledWith(['u1'], expect.anything(), 'Novo acesso à sua conta', expect.any(String), expect.anything(), { essential: true });
    expect(email.trySend).not.toHaveBeenCalled();
  });

  it('push de aparelho novo sem IP e com o aparelho em palavras simples; o e-mail leva os detalhes (VAFI-12)', async () => {
    service = new SessionSecurityService(prisma, {} as any, {} as any, { log: jest.fn().mockResolvedValue(undefined) } as any, email as any, notifications as any);
    (service as any).alertNewDevice({ id: 'u1', email: 'maria@x.com', name: 'Maria' }, 'web', '::1', friendlyDevice(null, 'web'));
    await flush();

    const pushBody: string = notifications.notifyUsers.mock.calls[0][3];
    expect(pushBody).toContain('um navegador');
    expect(pushBody).not.toContain('::1');
    expect(pushBody).not.toContain('IP');
    expect(email.trySend).toHaveBeenCalledWith('maria@x.com', 'Novo acesso à sua conta Parish', expect.stringContaining('IP ::1'));
  });

  it('nomes amigáveis do aparelho', () => {
    expect(friendlyDevice(null, 'ios')).toBe('um iPhone');
    expect(friendlyDevice(null, 'android')).toBe('um celular Android');
    expect(friendlyDevice(null, 'Chrome em Windows (web)')).toBe('o navegador Chrome em Windows');
    expect(friendlyDevice(null, 'iPhone 13')).toBe('o aparelho iPhone 13');
    expect(friendlyDevice('Mozilla/5.0 (Linux; Android 14)', null)).toBe('um celular Android');
    expect(friendlyDevice('Mozilla/5.0 (Windows NT 10.0) Chrome/120', null)).toBe('um navegador no computador');
    expect(friendlyDevice('curl/8.0', null)).toBe('um aparelho');
  });

  it('atividade inclui o que a gestão fez na conta, sem IP nem aparelho de quem fez', async () => {
    prisma.auditLog.count.mockResolvedValue(2);
    prisma.auditLog.findMany.mockResolvedValue([
      { id: 'a1', actorUserId: 'adm', action: 'PASSWORD_RESET', entity: 'User', entityId: 'u1', ip: '10.0.0.1', metadata: { userAgent: 'Chrome', byAdmin: true }, actorEmail: null },
      { id: 'a2', actorUserId: 'u1', action: 'LOGIN', entity: 'User', entityId: 'u1', ip: '10.0.0.2', metadata: { userAgent: 'App' }, actorEmail: null },
    ]);
    prisma.user.findUnique.mockResolvedValue({ email: 'maria@x.com' });
    prisma.user.findMany.mockResolvedValue([{ id: 'adm', email: 'secretaria@paroquia.org' }]);

    const res: any = await service.myActivity('u1');

    expect(prisma.auditLog.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ entity: 'User', entityId: 'u1' }, { actorUserId: 'u1', action: 'CONSENT_CHANGE' }],
    });
    expect(res.total).toBe(2);
    expect(res.items[0]).toEqual(
      expect.objectContaining({ ip: null, metadata: { byAdmin: true }, actorEmail: 'secretaria@paroquia.org' }),
    );
    expect(res.items[1]).toEqual(expect.objectContaining({ ip: '10.0.0.2', metadata: { userAgent: 'App' }, actorEmail: 'maria@x.com' }));
  });
});
