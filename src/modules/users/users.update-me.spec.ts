import { BadRequestException, ConflictException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { UsersService } from './users.service';

/**
 * WACE-10: PATCH /users/me — a própria pessoa corrige nome, e-mail e celular.
 * Trocar e-mail ou celular exige a senha atual; o celular só entra
 * verificado por SMS.
 */
describe('UsersService.updateMe (WACE-10)', () => {
  let prisma: any;
  let audit: { log: jest.Mock };
  let security: { assertPassword: jest.Mock; notifyAccountChange: jest.Mock };
  let otp: { decodeVerifiedPhoneToken: jest.Mock };
  let service: UsersService;

  const current = {
    id: 'u1',
    email: 'tel-5542999998888@sem-email.parish.invalid',
    name: 'Maria',
    phone: '+5542999998888',
    role: UserRole.FAITHFUL,
    anonymizedAt: null,
  };

  beforeEach(() => {
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(current),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({ id: 'u1' }),
      },
      member: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
    audit = { log: jest.fn().mockResolvedValue(undefined) };
    security = { assertPassword: jest.fn().mockResolvedValue(undefined), notifyAccountChange: jest.fn() };
    otp = { decodeVerifiedPhoneToken: jest.fn().mockReturnValue('+5542988887777') };
    service = new UsersService(prisma, {} as any, audit as any, security as any, otp as any);
    jest.spyOn(service, 'findMe').mockResolvedValue({ id: 'u1' } as any);
  });

  it('corrige só o nome sem pedir a senha', async () => {
    await service.updateMe('u1', { name: '  Maria   Aparecida ' });

    expect(security.assertPassword).not.toHaveBeenCalled();
    expect(prisma.user.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: { name: 'Maria Aparecida' }, select: { id: true } });
    expect(security.notifyAccountChange).not.toHaveBeenCalled();
    // O nome do cadastro de membro (registro da paróquia) não muda por aqui
    expect(prisma.member.updateMany).not.toHaveBeenCalled();
  });

  it('cadastra um e-mail de verdade com a senha atual e registra na auditoria', async () => {
    await service.updateMe('u1', { email: 'Maria@Exemplo.com', currentPassword: 'senha-certa' }, { ip: '10.0.0.1' });

    expect(security.assertPassword).toHaveBeenCalledWith('u1', 'senha-certa', { ip: '10.0.0.1' });
    expect(prisma.user.update.mock.calls[0][0].data).toEqual({ email: 'maria@exemplo.com' });
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ entity: 'User', entityId: 'u1', metadata: { changedFields: ['email'], selfService: true } }));
    // ADIZ-08: o cadastro de membro da conta recebe o e-mail novo (dízimo lê Member.email)
    expect(prisma.member.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', deletedAt: null }, data: { email: 'maria@exemplo.com' } });
  });

  it('trocar e-mail sem a senha atual: 400 e nada muda', async () => {
    await expect(service.updateMe('u1', { email: 'maria@exemplo.com' })).rejects.toThrow('senha atual');
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('e-mail de outra conta: 409', async () => {
    prisma.user.findFirst.mockResolvedValue({ id: 'outra' });
    await expect(service.updateMe('u1', { email: 'joao@exemplo.com', currentPassword: 'x' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('não aceita o domínio técnico como e-mail', async () => {
    await expect(
      service.updateMe('u1', { email: 'tel-1@sem-email.parish.invalid', currentPassword: 'x' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('celular novo só pelo token do SMS, com a senha atual', async () => {
    await service.updateMe('u1', { verifiedPhoneToken: 'tok', currentPassword: 'senha-certa' });

    expect(otp.decodeVerifiedPhoneToken).toHaveBeenCalledWith('tok');
    expect(prisma.user.update.mock.calls[0][0].data).toEqual({ phone: '+5542988887777' });
    expect(prisma.member.updateMany).toHaveBeenCalledWith({ where: { userId: 'u1', deletedAt: null }, data: { phone: '+5542988887777' } });
    expect(security.notifyAccountChange).toHaveBeenCalled();
  });

  it('celular já usado por outra conta: 409', async () => {
    prisma.user.findUnique.mockImplementation(async ({ where }: any) => (where.phone ? { id: 'outra' } : current));
    await expect(service.updateMe('u1', { verifiedPhoneToken: 'tok', currentPassword: 'x' })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
