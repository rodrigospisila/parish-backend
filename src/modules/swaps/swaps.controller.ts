import { Controller, Get, Post, Patch, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { SwapsService } from './swaps.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature } from '../plans/plan.decorators';
import { RequestSwapDto } from './dto/request-swap.dto';
import { AcceptSwapDto } from './dto/accept-swap.dto';

// Recurso pago da comunidade (planos) — comunidade da escala da troca
@Controller('swaps')
@UseGuards(JwtAuthGuard, PlanFeatureGuard)
@RequiresFeature('swaps')
export class SwapsController {
  constructor(private readonly service: SwapsService) {}

  @Post()
  @PlanResource('assignment:body.assignmentId')
  request(@Body() dto: RequestSwapDto, @Request() req: any) {
    return this.service.requestSwap(dto, req.user);
  }

  @Get('mine')
  mine(@Request() req: any) {
    return this.service.listMine(req.user);
  }

  /**
   * Colegas que podem ser convidados para a troca (mesma pastoral/grupo da
   * atribuição): [{ memberId, fullName }], sem contato. Dono da atribuição ou
   * coordenação com escopo.
   */
  @Get('candidates')
  @PlanResource('assignment:query.assignmentId')
  candidates(@Query('assignmentId') assignmentId: string, @Request() req: any) {
    return this.service.listCandidates(assignmentId, req.user);
  }

  @Patch(':id/accept')
  @PlanResource('swap')
  accept(@Param('id') id: string, @Body() body: AcceptSwapDto, @Request() req: any) {
    return this.service.accept(id, req.user, body?.overrideConflict === true);
  }

  @Patch(':id/reject')
  @PlanResource('swap')
  reject(@Param('id') id: string, @Request() req: any) {
    return this.service.reject(id, req.user);
  }

  @Patch(':id/cancel')
  @PlanResource('swap')
  cancel(@Param('id') id: string, @Request() req: any) {
    return this.service.cancel(id, req.user);
  }
}
