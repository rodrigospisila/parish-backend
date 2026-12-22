import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { ClergyMessageAudience, ClergyTitle, UserRole } from '@prisma/client';
import { ClergyMessagesService, clergyMessageLabel } from './clergy-messages.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('ClergyMessagesService (Palavra do Pastor)', () => {
  let service: ClergyMessagesService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock };
  let notifications: { notifyUsers: jest.Mock };

  const bishop = { id: 'u-bispo', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any;
  const priest = { id: 'u-padre', role: UserRole.PARISH_ADMIN, parishId: 'p1', dioceseId: 'd1' } as any;
  const faithful = { id: 'u-fiel', role: UserRole.FAITHFUL, communityId: 'c1' } as any;

  beforeEach(async () => {
    prisma = {
      clergyMessage: {
        create: jest.fn().mockResolvedValue({ id: 'msg1' }),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      parish: { findUnique: jest.fn() },
      community: { findMany: jest.fn().mockResolvedValue([]) },
      communityPastoral: { findFirst: jest.fn() },
      member: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
      memberCommunity: { findMany: jest.fn().mockResolvedValue([]) },
      pastoralMember: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue({ clergyTitle: null }) },
      auditLog: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockResolvedValue({ id: 'audit-1' }),
        update: jest.fn().mockResolvedValue({}),
      },
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    hierarchy = { isCommunityInScope: jest.fn().mockResolvedValue(true) };
    notifications = { notifyUsers: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ClergyMessagesService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();
    service = module.get<ClergyMessagesService>(ClergyMessagesService);
  });

  it('rótulo dinâmico por cargo eclesiástico', () => {
    expect(clergyMessageLabel(ClergyTitle.BISHOP)).toBe('Palavra do Bispo');
    expect(clergyMessageLabel(ClergyTitle.PRIEST)).toBe('Palavra do Pároco');
    expect(clergyMessageLabel(ClergyTitle.DEACON)).toBe('Palavra do Diácono');
    expect(clergyMessageLabel(null)).toBe('Palavra Pastoral');
  });

  it('denormaliza o cargo do remetente e devolve o rótulo', async () => {
    prisma.user.findUnique.mockResolvedValue({ clergyTitle: ClergyTitle.BISHOP });
    prisma.clergyMessage.create.mockResolvedValue({ id: 'm1', senderClergyTitle: ClergyTitle.BISHOP });

    const res: any = await service.create(
      { title: 'Carta', body: 'x', audience: ClergyMessageAudience.DIOCESE, dioceseId: 'd1' },
      bishop,
    );
    expect(prisma.clergyMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ senderClergyTitle: ClergyTitle.BISHOP }) }),
    );
    expect(res.senderLabel).toBe('Palavra do Bispo');
  });

  it('FAITHFUL não publica mensagens', async () => {
    await expect(
      service.create({ title: 'Oi', body: 'x', audience: ClergyMessageAudience.COMMUNITY, communityId: 'c1' }, faithful),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('exige texto e/ou vídeo', async () => {
    await expect(
      service.create({ title: 'Sem conteúdo', audience: ClergyMessageAudience.PARISH, parishId: 'p1' }, priest),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('pároco não fala à diocese inteira', async () => {
    await expect(
      service.create(
        { title: 'Aviso', body: 'x', audience: ClergyMessageAudience.DIOCESE, dioceseId: 'd1' },
        priest,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('bispo publica para a própria diocese', async () => {
    await expect(
      service.create(
        { title: 'Carta pastoral', body: 'x', audience: ClergyMessageAudience.DIOCESE, dioceseId: 'd1' },
        bishop,
      ),
    ).resolves.toBeDefined();
    expect(prisma.clergyMessage.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ dioceseId: 'd1', audience: 'DIOCESE' }) }),
    );
  });

  it('pastoral fora do escopo é bloqueada', async () => {
    prisma.communityPastoral.findFirst.mockResolvedValue({ id: 'cp1', communityId: 'c-fora' });
    hierarchy.isCommunityInScope.mockResolvedValue(false);
    await expect(
      service.create(
        { title: 'Aviso', body: 'x', audience: ClergyMessageAudience.PASTORAL, communityPastoralId: 'cp1' },
        priest,
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('mensagem à pastoral dispara push aos membros dela', async () => {
    prisma.communityPastoral.findFirst.mockResolvedValue({ id: 'cp1', communityId: 'c1' });
    prisma.pastoralMember.findMany.mockResolvedValue([
      { member: { userId: 'u-m1' } },
      { member: { userId: 'u-m2' } },
      { member: { userId: null } },
    ]);

    await service.create(
      { title: 'Reunião', body: 'x', audience: ClergyMessageAudience.PASTORAL, communityPastoralId: 'cp1' },
      priest,
    );
    // notifyTargets roda em fire-and-forget; aguarda o microtask
    await new Promise((resolve) => setImmediate(resolve));

    expect(notifications.notifyUsers).toHaveBeenCalledWith(
      ['u-m1', 'u-m2'],
      'CLERGY_MESSAGE',
      expect.any(String),
      'Reunião',
      expect.objectContaining({ clergyMessageId: 'msg1' }),
      { bulk: true },
    );
  });

  it('BESC-08: aviso à pastoral entra no teto diário de avisos (trilha reservada antes do envio)', async () => {
    prisma.communityPastoral.findFirst.mockResolvedValue({ id: 'cp1', communityId: 'c1' });
    prisma.auditLog.count.mockResolvedValueOnce(5).mockResolvedValueOnce(0);

    await expect(
      service.create(
        { title: 'Reunião', body: 'x', audience: ClergyMessageAudience.PASTORAL, communityPastoralId: 'cp1' },
        priest,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.clergyMessage.create).not.toHaveBeenCalled();
  });

  it('BESC-12: link de vídeo só https', async () => {
    await expect(
      service.create(
        { title: 'Vídeo', videoUrl: 'javascript:alert(1)', audience: ClergyMessageAudience.PARISH, parishId: 'p1' },
        priest,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.clergyMessage.create).not.toHaveBeenCalled();
  });

  it('feed alcança comunidade/paróquia/diocese e mensagens direcionadas ao membro', async () => {
    prisma.member.findFirst.mockResolvedValue({
      id: 'm1',
      communityId: 'c1',
      pastoralMemberships: [{ communityPastoralId: 'cp1' }],
    });
    prisma.community.findMany.mockResolvedValue([{ parishId: 'p1', parish: { dioceseId: 'd1' } }]);

    await service.feed(faithful);

    const where = prisma.clergyMessage.findMany.mock.calls[0][0].where;
    expect(where.OR).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ audience: 'COMMUNITY' }),
        expect.objectContaining({ audience: 'PARISH' }),
        expect.objectContaining({ audience: 'DIOCESE' }),
        expect.objectContaining({ audience: 'PASTORAL' }),
        expect.objectContaining({ audience: 'MEMBER', memberId: 'm1' }),
      ]),
    );
  });

  it('somente o autor (ou admin) remove a mensagem', async () => {
    prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'u-padre' });
    await expect(service.remove('msg1', { id: 'outro', role: UserRole.COMMUNITY_COORDINATOR } as any)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  // ===== Onda 2: administração diocesana só remove na própria diocese =====
  describe('remove — escopo de diocese', () => {
    it('bispo de OUTRA diocese não apaga a mensagem (antes: apagava qualquer uma) → 403', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({
        id: 'msg1',
        senderUserId: 'u-padre-d2',
        dioceseId: null,
        parish: { dioceseId: 'd2' },
      });

      await expect(service.remove('msg1', bishop)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.clergyMessage.update).not.toHaveBeenCalled();
    });

    it('bispo sem diocese no cadastro → 403', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'x', dioceseId: null });

      await expect(
        service.remove('msg1', { id: 'u-b', role: UserRole.DIOCESAN_ADMIN } as any),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it.each([
      ['diocese', { dioceseId: 'd1' }],
      ['paróquia', { parish: { dioceseId: 'd1' } }],
      ['comunidade', { community: { parish: { dioceseId: 'd1' } } }],
      ['pastoral', { communityPastoral: { community: { parish: { dioceseId: 'd1' } } } }],
      ['membro', { member: { community: { parish: { dioceseId: 'd1' } } } }],
    ])('bispo remove mensagem cujo alvo (%s) é da sua diocese', async (_label, target) => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'u-padre', ...target });
      prisma.clergyMessage.update.mockResolvedValue({ id: 'msg1' });

      await service.remove('msg1', bishop);

      expect(prisma.clergyMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'msg1' } }),
      );
    });

    it('o autor remove a própria mensagem', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'u-padre', parish: { dioceseId: 'd9' } });
      prisma.clergyMessage.update.mockResolvedValue({ id: 'msg1' });

      await service.remove('msg1', priest);

      expect(prisma.clergyMessage.update).toHaveBeenCalled();
    });

    it('SYSTEM_ADMIN remove em qualquer diocese', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'x', dioceseId: 'd7' });
      prisma.clergyMessage.update.mockResolvedValue({ id: 'msg1' });

      await service.remove('msg1', { id: 'u-sys', role: UserRole.SYSTEM_ADMIN } as any);

      expect(prisma.clergyMessage.update).toHaveBeenCalled();
    });
  });

  describe('update (WPAS-14)', () => {
    it('só o autor edita; ninguém é avisado de novo', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'u-padre', body: 'texto', videoUrl: null });
      await expect(service.update('msg1', { title: 'Novo' }, bishop)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.clergyMessage.update).not.toHaveBeenCalled();

      prisma.clergyMessage.update.mockResolvedValue({ id: 'msg1', senderClergyTitle: null });
      await service.update('msg1', { title: ' Novo título ' }, priest);
      expect(prisma.clergyMessage.update.mock.calls[0][0].data).toEqual({ title: 'Novo título' });
      expect(notifications.notifyUsers).not.toHaveBeenCalled();
    });

    it('tirar o texto de mensagem sem vídeo → 400; vídeo só https', async () => {
      prisma.clergyMessage.findFirst.mockResolvedValue({ id: 'msg1', senderUserId: 'u-padre', body: 'texto', videoUrl: null });
      await expect(service.update('msg1', { body: '' }, priest)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.update('msg1', { videoUrl: 'http://x.example/v' }, priest)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.clergyMessage.update).not.toHaveBeenCalled();
    });
  });
});
