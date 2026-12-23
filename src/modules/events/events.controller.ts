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
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { EventsService } from './events.service';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { DuplicateEventDto } from './dto/duplicate-event.dto';
import { AddPastoralToEventDto } from './dto/add-pastoral-to-event.dto';
import { CreateAssignmentDto } from './dto/create-assignment.dto';
import { CheckinAssignmentDto } from './dto/checkin-assignment.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { UserRole, EventType } from '@prisma/client';
import { Throttle } from '@nestjs/throttler';
import { PlanGated } from '../plans/plan-gates';
import { defaultFaithfulWindow, parseDateWindow, parsePageRequest } from './list-window';

/** Vínculos pastoral↔evento por minuto (POST /events/:id/pastorals). */
export const EVENT_PASTORAL_LINK_THROTTLE_PER_MINUTE = 2000;

/**
 * Agenda de eventos: recurso PAGO da comunidade (`events`), leitura do fiel
 * inclusive. O plano sai do evento (rotas por id), do `communityId` da
 * query/body, ou do usuário. As 3 rotas de escala por evento seguem em
 * `schedules`.
 */
@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Post()
  @PlanGated('events')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  create(@Body() createEventDto: CreateEventDto, @CurrentUser() user: any) {
    return this.eventsService.create(createEventDto, user);
  }

  @Get()
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  findAll(
    @Query('communityId') communityId?: string,
    @Query('type') type?: EventType,
    @Query('q') q?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('onlyMyPastorals') onlyMyPastorals?: string,
    @CurrentUser() user?: any,
    // Janela e paginação (C6): `from`/`to` filtram no banco; só com `page`
    // a resposta vira { items, total, page, pageSize }
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    // Fiel/voluntário e vínculo de fé: evento cancelado só vem com
    // ?includeCancelled=1 (o app que mostra o selo "Cancelado" pede)
    @Query('includeCancelled') includeCancelled?: string,
  ) {
    const pageRequest = parsePageRequest(page, pageSize);
    const isFaithful = user?.role === UserRole.FAITHFUL || user?.role === UserRole.VOLUNTEER;
    // Fiel sem janela nem página (app 1.2.0): não baixa a comunidade desde sempre
    const window =
      parseDateWindow(from, to) ??
      (isFaithful && !pageRequest && !startDate && !endDate ? defaultFaithfulWindow() : undefined);
    const withCancelled = includeCancelled === '1' || includeCancelled === 'true';
    if (pageRequest) {
      return this.eventsService.findAllPage(
        communityId,
        type,
        q,
        startDate,
        endDate,
        user,
        onlyMyPastorals === 'true',
        window,
        pageRequest,
        withCancelled,
      );
    }
    return this.eventsService.findAll(
      communityId,
      type,
      q,
      startDate,
      endDate,
      user,
      onlyMyPastorals === 'true',
      window,
      withCancelled,
    );
  }

  // Exporta a agenda em iCalendar (.ics) para Google Calendar/Outlook/Apple
  @Get('export.ics')
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  async exportIcs(
    @Res() res: Response,
    @Query('communityId') communityId?: string,
    @CurrentUser() user?: any,
  ) {
    const ics = await this.eventsService.exportIcs(user, communityId);
    res.set({
      'Content-Type': 'text/calendar; charset=utf-8',
      'Content-Disposition': 'attachment; filename="agenda-paroquial.ics"',
    });
    res.send(ics);
  }

  // Rotas antigas da agenda: mesmo escopo do GET /events (o communityId da
  // query combina com o escopo do usuário, nunca o substitui)
  @Get('upcoming')
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  findUpcoming(
    @Query('communityId') communityId?: string,
    @Query('limit') limit?: string,
    @CurrentUser() user?: any,
  ) {
    return this.eventsService.findUpcoming(
      communityId,
      EventsService.normalizeUpcomingLimit(limit),
      user,
    );
  }

  @Get('recurring')
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  findRecurring(@Query('communityId') communityId?: string, @CurrentUser() user?: any) {
    return this.eventsService.findRecurring(communityId, user);
  }

  @Get('type/:type')
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  findByType(
    @Param('type') type: EventType,
    @Query('communityId') communityId?: string,
    @CurrentUser() user?: any,
  ) {
    return this.eventsService.findByType(type, communityId, user);
  }

  @Get('range')
  @PlanGated('events')
  @UseGuards(JwtAuthGuard)
  findByDateRange(
    @Query('startDate') startDate: string,
    @Query('endDate') endDate: string,
    @Query('communityId') communityId?: string,
    @CurrentUser() user?: any,
  ) {
    return this.eventsService.findByDateRange(startDate, endDate, communityId, user);
  }

  @Get('favorites')
  @PlanGated('events') // do usuário: decide pela(s) comunidade(s) dele
  @UseGuards(JwtAuthGuard)
  getFavorites(@CurrentUser() user: any) {
    return this.eventsService.getFavorites(user);
  }

  @Post(':id/favorite')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  addFavorite(@Param('id') id: string, @CurrentUser() user: any) {
    return this.eventsService.addFavorite(id, user);
  }

  @Delete(':id/favorite')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  removeFavorite(@Param('id') id: string, @CurrentUser() user: any) {
    return this.eventsService.removeFavorite(id, user);
  }

  @Get(':id')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  findOne(@Param('id') id: string, @CurrentUser() user?: any) {
    return this.eventsService.findOne(id, user);
  }

  @Patch(':id')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  update(@Param('id') id: string, @Body() updateEventDto: UpdateEventDto, @CurrentUser() user: any) {
    return this.eventsService.update(id, updateEventDto, user);
  }

  @Delete(':id')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  remove(@Param('id') id: string, @CurrentUser() user: any) {
    return this.eventsService.remove(id, user);
  }

  @Post(':id/duplicate')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  duplicate(
    @Param('id') id: string,
    @Body() duplicateEventDto: DuplicateEventDto,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.duplicate(id, duplicateEventDto, user);
  }

  // Participant management — o fiel inscreve/remove a si e aos dependentes;
  // terceiros exigem coordenação com escopo sobre o evento (regra no service).
  // SEM CLIENTE no lançamento (nem painel nem app têm inscrição em evento):
  // fora da documentação pública até o fluxo de inscrição existir.
  @Post(':id/participants')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  addParticipant(
    @Param('id') eventId: string,
    @Body('memberId') memberId: string,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.addParticipant(eventId, memberId, user);
  }

  @Delete(':id/participants/:memberId')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  removeParticipant(
    @Param('id') eventId: string,
    @Param('memberId') memberId: string,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.removeParticipant(eventId, memberId, user);
  }

  @Get(':id/participants')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  getParticipants(@Param('id') eventId: string, @CurrentUser() user: any) {
    return this.eventsService.getParticipants(eventId, user);
  }

  // ============================================
  // PASTORAL MANAGEMENT
  // ============================================

  // Limite próprio, acima do teto geral (300/min): o painel cria um evento
  // recorrente vinculando cada pastoral a cada ocorrência (até ~312 POSTs em
  // paralelo). Rota só de coordenação e com escopo checado no service.
  @Post(':id/pastorals')
  @PlanGated('events', 'event')
  @Throttle({ default: { limit: EVENT_PASTORAL_LINK_THROTTLE_PER_MINUTE, ttl: 60_000 } })
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  addPastoralToEvent(
    @Param('id') eventId: string,
    @Body() dto: AddPastoralToEventDto,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.addPastoralToEvent(eventId, dto, user);
  }

  @Get(':id/pastorals')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  getEventPastorals(@Param('id') eventId: string, @CurrentUser() user: any) {
    return this.eventsService.getEventPastorals(eventId, user);
  }

  @Delete(':id/pastorals/:pastoralId')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  removePastoralFromEvent(
    @Param('id') eventId: string,
    @Param('pastoralId') pastoralId: string,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.removePastoralFromEvent(eventId, pastoralId, user);
  }

  // ============================================
  // ASSIGNMENT MANAGEMENT (ESCALA)
  // ============================================
  // Escalação direta por evento e check-in daqui: SEM CLIENTE no lançamento (o
  // painel e o app escalam e fazem check-in por /schedules). Fora da
  // documentação pública até ligar ou remover.

  @Post(':id/pastorals/:pastoralId/assignments')
  @PlanGated('schedules', 'event') // escala é recurso pago (plano da comunidade do evento)
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  createAssignment(
    @Param('id') eventId: string,
    @Param('pastoralId') pastoralId: string,
    @Body() dto: CreateAssignmentDto,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.createAssignment(eventId, pastoralId, dto, user);
  }

  @Get(':id/pastorals/:pastoralId/assignments')
  @PlanGated('events', 'event')
  @UseGuards(JwtAuthGuard)
  getAssignments(
    @Param('id') eventId: string,
    @Param('pastoralId') pastoralId: string,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.getAssignments(eventId, pastoralId, user);
  }

  @Patch('assignments/:assignmentId/checkin')
  @PlanGated('schedules', 'eventAssignment:params.assignmentId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  checkinAssignment(
    @Param('assignmentId') assignmentId: string,
    @Body() dto: CheckinAssignmentDto,
    @CurrentUser() user: any,
  ) {
    return this.eventsService.checkinAssignment(assignmentId, dto, user);
  }

  @Delete('assignments/:assignmentId')
  @PlanGated('schedules', 'eventAssignment:params.assignmentId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    UserRole.SYSTEM_ADMIN,
    UserRole.DIOCESAN_ADMIN,
    UserRole.PARISH_ADMIN,
    UserRole.COMMUNITY_COORDINATOR,
    UserRole.PASTORAL_COORDINATOR,
  )
  removeAssignment(@Param('assignmentId') assignmentId: string, @CurrentUser() user: any) {
    return this.eventsService.removeAssignment(assignmentId, user);
  }
}
