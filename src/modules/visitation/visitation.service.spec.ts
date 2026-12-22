import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { UserRole, VisitReason } from '@prisma/client';
import { VisitationService } from './visitation.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';

describe('VisitationService (4.5 — privacidade)', () => {
  let service: VisitationService;
  let prisma: any;
  let hierarchy: { isCommunityInScope: jest.Mock };

  beforeEach(async () => {
    prisma = {
      visitRequest: {
        create: jest.fn(),
        findFirst: jest.fn(),
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn(),
      },
      member: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      memberCommunity: { findFirst: jest.fn().mockResolvedValue(null) },
      communityPastoral: { findFirst: jest.fn() },
      community: { findUnique: jest.fn().mockResolvedValue({ parishId: 'p1' }) },
      visit: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'v1' }),
        count: jest.fn().mockResolvedValue(0),
      },
      pastoralMember: { findMany: jest.fn().mockResolvedValue([]) },
      pastoralCoordinator: { findMany: jest.fn().mockResolvedValue([]) },
    };
    hierarchy = { isCommunityInScope: jest.fn().mockResolvedValue(true) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VisitationService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get<VisitationService>(VisitationService);
  });

  it('exige consentimento explícito ao criar pedido de visita', async () => {
    await expect(
      service.createRequest(
        { communityId: 'c1', personName: 'Dona Maria', reason: VisitReason.SICK, consentGiven: false },
        { id: 'u1', role: UserRole.PASTORAL_COORDINATOR, communityId: 'c1' } as any,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('anotações são negadas a quem não é coordenador da pastoral nem visitador', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    prisma.member.findFirst.mockResolvedValue({ id: 'algum-membro' }); // não é visitador
    prisma.visit.findMany.mockResolvedValue([{ visitorMemberIds: 'outro' }]);

    // usuário sem a pastoral e não visitador
    const stranger = { id: 'u9', role: UserRole.PARISH_ADMIN, parishId: 'p1', pastoralIds: [], coordinatedPastoralIds: [] } as any;
    await expect(service.getRequestWithVisits('vr1', stranger)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('coordenador da pastoral de visitação vê as anotações', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    prisma.visitRequest.findUnique.mockResolvedValue({ id: 'vr1', visits: [] });

    const coordinator = {
      id: 'u1',
      role: UserRole.PASTORAL_COORDINATOR,
      communityId: 'c1',
      pastoralIds: ['pastoral-visita'],
      coordinatedPastoralIds: ['pastoral-visita'],
    } as any;
    await expect(service.getRequestWithVisits('vr1', coordinator)).resolves.toBeDefined();
  });

  // A13 — membro (não coordenador) da pastoral de visitação
  it('ser só MEMBRO da pastoral de visitação não abre as anotações (saúde/luto)', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    prisma.member.findFirst.mockResolvedValue({ id: 'm20' });
    prisma.visit.findMany.mockResolvedValue([{ visitorMemberIds: 'outro' }]);

    const memberOnly = {
      id: 'u20',
      role: UserRole.PASTORAL_COORDINATOR,
      communityId: 'c1',
      pastoralIds: ['pastoral-visita', 'cp-musica'],
      coordinatedPastoralIds: ['cp-musica'],
    } as any;
    await expect(service.getRequestWithVisits('vr1', memberOnly)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      service.registerVisit('vr1', { date: '2026-10-01', notes: 'x' }, memberOnly),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('sessão antiga (sem coordinatedPastoralIds) não usa pastoralIds para liberar anotações', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    prisma.member.findFirst.mockResolvedValue(null);
    const legacy = { id: 'u20', role: UserRole.PASTORAL_COORDINATOR, communityId: 'c1', pastoralIds: ['pastoral-visita'] } as any;
    await expect(service.getRequestWithVisits('vr1', legacy)).rejects.toBeInstanceOf(ForbiddenException);
  });

  // A14 — listagem com escopo hierárquico
  describe('listRequests — escopo', () => {
    it('diocesano sem diocese → lista vazia, sem consulta', async () => {
      await expect(service.listRequests({ id: 'd', role: UserRole.DIOCESAN_ADMIN } as any)).resolves.toEqual([]);
      expect(prisma.visitRequest.findMany).not.toHaveBeenCalled();
    });

    it('diocesano vê só a própria diocese', async () => {
      await service.listRequests({ id: 'd', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any);
      expect(prisma.visitRequest.findMany.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        community: { parish: { dioceseId: 'd1' } },
      });
    });

    it('coordenador de comunidade sem comunidade → vazio', async () => {
      await expect(
        service.listRequests({ id: 'c', role: UserRole.COMMUNITY_COORDINATOR, parishId: 'p1' } as any),
      ).resolves.toEqual([]);
      expect(prisma.visitRequest.findMany).not.toHaveBeenCalled();
    });

    it('PASTORAL_COORDINATOR sem coordenação vigente → vazio; com coordenação → só as pastorais coordenadas', async () => {
      const memberOnly = { id: 'u20', role: UserRole.PASTORAL_COORDINATOR, pastoralIds: ['pv'], coordinatedPastoralIds: [] } as any;
      await expect(service.listRequests(memberOnly)).resolves.toEqual([]);
      expect(prisma.visitRequest.findMany).not.toHaveBeenCalled();

      const coord = { id: 'u1', role: UserRole.PASTORAL_COORDINATOR, pastoralIds: ['pv', 'px'], coordinatedPastoralIds: ['pv'] } as any;
      await service.listRequests(coord);
      expect(prisma.visitRequest.findMany.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        communityPastoralId: { in: ['pv'] },
      });
    });

    it('PARISH_ADMIN vê a própria paróquia', async () => {
      await service.listRequests({ id: 'a', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any);
      expect(prisma.visitRequest.findMany.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        community: { parishId: 'p1' },
      });
    });

    it('traz o nome do membro visitado (null para pessoa avulsa ou membro excluído)', async () => {
      prisma.visitRequest.findMany.mockResolvedValue([
        { id: 'r1', memberId: 'm1', personName: null, communityId: 'c1' },
        { id: 'r2', memberId: null, personName: 'Dona Maria', communityId: 'c1' },
        { id: 'r3', memberId: 'm-excluido', personName: null, communityId: 'c1' },
      ]);
      prisma.member.findMany.mockResolvedValue([{ id: 'm1', fullName: 'João' }]);
      const list: any[] = await service.listRequests({ id: 'a', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any);
      expect(prisma.member.findMany.mock.calls[0][0].where).toEqual({ id: { in: ['m1', 'm-excluido'] }, deletedAt: null });
      expect(list.map((r) => r.member)).toEqual([{ id: 'm1', fullName: 'João' }, null, null]);
    });
  });

  it('acompanhamento traz os visitadores com nome', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    prisma.visitRequest.findUnique.mockResolvedValue({
      id: 'vr1',
      visits: [
        { id: 'v1', visitorMemberIds: 'm1,m2' },
        { id: 'v2', visitorMemberIds: null },
      ],
    });
    prisma.member.findMany.mockResolvedValue([
      { id: 'm1', fullName: 'Ana' },
      { id: 'm2', fullName: 'Bruno' },
    ]);
    const coordinator = {
      id: 'u1',
      role: UserRole.PASTORAL_COORDINATOR,
      pastoralIds: ['pastoral-visita'],
      coordinatedPastoralIds: ['pastoral-visita'],
    } as any;
    const result: any = await service.getRequestWithVisits('vr1', coordinator);
    expect(result.visits[0].visitors).toEqual([
      { id: 'm1', fullName: 'Ana' },
      { id: 'm2', fullName: 'Bruno' },
    ]);
    expect(result.visits[1].visitors).toEqual([]);
  });
  describe('ids do body (createRequest/registerVisit)', () => {
    const coordinator = {
      id: 'u1',
      role: UserRole.PASTORAL_COORDINATOR,
      communityId: 'c1',
      coordinatedPastoralIds: ['pastoral-visita'],
    } as any;
    const base = { communityId: 'c1', reason: VisitReason.SICK, consentGiven: true };

    it('pastoral de OUTRA comunidade/paróquia: 403, nada gravado', async () => {
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c-p2' });
      await expect(
        service.createRequest({ ...base, personName: 'Dona Maria', communityPastoralId: 'cp-alheia' }, coordinator),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.visitRequest.create).not.toHaveBeenCalled();
    });

    it('sem pastoral responsável: 400, nada gravado (o pedido ficaria sem dono)', async () => {
      await expect(service.createRequest({ ...base, personName: 'Dona Maria' }, coordinator)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.visitRequest.create).not.toHaveBeenCalled();
    });

    it('membro visitado de outra paróquia: 403, nada gravado', async () => {
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });
      prisma.member.findFirst.mockResolvedValue({ id: 'm-x', communityId: 'c-p2' });
      hierarchy.isCommunityInScope.mockImplementation(async (_u: any, communityId: string) => communityId === 'c1');
      await expect(
        service.createRequest({ ...base, memberId: 'm-x', communityPastoralId: 'pastoral-visita' }, coordinator),
      ).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.visitRequest.create).not.toHaveBeenCalled();
    });

    it('caminho legítimo: pastoral e membro da comunidade do pedido', async () => {
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', communityId: 'c1' });
      prisma.visitRequest.create.mockResolvedValue({ id: 'vr1' });
      await service.createRequest({ ...base, memberId: 'm1', communityPastoralId: 'pastoral-visita' }, coordinator);
      expect(prisma.visitRequest.create).toHaveBeenCalled();
    });

    it('secretaria paroquial: membro de outra comunidade da paróquia (escopo do ator) é aceito', async () => {
      const parishAdmin = { id: 'adm', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });
      prisma.member.findFirst.mockResolvedValue({ id: 'm2', communityId: 'c2' });
      prisma.visitRequest.create.mockResolvedValue({ id: 'vr2' });
      await service.createRequest({ ...base, memberId: 'm2', communityPastoralId: 'pastoral-visita' }, parishAdmin);
      expect(prisma.visitRequest.create).toHaveBeenCalled();
    });

    it('visitador de fora da paróquia não é designado (não ganharia as anotações)', async () => {
      prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
      prisma.member.count.mockResolvedValue(1); // só 1 dos 2 ids é da paróquia
      await expect(
        service.registerVisit('vr1', { date: '2026-10-01', visitorMemberIds: ['m1', 'm-x'] }, coordinator),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.visit.create).not.toHaveBeenCalled();
    });

    it('visitadores da paróquia: registra a visita', async () => {
      prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
      prisma.member.count.mockResolvedValue(2);
      await service.registerVisit('vr1', { date: '2026-10-01', visitorMemberIds: ['m1', 'm2', 'm1'] }, coordinator);
      expect(prisma.member.count.mock.calls[0][0].where.id).toEqual({ in: ['m1', 'm2'] });
      expect(prisma.visit.create.mock.calls[0][0].data.visitorMemberIds).toBe('m1,m2');
    });
  });

  describe('correção e exclusão do pedido (WPAS-02)', () => {
    const secretary = { id: 'u-sec', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;
    const otherPc = { id: 'u-pc', role: UserRole.PASTORAL_COORDINATOR, communityId: 'c1', coordinatedPastoralIds: ['cp-musica'] } as any;
    const stuck = {
      id: 'vr1',
      communityId: 'c1',
      communityPastoralId: null,
      memberId: null,
      personName: 'Dona Maria',
      status: 'OPEN',
      requesterUserId: 'u-sec',
    };

    beforeEach(() => {
      prisma.visitRequest.findFirst.mockResolvedValue(stuck);
      prisma.visitRequest.update.mockResolvedValue({ id: 'vr1' });
    });

    it('define a pastoral de um pedido travado (da mesma comunidade) e audita, sem devolver anotações', async () => {
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });

      await service.updateRequest('vr1', { communityPastoralId: 'pastoral-visita', status: 'SCHEDULED' }, secretary);

      const call = prisma.visitRequest.update.mock.calls[0][0];
      expect(call.data).toEqual({ communityPastoralId: 'pastoral-visita', status: 'SCHEDULED' });
      expect(call.select.visits).toBeUndefined();
    });

    it('pastoral de outra comunidade → 403, nada gravado', async () => {
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c-p2' });

      await expect(service.updateRequest('vr1', { communityPastoralId: 'cp-alheia' }, secretary)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.visitRequest.update).not.toHaveBeenCalled();
    });

    it('pedido já atendido não muda de situação', async () => {
      prisma.visitRequest.findFirst.mockResolvedValue({ ...stuck, status: 'DONE' });

      await expect(service.updateRequest('vr1', { status: 'CANCELLED' }, secretary)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('coordenador de OUTRA pastoral que não registrou o pedido → 403', async () => {
      prisma.visitRequest.findFirst.mockResolvedValue({ ...stuck, communityPastoralId: 'pastoral-visita', requesterUserId: 'u-sec' });

      await expect(service.removeRequest('vr1', otherPc)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.visitRequest.update).not.toHaveBeenCalled();
    });

    it('autor que coordena outra pastoral não leva pedido já visitado para ela (RX-ISOLAMENTO-01) → 403', async () => {
      const authorPc = { ...otherPc, id: 'u-autor' };
      prisma.visitRequest.findFirst.mockResolvedValue({ ...stuck, communityPastoralId: 'pastoral-visita', requesterUserId: 'u-autor' });
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });
      prisma.visit.count.mockResolvedValue(1);

      await expect(service.updateRequest('vr1', { communityPastoralId: 'cp-musica' }, authorPc)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.visitRequest.update).not.toHaveBeenCalled();
    });

    it('coordenação da pastoral atual transfere pedido já visitado', async () => {
      const visitCoordinator = { id: 'u-cv', role: UserRole.PASTORAL_COORDINATOR, communityId: 'c1', coordinatedPastoralIds: ['pastoral-visita'] } as any;
      prisma.visitRequest.findFirst.mockResolvedValue({ ...stuck, communityPastoralId: 'pastoral-visita' });
      prisma.communityPastoral.findFirst.mockResolvedValue({ communityId: 'c1' });
      prisma.visit.count.mockResolvedValue(1);

      await service.updateRequest('vr1', { communityPastoralId: 'cp-musica' }, visitCoordinator);

      expect(prisma.visitRequest.update.mock.calls[0][0].data).toEqual({ communityPastoralId: 'cp-musica' });
    });

    it('exclusão lógica por quem registrou', async () => {
      await expect(service.removeRequest('vr1', secretary)).resolves.toEqual({ id: 'vr1', removed: true });
      expect(prisma.visitRequest.update).toHaveBeenCalledWith({ where: { id: 'vr1' }, data: { deletedAt: expect.any(Date) } });
    });
  });

  describe('visitador designado fora do escopo de gestão (BESC-16)', () => {
    const visitor = { id: 'u-vis', role: UserRole.FAITHFUL, communityId: 'c-outra', pastoralIds: [], coordinatedPastoralIds: [] } as any;

    beforeEach(() => {
      hierarchy.isCommunityInScope.mockResolvedValue(false);
      prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
      prisma.visitRequest.findUnique.mockResolvedValue({ id: 'vr1', visits: [] });
    });

    it('fiel designado numa visita vê o acompanhamento e registra a visita seguinte', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-vis' });
      prisma.visit.findMany.mockResolvedValue([{ visitorMemberIds: 'm-outro,m-vis' }]);

      await expect(service.getRequestWithVisits('vr1', visitor)).resolves.toBeDefined();
      await service.registerVisit('vr1', { date: '2026-10-01', notes: 'x' }, visitor);
      expect(prisma.visit.create).toHaveBeenCalled();
    });

    it('quem não é visitador nem coordenador e está fora do escopo → 403, nada lido', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm-qualquer' });
      prisma.visit.findMany.mockResolvedValue([{ visitorMemberIds: 'm-vis' }]);

      await expect(service.getRequestWithVisits('vr1', visitor)).rejects.toThrow('Fora do seu escopo');
      expect(prisma.visitRequest.findUnique).not.toHaveBeenCalled();
    });
  });

  it('data da visita só-dia é gravada ao meio-dia de Brasília (WPAS-04)', async () => {
    prisma.visitRequest.findFirst.mockResolvedValue({ id: 'vr1', communityId: 'c1', communityPastoralId: 'pastoral-visita' });
    const coordinator = { id: 'u1', role: UserRole.PASTORAL_COORDINATOR, coordinatedPastoralIds: ['pastoral-visita'] } as any;
    await service.registerVisit('vr1', { date: '2026-10-21T00:00:00.000Z' }, coordinator);
    expect(prisma.visit.create.mock.calls[0][0].data.date.toISOString()).toBe('2026-10-21T15:00:00.000Z');
  });
});
