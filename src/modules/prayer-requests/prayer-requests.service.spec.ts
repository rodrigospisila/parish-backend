import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole, PrayerRequestStatus } from '@prisma/client';
import { PrayerRequestsService } from './prayer-requests.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('PrayerRequestsService (blindagem - Fase 0)', () => {
  let service: PrayerRequestsService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock; canManageMember: jest.Mock; getCommunityScopeIds: jest.Mock };
  let audit: { log: jest.Mock };
  let notifications: { notifyUsers: jest.Mock };

  // Comunidades: c1 e c2 são da paróquia p1 (diocese PG); cX é de outra paróquia
  const faithful = { id: 'u-fiel', role: UserRole.FAITHFUL, communityId: 'c1', member: { id: 'm-fiel' } } as any;
  const coordC1 = { id: 'u-coord', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1', member: { id: 'm-coord' } } as any;
  const parishAdmin = { id: 'u-par', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;

  const row = (over: Partial<any> = {}) => ({
    id: 'pr-1',
    title: 'Saúde da mãe',
    description: 'Íntimo',
    category: 'HEALTH',
    isAnonymous: false,
    status: PrayerRequestStatus.APPROVED,
    prayerCount: 0,
    communityId: 'c1',
    memberId: 'm-autor',
    createdAt: new Date(),
    updatedAt: new Date(),
    community: { id: 'c1', name: 'Matriz' },
    member: { id: 'm-autor', fullName: 'Maria da Silva', email: 'maria@x.com' },
    ...over,
  });

  beforeEach(async () => {
    prisma = {
      prayerRequest: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(async ({ where }: any) => ({ id: where.id, communityId: 'c1' })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        delete: jest.fn(async ({ where }: any) => ({ id: where.id })),
        count: jest.fn().mockResolvedValue(0),
        aggregate: jest.fn().mockResolvedValue({ _sum: { prayerCount: 0 } }),
      },
      community: {
        findUnique: jest.fn(),
        findMany: jest.fn(async ({ where }: any) =>
          where.parishId === 'p1' ? [{ id: 'c1' }, { id: 'c2' }] : [],
        ),
      },
      member: { findUnique: jest.fn(), findFirst: jest.fn() },
      memberCommunity: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u-coord' }]) },
      prayerRequestReport: { upsert: jest.fn().mockResolvedValue({}) },
      prayerRequestPrayer: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      prayerRequestAuthorBlock: {
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
    };
    hierarchy = {
      isCommunityInScope: jest.fn(),
      canManageMember: jest.fn().mockResolvedValue(true),
      getCommunityScopeIds: jest.fn(async (u: any) => (u?.communityId ? [u.communityId] : [])),
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    notifications = { notifyUsers: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PrayerRequestsService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: audit },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();

    service = module.get<PrayerRequestsService>(PrayerRequestsService);
  });

  describe('anonimato (item 0.3)', () => {
    it('findApproved NUNCA expõe o autor de pedido anônimo', async () => {
      prisma.prayerRequest.findMany.mockResolvedValue([
        { id: 'pr-1', isAnonymous: true, member: { fullName: 'Maria da Silva' } },
        { id: 'pr-2', isAnonymous: false, member: { fullName: 'José' } },
      ]);

      const result = await service.findApproved(faithful);

      expect(result[0].member).toBeNull();
      expect(result[1].member).toEqual({ fullName: 'José' });
    });

    it('mural: chave opaca do autor só em pedido NÃO anônimo, sem memberId', async () => {
      prisma.prayerRequest.findMany.mockResolvedValue([
        { id: 'pr-1', isAnonymous: true, member: { id: 'm-maria', fullName: 'Maria da Silva' } },
        { id: 'pr-2', isAnonymous: false, member: { id: 'm-jose', fullName: 'José' } },
        { id: 'pr-3', isAnonymous: false, member: { id: 'm-jose', fullName: 'José' } },
      ]);

      const result: any[] = await service.findApproved(faithful);

      expect(result[0].authorKey).toBeNull();
      expect(result[1].authorKey).toEqual(expect.any(String));
      expect(result[1].authorKey).toBe(result[2].authorKey);
      expect(JSON.stringify(result)).not.toContain('m-jose');
      expect(JSON.stringify(result)).not.toContain('m-maria');
    });

    it('findOne mascara o autor de pedido anônimo para fiel da comunidade', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ isAnonymous: true }));

      const result: any = await service.findOne('pr-1', faithful);

      expect(result.member).toBeNull();
      expect(result.memberId).toBeNull();
    });

    it('findOne preserva o autor para o moderador da comunidade', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ isAnonymous: true, status: PrayerRequestStatus.PENDING }));

      const result: any = await service.findOne('pr-1', coordC1);

      expect(result.member).toEqual(expect.objectContaining({ id: 'm-autor', fullName: 'Maria da Silva' }));
    });
  });

  describe('escopo na leitura (C9)', () => {
    it('fiel NÃO lê pedido PENDENTE de outra pessoa (nem na própria comunidade)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      await expect(service.findOne('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('fiel NÃO lê pedido aprovado de comunidade fora do seu mural', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX', community: { id: 'cX', name: 'X' } }));
      await expect(service.findOne('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('fiel lê pedido aprovado da própria comunidade — autor só pelo nome (sem id, e-mail ou cadastro)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      const result: any = await service.findOne('pr-1', faithful);
      expect(result.member).toEqual({ fullName: 'Maria da Silva' });
      expect(result.memberId).toBeNull();
      expect(JSON.stringify(result)).not.toContain('maria@x.com');
    });

    it('fiel lê o PRÓPRIO pedido pendente', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(
        row({ status: PrayerRequestStatus.PENDING, memberId: 'm-fiel', member: { id: 'm-fiel', fullName: 'Eu', email: 'eu@x' } }),
      );
      const result: any = await service.findOne('pr-1', faithful);
      expect(result.isOwn).toBe(true);
      expect(result.member).toEqual({ fullName: 'Eu' });
    });

    it('fiel lê aprovado de comunidade secundária (vínculo de membro ativo)', async () => {
      prisma.memberCommunity.findMany.mockResolvedValue([{ communityId: 'c2' }]);
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'c2', community: { id: 'c2', name: 'Capela' } }));
      await expect(service.findOne('pr-1', faithful)).resolves.toBeTruthy();
    });

    it('coordenador de outra comunidade NÃO vê pendente alheio', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(
        row({ status: PrayerRequestStatus.PENDING, communityId: 'cX', community: { id: 'cX', name: 'X' } }),
      );
      await expect(service.findOne('pr-1', coordC1)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('findApproved sem comunidade recorta pelo mural do usuário; comunidade alheia → 403', async () => {
      await service.findApproved(faithful);
      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where).toEqual(
        expect.objectContaining({ status: PrayerRequestStatus.APPROVED, communityId: { in: ['c1'] } }),
      );
      await expect(service.findApproved(faithful, 'cX')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('findAll (moderação) do coordenador recorta pela comunidade dele; comunidade alheia → 403', async () => {
      await service.findAll(coordC1);
      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where).toEqual({ communityId: { in: ['c1'] } });
      await expect(service.findAll(coordC1, 'cX')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('findAll do PARISH_ADMIN recorta pelas comunidades da paróquia', async () => {
      await service.findAll(parishAdmin);
      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where).toEqual({ communityId: { in: ['c1', 'c2'] } });
    });

    it('findAll/findPending sem usuário ou com papel de fiel não listam nada (negar por padrão)', async () => {
      await service.findAll(undefined as any);
      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where).toEqual({ communityId: { in: [] } });
      await service.findPending(undefined, faithful);
      expect(prisma.prayerRequest.findMany.mock.calls[1][0].where).toEqual(
        expect.objectContaining({ communityId: { in: [] } }),
      );
    });

    it('getStats fica no escopo de moderação', async () => {
      await service.getStats(coordC1);
      expect(prisma.prayerRequest.count.mock.calls[0][0].where).toEqual({ communityId: { in: ['c1'] } });
      await expect(service.getStats(coordC1, 'cX')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('mural em páginas (ADIZ-04)', () => {
    it('padrão: 50 itens dos últimos 60 dias', async () => {
      await service.findApproved(faithful);
      const query = prisma.prayerRequest.findMany.mock.calls[0][0];
      expect(query.take).toBe(50);
      const days = (Date.now() - query.where.createdAt.gte.getTime()) / 86_400_000;
      expect(Math.round(days)).toBe(60);
      expect(query.where.createdAt.lt).toBeUndefined();
    });

    it('limit/before/days: limite máximo 100 e cursor pelo createdAt', async () => {
      await service.findApproved(faithful, undefined, undefined, {
        limit: '500',
        before: '2026-12-01T10:00:00.000Z',
        days: '365',
      });
      const query = prisma.prayerRequest.findMany.mock.calls[0][0];
      expect(query.take).toBe(100);
      expect(query.where.createdAt.lt).toEqual(new Date('2026-12-01T10:00:00.000Z'));
    });

    it('valores inválidos → 400', async () => {
      await expect(service.findApproved(faithful, undefined, undefined, { limit: 'abc' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.findApproved(faithful, undefined, undefined, { before: 'ontem' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  describe('denúncia (diretriz 1.2)', () => {
    it('quem vê o pedido denuncia: sai do mural (CAS em APROVADO), audita e avisa a moderação', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      prisma.community.findUnique.mockResolvedValue({ name: 'Matriz', parishId: 'p1', parish: { dioceseId: 'd1' } });

      await expect(service.report('pr-1', faithful, ' ofensivo ')).resolves.toEqual({ id: 'pr-1', reported: true });

      expect(prisma.prayerRequest.updateMany).toHaveBeenCalledWith({
        where: { id: 'pr-1', status: PrayerRequestStatus.APPROVED },
        data: { status: PrayerRequestStatus.PENDING },
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'pr-1', metadata: expect.objectContaining({ reported: true, reason: 'ofensivo' }) }),
      );
      const userWhere = prisma.user.findMany.mock.calls[0][0].where;
      expect(userWhere.id).toEqual({ not: 'u-fiel' });
      expect(userWhere.OR).toEqual(
        expect.arrayContaining([
          { role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' },
          { role: UserRole.PARISH_ADMIN, parishId: 'p1' },
        ]),
      );
      const [targets, type, , body, data] = notifications.notifyUsers.mock.calls[0];
      expect(targets).toEqual(['u-coord']);
      expect(type).toBe('PRAYER_REQUEST');
      // Sem o texto do pedido nem o autor no aviso
      expect(body).not.toContain('Saúde da mãe');
      expect(body).not.toContain('Maria');
      expect(data).toEqual(expect.objectContaining({ kind: 'prayer-request-reported', prayerRequestId: 'pr-1' }));
    });

    it('segunda denúncia (já saiu do mural): só audita, sem novo aviso', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      prisma.prayerRequest.updateMany.mockResolvedValue({ count: 0 });

      await service.report('pr-1', faithful);

      expect(audit.log).toHaveBeenCalled();
      expect(notifications.notifyUsers).not.toHaveBeenCalled();
    });

    it('pedido fora do mural do usuário → 404, nada muda', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX' }));

      await expect(service.report('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.prayerRequest.updateMany).not.toHaveBeenCalled();
      expect(prisma.prayerRequestReport.upsert).not.toHaveBeenCalled();
    });

    it('registra uma denúncia por pessoa e pedido, com o motivo', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      prisma.community.findUnique.mockResolvedValue({ name: 'Matriz', parishId: 'p1', parish: { dioceseId: 'd1' } });

      await service.report('pr-1', faithful, ' ofensivo ');

      expect(prisma.prayerRequestReport.upsert).toHaveBeenCalledWith({
        where: { prayerRequestId_reporterUserId: { prayerRequestId: 'pr-1', reporterUserId: 'u-fiel' } },
        create: { prayerRequestId: 'pr-1', reporterUserId: 'u-fiel', reason: 'ofensivo' },
        update: { reason: 'ofensivo' },
      });
    });
  });

  describe('não ver mais pedidos desta pessoa (BESC-04)', () => {
    it('bloqueia no servidor o autor de pedido com nome, sem devolver o id dele', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ isAnonymous: false }));

      const result = await service.blockAuthor('pr-1', faithful);

      expect(result).toEqual({ id: 'pr-1', blocked: true });
      expect(JSON.stringify(result)).not.toContain('m-autor');
      expect(prisma.prayerRequestAuthorBlock.upsert).toHaveBeenCalledWith({
        where: { userId_blockedMemberId: { userId: 'u-fiel', blockedMemberId: 'm-autor' } },
        create: { userId: 'u-fiel', blockedMemberId: 'm-autor' },
        update: {},
      });
    });

    it('pedido anônimo → 400, nada gravado (o efeito no mural revelaria o autor)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ isAnonymous: true }));

      await expect(service.blockAuthor('pr-1', faithful)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.prayerRequestAuthorBlock.upsert).not.toHaveBeenCalled();
    });

    it('pedido fora do mural → 404; o próprio pedido → 400', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX' }));
      await expect(service.blockAuthor('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);

      prisma.prayerRequest.findUnique.mockResolvedValue(row({ memberId: 'm-fiel' }));
      await expect(service.blockAuthor('pr-1', faithful)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.prayerRequestAuthorBlock.upsert).not.toHaveBeenCalled();
    });

    it('o mural tira só os pedidos com nome dos autores bloqueados (sem autor e anônimos continuam)', async () => {
      prisma.prayerRequestAuthorBlock.findMany.mockResolvedValue([{ blockedMemberId: 'm-autor' }]);

      await service.findApproved(faithful);

      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where.OR).toEqual([
        { memberId: null },
        { isAnonymous: true },
        { memberId: { notIn: ['m-autor'] } },
      ]);
    });

    it('desfazer apaga só os bloqueios do próprio usuário', async () => {
      prisma.prayerRequestAuthorBlock.deleteMany.mockResolvedValue({ count: 2 });
      await expect(service.clearAuthorBlocks(faithful)).resolves.toEqual({ removed: 2 });
      expect(prisma.prayerRequestAuthorBlock.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u-fiel' } });
    });
  });

  describe('meus pedidos e retirada pelo autor (ADIZ-03)', () => {
    it('lista os pedidos do próprio membro em qualquer situação, autor só pelo nome', async () => {
      prisma.prayerRequest.findMany.mockResolvedValue([
        row({ status: PrayerRequestStatus.PENDING, memberId: 'm-fiel', member: { fullName: 'Eu' } }),
      ]);

      const result: any[] = await service.findMine(faithful);

      expect(prisma.prayerRequest.findMany.mock.calls[0][0].where).toEqual({ memberId: 'm-fiel' });
      expect(result[0]).toEqual(expect.objectContaining({ isOwn: true, status: PrayerRequestStatus.PENDING, memberId: null }));
    });

    it('o autor retira o próprio pedido (apaga e audita)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ memberId: 'm-fiel' }));

      await expect(service.withdraw('pr-1', faithful)).resolves.toEqual({ id: 'pr-1', removed: true });

      expect(prisma.prayerRequest.delete).toHaveBeenCalledWith({ where: { id: 'pr-1' } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', metadata: { byAuthor: true } }));
    });

    it('pedido de outra pessoa → 404, nada apagado', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());

      await expect(service.withdraw('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.prayerRequest.delete).not.toHaveBeenCalled();
    });
  });

  describe('escopo na escrita (C9)', () => {
    it('PARISH_ADMIN NÃO apaga pedido de outra paróquia', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX' }));
      await expect(service.remove('pr-1', parishAdmin)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.prayerRequest.delete).not.toHaveBeenCalled();
    });

    it('coordenador NÃO edita pedido de outra comunidade', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX' }));
      await expect(service.update('pr-1', { title: 'x' } as any, coordC1)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.prayerRequest.update).not.toHaveBeenCalled();
    });

    it('coordenador NÃO move pedido para comunidade fora do seu escopo', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      await expect(service.update('pr-1', { communityId: 'cX' } as any, coordC1)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('moderar sem usuário → 403 (antes passava direto)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      await expect(service.approve('pr-1', undefined as any)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('PARISH_ADMIN apaga pedido da própria paróquia (caminho legítimo) e audita', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'c2' }));
      await service.remove('pr-1', parishAdmin);
      expect(prisma.prayerRequest.delete).toHaveBeenCalled();
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', entity: 'PrayerRequest' }));
    });

    it('coordenador edita o conteúdo do pedido da própria comunidade (autor nunca é trocado)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      await service.update('pr-1', { title: 'Novo', memberId: 'm-outro' } as any, coordC1);
      expect(prisma.prayerRequest.update.mock.calls[0][0].data).toEqual({ title: 'Novo' });
    });

    it('coordenador aprova pedido da própria comunidade', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      await service.approve('pr-1', coordC1);
      expect(prisma.prayerRequest.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: PrayerRequestStatus.APPROVED } }),
      );
    });

    it('BESC-10: aprovar avisa o autor (sem avisar quem moderou o próprio pedido)', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      prisma.member.findUnique.mockResolvedValue({ userId: 'u-autor' });
      await service.approve('pr-1', coordC1);
      expect(notifications.notifyUsers).toHaveBeenCalledWith(
        ['u-autor'],
        'PRAYER_REQUEST',
        'Pedido de oração aprovado',
        expect.stringContaining('Saúde da mãe'),
        expect.objectContaining({ kind: 'prayer-request-approved', prayerRequestId: 'pr-1' }),
      );

      notifications.notifyUsers.mockClear();
      prisma.member.findUnique.mockResolvedValue({ userId: 'u-coord' });
      await service.approve('pr-1', coordC1);
      expect(notifications.notifyUsers).not.toHaveBeenCalled();
    });

    it('BESC-10: rejeitar com motivo audita o motivo e avisa o autor', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ status: PrayerRequestStatus.PENDING }));
      prisma.member.findUnique.mockResolvedValue({ userId: 'u-autor' });
      await service.reject('pr-1', coordC1, '  Texto com dados de terceiros  ');
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ entityId: 'pr-1', metadata: { rejected: true, reason: 'Texto com dados de terceiros' } }),
      );
      expect(notifications.notifyUsers).toHaveBeenCalledWith(
        ['u-autor'],
        'PRAYER_REQUEST',
        'Pedido de oração não publicado',
        expect.stringContaining('Motivo: Texto com dados de terceiros'),
        expect.objectContaining({ kind: 'prayer-request-rejected' }),
      );
    });

    it('"Rezei" só em pedido do mural do usuário', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row({ communityId: 'cX' }));
      await expect(service.incrementPrayerCount('pr-1', faithful)).rejects.toBeInstanceOf(NotFoundException);
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      await service.incrementPrayerCount('pr-1', faithful);
      expect(prisma.prayerRequest.update).toHaveBeenCalled();
    });

    it('"Rezei" conta uma vez por pessoa, por pedido, por dia de Brasília', async () => {
      prisma.prayerRequest.findUnique.mockResolvedValue(row());
      prisma.prayerRequest.findUniqueOrThrow = jest.fn().mockResolvedValue({ id: 'pr-1', prayerCount: 5 });
      prisma.prayerRequest.update.mockResolvedValue({ id: 'pr-1', prayerCount: 5 });

      await expect(service.incrementPrayerCount('pr-1', faithful)).resolves.toEqual({ id: 'pr-1', prayerCount: 5 });
      const [arg] = prisma.prayerRequestPrayer.createMany.mock.calls[0];
      expect(arg).toEqual({
        data: [{ prayerRequestId: 'pr-1', userId: 'u-fiel', day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }],
        skipDuplicates: true,
      });
      expect(prisma.prayerRequest.update).toHaveBeenCalledWith({
        where: { id: 'pr-1' },
        data: { prayerCount: { increment: 1 } },
        select: { id: true, prayerCount: true },
      });

      // Segundo toque no mesmo dia: devolve o contador sem somar
      prisma.prayerRequest.update.mockClear();
      prisma.prayerRequestPrayer.createMany.mockResolvedValue({ count: 0 });
      await expect(service.incrementPrayerCount('pr-1', faithful)).resolves.toEqual({ id: 'pr-1', prayerCount: 5 });
      expect(prisma.prayerRequest.update).not.toHaveBeenCalled();
      expect(prisma.prayerRequest.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'pr-1' },
        select: { id: true, prayerCount: true },
      });
    });
  });

  describe('escopo na criação (item 0.1)', () => {
    it('nega criar pedido para comunidade fora do escopo do solicitante', async () => {
      prisma.community.findUnique.mockResolvedValue({ id: 'community-b' });
      hierarchy.isCommunityInScope.mockResolvedValue(false);

      const user = { id: 'u1', role: UserRole.FAITHFUL, communityId: 'community-a' } as any;

      await expect(
        service.create(
          { communityId: 'community-b', title: 't', description: 'd', category: 'HEALTH' } as any,
          user,
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.prayerRequest.create).not.toHaveBeenCalled();
    });

    it('sem usuário não cria (negar por padrão)', async () => {
      await expect(
        service.create({ communityId: 'c1', title: 't', description: 'd', category: 'HEALTH' } as any, undefined as any),
      ).rejects.toThrow(ForbiddenException);
    });

    it('coordenação não cadastra pedido em nome de membro fora do seu escopo', async () => {
      prisma.community.findUnique.mockResolvedValue({ id: 'c1' });
      hierarchy.isCommunityInScope.mockResolvedValue(true);
      prisma.member.findUnique.mockResolvedValue({ id: 'm-longe' });
      hierarchy.canManageMember.mockResolvedValue(false);
      await expect(
        service.create(
          { communityId: 'c1', title: 't', description: 'd', category: 'HEALTH', memberId: 'm-longe' } as any,
          coordC1,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('permite criar na própria comunidade, com status PENDING e auditoria', async () => {
      prisma.community.findUnique.mockResolvedValue({ id: 'community-a' });
      hierarchy.isCommunityInScope.mockResolvedValue(true);
      prisma.member.findFirst.mockResolvedValue({ id: 'member-own' });
      prisma.prayerRequest.create.mockResolvedValue({
        id: 'pr-1',
        isAnonymous: false,
        category: 'HEALTH',
      });

      const user = { id: 'u1', role: UserRole.FAITHFUL, communityId: 'community-a' } as any;
      await service.create(
        // memberId alheio no corpo é ignorado para fiel: autor é o próprio membro
        { communityId: 'community-a', title: 't', description: 'd', category: 'HEALTH', memberId: 'member-other' } as any,
        user,
      );

      const createCall = prisma.prayerRequest.create.mock.calls[0][0];
      expect(createCall.data.status).toBe(PrayerRequestStatus.PENDING);
      expect(createCall.data.memberId).toBe('member-own');
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'CREATE', entity: 'PrayerRequest' }),
      );
    });

    it('BESC-10: pedido novo avisa a moderação só quando a fila estava vazia', async () => {
      prisma.community.findUnique.mockResolvedValue({ id: 'c1', name: 'Matriz', parishId: 'p1', parish: { dioceseId: 'd1' } });
      hierarchy.isCommunityInScope.mockResolvedValue(true);
      prisma.prayerRequest.create.mockResolvedValue({ id: 'pr-novo', isAnonymous: false, category: 'HEALTH' });
      const dto = { communityId: 'c1', title: 't', description: 'd', category: 'HEALTH' } as any;

      await service.create(dto, faithful);
      expect(prisma.user.findMany.mock.calls[0][0].where.id).toEqual({ not: 'u-fiel' });
      expect(notifications.notifyUsers).toHaveBeenCalledWith(
        ['u-coord'],
        'PRAYER_REQUEST',
        'Pedido de oração para aprovar',
        expect.stringContaining('da Matriz'),
        expect.objectContaining({ kind: 'prayer-request-pending', prayerRequestId: 'pr-novo' }),
        { bulk: true },
      );

      notifications.notifyUsers.mockClear();
      prisma.prayerRequest.count.mockResolvedValue(3);
      await service.create(dto, faithful);
      expect(notifications.notifyUsers).not.toHaveBeenCalled();
    });
  });
});
