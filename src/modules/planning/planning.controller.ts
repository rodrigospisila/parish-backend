import { Controller, Get, Post, Patch, Delete, Body, Param, UseGuards, Request } from '@nestjs/common';
import { PlanningService } from './planning.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature } from '../plans/plan.decorators';
import { UserRole } from '@prisma/client';
import {
  CreateActionDto,
  CreateGoalDto,
  CreateObjectiveDto,
  CreatePlanDto,
  LinkEventObjectiveDto,
  UpdateActionDto,
  UpdateGoalDto,
  UpdateGoalProgressDto,
  UpdateObjectiveDto,
  UpdatePlanDto,
  UpdatePlanStatusDto,
} from './dto/planning.dto';

/**
 * Planejamento pastoral: recurso PAGO de nível PARÓQUIA (`planning`) — passa
 * se alguma comunidade da paróquia tiver acesso.
 */
@Controller('planning')
@UseGuards(JwtAuthGuard, RolesGuard, PlanFeatureGuard)
@RequiresFeature('planning', { level: 'parish' })
@Roles(UserRole.PASTORAL_COORDINATOR) // coordenação (pastoral) ou superior
export class PlanningController {
  constructor(private readonly service: PlanningService) {}

  @Post('plans')
  createPlan(@Body() dto: CreatePlanDto, @Request() req: any) {
    return this.service.createPlan(dto, req.user);
  }

  @Get('plans')
  listPlans(@Request() req: any) {
    return this.service.listPlans(req.user);
  }

  @Get('plans/:id')
  @PlanResource('pastoralPlan')
  getPlan(@Param('id') id: string, @Request() req: any) {
    return this.service.getPlan(id, req.user);
  }

  @Patch('plans/:id')
  @PlanResource('pastoralPlan')
  updatePlan(@Param('id') id: string, @Body() dto: UpdatePlanDto, @Request() req: any) {
    return this.service.updatePlan(id, dto, req.user);
  }

  @Patch('plans/:id/status')
  @PlanResource('pastoralPlan')
  updateStatus(@Param('id') id: string, @Body() body: UpdatePlanStatusDto, @Request() req: any) {
    return this.service.updatePlanStatus(id, body.status, req.user);
  }

  @Post('plans/:id/objectives')
  @PlanResource('pastoralPlan')
  addObjective(@Param('id') id: string, @Body() body: CreateObjectiveDto, @Request() req: any) {
    return this.service.addObjective(id, body.description, req.user);
  }

  @Patch('objectives/:id')
  @PlanResource('planObjective')
  updateObjective(@Param('id') id: string, @Body() body: UpdateObjectiveDto, @Request() req: any) {
    return this.service.updateObjective(id, body.description, req.user);
  }

  // Só sem ações cadastradas (409); as metas saem junto
  @Delete('objectives/:id')
  @PlanResource('planObjective')
  removeObjective(@Param('id') id: string, @Request() req: any) {
    return this.service.removeObjective(id, req.user);
  }

  @Post('objectives/:id/goals')
  @PlanResource('planObjective')
  addGoal(@Param('id') id: string, @Body() dto: CreateGoalDto, @Request() req: any) {
    return this.service.addGoal(id, dto, req.user);
  }

  @Patch('goals/:id')
  @PlanResource('planGoal')
  updateGoalText(@Param('id') id: string, @Body() dto: UpdateGoalDto, @Request() req: any) {
    return this.service.updateGoal(id, dto, req.user);
  }

  @Delete('goals/:id')
  @PlanResource('planGoal')
  removeGoal(@Param('id') id: string, @Request() req: any) {
    return this.service.removeGoal(id, req.user);
  }

  @Patch('goals/:id/progress')
  @PlanResource('planGoal')
  updateGoal(@Param('id') id: string, @Body() body: UpdateGoalProgressDto, @Request() req: any) {
    return this.service.updateGoalProgress(id, body.currentValue, req.user);
  }

  @Post('objectives/:id/actions')
  @PlanResource('planObjective')
  addAction(@Param('id') id: string, @Body() dto: CreateActionDto, @Request() req: any) {
    return this.service.addAction(id, dto, req.user);
  }

  @Patch('actions/:id')
  @PlanResource('planAction')
  updateAction(
    @Param('id') id: string,
    @Body() dto: UpdateActionDto,
    @Request() req: any,
  ) {
    return this.service.updateAction(id, dto, req.user);
  }

  @Patch('events/:eventId/objective')
  @PlanResource('event:params.eventId')
  linkEvent(
    @Param('eventId') eventId: string,
    @Body() body: LinkEventObjectiveDto,
    @Request() req: any,
  ) {
    return this.service.linkEventToObjective(eventId, body.objectiveId ?? null, req.user);
  }
}
