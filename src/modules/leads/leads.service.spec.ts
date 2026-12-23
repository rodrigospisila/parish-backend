import { BadRequestException, NotFoundException } from '@nestjs/common';
import { LEAD_REMOVED_NAME, LeadsService, PUBLIC_LEAD_OK } from './leads.service';

const PARISH_ID = 'ckparish0000000000000001';

describe('LeadsService (contrato C4 — leads)', () => {
  let prisma: any;
  let notifications: any;
  let email: any;
  let env: Record<string, string>;
  let service: LeadsService;

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    prisma = {
      lead: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'lead1', ...data })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'lead1', ...data })),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      parish: {
        findUnique: jest.fn().mockResolvedValue({ id: PARISH_ID }),
        findMany: jest.fn().mockResolvedValue([]),
      },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'admin1' }, { id: 'admin2' }]) },
      notification: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    notifications = { notifyUsers: jest.fn().mockResolvedValue(undefined) };
    email = { configured: true, trySend: jest.fn().mockResolvedValue(true) };
    env = {};
    service = new LeadsService(prisma, notifications, email, { get: (k: string) => env[k] } as any);
  });

  const base = { name: '  Pe. João  ', email: 'Joao@Exemplo.com ', consent: true as const };

  it('cria o lead (SITE, NEW, consentimento) e avisa os SYSTEM_ADMIN', async () => {
    env.SUPPORT_EMAIL = 'suporte@exemplo.com.br';
    const res = await service.createPublic({
      ...base,
      phone: '(42) 99999-0000',
      parishName: 'Paróquia São Pedro',
      city: 'Imbituva',
      state: 'pr',
      parishId: PARISH_ID,
      message: ' Quero conhecer ',
    });
    expect(res).toEqual(PUBLIC_LEAD_OK);
    const data = prisma.lead.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      name: 'Pe. João',
      email: 'joao@exemplo.com',
      phone: '42999990000',
      state: 'PR',
      parishId: PARISH_ID,
      message: 'Quero conhecer',
      source: 'SITE',
      status: 'NEW',
    });
    expect(data.consentAt).toBeInstanceOf(Date);

    await flush();
    expect(notifications.notifyUsers).toHaveBeenCalledWith(
      ['admin1', 'admin2'],
      'TEAM_BROADCAST',
      'Novo contato comercial',
      expect.stringContaining('Paróquia São Pedro — Imbituva/PR'),
      expect.objectContaining({ kind: 'LEAD', leadId: 'lead1' }),
      { bulk: true, skipFallback: true, essential: true },
    );
    // BENT-09: o nome digitado pelo visitante não vai no aviso
    expect(notifications.notifyUsers.mock.calls[0][3]).not.toContain('João');
    expect(prisma.user.findMany.mock.calls[0][0].where).toEqual({
      role: 'SYSTEM_ADMIN',
      isActive: true,
      anonymizedAt: null,
    });
    expect(email.trySend).toHaveBeenCalledWith('suporte@exemplo.com.br', expect.any(String), expect.any(String));
  });

  it('BENT-09: já houve aviso nos últimos 15 min → nada agora (nem push nem e-mail); a rotina avisa depois, agregado', async () => {
    env.SUPPORT_EMAIL = 'suporte@exemplo.com.br';
    prisma.notification.findFirst.mockResolvedValue({ createdAt: new Date(Date.now() - 5 * 60_000) });
    await service.createPublic(base);
    await flush();
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
    expect(email.trySend).not.toHaveBeenCalled();

    const last = new Date('2026-12-22T12:00:00Z');
    prisma.notification.findFirst.mockResolvedValue({ createdAt: last });
    prisma.lead.count.mockResolvedValueOnce(3).mockResolvedValueOnce(4);
    // Ainda dentro da janela: a rotina espera
    await expect(service.remindPlatform(new Date(last.getTime() + 10 * 60_000))).resolves.toBe(0);
    await expect(service.remindPlatform(new Date(last.getTime() + 16 * 60_000))).resolves.toBe(3);
    expect(prisma.lead.count.mock.calls[0][0].where).toMatchObject({ status: 'NEW', createdAt: { gt: last } });
    expect(notifications.notifyUsers).toHaveBeenCalledWith(
      ['admin1', 'admin2'],
      'TEAM_BROADCAST',
      'Contatos comerciais aguardando',
      'Chegaram 3 contatos novos pelo site ou pelo painel. Há 4 contatos novos aguardando.',
      expect.objectContaining({ kind: 'LEAD' }),
      { bulk: true, skipFallback: true, essential: true },
    );
    expect(email.trySend).toHaveBeenCalledTimes(1);
  });

  it('WCAS-08: pedido de contratação do painel (PLAN_REQUEST) fica registrado com título próprio no aviso', async () => {
    await service.createPublic({
      ...base,
      parishId: PARISH_ID,
      source: 'PLAN_REQUEST',
      message: 'Comunidades: Matriz (faixa Média); ciclo mensal',
    });
    expect(prisma.lead.create.mock.calls[0][0].data).toMatchObject({ source: 'PLAN_REQUEST', status: 'NEW' });
    await flush();
    expect(notifications.notifyUsers.mock.calls[0][2]).toBe('Pedido de contratação do plano');
  });

  it('sem SUPPORT_EMAIL não manda e-mail (só in-app)', async () => {
    await service.createPublic(base);
    await flush();
    expect(notifications.notifyUsers).toHaveBeenCalled();
    expect(email.trySend).not.toHaveBeenCalled();
  });

  it('honeypot preenchido: mesma resposta, nada gravado nem avisado', async () => {
    const res = await service.createPublic({ ...base, website: 'http://spam' });
    expect(res).toEqual(PUBLIC_LEAD_OK);
    expect(prisma.lead.create).not.toHaveBeenCalled();
    await flush();
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
  });

  it('exige e-mail ou telefone e telefone com DDD', async () => {
    await expect(service.createPublic({ name: 'Ana', consent: true })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.createPublic({ name: 'Ana', phone: '9999-0000', consent: true })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(service.createPublic({ name: 'Ana', phone: '42 99999-0000', consent: true })).resolves.toEqual(PUBLIC_LEAD_OK);
  });

  it('parishId fora do formato ou inexistente é descartado (sem erro)', async () => {
    await service.createPublic({ ...base, parishId: "x' OR 1=1" });
    expect(prisma.parish.findUnique).not.toHaveBeenCalled();
    expect(prisma.lead.create.mock.calls[0][0].data.parishId).toBeNull();

    prisma.parish.findUnique.mockResolvedValue(null);
    await service.createPublic({ ...base, parishId: PARISH_ID });
    expect(prisma.lead.create.mock.calls[1][0].data.parishId).toBeNull();
  });

  it('S13: mesmo e-mail + mesma paróquia em 10 min (origem pública) é ignorado em silêncio, sem alterar nada', async () => {
    prisma.lead.findFirst.mockResolvedValue({ id: 'old' });
    const res = await service.createPublic({ ...base, phone: '42999990000', parishId: PARISH_ID });
    expect(res).toEqual(PUBLIC_LEAD_OK);
    expect(prisma.lead.create).not.toHaveBeenCalled();
    expect(prisma.lead.update).not.toHaveBeenCalled();
    const where = prisma.lead.findFirst.mock.calls[0][0].where;
    expect(where.source).toEqual({ in: ['SITE', 'DEMO_REQUEST', 'PLAN_REQUEST'] });
    expect(where.email).toBe('joao@exemplo.com');
    expect(where.phone).toBeUndefined();
    expect(where.parishId).toBe(PARISH_ID);
    expect(Date.now() - where.createdAt.gte.getTime()).toBeLessThanOrEqual(10 * 60_000 + 1000);
    await flush();
    expect(notifications.notifyUsers).not.toHaveBeenCalled();
  });

  it('S13: o e-mail de outra pessoa (lead CLAIM ou NEW existente) gera um lead NOVO, nunca sobrescreve', async () => {
    // Nenhuma repetição pública recente: o lead CLAIM nem entra na busca (source fora da lista)
    prisma.lead.findFirst.mockResolvedValue(null);
    await service.createPublic({ name: 'Atacante', email: 'padre@paroquia.org', phone: '11988887777', consent: true });
    expect(prisma.lead.update).not.toHaveBeenCalled();
    expect(prisma.lead.updateMany).toBeUndefined();
    expect(prisma.lead.create).toHaveBeenCalledTimes(1);
    expect(prisma.lead.create.mock.calls[0][0].data).toMatchObject({
      name: 'Atacante',
      email: 'padre@paroquia.org',
      source: 'SITE',
      status: 'NEW',
    });
    const where = prisma.lead.findFirst.mock.calls[0][0].where;
    expect(where.source.in).not.toContain('CLAIM');
  });

  it('S13: sem paróquia do território, a repetição compara o nome da paróquia; sem e-mail, o telefone', async () => {
    await service.createPublic({ name: 'Ana', phone: '42 99999-0000', parishName: 'São Pedro', consent: true });
    const where = prisma.lead.findFirst.mock.calls[0][0].where;
    expect(where.phone).toBe('42999990000');
    expect(where.email).toBeUndefined();
    expect(where.parishId).toBeNull();
    expect(where.parishName).toEqual({ equals: 'São Pedro', mode: 'insensitive' });
  });

  it('falha no aviso não derruba o pedido', async () => {
    notifications.notifyUsers.mockRejectedValue(new Error('push fora'));
    await expect(service.createPublic(base)).resolves.toEqual(PUBLIC_LEAD_OK);
    await flush();
  });

  it('lista com filtro, contadores por status e paróquia resolvida', async () => {
    prisma.lead.findMany.mockResolvedValue([{ id: 'l1', name: 'Ana', parishId: PARISH_ID, status: 'NEW' }]);
    prisma.lead.count.mockResolvedValue(1);
    prisma.lead.groupBy.mockResolvedValue([{ status: 'NEW', _count: { _all: 3 } }]);
    prisma.parish.findMany.mockResolvedValue([{ id: PARISH_ID, name: 'São Pedro', city: 'Imbituva', state: 'PR', managedAt: null }]);
    const res = await service.list({ status: 'NEW', search: 'ana', limit: 9999 });
    expect(prisma.lead.findMany.mock.calls[0][0].where.status).toBe('NEW');
    expect(prisma.lead.findMany.mock.calls[0][0].take).toBe(200);
    expect(res.total).toBe(1);
    expect(res.counts).toEqual({ NEW: 3, CONTACTED: 0, DEMO_SCHEDULED: 0, WON: 0, LOST: 0 });
    expect(res.items[0].parish).toEqual({ id: PARISH_ID, name: 'São Pedro', city: 'Imbituva', state: 'PR', managed: false });
    await expect(service.list({ status: 'XPTO' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('PATCH: status e notas; inexistente → 404; vazio → 400', async () => {
    prisma.lead.findUnique.mockResolvedValue({ id: 'l1' });
    await service.update('l1', { status: 'CONTACTED' as any, notes: '  ligar segunda ' });
    expect(prisma.lead.update.mock.calls[0][0].data).toEqual({ status: 'CONTACTED', notes: 'ligar segunda' });
    await service.update('l1', { notes: null });
    expect(prisma.lead.update.mock.calls[1][0].data).toEqual({ notes: null });
    await expect(service.update('l1', {})).rejects.toBeInstanceOf(BadRequestException);
    prisma.lead.findUnique.mockResolvedValue(null);
    await expect(service.update('x', { status: 'WON' as any })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('DELETE: apaga os dados pessoais (mantém origem/status/paróquia) e registra na auditoria; inexistente → 404', async () => {
    const audit = { log: jest.fn() };
    service = new LeadsService(prisma, notifications, email, { get: (k: string) => env[k] } as any, audit as any);
    prisma.lead.findUnique.mockResolvedValue({ id: 'l1', source: 'SITE', status: 'LOST' });
    await expect(service.anonymize('l1', { id: 'sys' })).resolves.toEqual({ anonymized: true });
    expect(prisma.lead.update.mock.calls[0][0].data).toEqual({
      name: LEAD_REMOVED_NAME,
      email: null,
      phone: null,
      role: null,
      message: null,
      notes: null,
    });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'ANONYMIZE', entity: 'Lead', entityId: 'l1' }));
    prisma.lead.findUnique.mockResolvedValue(null);
    await expect(service.anonymize('x', { id: 'sys' })).rejects.toBeInstanceOf(NotFoundException);
  });
});
