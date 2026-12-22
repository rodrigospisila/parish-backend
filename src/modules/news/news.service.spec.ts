import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { NewsService } from './news.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Onda 2: PATCH e DELETE /news/:id não tinham escopo — COMMUNITY_COORDINATOR+
 * de qualquer paróquia editava, movia (communityId) ou apagava o aviso de
 * outra. Agora: canManageCommunity na comunidade atual E no destino.
 */
describe('NewsService — escopo de edição e exclusão', () => {
  let service: NewsService;
  let prisma: any;
  let hierarchy: { canManageCommunity: jest.Mock; isCommunityInScope: jest.Mock };

  const coordinator = { id: 'u-coord', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' } as any;
  const priest = { id: 'u-padre', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;

  beforeEach(async () => {
    prisma = {
      news: {
        findUnique: jest.fn().mockResolvedValue({ id: 'n1', communityId: 'c1', community: { id: 'c1', name: 'Matriz' } }),
        update: jest.fn().mockResolvedValue({ id: 'n1' }),
        delete: jest.fn().mockResolvedValue({ id: 'n1' }),
      },
      community: { findUnique: jest.fn().mockResolvedValue({ id: 'c2' }) },
    };
    hierarchy = {
      canManageCommunity: jest.fn().mockResolvedValue(true),
      isCommunityInScope: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NewsService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: NotificationsService, useValue: { notifyUsers: jest.fn() } },
      ],
    }).compile();
    service = module.get(NewsService);
  });

  it('coordenador de outra paróquia NÃO edita o aviso → 403', async () => {
    hierarchy.canManageCommunity.mockResolvedValue(false);

    await expect(service.update('n1', { title: 'Hackeado' }, coordinator)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(hierarchy.canManageCommunity).toHaveBeenCalledWith('u-coord', 'c1');
    expect(prisma.news.update).not.toHaveBeenCalled();
  });

  it('NÃO move o aviso para comunidade fora do escopo → 403', async () => {
    hierarchy.canManageCommunity.mockImplementation(async (_userId: string, communityId: string) => communityId === 'c1');

    await expect(service.update('n1', { communityId: 'c-imbituva' }, coordinator)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(hierarchy.canManageCommunity).toHaveBeenCalledWith('u-coord', 'c-imbituva');
    expect(prisma.news.update).not.toHaveBeenCalled();
  });

  it('destino inexistente → 404', async () => {
    prisma.community.findUnique.mockResolvedValue(null);

    await expect(service.update('n1', { communityId: 'c-x' }, priest)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.news.update).not.toHaveBeenCalled();
  });

  it('sem usuário: negado', async () => {
    await expect(service.update('n1', { title: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.remove('n1')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('coordenação da comunidade edita o próprio aviso', async () => {
    await service.update('n1', { title: 'Novo título' }, coordinator);

    expect(prisma.news.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'n1' }, data: { title: 'Novo título' } }),
    );
  });

  it('pároco move o aviso entre comunidades da sua paróquia', async () => {
    await service.update('n1', { communityId: 'c2' }, priest);

    expect(hierarchy.canManageCommunity).toHaveBeenCalledWith('u-padre', 'c1');
    expect(hierarchy.canManageCommunity).toHaveBeenCalledWith('u-padre', 'c2');
    expect(prisma.news.update).toHaveBeenCalled();
  });

  it('admin de outra paróquia NÃO apaga o aviso → 403', async () => {
    hierarchy.canManageCommunity.mockResolvedValue(false);

    await expect(service.remove('n1', priest)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.news.delete).not.toHaveBeenCalled();
  });

  it('pároco apaga aviso da sua paróquia', async () => {
    await service.remove('n1', priest);

    expect(prisma.news.delete).toHaveBeenCalledWith({ where: { id: 'n1' } });
  });

  it('GET /news/:id não serializa a comunidade inteira', async () => {
    await service.findOne('n1');

    expect(prisma.news.findUnique.mock.calls[0][0].include.community).toEqual({
      select: { id: true, name: true },
    });
  });
});

/**
 * Lançamento: avisos são recurso pago. As leituras são públicas (sem login o
 * guard não age), então o NewsService corta por comunidade no modo `on`.
 */
describe('NewsService — plano nas leituras públicas', () => {
  function build(mode: 'on' | 'log' | 'off', paid: string[]) {
    const prisma: any = {
      news: {
        findMany: jest.fn(async (args: any) =>
          args.distinct ? [{ communityId: 'c-paga' }, { communityId: 'c-gratis' }] : [{ id: 'n1' }],
        ),
        findUnique: jest.fn().mockResolvedValue({ id: 'n1', communityId: 'c-gratis' }),
        delete: jest.fn().mockResolvedValue({ id: 'n1' }),
      },
    };
    const planAccess: any = {
      enforcement: () => mode,
      restrictToPaid: jest.fn(async () => new Set(paid)),
      communityHasAccess: jest.fn(async (id: string) => paid.includes(id)),
    };
    const hierarchy: any = { canManageCommunity: jest.fn().mockResolvedValue(true) };
    const service = new NewsService(prisma, hierarchy, { notifyUsers: jest.fn() } as any, planAccess);
    return { service, prisma, planAccess };
  }

  const listCall = (prisma: any) => prisma.news.findMany.mock.calls.find(([args]: any[]) => !args.distinct)?.[0];

  it.each(['findAll', 'findRecent', 'findUrgent'] as const)('on: %s só traz comunidades com acesso', async (method) => {
    const { service, prisma } = build('on', ['c-paga']);
    await service[method]('c-paga');
    expect(listCall(prisma).where.AND).toContainEqual({ communityId: { in: ['c-paga'] } });
  });

  it.each(['findAll', 'findRecent', 'findUrgent'] as const)('%s sem comunidade → 400 (não lista o país)', async (method) => {
    const { service, prisma } = build('off', []);
    await expect(service[method]()).rejects.toBeInstanceOf(BadRequestException);
    await expect(service[method]('  ')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.news.findMany).not.toHaveBeenCalled();
  });

  it('listas com teto: findAll/findUrgent até 100; recent padrão 10, máximo 50, inválido no padrão', async () => {
    const { service, prisma } = build('off', []);
    await service.findAll('c1');
    await service.findUrgent('c1');
    await service.findRecent('c1');
    await service.findRecent('c1', 1_000_000);
    await service.findRecent('c1', Number.NaN);
    const takes = prisma.news.findMany.mock.calls.map(([args]: any[]) => args.take);
    expect(takes).toEqual([100, 100, 10, 50, 10]);
  });

  it('comunicado novo avisa a comunidade como difusão (bulk: sem SMS pago)', async () => {
    const notifyUsers = jest.fn().mockResolvedValue(undefined);
    const prisma: any = {
      community: { findUnique: jest.fn().mockResolvedValue({ id: 'c1' }) },
      news: { create: jest.fn().mockResolvedValue({ id: 'n1', title: 'Festa', communityId: 'c1', isUrgent: false }) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1' }]) },
    };
    const hierarchy: any = { isCommunityInScope: jest.fn().mockResolvedValue(true) };
    const service = new NewsService(prisma, hierarchy, { notifyUsers } as any);
    await service.create({ communityId: 'c1', title: 'Festa', content: 'x' } as any, { id: 'u', role: UserRole.PARISH_ADMIN } as any);
    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyUsers).toHaveBeenCalledWith(['u1'], expect.anything(), 'Novo comunicado', 'Festa', { newsId: 'n1' }, { bulk: true });
  });

  it('on: nenhuma comunidade com acesso → lista vazia, sem consultar os avisos', async () => {
    const { service, prisma } = build('on', []);
    await expect(service.findAll('c-gratis')).resolves.toEqual([]);
    expect(listCall(prisma)).toBeUndefined();
  });

  it('on: GET /news/:id de comunidade sem acesso → 404', async () => {
    const { service } = build('on', ['c-paga']);
    await expect(service.findOne('n1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('on: GET /news/:id de comunidade com acesso responde', async () => {
    const { service } = build('on', ['c-gratis']);
    await expect(service.findOne('n1')).resolves.toMatchObject({ id: 'n1' });
  });

  it('on: apagar aviso não passa pelo corte da leitura pública (o guard da rota decide)', async () => {
    const { service, prisma } = build('on', []);
    await service.remove('n1', { id: 'u', role: UserRole.PARISH_ADMIN } as any);
    expect(prisma.news.delete).toHaveBeenCalled();
  });

  it.each(['log', 'off'] as const)('%s: nada muda', async (mode) => {
    const { service, prisma, planAccess } = build(mode, []);
    await expect(service.findAll('c1')).resolves.toEqual([{ id: 'n1' }]);
    await expect(service.findOne('n1')).resolves.toMatchObject({ id: 'n1' });
    expect(prisma.news.findMany).toHaveBeenCalledTimes(1);
    expect(planAccess.restrictToPaid).not.toHaveBeenCalled();
    expect(planAccess.communityHasAccess).not.toHaveBeenCalled();
  });
});
