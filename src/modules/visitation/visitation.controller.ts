import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { VisitationService } from './visitation.service';
import { UpdateVisitRequestDto } from './dto/update-visit-request.dto';
import { CreateVisitRequestDto } from './dto/create-visit-request.dto';
import { RegisterVisitDto } from './dto/register-visit.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature, SkipPlanCheck } from '../plans/plan.decorators';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { VisitRequestStatus, UserRole } from '@prisma/client';

// Recurso pago da comunidade (planos). Papel mínimo por rota: o acompanhamento
// e o registro da visita também valem para o visitador designado (fiel ou
// voluntário) — o service decide pelo direito às anotações
@Controller('visitation')
@UseGuards(JwtAuthGuard, RolesGuard, PlanFeatureGuard)
@RequiresFeature('visitation')
export class VisitationController {
  constructor(private readonly service: VisitationService) {}

  @Post('requests')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  createRequest(@Body() dto: CreateVisitRequestDto, @Request() req: any) {
    return this.service.createRequest(dto, req.user);
  }

  @Get('requests')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  listRequests(@Request() req: any, @Query('status') status?: VisitRequestStatus) {
    return this.service.listRequests(req.user, status);
  }

  @Get('requests/:id')
  @PlanResource('visitRequest')
  getRequest(@Param('id') id: string, @Request() req: any) {
    return this.service.getRequestWithVisits(id, req.user);
  }

  // Corrige o pedido (pastoral, pessoa, endereço, telefone) ou marca Agendado/Cancelado
  @Patch('requests/:id')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  @PlanResource('visitRequest')
  updateRequest(@Param('id') id: string, @Body() dto: UpdateVisitRequestDto, @Request() req: any) {
    return this.service.updateRequest(id, dto, req.user);
  }

  // Exclusão lógica. Sem plano: apagar dado de saúde/luto nunca fica bloqueado
  @Delete('requests/:id')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  @SkipPlanCheck()
  removeRequest(@Param('id') id: string, @Request() req: any) {
    return this.service.removeRequest(id, req.user);
  }

  @Post('requests/:id/visits')
  @PlanResource('visitRequest')
  registerVisit(@Param('id') id: string, @Body() dto: RegisterVisitDto, @Request() req: any) {
    return this.service.registerVisit(id, dto, req.user);
  }
}
