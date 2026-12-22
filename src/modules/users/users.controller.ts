import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Request,
  Res,
  UseInterceptors,
  UploadedFile,
  Query,
  NotFoundException,
  Ip,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { UpdateMyCommunityDto } from './dto/update-my-community.dto';
import { AcceptTermsDto } from './dto/accept-terms.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { UpdateMeDto } from './dto/update-me.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { Throttle } from '@nestjs/throttler';
import { UserThrottlerGuard } from '../auth/guards/app-throttler.guard';

@Controller('users')
@UseGuards(JwtAuthGuard, RolesGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly notificationsService: NotificationsService,
  ) {}

  @Post()
  @Roles(UserRole.SYSTEM_ADMIN, UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR)
  create(@Body() createUserDto: CreateUserDto, @Request() req) {
    return this.usersService.create(createUserDto, req.user);
  }

  /**
   * Lista de usuários do escopo. Sem @Roles de propósito: o service é a lista
   * explícita de papéis (negar por padrão) e responde 403 com mensagem clara
   * em pt-BR — o RolesGuard só devolveria "Forbidden resource" ao coordenador
   * de pastoral/voluntário/fiel. Sem `page`: lista (array) como antes; com
   * `page`: envelope paginado `{ items, total, page, pageSize }`. Filtros
   * opcionais: `role`, `isActive`, `communityId` (`none` = sem vínculo) e
   * ordem `sort`/`dir`.
   */
  @Get()
  findAll(
    @Request() req,
    @Query('q') q?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('role') role?: string,
    @Query('isActive') isActive?: string,
    @Query('communityId') communityId?: string,
    @Query('sort') sort?: string,
    @Query('dir') dir?: string,
  ) {
    return this.usersService.findAll(req.user, { q, page, pageSize, role, isActive, communityId, sort, dir });
  }

  /**
   * Retorna os dados completos do usuário autenticado (incluindo pastorais e roles).
   * IMPORTANTE: Esta rota deve vir ANTES de :id para não ser interpretada como parâmetro.
   */
  @Get('me')
  getMe(@Request() req) {
    return this.usersService.findMe(req.user.id);
  }

  /**
   * Correção dos próprios dados (nome, e-mail, celular) por qualquer conta.
   * Trocar e-mail ou celular exige `currentPassword`; celular só com
   * `verifiedPhoneToken` (SMS). Freio por usuário: a senha errada não vira
   * oráculo. Devolve o mesmo que GET /users/me. IMPORTANTE: antes de :id.
   */
  @Patch('me')
  @UseGuards(UserThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  updateMe(@Body() body: UpdateMeDto, @Request() req, @Ip() ip: string) {
    return this.usersService.updateMe(req.user.id, body, { ip });
  }

  /**
   * Endpoint para usuário atualizar sua própria comunidade.
   * Fiel/voluntário: troca a comunidade (vínculo aberto — decisão de produto).
   * Papéis de gestão: grava só o vínculo de fé; o escopo administrativo
   * (diocese/paróquia/comunidade) nunca muda por aqui (achado C3).
   * IMPORTANTE: Esta rota deve vir ANTES de :id para não ser interpretada como parâmetro
   */
  @Patch('me/community')
  updateMyCommunity(@Body() body: UpdateMyCommunityDto, @Request() req) {
    return this.usersService.updateMyCommunity(req.user.id, body.communityId, body.consentGiven);
  }

  /**
   * Registra (ou limpa, enviando pushToken: null) o token de push do dispositivo
   * do usuário logado. Usado pelo app mobile após o login/permissão concedida
   * e no logout. `platform` ('ios' | 'android', opcional — o app 1.2.0 não manda)
   * fica na conta: push de dízimo não vai ao iPhone (CAPP-10).
   * IMPORTANTE: Esta rota deve vir ANTES de :id para não ser interpretada como parâmetro
   */
  @Patch('me/push-token')
  updateMyPushToken(@Body() body: { pushToken: string | null; platform?: string }, @Request() req) {
    return this.notificationsService.registerPushToken(req.user.id, body.pushToken, body.platform);
  }

  /**
   * Exclusão da própria conta (autoatendimento). Sem @Roles: qualquer usuário
   * autenticado pode excluir a si mesmo. Exigido pela App Store e pela LGPD.
   * Corpo `{ password }` (senha atual — #25/#43); sem ela (app 1.1.0), só
   * com login de até 5 min. Freio por usuário: a senha errada não vira oráculo.
   * IMPORTANTE: deve vir ANTES de :id.
   */
  @Delete('me')
  @UseGuards(UserThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  deleteMe(@Body() body: DeleteAccountDto, @Request() req, @Ip() ip: string) {
    return this.usersService.deleteOwnAccount(req.user.id, {
      password: body?.password ?? null,
      authTime: req.user.authTime ?? null,
      ip,
    });
  }

  /**
   * Aceite dos termos de uso / política de privacidade vigentes (M3/M4). Sem
   * @Roles: toda conta aceita por si. O GET /users/me diz quando é preciso
   * (`termsAcceptanceRequired`). IMPORTANTE: antes de :id.
   */
  @Post('me/accept-terms')
  acceptTerms(@Body() body: AcceptTermsDto, @Request() req) {
    return this.usersService.acceptTerms(req.user.id, body?.version);
  }

  /** Foto de perfil do próprio usuário. IMPORTANTE: antes de :id. */
  @Post('me/avatar')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 3 * 1024 * 1024 } }))
  setMyAvatar(@UploadedFile() file: Express.Multer.File, @Request() req) {
    return this.usersService.setMyAvatar(req.user.id, file);
  }

  @Delete('me/avatar')
  removeMyAvatar(@Request() req) {
    return this.usersService.removeMyAvatar(req.user.id);
  }

  /** Foto de perfil de um usuário (qualquer autenticado — exibida em avatares). */
  @Get(':id/avatar')
  async avatar(@Param('id') id: string, @Query('optional') optional: string | undefined, @Res() res: Response) {
    // ?optional=1 (painel): sem foto responde 204 em vez de 404 — a ausência de
    // foto é o caso comum e o 404 sujava o console a cada avatar (achado B50).
    // Sem o parâmetro, segue 404 (contrato do app, que cai nas iniciais no onError).
    const file = await this.usersService.getAvatarFile(id).catch((err: unknown) => {
      if (optional === '1' && err instanceof NotFoundException) return null;
      throw err;
    });
    if (!file) {
      res.set({ 'Cache-Control': 'private, max-age=300' }).status(204).end();
      return;
    }
    res.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.buffer.length),
      // O cliente re-busca com ?t=<versão> após trocar a foto
      'Cache-Control': 'private, max-age=3600',
    });
    res.end(file.buffer);
  }

  /** Só o próprio usuário ou um gestor com escopo sobre ele (achado A11). */
  @Get(':id')
  findOne(@Param('id') id: string, @Request() req) {
    return this.usersService.findOne(id, req.user);
  }

  @Patch(':id')
  @Roles(UserRole.SYSTEM_ADMIN, UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR)
  update(@Param('id') id: string, @Body() updateUserDto: UpdateUserDto, @Request() req) {
    return this.usersService.update(id, updateUserDto, req.user);
  }

  /**
   * Remoção pela gestão: desativa e anonimiza (não apaga o registro), só sobre
   * papel estritamente inferior no escopo — nunca a própria conta nem um par (M34).
   */
  @Delete(':id')
  @Roles(UserRole.SYSTEM_ADMIN, UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR)
  remove(@Param('id') id: string, @Request() req) {
    return this.usersService.remove(id, req.user);
  }

  /** Freio por usuário: com um token roubado, "Senha atual incorreta" viraria oráculo (A12). */
  @Post(':id/change-password')
  @UseGuards(UserThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  changePassword(@Param('id') id: string, @Body() changePasswordDto: ChangePasswordDto, @Request() req) {
    return this.usersService.changePassword(id, changePasswordDto, req.user);
  }

  @Post(':id/reset-password')
  @Roles(UserRole.SYSTEM_ADMIN, UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR)
  resetPassword(@Param('id') id: string, @Request() req) {
    return this.usersService.resetPassword(id, req.user);
  }
}
