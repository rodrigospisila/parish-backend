import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { UserRole, MemberStatus, Prisma } from '@prisma/client';
import { MembersService } from './members.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';

describe('MembersService', () => {
  let service: MembersService;
  let prisma: {
    member: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      findMany: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
    };
    $queryRaw?: jest.Mock;
    memberCommunity: {
      updateMany: jest.Mock;
      upsert: jest.Mock;
    };
  };
  let hierarchy: {
    canManageMember: jest.Mock;
    applyMemberFilter: jest.Mock;
  };
  let audit: { log: jest.Mock };

  const baseParams = {
    userId: 'user-1',
    name: 'Joao Silva',
    email: 'joao@example.com',
    phone: '11999999999',
    communityId: 'community-1',
  };

  beforeEach(async () => {
    prisma = {
      member: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        update: jest.fn(),
        create: jest.fn(),
      },
      memberCommunity: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };
    hierarchy = {
      canManageMember: jest.fn(),
      applyMemberFilter: jest.fn().mockReturnValue({}),
    };
    audit = { log: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MembersService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();

    service = module.get<MembersService>(MembersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findOne (escopo LGPD - Fase 0)', () => {
    const memberOfOtherCommunity = { id: 'member-b', userId: 'user-b' };

    it('nega leitura de membro fora do escopo do usuario (403)', async () => {
      prisma.member.findFirst.mockResolvedValue(memberOfOtherCommunity);
      hierarchy.canManageMember.mockResolvedValue(false);

      const faithful = { id: 'user-a', role: UserRole.FAITHFUL } as any;

      await expect(service.findOne('member-b', faithful)).rejects.toThrow(ForbiddenException);
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('permite o proprio titular ler seus dados (self) sem log de leitura sensivel', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-a', userId: 'user-a' });

      const faithful = { id: 'user-a', role: UserRole.FAITHFUL } as any;

      await expect(service.findOne('member-a', faithful)).resolves.toBeDefined();
      expect(audit.log).not.toHaveBeenCalled();
    });

    it('permite gestor com escopo e registra READ_SENSITIVE na auditoria', async () => {
      prisma.member.findFirst.mockResolvedValue(memberOfOtherCommunity);
      hierarchy.canManageMember.mockResolvedValue(true);

      const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;

      await expect(service.findOne('member-b', coordinator)).resolves.toBeDefined();
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'READ_SENSITIVE', entity: 'Member', entityId: 'member-b' }),
      );
    });

    it('nao retorna membro soft-deletado (filtro deletedAt)', async () => {
      prisma.member.findFirst.mockResolvedValue(null);

      await expect(service.findOne('member-x')).rejects.toThrow('não encontrado');
      expect(prisma.member.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'member-x', deletedAt: null } }),
      );
    });
  });

  describe('anonymizeMember (direito ao esquecimento - Fase 0 / M16)', () => {
    const makeTx = () => ({
      member: {
        findUnique: jest.fn().mockResolvedValue({
          fullName: 'Maria da Silva',
          birthDate: new Date('2010-03-04T15:00:00.000Z'),
          fatherName: 'José da Silva',
          motherName: 'Ana da Silva',
          status: MemberStatus.ACTIVE,
        }),
        update: jest.fn().mockResolvedValue({ id: 'member-1', status: MemberStatus.ANONYMIZED }),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      sacrament: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      pastoralMember: { updateMany: jest.fn().mockResolvedValue({ count: 2 }) },
      pastoralCoordinator: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      memberCommunity: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      pastoralJoinRequest: { deleteMany: jest.fn(), updateMany: jest.fn() },
      scheduleAssignment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      memberAvailabilityRule: { deleteMany: jest.fn() },
      memberAvailabilityException: { deleteMany: jest.fn() },
      consent: { deleteMany: jest.fn() },
      memberProviderCustomer: { deleteMany: jest.fn() },
      catechesisDocument: { updateMany: jest.fn() },
      catechesisAttendance: { updateMany: jest.fn() },
      catechesisMessage: { updateMany: jest.fn() },
      visit: { updateMany: jest.fn() },
      visitRequest: { updateMany: jest.fn() },
      prayerRequest: { updateMany: jest.fn() },
    });
    let tx: ReturnType<typeof makeTx>;

    beforeEach(() => {
      tx = makeTx();
      (prisma as any).$transaction = jest.fn(async (cb: any) => cb(tx));
      (audit as any).pseudonymizeSubject = jest.fn().mockResolvedValue(0);
    });

    it('anonimiza mesmo SEM consentimento previo (logica corrigida)', async () => {
      prisma.member.findFirst.mockResolvedValue({
        id: 'member-1',
        userId: null,
        status: MemberStatus.ACTIVE,
        consentGiven: false,
      });

      await expect(service.anonymizeMember('member-1')).resolves.toBeDefined();

      const updateCall = tx.member.update.mock.calls[0][0];
      expect(updateCall.data.status).toBe(MemberStatus.ANONYMIZED);
      expect(updateCall.data.cpf).toBeNull();
      expect(updateCall.data.fullName).toBe('Usuário Anônimo');
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ANONYMIZE', entity: 'Member' }),
      );
      // A auditoria da anonimizacao nao pode conter dados pessoais em claro
      const auditEntry = audit.log.mock.calls[0][0];
      expect(auditEntry.before).toBeUndefined();
    });

    it('M16: limpa TODOS os campos pessoais (inclusive contato de emergência, gênero e estado civil)', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await service.anonymizeMember('member-1');

      const data = tx.member.update.mock.calls[0][0].data;
      for (const field of [
        'rg', 'gender', 'maritalStatus', 'occupation', 'photoUrl', 'zipCode', 'street', 'number', 'complement',
        'neighborhood', 'city', 'state', 'notes', 'emergencyContactName', 'emergencyContactPhone',
        'emergencyContactRelation', 'fatherName', 'motherName', 'spouseId', 'birthDate', 'consentDate',
      ]) {
        expect(data[field]).toBeNull();
      }
      expect(data.whatsappOptIn).toBe(false);
      expect(data.consentGiven).toBe(false);
      // Cônjuge: o outro lado também perde o vínculo
      expect(tx.member.updateMany).toHaveBeenCalledWith({ where: { spouseId: 'member-1' }, data: { spouseId: null } });
    });

    it('M16: encerra pastorais, coordenação, comunidades e escalas futuras; apaga consentimentos e certidões', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await service.anonymizeMember('member-1');

      expect(tx.pastoralMember.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { memberId: 'member-1', isActive: true }, data: expect.objectContaining({ isActive: false }) }),
      );
      expect(tx.pastoralCoordinator.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { memberId: 'member-1', isCurrent: true }, data: expect.objectContaining({ isCurrent: false }) }),
      );
      expect(tx.memberCommunity.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { memberId: 'member-1', isActive: true }, data: expect.objectContaining({ isActive: false }) }),
      );
      const assignments = tx.scheduleAssignment.updateMany.mock.calls[0][0];
      expect(assignments.where).toEqual(
        expect.objectContaining({ memberId: 'member-1', schedule: { date: { gte: expect.any(Date) } } }),
      );
      expect(assignments.data.status).toBe('DECLINED');
      expect(tx.consent.deleteMany).toHaveBeenCalledWith({ where: { memberId: 'member-1' } });
      expect(tx.memberProviderCustomer.deleteMany).toHaveBeenCalledWith({ where: { memberId: 'member-1' } });
      expect(tx.catechesisDocument.updateMany).toHaveBeenCalledWith({
        where: { enrollment: { memberId: 'member-1' } },
        data: {
          data: null,
          extractedName: null,
          extractedBirthDate: null,
          autoCheckNotes: null,
          reviewNotes: null,
          fileName: '[removido]',
        },
      });
      // Auditoria anterior sobre o membro é pseudonimizada (M49)
      expect((audit as any).pseudonymizeSubject).toHaveBeenCalledWith({ memberId: 'member-1' });
    });

    it('#27: limpa as anotações de visita, o contato avulso do pedido de visita e os pedidos de oração ASSINADOS', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await service.anonymizeMember('member-1');

      expect(tx.visit.updateMany).toHaveBeenCalledWith({ where: { visitRequest: { memberId: 'member-1' } }, data: { notes: null } });
      expect(tx.visitRequest.updateMany).toHaveBeenCalledWith({
        where: { memberId: 'member-1' },
        data: { personName: null, address: null, contactPhone: null },
      });
      // anônimos ficam (não identificam a pessoa)
      expect(tx.prayerRequest.updateMany).toHaveBeenCalledWith({
        where: { memberId: 'member-1', isAnonymous: false },
        data: { title: '[removido]', description: '[removido]' },
      });
    });

    it('#24: a resposta da anonimização não carrega a conta ligada (userId)', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE, userId: 'u-1' });
      tx.member.update.mockResolvedValue({ id: 'member-1', status: MemberStatus.ANONYMIZED, userId: 'u-1' });
      const result: any = await service.anonymizeMember('member-1');
      expect(result.userId).toBeNull();
    });

    it('cat-gestao-09: ANTES de limpar o cadastro, os assentos sem snapshot guardam nome, nascimento e filiação', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await service.anonymizeMember('member-1');

      expect(tx.sacrament.updateMany).toHaveBeenCalledTimes(1);
      const call = tx.sacrament.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({
        memberId: 'member-1',
        recordKind: 'RECORD',
        personSnapshot: { equals: Prisma.AnyNull },
      });
      expect(call.data.personSnapshot).toEqual({
        fullName: 'Maria da Silva',
        birthDate: '2010-03-04T15:00:00.000Z',
        fatherName: 'José da Silva',
        motherName: 'Ana da Silva',
        capturedAt: expect.any(String),
      });
      // O snapshot é gravado antes da limpeza do cadastro
      expect(tx.sacrament.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.member.update.mock.invocationCallOrder[0],
      );
    });

    it('cat-gestao-09: cadastro já anonimizado não sobrescreve assento com "Usuário Anônimo"', async () => {
      tx.member.findUnique.mockResolvedValue({ fullName: 'Usuário Anônimo', status: MemberStatus.ANONYMIZED });
      await service.anonymizePersonalData(tx as any, 'member-1');
      expect(tx.sacrament.updateMany).not.toHaveBeenCalled();
    });

    it('BCAT-02/LGPD-05: apaga atestados e justificativas das faltas e o texto das mensagens da família', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await service.anonymizeMember('member-1');

      expect(tx.catechesisAttendance.updateMany).toHaveBeenCalledWith({
        where: { enrollment: { memberId: 'member-1' } },
        data: {
          justification: null,
          certificateData: null,
          certificateName: null,
          certificateMime: null,
          certificateSize: null,
        },
      });
      // Mensagens da equipe ficam; as da família perdem o texto
      expect(tx.catechesisMessage.updateMany).toHaveBeenCalledWith({
        where: { enrollment: { memberId: 'member-1' }, fromTeam: false },
        data: { body: '[removido]' },
      });
    });

    it('LGPD-04: cadastro já EXCLUÍDO (soft delete) também pode ser anonimizado', async () => {
      hierarchy.canManageMember.mockResolvedValue(true);
      prisma.member.findFirst
        .mockResolvedValueOnce(null) // ficha ativa: não há
        .mockResolvedValueOnce({ id: 'member-1', status: MemberStatus.ACTIVE });
      const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;

      await expect(service.anonymizeMember('member-1', coordinator)).resolves.toBeDefined();
      expect(prisma.member.findFirst.mock.calls[1][0].where).toEqual({ id: 'member-1', deletedAt: { not: null } });
      expect(hierarchy.canManageMember).toHaveBeenCalledWith('coord-1', 'member-1');
      expect(tx.member.update).toHaveBeenCalled();
    });

    it('LGPD-04: id que não existe (nem excluído) continua 404', async () => {
      prisma.member.findFirst.mockResolvedValue(null);
      await expect(service.anonymizeMember('nao-existe')).rejects.toThrow('não encontrado');
      expect(tx.member.update).not.toHaveBeenCalled();
    });

    it('rejeita anonimizar membro ja anonimizado', async () => {
      prisma.member.findFirst.mockResolvedValue({
        id: 'member-1',
        status: MemberStatus.ANONYMIZED,
      });

      await expect(service.anonymizeMember('member-1')).rejects.toThrow('já foi anonimizado');
    });
  });

  describe('findPotentialDuplicates (2.5)', () => {
    it('detecta mesmo nome + data de nascimento (sem depender de CPF)', async () => {
      hierarchy.applyMemberFilter.mockReturnValue({ communityId: 'c1' });
      (hierarchy as any).getCommunityScopeIds = jest.fn().mockResolvedValue(['c1']);
      prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 'm-existente' }, { id: 'm-outro' }]);
      prisma.member.findMany.mockResolvedValue([
        {
          id: 'm-existente',
          fullName: 'João da Silva',
          birthDate: new Date('1990-05-10T00:00:00Z'),
          phone: null,
          cpf: null,
          community: { id: 'c1', name: 'Matriz' },
        },
        {
          id: 'm-outro',
          fullName: 'Maria Souza',
          birthDate: new Date('1985-01-01T00:00:00Z'),
          phone: null,
          cpf: null,
          community: { id: 'c1', name: 'Matriz' },
        },
      ]);

      const result = await service.findPotentialDuplicates(
        { fullName: 'joão da silva', birthDate: '1990-05-10' },
        { id: 'u', role: UserRole.COMMUNITY_COORDINATOR, communityId: 'c1' } as any,
      );

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('m-existente');
      expect(result[0].reasons).toContain('mesmo nome e data de nascimento');
    });

    it('ignora acentuação/caixa ao comparar nomes', async () => {
      hierarchy.applyMemberFilter.mockReturnValue({});
      prisma.$queryRaw = jest.fn().mockResolvedValue([{ id: 'm1' }]);
      prisma.member.findMany.mockResolvedValue([
        {
          id: 'm1',
          fullName: 'ANDRÉ João',
          birthDate: null,
          phone: '41999990000',
          cpf: null,
          community: { id: 'c1', name: 'X' },
        },
      ]);

      const result = await service.findPotentialDuplicates(
        { fullName: 'andre joao', phone: '(41) 99999-0000' },
        { id: 'u', role: UserRole.SYSTEM_ADMIN } as any,
      );

      expect(result).toHaveLength(1);
      expect(result[0].reasons).toContain('mesmo nome e telefone');
    });
  });

  describe('searchByName (escopo - Fase 0)', () => {
    it('sempre aplica o filtro de hierarquia do usuario', async () => {
      hierarchy.applyMemberFilter.mockReturnValue({ communityId: 'community-a' });
      prisma.member.findMany.mockResolvedValue([]);

      const coordinator = {
        id: 'user-a',
        role: UserRole.COMMUNITY_COORDINATOR,
        communityId: 'community-a',
      } as any;
      await service.searchByName('Maria', undefined, coordinator);

      expect(hierarchy.applyMemberFilter).toHaveBeenCalledWith(coordinator);
      expect(prisma.member.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ communityId: 'community-a', deletedAt: null }),
        }),
      );
    });

    it('parametro communityId nao amplia o escopo (intersecao vazia)', async () => {
      hierarchy.applyMemberFilter.mockReturnValue({ communityId: 'community-a' });

      const coordinator = {
        id: 'user-a',
        role: UserRole.COMMUNITY_COORDINATOR,
        communityId: 'community-a',
      } as any;
      const result = await service.searchByName('Maria', 'community-b', coordinator);

      expect(result).toEqual([]);
      expect(prisma.member.findMany).not.toHaveBeenCalled();
    });
  });

  describe('ensureProfileForUser', () => {
    it('retorna null para roles administrativos (nao elegiveis a Member)', async () => {
      const adminRoles: UserRole[] = ['SYSTEM_ADMIN', 'DIOCESAN_ADMIN', 'PARISH_ADMIN'];

      for (const role of adminRoles) {
        const result = await service.ensureProfileForUser(prisma as any, { ...baseParams, role });
        expect(result).toBeNull();
      }

      expect(prisma.member.create).not.toHaveBeenCalled();
      expect(prisma.member.update).not.toHaveBeenCalled();
    });

    it('retorna null quando nao ha communityId, mesmo para role elegivel', async () => {
      const result = await service.ensureProfileForUser(prisma as any, {
        ...baseParams,
        role: UserRole.FAITHFUL,
        communityId: undefined,
      });

      expect(result).toBeNull();
      expect(prisma.member.create).not.toHaveBeenCalled();
    });

    it('cria o Member com consentGiven=false quando nao informado explicitamente', async () => {
      prisma.member.create.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(prisma as any, { ...baseParams, role: UserRole.FAITHFUL });

      expect(prisma.member.create).toHaveBeenCalledWith({
        data: {
          fullName: 'Joao Silva',
          email: 'joao@example.com',
          // ux-acesso-18: o celular do cadastro vai em E.164 (login/adoção comparam assim)
          phone: '+5511999999999',
          userId: 'user-1',
          communityId: 'community-1',
          status: 'ACTIVE',
          consentGiven: false,
          consentDate: null,
        },
      });
    });

    it('cria o Member com consentGiven=true quando informado explicitamente', async () => {
      prisma.member.create.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(prisma as any, {
        ...baseParams,
        role: UserRole.FAITHFUL,
        consentGiven: true,
      });

      expect(prisma.member.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          consentGiven: true,
          consentDate: expect.any(Date),
        }),
      });
    });

    it('em Member ja existente (existingMemberId), so sincroniza communityId/status - nao sobrescreve fullName/email/phone', async () => {
      prisma.member.update.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(
        prisma as any,
        { ...baseParams, role: UserRole.FAITHFUL, name: 'Nome Novo Vindo Do User' },
        'member-1',
      );

      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        data: {
          communityId: 'community-1',
          status: 'ACTIVE',
        },
      });
    });

    it('em Member ja existente, concede consentimento quando consentGiven=true e passado', async () => {
      prisma.member.update.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(
        prisma as any,
        { ...baseParams, role: UserRole.FAITHFUL, consentGiven: true },
        'member-1',
      );

      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        data: {
          communityId: 'community-1',
          status: 'ACTIVE',
          consentGiven: true,
          consentDate: expect.any(Date),
        },
      });
    });

    it('em Member ja existente com aceite, nao regrava consentDate na troca de comunidade (AACE-12)', async () => {
      prisma.member.findUnique.mockResolvedValue({ consentGiven: true });
      prisma.member.update.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(
        prisma as any,
        { ...baseParams, role: UserRole.FAITHFUL, consentGiven: true },
        'member-1',
      );

      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        data: { communityId: 'community-1', status: 'ACTIVE' },
      });
    });

    it('em Member ja existente, NUNCA revoga consentimento quando consentGiven nao e true', async () => {
      prisma.member.update.mockResolvedValue({ id: 'member-1' });

      await service.ensureProfileForUser(
        prisma as any,
        { ...baseParams, role: UserRole.FAITHFUL, consentGiven: false },
        'member-1',
      );

      const updateCall = prisma.member.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('consentGiven');
      expect(updateCall.data).not.toHaveProperty('consentDate');
    });

    it('busca o Member existente por userId quando existingMemberId nao e informado', async () => {
      prisma.member.findUnique.mockResolvedValue({ id: 'member-2' });
      prisma.member.update.mockResolvedValue({ id: 'member-2' });

      await service.ensureProfileForUser(prisma as any, { ...baseParams, role: UserRole.VOLUNTEER });

      expect(prisma.member.findUnique).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'member-2' },
        data: {
          communityId: 'community-1',
          status: 'ACTIVE',
        },
      });
      expect(prisma.member.create).not.toHaveBeenCalled();
    });

    it('BCAD-04: cadastro da conta EXCLUÍDO pela secretaria → solta o vínculo e cria um cadastro novo', async () => {
      prisma.member.findUnique.mockResolvedValue({ id: 'member-old', deletedAt: new Date() });
      prisma.member.update.mockResolvedValue({ id: 'member-old' });
      prisma.member.create.mockResolvedValue({ id: 'member-new' });

      const result = await service.ensureProfileForUser(prisma as any, { ...baseParams, role: UserRole.FAITHFUL });

      expect(prisma.member.update).toHaveBeenCalledWith({ where: { id: 'member-old' }, data: { userId: null } });
      expect(prisma.member.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ userId: 'user-1', communityId: 'community-1' }),
      });
      expect(result).toEqual({ id: 'member-new' });
    });
  });

  describe('assertTitheAllowsParishChange (BAUT-01)', () => {
    const makeDb = (fromParish: string, toParish: string) => ({
      member: { findUnique: jest.fn().mockResolvedValue({ community: { parishId: fromParish } }) },
      community: { findUnique: jest.fn().mockResolvedValue({ parishId: toParish }) },
      titheContribution: { findFirst: jest.fn().mockResolvedValue(null) },
      titheSchedule: { findFirst: jest.fn().mockResolvedValue(null) },
    });

    it('mesma paróquia: livre, nem consulta o dízimo', async () => {
      const db = makeDb('p1', 'p1');
      await expect(service.assertTitheAllowsParishChange('m1', 'c2', db as any)).resolves.toBeUndefined();
      expect(db.titheContribution.findFirst).not.toHaveBeenCalled();
    });

    it('outra paróquia sem dízimo: livre', async () => {
      const db = makeDb('p1', 'p2');
      await expect(service.assertTitheAllowsParishChange('m1', 'c9', db as any)).resolves.toBeUndefined();
    });

    it('outra paróquia com dízimo automático aberto: 409', async () => {
      const db = makeDb('p1', 'p2');
      db.titheSchedule.findFirst.mockResolvedValue({ id: 's1' });
      await expect(service.assertTitheAllowsParishChange('m1', 'c9', db as any)).rejects.toThrow('fale com a secretaria');
      expect(db.titheSchedule.findFirst.mock.calls[0][0].where).toEqual({
        memberId: 'm1',
        status: { in: ['PENDING_AUTHORIZATION', 'ACTIVE', 'PAUSED'] },
      });
    });
  });

  describe('remove (soft delete)', () => {
    const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;
    let tx: any;

    beforeEach(() => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      hierarchy.canManageMember.mockResolvedValue(true);
      (prisma as any).titheSchedule = { findFirst: jest.fn().mockResolvedValue(null) };
      tx = {
        member: {
          update: jest.fn().mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE }),
          updateMany: jest.fn(),
        },
        pastoralMember: { updateMany: jest.fn() },
        pastoralCoordinator: { updateMany: jest.fn() },
        memberCommunity: { updateMany: jest.fn() },
        scheduleAssignment: { updateMany: jest.fn() },
        catechesisDocument: { updateMany: jest.fn() },
        catechesisAttendance: { updateMany: jest.fn() },
        catechesisEnrollment: { updateMany: jest.fn() },
        $queryRaw: jest.fn().mockResolvedValue([]),
      };
      (prisma as any).$transaction = jest.fn(async (cb: any) => cb(tx));
    });

    it('BCAD-02: com dízimo automático aberto → 409 e nada é excluído', async () => {
      (prisma as any).titheSchedule.findFirst.mockResolvedValue({ id: 's1' });
      await expect(service.remove('member-1', coordinator)).rejects.toThrow('dízimo automático ativo');
      expect((prisma as any).$transaction).not.toHaveBeenCalled();
    });

    it('BCAD-04/BCAT-02: exclui, desfaz o cônjuge, encerra vínculos e escalas futuras, apaga atestados e dados lidos', async () => {
      await service.remove('member-1', coordinator);

      expect(tx.member.update).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        data: { deletedAt: expect.any(Date), spouseId: null, cpf: null },
      });
      expect(tx.member.updateMany).toHaveBeenCalledWith({ where: { spouseId: 'member-1' }, data: { spouseId: null } });
      expect(tx.memberCommunity.updateMany.mock.calls[0][0].where).toEqual({
        memberId: 'member-1',
        isActive: true,
        isPrimary: false,
      });
      expect(tx.scheduleAssignment.updateMany.mock.calls[0][0].data.status).toBe('DECLINED');
      expect(tx.catechesisDocument.updateMany).toHaveBeenCalledWith({
        where: { enrollment: { memberId: 'member-1' } },
        data: { data: null, autoCheckNotes: null, extractedName: null, extractedBirthDate: null },
      });
      expect(tx.catechesisAttendance.updateMany.mock.calls[0][0].data).toEqual({
        certificateData: null,
        certificateName: null,
        certificateMime: null,
        certificateSize: null,
      });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'SOFT_DELETE', entityId: 'member-1' }));
    });

    it('BCAT-05: matrícula ativa/pendente/na fila vira desistência sob o lock do membro (avisos da turma param)', async () => {
      await service.remove('member-1', coordinator);

      const lock = tx.$queryRaw.mock.calls[0];
      expect(lock[0].join('?')).toContain('pg_advisory_xact_lock');
      expect(lock[1]).toBe('parish:member:member-1');
      expect(tx.catechesisEnrollment.updateMany).toHaveBeenCalledWith({
        where: { memberId: 'member-1', status: { in: ['ACTIVE', 'PENDING_APPROVAL', 'WAITLISTED'] } },
        data: { status: 'DROPPED_OUT', waitlistedAt: null, rejectionReason: 'Cadastro excluído' },
      });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.catechesisEnrollment.updateMany.mock.invocationCallOrder[0],
      );
    });
  });

  describe('restore (BCAD-04)', () => {
    const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;

    it('restaura cadastro excluído no escopo e audita', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE, community: { deletedAt: null } });
      prisma.member.update.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      hierarchy.canManageMember.mockResolvedValue(true);

      await service.restore('member-1', coordinator);
      expect(prisma.member.findFirst.mock.calls[0][0].where).toEqual({ id: 'member-1', deletedAt: { not: null } });
      expect(prisma.member.update).toHaveBeenCalledWith({ where: { id: 'member-1' }, data: { deletedAt: null } });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ metadata: { restored: true } }));
    });

    it('fora do escopo → 403; anonimizado → 400', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE, community: { deletedAt: null } });
      hierarchy.canManageMember.mockResolvedValue(false);
      await expect(service.restore('member-1', coordinator)).rejects.toBeInstanceOf(ForbiddenException);

      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ANONYMIZED, community: { deletedAt: null } });
      hierarchy.canManageMember.mockResolvedValue(true);
      await expect(service.restore('member-1', coordinator)).rejects.toThrow('anonimizado');
      expect(prisma.member.update).not.toHaveBeenCalled();
    });
  });

  describe('situação ANONYMIZED só pela ação Anonimizar (BCAD-12)', () => {
    const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;

    it('POST com status ANONYMIZED → 400, nada consultado nem gravado', async () => {
      await expect(
        service.create({ fullName: 'Ana', communityId: 'community-1', status: MemberStatus.ANONYMIZED } as any, coordinator),
      ).rejects.toThrow('Use a ação Anonimizar');
      expect(prisma.member.create).not.toHaveBeenCalled();
    });

    it('PATCH para ANONYMIZED e de ANONYMIZED para outra situação → 400', async () => {
      hierarchy.canManageMember.mockResolvedValue(true);

      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE });
      await expect(service.update('member-1', { status: MemberStatus.ANONYMIZED }, coordinator)).rejects.toThrow(
        'Use a ação Anonimizar',
      );

      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ANONYMIZED });
      await expect(service.update('member-1', { status: MemberStatus.ACTIVE }, coordinator)).rejects.toThrow(
        'Cadastro anonimizado não pode mudar de situação',
      );
      expect(prisma.member.update).not.toHaveBeenCalled();
    });
  });

  describe('CPF com dígito verificador no cadastro e na edição (WPES-26)', () => {
    const coordinator = { id: 'coord-1', role: UserRole.COMMUNITY_COORDINATOR } as any;

    it('POST com CPF de dígito errado → 400 antes de consultar o banco', async () => {
      await expect(
        service.create({ fullName: 'Ana', communityId: 'community-1', cpf: '529.982.247-26' } as any, coordinator),
      ).rejects.toThrow('CPF inválido');
      expect(prisma.member.findFirst).not.toHaveBeenCalled();
      expect(prisma.member.create).not.toHaveBeenCalled();
    });

    it('PATCH com CPF NOVO inválido → 400; nada gravado', async () => {
      hierarchy.canManageMember.mockResolvedValue(true);
      prisma.member.findFirst.mockResolvedValue({ id: 'member-1', status: MemberStatus.ACTIVE, cpf: '52998224725' });
      await expect(service.update('member-1', { cpf: '111.111.111-11' }, coordinator)).rejects.toThrow('CPF inválido');
      expect(prisma.member.update).not.toHaveBeenCalled();
    });
  });
});
