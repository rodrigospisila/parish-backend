import { VisitReason } from '@prisma/client';
import { IsBoolean, IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Pedido de visita (doente, enlutado...). A pastoral é exigida no service, com mensagem própria. */
export class CreateVisitRequestDto {
  @IsString()
  @IsNotEmpty({ message: 'Escolha a comunidade' })
  communityId: string;

  @IsOptional()
  @IsString()
  communityPastoralId?: string;

  @IsOptional()
  @IsString()
  memberId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'O nome pode ter no máximo 200 caracteres' })
  personName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'O endereço pode ter no máximo 300 caracteres' })
  address?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30, { message: 'Telefone inválido' })
  contactPhone?: string;

  @IsEnum(VisitReason, { message: 'Escolha o motivo da visita' })
  reason: VisitReason;

  @IsBoolean({ message: 'Informe se a pessoa ou a família consentiu com a visita' })
  consentGiven: boolean;
}
