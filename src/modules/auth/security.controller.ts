import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Ip, Param, Post, Request, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { JwtAuthGuard } from './guards/jwt-auth.guard';
import { RolesGuard } from './guards/roles.guard';
import { Roles } from './decorators/roles.decorator';
import { AuthService } from './auth.service';
import { SessionSecurityService } from './session-security.service';
import { UserThrottlerGuard } from './guards/app-throttler.guard';
import { RegenerateBackupCodesDto } from './dto/regenerate-backup-codes.dto';

const metaFrom = (headers: Record<string, string | undefined>, ip: string) => ({
  ip,
  userAgent: headers['user-agent'] ?? null,
  deviceId: headers['x-device-id'] ?? null,
  deviceName: headers['x-device-name'] ?? null,
});

/**
 * Segundo fator, dispositivos e atividade da conta (D4.7).
 * `@Throttle` só limita onde o `ThrottlerGuard` está aplicado — por isso ele
 * acompanha cada rota que confere código ou senha.
 */
@Controller('auth')
export class SecurityController {
  constructor(
    private readonly authService: AuthService,
    private readonly security: SessionSecurityService,
  ) {}

  /** Segunda etapa do login quando o 2FA está ativo. */
  @Post('2fa/login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  twoFactorLogin(@Body() body: { challengeToken: string; code: string }, @Headers() headers: Record<string, string | undefined>, @Ip() ip: string) {
    return this.authService.twoFactorLogin(String(body?.challengeToken ?? ''), String(body?.code ?? ''), metaFrom(headers, ip));
  }

  @Get('2fa/status')
  @UseGuards(JwtAuthGuard)
  status(@Request() req: any) {
    return this.security.status(req.user.id);
  }

  @Post('2fa/setup')
  @UseGuards(JwtAuthGuard, ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  setup(@Request() req: any) {
    // A sessão que gerou o QR conta como prova de recência no enable (#38)
    return this.security.setup(req.user.id, req.user.sessionId ?? null);
  }

  /**
   * Ativa o 2FA; as outras sessões caem e o chamador recebe tokens novos.
   * Exige a senha atual (`password`) ou um login com senha de até 15 min
   * (M5; #38) — ou, em sessão sem a claim `at`, o QR gerado nesta sessão há
   * até 15 min: só o access token não basta para trancar o titular fora da
   * conta. Freio por USUÁRIO (#42) e falhas de senha no freio da conta.
   */
  @Post('2fa/enable')
  @UseGuards(JwtAuthGuard, UserThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async enable(@Body() body: { code: string; password?: string }, @Request() req: any, @Ip() ip: string) {
    await this.security.assertRecentAuth(req.user, body?.password ? String(body.password) : null, { ip });
    const result = await this.security.enable(req.user.id, String(body?.code ?? ''));
    // Acabou de provar a senha e o autenticador: a sessão nova conta como login recente
    const tokens = await this.authService.reissueSession(req.user.id);
    return { ...result, ...tokens };
  }

  /** Desativa o 2FA (senha + código). Freio por USUÁRIO e falhas de senha no freio da conta, como no enable. */
  @Post('2fa/disable')
  @UseGuards(JwtAuthGuard, UserThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  disable(@Body() body: { password: string; code: string }, @Request() req: any, @Ip() ip: string) {
    return this.security.disable(req.user.id, String(body?.password ?? ''), String(body?.code ?? ''), { ip });
  }

  /** Códigos de recuperação novos (senha + código); os antigos deixam de valer. Freio por usuário e no freio de senha da conta. */
  @Post('2fa/backup-codes')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, UserThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  regenerateBackupCodes(@Body() body: RegenerateBackupCodesDto, @Request() req: any, @Ip() ip: string) {
    return this.security.regenerateBackupCodes(req.user.id, body.password, body.code, { ip });
  }

  /** Administração redefine o 2FA de alguém abaixo dela no seu escopo (perdeu o celular). */
  @Post('2fa/reset/:userId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.PARISH_ADMIN)
  reset(@Param('userId') userId: string, @Request() req: any) {
    return this.security.resetByAdmin(req.user, userId);
  }

  @Get('devices')
  @UseGuards(JwtAuthGuard)
  devices(@Request() req: any, @Headers() headers: Record<string, string | undefined>, @Ip() ip: string) {
    return this.security.listDevices(req.user.id, metaFrom(headers, ip));
  }

  /** Esquece um aparelho e encerra as sessões; quem pediu (de outro aparelho) recebe tokens novos. */
  @Delete('devices/:id')
  @UseGuards(JwtAuthGuard)
  async forget(@Param('id') id: string, @Request() req: any, @Headers() headers: Record<string, string | undefined>, @Ip() ip: string) {
    const result = await this.security.forgetDevice(req.user.id, id, metaFrom(headers, ip));
    if (result.current) return result;
    const tokens = await this.authService.reissueSession(req.user.id, req.user.authTime ?? null);
    return { ...result, ...tokens };
  }

  @Get('activity')
  @UseGuards(JwtAuthGuard)
  activity(@Request() req: any) {
    return this.security.myActivity(req.user.id);
  }
}
