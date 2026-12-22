import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { SendOtpDto } from './dto/send-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { LogoutDto } from './dto/logout.dto';
import { VerifyPasswordDto } from './dto/verify-password.dto';
import { ChangePasswordDto } from '../users/dto/change-password.dto';
import { UpdateMyCommunityDto } from '../users/dto/update-my-community.dto';

/**
 * Contrato do app 1.2.0 (já distribuído) com as rotas de acesso — CAPP-12.
 * O ValidationPipe global usa whitelist + forbidNonWhitelisted: tirar ou
 * renomear num DTO um campo que o app ainda manda vira 400 para todos os
 * aparelhos. Cada corpo abaixo é o que o app envia hoje
 * (parish-mobile/src/services/authService.ts e app/(auth)/register.tsx).
 */
const errorsOf = async (dto: new () => object, body: Record<string, unknown>) => {
  const errors = await validate(plainToInstance(dto, body), { whitelist: true, forbidNonWhitelisted: true });
  return errors.map((error) => `${error.property}: ${Object.values(error.constraints ?? {}).join(', ')}`);
};

describe('Contrato do app 1.2.0 (rotas de acesso)', () => {
  it.each<[string, new () => object, Record<string, unknown>]>([
    [
      'POST /auth/register (phone cru é mantido só por causa do app — o servidor o ignora)',
      RegisterDto,
      {
        name: 'Maria da Silva',
        email: 'maria@exemplo.com',
        password: 'senha-segura-1',
        phone: '(42) 99999-8888',
        verifiedPhoneToken: 'token-do-otp',
        consentGiven: true,
      },
    ],
    ['POST /auth/login (e-mail)', LoginDto, { email: 'maria@exemplo.com', password: 'senha-segura-1' }],
    ['POST /auth/login (celular)', LoginDto, { phone: '42999998888', password: 'senha-segura-1' }],
    ['POST /auth/forgot-password (e-mail)', ForgotPasswordDto, { email: 'maria@exemplo.com' }],
    ['POST /auth/forgot-password (celular no campo e-mail)', ForgotPasswordDto, { email: '42999998888' }],
    ['POST /auth/reset-password', ResetPasswordDto, { token: 'a'.repeat(64), newPassword: 'senha-nova-1' }],
    ['POST /auth/otp/send', SendOtpDto, { phone: '42999998888' }],
    ['POST /auth/otp/verify', VerifyOtpDto, { phone: '42999998888', code: '123456' }],
    ['POST /auth/logout', LogoutDto, { refreshToken: 'r', pushToken: 'ExponentPushToken[x]' }],
    ['POST /auth/password/verify', VerifyPasswordDto, { password: 'senha-segura-1' }],
    ['POST /users/:id/change-password', ChangePasswordDto, { currentPassword: 'senha-1', newPassword: 'senha-nova-1' }],
    ['PATCH /users/me/community', UpdateMyCommunityDto, { communityId: 'c1', consentGiven: true }],
  ])('%s continua aceito', async (_route, dto, body) => {
    expect(await errorsOf(dto, body)).toEqual([]);
  });

  it('mensagens de validação das rotas de acesso saem em português', async () => {
    expect(await errorsOf(ChangePasswordDto, { currentPassword: 'senha-1', newPassword: 'curta' })).toEqual([
      'newPassword: A nova senha deve ter no mínimo 8 caracteres',
    ]);
    expect(await errorsOf(ResetPasswordDto, { token: '', newPassword: 'senha-nova-1' })).toEqual([
      'token: Informe o código de redefinição',
    ]);
  });
});
