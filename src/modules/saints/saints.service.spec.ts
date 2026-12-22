import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PATRONAGE_IDS_LIMIT, PATRONAGE_LEVEL_LIMIT, SaintsService } from './saints.service';
import { AddPatronageDto, CreateSaintDto, UpdateSaintDto } from './dto/saint.dto';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';

describe('SaintsService (catálogo global + padroeiros)', () => {
  let service: SaintsService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock };

  const systemAdmin = { id: 'u0', role: UserRole.SYSTEM_ADMIN } as any;
  const diocesanAdmin = { id: 'u1', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any;
  const parishAdmin = { id: 'u2', role: UserRole.PARISH_ADMIN, parishId: 'p1', dioceseId: 'd1' } as any;
  const faithful = { id: 'u3', role: UserRole.FAITHFUL, communityId: 'c1' } as any;

  beforeEach(async () => {
    prisma = {
      saint: {
        create: jest.fn().mockResolvedValue({ id: 's1' }),
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      saintPatronage: {
        create: jest.fn().mockResolvedValue({ id: 'sp1' }),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
      },
      parish: { findUnique: jest.fn() },
    };
    hierarchy = { isCommunityInScope: jest.fn().mockResolvedValue(true) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SaintsService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get<SaintsService>(SaintsService);
  });

  it('FAITHFUL não cadastra santos no catálogo', async () => {
    await expect(service.create({ name: 'São José' }, faithful)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('BCAD-09: catálogo nacional (santo do dia) só pela plataforma; a diocese continua vinculando padroeiros', async () => {
    prisma.saint.findFirst.mockResolvedValue({ id: 's1', feastMonth: 3, feastDay: 19 });
    await expect(service.create({ name: 'São José' }, diocesanAdmin)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.update('s1', { biography: 'x' }, diocesanAdmin)).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.saint.create).not.toHaveBeenCalled();
    expect(prisma.saint.update).not.toHaveBeenCalled();
    await expect(service.create({ name: 'São José' }, systemAdmin)).resolves.toBeDefined();
  });

  it('BCAD-09: DTOs recusam nome ausente, mês inválido e imagem sem endereço completo (400 em português)', async () => {
    const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
    const body = (value: object, metatype: any) => pipe.transform(value, { type: 'body', metatype });
    await expect(body({}, CreateSaintDto)).rejects.toBeInstanceOf(BadRequestException);
    await expect(body({ name: 'São José', feastMonth: '3' }, CreateSaintDto)).rejects.toBeInstanceOf(BadRequestException);
    await expect(body({ name: 'São José', imageUrl: 'foto.png' }, CreateSaintDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    // Payload real do painel continua válido
    await expect(
      body(
        { name: ' São José ', feastMonth: 3, feastDay: 19, patronOf: 'Igreja', imageUrl: 'https://upload.wikimedia.org/a.jpg' },
        CreateSaintDto,
      ),
    ).resolves.toMatchObject({ name: 'São José' });
    await expect(body({ biography: 'Esposo de Maria' }, UpdateSaintDto)).resolves.toBeDefined();
    await expect(body({ parishId: 'p1', isPrimary: 'sim' }, AddPatronageDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('BCAD-09: padroeiros de um nível inteiro trazem o santo enxuto (sem biografia)', async () => {
    await service.listByEntity({ level: 'community' });
    const args = prisma.saintPatronage.findMany.mock.calls[0][0];
    expect(args.include.saint.select).not.toHaveProperty('biography');
    expect(args.include.saint.select).toHaveProperty('name', true);
  });

  it('WINI-12: nível sem ids tem teto; com ids traz só as entidades pedidas', async () => {
    await service.listByEntity({ level: 'community' });
    expect(prisma.saintPatronage.findMany.mock.calls[0][0].take).toBe(PATRONAGE_LEVEL_LIMIT);

    await service.listByEntity({ level: 'community', ids: 'c1, c2,c1,' });
    const args = prisma.saintPatronage.findMany.mock.calls[1][0];
    expect(args.where.communityId).toEqual({ in: ['c1', 'c2'] });
    expect(args).not.toHaveProperty('take');

    await expect(service.listByEntity({ communityId: 'c1', ids: 'c2' })).rejects.toBeInstanceOf(BadRequestException);
    const tooMany = Array.from({ length: PATRONAGE_IDS_LIMIT + 1 }, (_, i) => `c${i}`).join(',');
    await expect(service.listByEntity({ level: 'community', ids: tooMany })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('valida dia/mês da festa litúrgica', async () => {
    await expect(
      service.create({ name: 'São José', feastMonth: 13, feastDay: 19 }, systemAdmin),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('padroado exige exatamente um nível (diocese OU paróquia OU comunidade)', async () => {
    prisma.saint.findFirst.mockResolvedValue({ id: 's1' });
    await expect(
      service.addPatronage('s1', { dioceseId: 'd1', communityId: 'c1' }, systemAdmin),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.addPatronage('s1', {}, systemAdmin)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('PARISH_ADMIN não vincula padroeiro em outra paróquia', async () => {
    prisma.saint.findFirst.mockResolvedValue({ id: 's1' });
    prisma.parish.findUnique.mockResolvedValue({ id: 'p2', dioceseId: 'd9' });
    await expect(service.addPatronage('s1', { parishId: 'p2' }, parishAdmin)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('DIOCESAN_ADMIN vincula padroeiro em paróquia da sua diocese', async () => {
    prisma.saint.findFirst.mockResolvedValue({ id: 's1' });
    prisma.parish.findUnique.mockResolvedValue({ id: 'p1', dioceseId: 'd1' });
    await expect(service.addPatronage('s1', { parishId: 'p1' }, diocesanAdmin)).resolves.toBeDefined();
    expect(prisma.saintPatronage.create).toHaveBeenCalled();
  });

  it('vínculo de comunidade valida o escopo hierárquico', async () => {
    prisma.saint.findFirst.mockResolvedValue({ id: 's1' });
    hierarchy.isCommunityInScope.mockResolvedValue(false);
    await expect(
      service.addPatronage('s1', { communityId: 'c-fora' }, { ...parishAdmin, role: UserRole.COMMUNITY_COORDINATOR }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('listByEntity aceita nível inteiro (level=parish) para as listagens de cards', async () => {
    await service.listByEntity({ level: 'parish' });
    expect(prisma.saintPatronage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ parishId: { not: null } }) }),
    );
    // combinação de id + level continua inválida
    await expect(service.listByEntity({ level: 'parish', communityId: 'c1' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('santo do dia filtra por feastMonth/feastDay de hoje (calendário de Brasília)', async () => {
    const [, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' })
      .format(new Date())
      .split('-')
      .map(Number);
    await service.ofTheDay();
    expect(prisma.saint.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ feastMonth: month, feastDay: day }),
      }),
    );
  });

  it('B54: ?date=AAAA-MM-DD é o dia civil pedido, não o anterior', async () => {
    await service.ofTheDay('2026-10-04');
    expect(prisma.saint.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ feastMonth: 10, feastDay: 4 }) }),
    );
    await service.ofTheDay('2026-01-01');
    expect(prisma.saint.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ feastMonth: 1, feastDay: 1 }) }),
    );
  });

  it('B54: data malformada ou inexistente é 400', async () => {
    await expect(service.ofTheDay('04/10/2026')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.ofTheDay('2026-02-30')).rejects.toBeInstanceOf(BadRequestException);
  });
});
