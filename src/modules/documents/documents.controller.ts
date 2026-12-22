import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { DocumentsService } from './documents.service';
import { AddDocumentVersionDto, ArchiveDocumentDto, CreateDocumentDto, UpdateDocumentDto } from './dto/create-document.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature } from '../plans/plan.decorators';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '@prisma/client';

// Recurso pago da comunidade (planos); documento só da paróquia → alguma comunidade dela
@Controller('documents')
@UseGuards(JwtAuthGuard, RolesGuard, PlanFeatureGuard)
@RequiresFeature('documents')
@Roles(UserRole.PASTORAL_COORDINATOR)
export class DocumentsController {
  constructor(private readonly service: DocumentsService) {}

  @Post()
  create(@Body() dto: CreateDocumentDto, @Request() req: any) {
    return this.service.create(dto, req.user);
  }

  @Get()
  @PlanResource('communityPastoral:query.communityPastoralId')
  list(
    @Request() req: any,
    @Query('category') category?: string,
    @Query('communityId') communityId?: string,
    @Query('communityPastoralId') communityPastoralId?: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    return this.service.list(req.user, {
      category,
      communityId,
      communityPastoralId,
      includeArchived: includeArchived === 'true',
    });
  }

  @Get(':id')
  @PlanResource('pastoralDocument')
  get(@Param('id') id: string, @Request() req: any) {
    return this.service.getWithVersions(id, req.user);
  }

  @Post(':id/versions')
  @PlanResource('pastoralDocument')
  addVersion(@Param('id') id: string, @Body() dto: AddDocumentVersionDto, @Request() req: any) {
    return this.service.addVersion(id, dto, req.user);
  }

  // Corrige título, categoria, comunidade e validade (sem versão nova)
  @Patch(':id')
  @PlanResource('pastoralDocument')
  update(@Param('id') id: string, @Body() dto: UpdateDocumentDto, @Request() req: any) {
    return this.service.update(id, dto, req.user);
  }

  @Patch(':id/archive')
  @PlanResource('pastoralDocument')
  archive(@Param('id') id: string, @Body() body: ArchiveDocumentDto, @Request() req: any) {
    return this.service.archive(id, body.isArchived, req.user);
  }

  @Delete(':id')
  @PlanResource('pastoralDocument')
  remove(@Param('id') id: string, @Request() req: any) {
    return this.service.remove(id, req.user);
  }
}
