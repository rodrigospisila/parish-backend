import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { HierarchyService } from '../../common/hierarchy.service';
import { PlanAccessService } from './plan-access.service';
import { FREE_FEATURES, PAID_FEATURES, graceEndsAt, isPeriodOverdue } from './plan-rules';
import { PlatformPlansService } from './platform-plans.service';
import { PlatformGrowthService } from './platform-growth.service';
import { EnforcementReportService } from './enforcement-report.service';
import { UpdateCommunityPlanDto } from './dto/update-community-plan.dto';
import { UpsertPlanTierDto } from './dto/upsert-plan-tier.dto';

/** O que a comunidade do usuário logado pode usar (app e painel montam o menu com isto). */
@Controller('me')
@UseGuards(JwtAuthGuard)
export class EntitlementsController {
  constructor(
    private readonly access: PlanAccessService,
    private readonly hierarchy: HierarchyService,
  ) {}

  /**
   * GET /me/entitlements[?communityId=]
   * - `paidAccess`: estado REAL do plano (para avisos/banners);
   * - `features`: o que está liberado AGORA — os grátis (FREE_FEATURES:
   *   membros, horários de missa/confissão, mapa, localização, liturgia,
   *   santos) e, fora do modo `on` (ou para o SYSTEM_ADMIN, ou com acesso
   *   pago), todos os recursos pagos, pois nada é bloqueado;
   * - `paidFeatures`: a lista dos recursos pagos (PAID_FEATURES, na ordem);
   * - `paidCommunityIds`: comunidades do escopo com acesso pago (o painel do
   *   PARISH_ADMIN/DIOCESAN marca as capelas sem plano);
   * - `trialsEndingSoon`: testes que acabam em até 15 dias (banner).
   */
  @Get('entitlements')
  async entitlements(@Request() req: any, @Query('communityId') communityIdParam?: string) {
    const user = req.user;
    const enforcement = this.access.enforcement();
    const explicit = communityIdParam?.trim() || null;

    if (explicit && !(await this.hierarchy.isCommunityInScope(user, explicit))) {
      throw new ForbiddenException('Comunidade fora do seu escopo');
    }

    const communityId: string | null = explicit ?? user.communityId ?? null;
    const plan = communityId ? await this.access.getPlan(communityId) : null;
    // communityHasAccess: plano da comunidade OU paróquia do piloto
    const paidAccess = explicit
      ? await this.access.communityHasAccess(explicit)
      :(await this.access.decideForUser({ level: 'community' }, user)).allowed;

    const unlocked = enforcement !== 'on' || user.role === UserRole.SYSTEM_ADMIN || paidAccess;
    const [paidCommunityIds, trialsEndingSoon] = await Promise.all([
      this.access.paidCommunityIdsInScope(user),
      this.access.trialsEndingSoon(user),
    ]);

    return {
      enforcement,
      communityId,
      plan: plan
        ? {
            status: plan.status,
            tierKey: plan.tierKey,
            trialEndsAt: plan.trialEndsAt,
            currentPeriodEnd: plan.currentPeriodEnd,
            periodOverdue: isPeriodOverdue(plan),
            graceEndsAt: graceEndsAt(plan),
          }
        : null,
      paidAccess,
      features: [...FREE_FEATURES, ...(unlocked ? PAID_FEATURES : [])],
      paidFeatures: [...PAID_FEATURES],
      paidCommunityIds,
      trialsEndingSoon,
    };
  }
}

/** Gestão comercial da plataforma — só SYSTEM_ADMIN. */
@Controller('platform')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SYSTEM_ADMIN)
export class PlatformController {
  constructor(
    private readonly plans: PlatformPlansService,
    private readonly growthService: PlatformGrowthService,
    private readonly enforcementReport: EnforcementReportService,
  ) {}

  @Get('plans/summary')
  summary() {
    return this.plans.summary();
  }

  @Get('plans')
  list(
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('state') state?: string,
    @Query('dioceseId') dioceseId?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('parishId') parishId?: string,
    @Query('endingInDays') endingInDays?: string,
    @Query('overdue') overdue?: string,
  ) {
    return this.plans.list({
      status,
      search,
      state,
      dioceseId,
      parishId,
      endingInDays: Number(endingInDays) || undefined,
      overdue: overdue === '1' || overdue === 'true',
      limit: Number(limit) || undefined,
      offset: Number(offset) || undefined,
    });
  }

  @Get('plans/:communityId/events')
  events(@Param('communityId') communityId: string) {
    return this.plans.events(communityId);
  }

  @Patch('plans/:communityId')
  update(@Param('communityId') communityId: string, @Body() dto: UpdateCommunityPlanDto, @Request() req: any) {
    return this.plans.update(communityId, dto, req.user?.id ?? null);
  }

  @Get('tiers')
  tiers() {
    return this.plans.listTiers();
  }

  @Put('tiers/:key')
  upsertTier(@Param('key') key: string, @Body() dto: UpsertPlanTierDto) {
    return this.plans.upsertTier(key, dto);
  }

  @Get('growth')
  growth(@Query('days') days?: string) {
    return this.growthService.growth(Number(days) || undefined);
  }

  /**
   * O que os enforcements (plano, limite de membros, termos, troca de senha)
   * bloqueariam em `log` ou bloquearam em `on`, por dia — `?days=30` (1 a 180).
   */
  @Get('enforcement-hits')
  enforcementHits(@Query('days') days?: string) {
    return this.enforcementReport.report(Number(days) || undefined);
  }
}
