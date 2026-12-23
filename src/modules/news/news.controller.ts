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
import { NewsService } from './news.service';
import { CreateNewsDto } from './dto/create-news.dto';
import { UpdateNewsDto } from './dto/update-news.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole } from '@prisma/client';
import { PlanGated } from '../plans/plan-gates';

@Controller('news')
export class NewsController {
  constructor(private readonly newsService: NewsService) {}

  @Post()
  @PlanGated('news') // avisos: recurso pago (comunidade do body.communityId)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  create(@Body() createNewsDto: CreateNewsDto, @CurrentUser() user: any) {
    return this.newsService.create(createNewsDto, user);
  }

  // Leituras PÚBLICAS (sem login o guard do plano não age): o NewsService
  // corta os avisos de comunidades sem acesso no PLAN_ENFORCEMENT=on.
  // As listas exigem communityId (400 sem ele) e têm teto de itens.
  @Get()
  findAll(
    @Query('communityId') communityId?: string,
    @Query('category') category?: string,
    @Query('isUrgent') isUrgent?: string,
  ) {
    const isUrgentBool = isUrgent === 'true' ? true : isUrgent === 'false' ? false : undefined;
    return this.newsService.findAll(communityId, category, isUrgentBool);
  }

  @Get('recent')
  findRecent(
    @Query('communityId') communityId?: string,
    @Query('limit') limit?: string,
  ) {
    // Padrão 10, teto 50 e valor inválido no padrão: no service
    return this.newsService.findRecent(communityId, limit ? parseInt(limit, 10) : undefined);
  }

  @Get('urgent')
  findUrgent(@Query('communityId') communityId?: string) {
    return this.newsService.findUrgent(communityId);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.newsService.findOne(id);
  }

  @Patch(':id')
  @PlanGated('news', 'news')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
  )
  update(
    @Param('id') id: string,
    @Body() updateNewsDto: UpdateNewsDto,
    @CurrentUser() user: any,
  ) {
    // Escopo (comunidade atual e destino) checado no service
    return this.newsService.update(id, updateNewsDto, user);
  }

  @Delete(':id')
  @PlanGated('news', 'news')
  @UseGuards(JwtAuthGuard, RolesGuard)
  // Mesmos papéis do criar/editar: o service limita à comunidade que a pessoa gere
  @Roles(UserRole.DIOCESAN_ADMIN, UserRole.PARISH_ADMIN, UserRole.COMMUNITY_COORDINATOR)
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.newsService.remove(id, user);
  }
}

