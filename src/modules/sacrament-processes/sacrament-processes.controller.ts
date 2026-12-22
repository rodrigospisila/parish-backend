import { Controller, Get, Post, Patch, Body, Param, Query, Res, UseGuards, Request } from '@nestjs/common';
import type { Response } from 'express';
import { SacramentProcessesService } from './sacrament-processes.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { SacramentProcessStatus, UserRole } from '@prisma/client';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature } from '../plans/plan.decorators';
import { UpdateSacramentProcessDto } from './dto/update-sacrament-process.dto';

// Recurso pago da comunidade (`sacrament-processes`)
@Controller('sacrament-processes')
@UseGuards(JwtAuthGuard, RolesGuard, PlanFeatureGuard)
@RequiresFeature('sacrament-processes')
@Roles(UserRole.COMMUNITY_COORDINATOR)
export class SacramentProcessesController {
  constructor(private readonly service: SacramentProcessesService) {}

  @Post()
  create(@Body() dto: any, @Request() req: any) {
    return this.service.create(dto, req.user);
  }

  @Get()
  list(@Request() req: any, @Query('status') status?: SacramentProcessStatus) {
    return this.service.list(req.user, status);
  }

  @Patch(':id/status')
  @PlanResource('sacramentProcess')
  updateStatus(@Param('id') id: string, @Body() body: { status: SacramentProcessStatus }, @Request() req: any) {
    return this.service.updateStatus(id, body.status, req.user);
  }

  @Patch(':id/checklist')
  @PlanResource('sacramentProcess')
  updateChecklist(@Param('id') id: string, @Body() body: { documentsChecklist: unknown }, @Request() req: any) {
    return this.service.updateChecklist(id, body.documentsChecklist, req.user);
  }

  // Remarcar a data prevista / trocar o celebrante antes da celebração
  @Patch(':id')
  @PlanResource('sacramentProcess')
  updateDetails(@Param('id') id: string, @Body() dto: UpdateSacramentProcessDto, @Request() req: any) {
    return this.service.updateDetails(id, dto, req.user);
  }

  @Patch(':id/celebrate')
  @PlanResource('sacramentProcess')
  celebrate(@Param('id') id: string, @Body() dto: any, @Request() req: any) {
    return this.service.celebrate(id, dto, req.user);
  }

  /** Certidão/declaração do processo celebrado; `?finalidade=` opcional (até 120). */
  @Get(':id/certificate.pdf')
  @PlanResource('sacramentProcess')
  async certificate(
    @Param('id') id: string,
    @Query('finalidade') finalidade: string | undefined,
    @Res() res: Response,
    @Request() req: any,
  ) {
    const result = await this.service.certificate(id, req.user, finalidade);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${result.filename}"`,
      'Content-Length': String(result.buffer.length),
      'X-Document-Kind': result.kind,
    });
    res.end(result.buffer);
  }
}
