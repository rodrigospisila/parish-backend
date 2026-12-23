import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Query,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { PrayerRequestsService } from './prayer-requests.service';
import { CreatePrayerRequestDto } from './dto/create-prayer-request.dto';
import { UpdatePrayerRequestDto } from './dto/update-prayer-request.dto';
import { ReportPrayerRequestDto } from './dto/report-prayer-request.dto';
import { RejectPrayerRequestDto } from './dto/reject-prayer-request.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { UserThrottlerGuard } from '../auth/guards/app-throttler.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole, PrayerRequestCategory, PrayerRequestStatus } from '@prisma/client';
import { PlanGated } from '../plans/plan-gates';

/**
 * Pedidos de oração: recurso PAGO da comunidade (`prayer-requests`). O plano
 * sai do pedido (rotas por id), do `communityId` da query/body, ou do usuário.
 */
@Controller('prayer-requests')
export class PrayerRequestsController {
  constructor(private readonly prayerRequestsService: PrayerRequestsService) {}

  @Post()
  @PlanGated('prayer-requests')
  @UseGuards(JwtAuthGuard)
  create(@Body() createPrayerRequestDto: CreatePrayerRequestDto, @CurrentUser() user: any) {
    return this.prayerRequestsService.create(createPrayerRequestDto, user);
  }

  @Get()
  @PlanGated('prayer-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  findAll(
    @CurrentUser() user: any,
    @Query('communityId') communityId?: string,
    @Query('category') category?: PrayerRequestCategory,
    @Query('status') status?: PrayerRequestStatus,
  ) {
    // Só as comunidades que o usuário modera
    return this.prayerRequestsService.findAll(user, communityId, category, status);
  }

  @Get('approved')
  @PlanGated('prayer-requests')
  @UseGuards(JwtAuthGuard)
  findApproved(
    @CurrentUser() user: any,
    @Query('communityId') communityId?: string,
    @Query('category') category?: PrayerRequestCategory,
    // Páginas do mural: limit (padrão 50), before (createdAt do último item), days (validade, padrão 60)
    @Query('limit') limit?: string,
    @Query('before') before?: string,
    @Query('days') days?: string,
  ) {
    // Mural das comunidades do usuário (principal e vínculos)
    return this.prayerRequestsService.findApproved(user, communityId, category, { limit, before, days });
  }

  /**
   * "Meus pedidos" do autor, em qualquer situação. Sem plano: são dados da
   * própria pessoa (ela precisa poder ver e retirar mesmo sem o recurso ativo).
   */
  @Get('mine')
  @UseGuards(JwtAuthGuard)
  findMine(@CurrentUser() user: any) {
    return this.prayerRequestsService.findMine(user);
  }

  /** O autor retira o próprio pedido (apaga de vez). Sem plano, como "Meus pedidos". */
  @Delete('mine/:id')
  @UseGuards(JwtAuthGuard)
  withdraw(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.withdraw(id, user);
  }

  /**
   * Volta a mostrar os autores ocultados ("não ver mais pedidos desta pessoa").
   * Sem plano: desfazer uma preferência da própria pessoa nunca fica bloqueado.
   * Declarada antes de DELETE :id para não ser capturada por ela.
   */
  @Delete('blocked-authors')
  @UseGuards(JwtAuthGuard)
  clearAuthorBlocks(@CurrentUser() user: any) {
    return this.prayerRequestsService.clearAuthorBlocks(user);
  }

  @Get('pending')
  @PlanGated('prayer-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  findPending(@CurrentUser() user: any, @Query('communityId') communityId?: string) {
    return this.prayerRequestsService.findPending(communityId, user);
  }

  @Get('stats')
  @PlanGated('prayer-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  getStats(@CurrentUser() user: any, @Query('communityId') communityId?: string) {
    return this.prayerRequestsService.getStats(user, communityId);
  }

  @Get(':id')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard)
  findOne(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.findOne(id, user);
  }

  @Patch(':id')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  update(
    @Param('id') id: string,
    @Body() updatePrayerRequestDto: UpdatePrayerRequestDto,
    @CurrentUser() user: any,
  ) {
    return this.prayerRequestsService.update(id, updatePrayerRequestDto, user);
  }

  @Delete(':id')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN)
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.remove(id, user);
  }

  // ========== MODERAÇÃO ==========

  @Patch(':id/approve')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  approve(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.approve(id, user);
  }

  @Patch(':id/reject')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  reject(@Param('id') id: string, @Body() body: RejectPrayerRequestDto, @CurrentUser() user: any) {
    // Motivo opcional: vai só no aviso ao autor
    return this.prayerRequestsService.reject(id, user, body?.reason);
  }

  // ========== DENÚNCIA ==========

  /**
   * Denunciar um pedido do mural (diretriz 1.2 da App Store). Mesmo plano do
   * "Rezei por isso": quem enxerga o pedido no mural sempre pode denunciá-lo.
   * Limite por minuto contra abuso.
   */
  @Post(':id/report')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  report(@Param('id') id: string, @Body() body: ReportPrayerRequestDto, @CurrentUser() user: any) {
    return this.prayerRequestsService.report(id, user, body?.reason);
  }

  /** "Não ver mais pedidos desta pessoa" (só pedido com nome; anônimo → 400). Mesmo plano da denúncia. */
  @Post(':id/block-author')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  blockAuthor(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.blockAuthor(id, user);
  }

  // ========== CONTADOR DE ORAÇÕES ==========

  /**
   * "Rezei por isso" (conta uma vez por pessoa, por pedido, por dia). Limite
   * por minuto POR USUÁRIO, não por IP: os fiéis no Wi-Fi da igreja ou atrás
   * da mesma operadora não dividem o mesmo teto.
   */
  @Post(':id/pray')
  @PlanGated('prayer-requests', 'prayerRequest')
  @UseGuards(JwtAuthGuard, UserThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  incrementPrayerCount(@Param('id') id: string, @CurrentUser() user: any) {
    return this.prayerRequestsService.incrementPrayerCount(id, user);
  }
}

