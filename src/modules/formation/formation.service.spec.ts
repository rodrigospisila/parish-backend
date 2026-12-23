import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { FormationService } from './formation.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';
import { PdfService } from '../pdf/pdf.service';

describe('FormationService (3.4)', () => {
  let service: FormationService;
  let prisma: any;

  const coord = { id: 'u1', role: UserRole.PARISH_ADMIN, parishId: 'p1' } as any;

  beforeEach(async () => {
    prisma = {
      formationTrack: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
      formationCourse: { findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn().mockResolvedValue({ id: 'cur9' }) },
      formationEnrollment: {
        findUnique: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({ id: 'en1' }),
      },
      member: { findFirst: jest.fn() },
      community: { findUnique: jest.fn().mockResolvedValue(null) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FormationService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: {} },
        { provide: AuditService, useValue: { log: jest.fn() } },
        { provide: PdfService, useValue: { renderTableDocument: jest.fn() } },
      ],
    }).compile();
    service = module.get<FormationService>(FormationService);
  });

  describe('checkPrerequisite', () => {
    beforeEach(() => prisma.member.findFirst.mockResolvedValue({ id: 'm1' }));

    it('membro fora do escopo de quem consulta → 404, sem ler cursos', async () => {
      prisma.member.findFirst.mockResolvedValue(null);
      await expect(service.checkPrerequisite('m-outra', 'Ministro', coord)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.formationCourse.findMany).not.toHaveBeenCalled();
    });

    it('sem escopo resolvido (usuário sem paróquia/comunidade) → 404', async () => {
      const semEscopo = { id: 'u9', role: UserRole.PASTORAL_COORDINATOR } as any;
      await expect(service.checkPrerequisite('m1', 'Ministro', semEscopo)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('cursos exigidos só da paróquia do membro', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([]);
      await service.checkPrerequisite('m1', 'Ministro', coord);
      expect(prisma.formationCourse.findMany.mock.calls[0][0].where).toMatchObject({ parishId: 'p1', requiredForRole: 'Ministro' });
    });

    it('apto quando nenhum curso é exigido para a função', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([]);
      await expect(service.checkPrerequisite('m1', 'Leitor', coord)).resolves.toEqual({
        eligible: true,
        missing: [],
      });
    });

    it('inapto quando falta curso exigido (não concluído)', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([{ id: 'cur1', name: 'Curso MESC', validityMonths: 12 }]);
      prisma.formationEnrollment.findUnique.mockResolvedValue(null);

      const res = await service.checkPrerequisite('m1', 'Ministro', coord);
      expect(res.eligible).toBe(false);
      expect(res.missing).toContain('Curso MESC');
    });

    it('inapto quando a formação exigida está vencida', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([{ id: 'cur1', name: 'Curso MESC', validityMonths: 12 }]);
      prisma.formationEnrollment.findUnique.mockResolvedValue({
        status: 'COMPLETED',
        expiresAt: new Date(Date.now() - 1000),
      });

      const res = await service.checkPrerequisite('m1', 'Ministro', coord);
      expect(res.eligible).toBe(false);
    });

    it('apto quando a formação exigida está concluída e válida', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([{ id: 'cur1', name: 'Curso MESC', validityMonths: 12 }]);
      prisma.formationEnrollment.findUnique.mockResolvedValue({
        status: 'COMPLETED',
        expiresAt: new Date(Date.now() + 1000000),
      });

      const res = await service.checkPrerequisite('m1', 'Ministro', coord);
      expect(res.eligible).toBe(true);
    });
  });

  describe('complete — validade', () => {
    it('define expiresAt = conclusão + validityMonths', async () => {
      prisma.formationEnrollment.findUnique.mockResolvedValue({
        id: 'en1',
        course: { parishId: 'p1', validityMonths: 24 },
      });
      prisma.formationEnrollment.update.mockImplementation(({ data }: any) => data);

      const res: any = await service.complete('en1', { date: '2026-06-15T12:00:00' }, coord);
      expect(res.status).toBe('COMPLETED');
      // 2026-06 + 24 meses = 2028-06
      expect(new Date(res.expiresAt).getFullYear()).toBe(2028);
      expect(new Date(res.expiresAt).getMonth()).toBe(new Date(res.completedAt).getMonth());
    });

    it("data civil ao meio-dia de Brasília; 'abc' ou futura → 400 (antes 500/aceitava)", async () => {
      prisma.formationEnrollment.findUnique.mockResolvedValue({ id: 'en1', course: { parishId: 'p1', validityMonths: null } });
      prisma.formationEnrollment.update.mockImplementation(({ data }: any) => data);
      const res: any = await service.complete('en1', { date: '2026-06-15' }, coord);
      expect(res.completedAt.toISOString()).toBe('2026-06-15T15:00:00.000Z');
      await expect(service.complete('en1', { date: 'abc' }, coord)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.complete('en1', { date: '2999-01-01' }, coord)).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('B64 — cadastro de trilha e curso', () => {
    it('sem nome ou com validade inválida → 400, nada gravado', async () => {
      await expect(service.createTrack({ name: '' }, coord)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.createCourse({ name: '' }, coord)).rejects.toBeInstanceOf(BadRequestException);
      await expect(service.createCourse({ name: 'Ministros', validityMonths: 'abc' as any }, coord)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.formationCourse.create).not.toHaveBeenCalled();
    });
  });

  describe('listagens de apoio à UI', () => {
    it('listTracks restringe à paróquia do usuário', async () => {
      await service.listTracks(coord);
      expect(prisma.formationTrack.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { deletedAt: null, parishId: 'p1' } }),
      );
    });

    it('listEnrollments valida o escopo do curso antes de listar', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'outra-paroquia' });
      await expect(service.listEnrollments('cur1', coord)).rejects.toThrow('Curso fora do seu escopo');
    });

    it('listEnrollments devolve inscrições do curso em escopo', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      await service.listEnrollments('cur1', coord);
      expect(prisma.formationEnrollment.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { courseId: 'cur1' } }),
      );
    });
  });

  // A14 — usuário sem parishId (diocesano, coordenador sem paróquia) não vê o país inteiro
  describe('escopo das listagens (A14)', () => {
    const diocesanNoScope = { id: 'd0', role: UserRole.DIOCESAN_ADMIN } as any;
    const diocesan = { id: 'd1u', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any;

    it('diocesano sem diocese → trilhas, cursos e pendências vazios, sem consulta', async () => {
      await expect(service.listTracks(diocesanNoScope)).resolves.toEqual([]);
      await expect(service.listCourses(diocesanNoScope)).resolves.toEqual([]);
      await expect(service.getPendingOrExpired(diocesanNoScope)).resolves.toEqual([]);
      expect(prisma.formationTrack.findMany).not.toHaveBeenCalled();
      expect(prisma.formationCourse.findMany).not.toHaveBeenCalled();
      expect(prisma.formationEnrollment.findMany).not.toHaveBeenCalled();
    });

    it('diocesano vê só a própria diocese', async () => {
      prisma.formationCourse.findMany.mockResolvedValue([]);
      await service.listTracks(diocesan);
      await service.listCourses(diocesan);
      await service.getPendingOrExpired(diocesan);
      expect(prisma.formationTrack.findMany.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        parish: { dioceseId: 'd1' },
      });
      expect(prisma.formationCourse.findMany.mock.calls[0][0].where).toEqual({
        deletedAt: null,
        parish: { dioceseId: 'd1' },
      });
      expect(prisma.formationEnrollment.findMany.mock.calls[0][0].where.course).toEqual({
        parish: { dioceseId: 'd1' },
      });
    });

    it('coordenador sem paróquia e sem comunidade → vazio', async () => {
      const lost = { id: 'u20', role: UserRole.PASTORAL_COORDINATOR } as any;
      await expect(service.getPendingOrExpired(lost)).resolves.toEqual([]);
      expect(prisma.formationEnrollment.findMany).not.toHaveBeenCalled();
    });

    it('coordenador sem parishId usa a paróquia da própria comunidade', async () => {
      prisma.community.findUnique.mockResolvedValue({ parishId: 'p9' });
      const coordNoParish = {
        id: 'u21',
        role: UserRole.PASTORAL_COORDINATOR,
        communityId: 'c9',
        coordinatedPastoralIds: ['cp-lit'],
      } as any;
      await service.getPendingOrExpired(coordNoParish);
      expect(prisma.formationEnrollment.findMany.mock.calls[0][0].where.course).toEqual({ parishId: 'p9' });
    });

    it('RB-ESCALAS-01: coordenador de pastoral só vê inscrições de membros das pastorais que coordena', async () => {
      const pastoralCoord = {
        id: 'u7',
        role: UserRole.PASTORAL_COORDINATOR,
        parishId: 'p1',
        coordinatedPastoralIds: ['cp-lit'],
      } as any;
      const memberFilter = {
        pastoralMemberships: {
          some: {
            isActive: true,
            OR: [
              { communityPastoralId: { in: ['cp-lit'] } },
              { pastoralGroup: { communityPastoralId: { in: ['cp-lit'] } } },
            ],
          },
        },
      };
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      await service.listEnrollments('cur1', pastoralCoord);
      expect(prisma.formationEnrollment.findMany.mock.calls[0][0].where).toEqual({ courseId: 'cur1', member: memberFilter });

      await service.getPendingOrExpired(pastoralCoord);
      expect(prisma.formationEnrollment.findMany.mock.calls[1][0].where).toMatchObject({
        course: { parishId: 'p1' },
        member: memberFilter,
      });
    });

    it('RB-ESCALAS-01: coordenador de pastoral sem pastoral coordenada → listas de inscrições vazias', async () => {
      const semPastoral = { id: 'u8', role: UserRole.PASTORAL_COORDINATOR, parishId: 'p1', coordinatedPastoralIds: [] } as any;
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      await expect(service.listEnrollments('cur1', semPastoral)).resolves.toEqual([]);
      await expect(service.getPendingOrExpired(semPastoral)).resolves.toEqual([]);
      expect(prisma.formationEnrollment.findMany).not.toHaveBeenCalled();
    });

    it('SYSTEM_ADMIN sem filtro de paróquia', async () => {
      await service.listTracks({ id: 's', role: UserRole.SYSTEM_ADMIN } as any);
      expect(prisma.formationTrack.findMany.mock.calls[0][0].where).toEqual({ deletedAt: null });
    });
  });
  describe('ids do body (enroll/createCourse)', () => {
    it('enroll: membro de outra paróquia não é inscrito (404, nada gravado)', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      prisma.member.findFirst.mockResolvedValue(null);
      await expect(service.enroll('cur1', 'm-alheio', coord)).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.member.findFirst.mock.calls[0][0].where).toEqual({
        id: 'm-alheio',
        deletedAt: null,
        OR: [
          { community: { parishId: 'p1' } },
          { communityLinks: { some: { isActive: true, community: { parishId: 'p1' } } } },
        ],
      });
      expect(prisma.formationEnrollment.upsert).not.toHaveBeenCalled();
    });

    it('enroll: membro da paróquia do curso é inscrito', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      prisma.member.findFirst.mockResolvedValue({ id: 'm1' });
      await service.enroll('cur1', 'm1', coord);
      expect(prisma.formationEnrollment.upsert).toHaveBeenCalled();
    });

    it('createCourse: trilha de outra paróquia é recusada; da própria, aceita', async () => {
      prisma.formationTrack.findFirst.mockResolvedValue(null);
      await expect(service.createCourse({ name: 'MESC', trackId: 'tr-alheia' }, coord)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.formationTrack.findFirst.mock.calls[0][0].where).toEqual({
        id: 'tr-alheia',
        parishId: 'p1',
        deletedAt: null,
      });
      expect(prisma.formationCourse.create).not.toHaveBeenCalled();

      prisma.formationTrack.findFirst.mockResolvedValue({ id: 'tr1' });
      await service.createCourse({ name: 'MESC', trackId: 'tr1' }, coord);
      expect(prisma.formationCourse.create).toHaveBeenCalled();
    });
  });

  describe('correção do catálogo e das inscrições (WPAS-13)', () => {
    it('updateCourse: trilha de outra paróquia → 400; null tira o curso da trilha', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      prisma.formationCourse.update = jest.fn().mockResolvedValue({ id: 'cur1' });
      prisma.formationTrack.findFirst.mockResolvedValue(null);
      await expect(service.updateCourse('cur1', { trackId: 'tr-alheia' }, coord)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.formationCourse.update).not.toHaveBeenCalled();

      await service.updateCourse('cur1', { trackId: null, validityMonths: null, name: ' MESC ' }, coord);
      expect(prisma.formationCourse.update.mock.calls[0][0].data).toEqual({ trackId: null, validityMonths: null, name: 'MESC' });
    });

    it('curso de outra paróquia → 403', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p2' });
      await expect(service.updateCourse('cur1', { name: 'X' }, coord)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('removeCourse com inscritos → 409; sem inscritos, exclusão lógica', async () => {
      prisma.formationCourse.findFirst.mockResolvedValue({ id: 'cur1', parishId: 'p1' });
      prisma.formationCourse.update = jest.fn().mockResolvedValue({ id: 'cur1' });
      prisma.formationEnrollment.count = jest.fn().mockResolvedValue(2);
      await expect(service.removeCourse('cur1', coord)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.formationCourse.update).not.toHaveBeenCalled();

      prisma.formationEnrollment.count.mockResolvedValue(0);
      await expect(service.removeCourse('cur1', coord)).resolves.toEqual({ id: 'cur1', removed: true });
      expect(prisma.formationCourse.update).toHaveBeenCalledWith({ where: { id: 'cur1' }, data: { deletedAt: expect.any(Date) } });
    });

    it('removeEnrollment: concluída → 400; pendente é retirada', async () => {
      prisma.formationEnrollment.deleteMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.formationEnrollment.findUnique.mockResolvedValue({ id: 'en1', status: 'COMPLETED', course: { parishId: 'p1' } });
      await expect(service.removeEnrollment('en1', coord)).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.formationEnrollment.deleteMany).not.toHaveBeenCalled();

      prisma.formationEnrollment.findUnique.mockResolvedValue({ id: 'en1', status: 'ENROLLED', course: { parishId: 'p1' } });
      await expect(service.removeEnrollment('en1', coord)).resolves.toEqual({ id: 'en1', removed: true });
    });

    it('reopenEnrollment: certificado já emitido → 409; sem certificado volta a inscrito', async () => {
      prisma.formationEnrollment.updateMany = jest.fn().mockResolvedValue({ count: 1 });
      prisma.formationEnrollment.findUnique.mockResolvedValue({
        id: 'en1',
        status: 'COMPLETED',
        certificateIssuedAt: new Date(),
        course: { parishId: 'p1' },
      });
      await expect(service.reopenEnrollment('en1', coord)).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.formationEnrollment.updateMany).not.toHaveBeenCalled();

      prisma.formationEnrollment.findUnique.mockResolvedValue({
        id: 'en1',
        status: 'COMPLETED',
        certificateIssuedAt: null,
        course: { parishId: 'p1' },
      });
      await service.reopenEnrollment('en1', coord);
      expect(prisma.formationEnrollment.updateMany).toHaveBeenCalledWith({
        where: { id: 'en1', status: 'COMPLETED', certificateIssuedAt: null },
        data: { status: 'ENROLLED', completedAt: null, expiresAt: null },
      });
    });

    it('BESC-20: diocesano age sobre curso da própria diocese; de outra diocese → 403', async () => {
      const diocesan = { id: 'd1u', role: UserRole.DIOCESAN_ADMIN, dioceseId: 'd1' } as any;
      prisma.parish = { findFirst: jest.fn().mockResolvedValue({ id: 'p1' }) };
      prisma.formationEnrollment.findUnique.mockResolvedValue({ id: 'en1', memberId: 'm1', course: { parishId: 'p1', validityMonths: null } });
      prisma.formationEnrollment.update.mockImplementation(({ data }: any) => data);
      await expect(service.complete('en1', {}, diocesan)).resolves.toMatchObject({ status: 'COMPLETED' });
      expect(prisma.parish.findFirst).toHaveBeenCalledWith({ where: { id: 'p1', dioceseId: 'd1' }, select: { id: true } });

      prisma.parish.findFirst.mockResolvedValue(null);
      await expect(service.complete('en1', {}, diocesan)).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('BESC-20: coordenador de pastoral só conclui formação de membro das pastorais que coordena', async () => {
      const pastoralCoord = {
        id: 'u7',
        role: UserRole.PASTORAL_COORDINATOR,
        parishId: 'p1',
        coordinatedPastoralIds: ['cp-lit'],
      } as any;
      prisma.pastoralMember = { findFirst: jest.fn().mockResolvedValue(null) };
      prisma.formationEnrollment.findUnique.mockResolvedValue({ id: 'en1', memberId: 'm-outra', course: { parishId: 'p1', validityMonths: null } });
      prisma.formationEnrollment.update.mockImplementation(({ data }: any) => data);
      await expect(service.complete('en1', {}, pastoralCoord)).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.formationEnrollment.update).not.toHaveBeenCalled();
      expect(prisma.pastoralMember.findFirst.mock.calls[0][0].where).toEqual({
        memberId: 'm-outra',
        isActive: true,
        OR: [
          { communityPastoralId: { in: ['cp-lit'] } },
          { pastoralGroup: { communityPastoralId: { in: ['cp-lit'] } } },
        ],
      });

      prisma.pastoralMember.findFirst.mockResolvedValue({ id: 'pm1' });
      await expect(service.complete('en1', {}, pastoralCoord)).resolves.toMatchObject({ status: 'COMPLETED' });
    });

    it('trilha: só a paróquia edita; excluir solta os cursos dela', async () => {
      const communityCoord = { id: 'u5', role: UserRole.COMMUNITY_COORDINATOR, parishId: 'p1' } as any;
      await expect(service.updateTrack('tr1', { name: 'X' }, communityCoord)).rejects.toBeInstanceOf(ForbiddenException);

      prisma.formationTrack.findFirst.mockResolvedValue({ id: 'tr1', parishId: 'p1' });
      prisma.formationTrack.update = jest.fn().mockReturnValue('upd-track');
      prisma.formationCourse.updateMany = jest.fn().mockReturnValue('upd-courses');
      prisma.$transaction = jest.fn().mockResolvedValue([]);
      await service.removeTrack('tr1', coord);
      expect(prisma.formationCourse.updateMany).toHaveBeenCalledWith({ where: { trackId: 'tr1' }, data: { trackId: null } });
      expect(prisma.$transaction).toHaveBeenCalledWith(['upd-courses', 'upd-track']);
    });
  });
});
