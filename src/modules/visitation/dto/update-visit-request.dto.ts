import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { VisitRequestStatus } from '@prisma/client';

/** Situações que a correção do pedido aceita; "Atendido" só pelo registro da visita. */
export const VISIT_REQUEST_EDITABLE_STATUSES = [VisitRequestStatus.SCHEDULED, VisitRequestStatus.CANCELLED] as const;

/** Correção de um pedido de visita (nunca traz nem devolve as anotações). */
export class UpdateVisitRequestDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Escolha a pastoral responsável' })
  communityPastoralId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  personName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  contactPhone?: string;

  @IsOptional()
  @IsIn(VISIT_REQUEST_EDITABLE_STATUSES, { message: 'Situação inválida: use Agendado ou Cancelado' })
  status?: (typeof VISIT_REQUEST_EDITABLE_STATUSES)[number];
}
