import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { RoomsService } from './rooms.service';
import { UpdateRoomDto } from './dto/update-room.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PlanFeatureGuard } from '../plans/plan-feature.guard';
import { PlanResource, RequiresFeature } from '../plans/plan.decorators';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { ReservationStatus, UserRole } from '@prisma/client';

// Recurso pago da comunidade (planos)
@Controller('rooms')
@UseGuards(JwtAuthGuard, RolesGuard, PlanFeatureGuard)
@RequiresFeature('rooms')
export class RoomsController {
  constructor(private readonly service: RoomsService) {}

  @Post()
  @Roles(UserRole.COMMUNITY_COORDINATOR)
  createRoom(@Body() dto: any, @Request() req: any) {
    return this.service.createRoom(dto, req.user);
  }

  @Get()
  @Roles(UserRole.PASTORAL_COORDINATOR)
  listRooms(@Request() req: any, @Query('communityId') communityId?: string) {
    return this.service.listRooms(req.user, communityId);
  }

  @Post('reservations')
  @PlanResource('room:body.roomId')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  reserve(@Body() dto: any, @Request() req: any) {
    return this.service.reserve(dto, req.user);
  }

  // Reservas aguardando aprovação: quem aprova vê as do escopo; o
  // coordenador de pastoral, os próprios pedidos (service filtra)
  @Get('reservations/pending')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  listPending(@Request() req: any, @Query('communityId') communityId?: string) {
    return this.service.listPendingReservations(req.user, communityId);
  }

  // Aprovar/recusar: coordenação da comunidade+; quem pediu pode CANCELAR a
  // própria reserva (service valida)
  @Patch('reservations/:id/status')
  @PlanResource('roomReservation')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  setStatus(@Param('id') id: string, @Body() body: { status: ReservationStatus }, @Request() req: any) {
    return this.service.setReservationStatus(id, body.status, req.user);
  }

  @Get(':id/agenda')
  @PlanResource('room')
  @Roles(UserRole.PASTORAL_COORDINATOR)
  agenda(@Param('id') id: string, @Query('from') from: string, @Request() req: any) {
    return this.service.weeklyAgenda(id, from, req.user);
  }

  // Editar nome/capacidade/recursos do espaço (coordenação da comunidade+, no escopo)
  @Patch(':id')
  @PlanResource('room')
  @Roles(UserRole.COMMUNITY_COORDINATOR)
  updateRoom(@Param('id') id: string, @Body() dto: UpdateRoomDto, @Request() req: any) {
    return this.service.updateRoom(id, dto, req.user);
  }

  // Desativar o espaço (exclusão lógica); recusa se houver reserva futura ativa
  @Delete(':id')
  @PlanResource('room')
  @Roles(UserRole.COMMUNITY_COORDINATOR)
  removeRoom(@Param('id') id: string, @Request() req: any) {
    return this.service.removeRoom(id, req.user);
  }
}
