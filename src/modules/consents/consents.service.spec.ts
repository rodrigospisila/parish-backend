import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { ConsentType, UserRole } from '@prisma/client';
import { ConsentsService } from './consents.service';
import { PrismaService } from '../../database/prisma.service';
import { HierarchyService } from '../../common/hierarchy.service';
import { AuditService } from '../../common/audit.service';

describe('ConsentsService (LGPD - Fase 1)', () => {
  let service: ConsentsService;
  let prisma: any;
  let hierarchy: { canManageMember: jest.Mock };
  let audit: { log: jest.Mock };

  beforeEach(async () => {
    prisma = {
      member: { findFirst: jest.fn(), update: jest.fn() },
      consent: { findMany: jest.fn(), findFirst: jest.fn(), upsert: jest.fn() },
    };
    hierarchy = { canManageMember: jest.fn() };
    audit = { log: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ConsentsService,
        { provide: PrismaService, useValue: prisma },
        { provide: HierarchyService, useValue: hierarchy },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();

    service = module.get<ConsentsService>(ConsentsService);
  });

  describe('setConsent (controle de acesso)', () => {
    it('permite o próprio titular alterar seu consentimento', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'u1', responsible: null });
      prisma.consent.upsert.mockResolvedValue({ id: 'c1', policyVersion: '2026-07-14' });

      await service.setConsent('m1', ConsentType.COMMUNICATIONS, false, {
        id: 'u1',
        role: UserRole.FAITHFUL,
      } as any);

      expect(prisma.consent.upsert).toHaveBeenCalled();
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'CONSENT_CHANGE' }),
      );
    });

    it('permite o responsável legal (menor) alterar o consentimento', async () => {
      prisma.member.findFirst.mockResolvedValue({
        id: 'm1',
        userId: null,
        responsibleId: 'm-resp',
        responsible: { userId: 'u-guardian' },
      });
      prisma.consent.upsert.mockResolvedValue({ id: 'c1' });

      await service.setConsent('m1', ConsentType.IMAGE_USE, true, {
        id: 'u-guardian',
        role: UserRole.FAITHFUL,
      } as any);

      expect(prisma.consent.upsert).toHaveBeenCalled();
    });

    it('nega terceiro sem escopo hierárquico', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'outro', responsible: null });
      hierarchy.canManageMember.mockResolvedValue(false);

      await expect(
        service.setConsent('m1', ConsentType.DATA_PROCESSING, true, {
          id: 'intruso',
          role: UserRole.FAITHFUL,
        } as any),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('BENT-06: gestão não concede consentimento de quem tem conta, mas registra a revogação', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'u-fiel', responsible: null });
      hierarchy.canManageMember.mockResolvedValue(true);
      prisma.consent.upsert.mockResolvedValue({ id: 'c1' });
      const coordinator = { id: 'u-coord', role: UserRole.COMMUNITY_COORDINATOR } as any;

      await expect(service.setConsent('m1', ConsentType.COMMUNICATIONS, true, coordinator)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.consent.upsert).not.toHaveBeenCalled();

      await service.setConsent('m1', ConsentType.COMMUNICATIONS, false, coordinator);
      expect(prisma.consent.upsert).toHaveBeenCalled();
    });

    it('BENT-06: cadastro sem conta segue com o consentimento registrado pela secretaria', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: null, responsible: null });
      hierarchy.canManageMember.mockResolvedValue(true);
      prisma.consent.upsert.mockResolvedValue({ id: 'c1' });

      await service.setConsent('m1', ConsentType.IMAGE_USE, true, { id: 'u-sec', role: UserRole.PARISH_ADMIN } as any);
      expect(prisma.consent.upsert).toHaveBeenCalled();
    });

    it('espelha DATA_PROCESSING no flag legado consentGiven do Member', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'u1', responsible: null });
      prisma.consent.upsert.mockResolvedValue({ id: 'c1' });

      await service.setConsent('m1', ConsentType.DATA_PROCESSING, true, {
        id: 'u1',
        role: UserRole.FAITHFUL,
      } as any);

      expect(prisma.member.update).toHaveBeenCalledWith({
        where: { id: 'm1' },
        data: { consentGiven: true, consentDate: expect.any(Date) },
      });
    });
  });

  describe('getMemberConsents (WACE-03: a tela mostra o que o sistema aplica)', () => {
    it('sem registro: comunicações autorizadas, dados pelo aceite legado, imagem não — todos implicit', async () => {
      const consentDate = new Date('2026-08-01T12:00:00Z');
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'u1', responsible: null, consentGiven: true, consentDate });
      prisma.consent.findMany.mockResolvedValue([]);

      const rows = await service.getMemberConsents('m1', { id: 'u1', role: UserRole.FAITHFUL } as any);
      const byType = Object.fromEntries(rows.map((row: any) => [row.type, row]));

      expect(byType[ConsentType.COMMUNICATIONS]).toEqual(expect.objectContaining({ granted: true, implicit: true }));
      expect(byType[ConsentType.DATA_PROCESSING]).toEqual(
        expect.objectContaining({ granted: true, implicit: true, grantedAt: consentDate }),
      );
      expect(byType[ConsentType.IMAGE_USE]).toEqual(expect.objectContaining({ granted: false, implicit: true }));
    });

    it('registro explícito prevalece (revogação de comunicações aparece como não autorizada)', async () => {
      prisma.member.findFirst.mockResolvedValue({ id: 'm1', userId: 'u1', responsible: null, consentGiven: false });
      prisma.consent.findMany.mockResolvedValue([
        { id: 'c1', memberId: 'm1', type: ConsentType.COMMUNICATIONS, granted: false, revokedAt: new Date() },
      ]);

      const rows = await service.getMemberConsents('m1', { id: 'u1', role: UserRole.FAITHFUL } as any);
      const byType = Object.fromEntries(rows.map((row: any) => [row.type, row]));

      expect(byType[ConsentType.COMMUNICATIONS]).toEqual(expect.objectContaining({ granted: false, implicit: false }));
      expect(byType[ConsentType.DATA_PROCESSING]).toEqual(expect.objectContaining({ granted: false, implicit: true }));
    });
  });

  describe('allowsNonEssentialComms (opt-out)', () => {
    it('padrão é permitir quando não há registro explícito', async () => {
      prisma.consent.findFirst.mockResolvedValue(null);
      await expect(service.allowsNonEssentialComms('u1')).resolves.toBe(true);
    });

    it('bloqueia quando o consentimento de comunicações foi revogado', async () => {
      prisma.consent.findFirst.mockResolvedValue({ granted: false });
      await expect(service.allowsNonEssentialComms('u1')).resolves.toBe(false);
    });
  });
});
