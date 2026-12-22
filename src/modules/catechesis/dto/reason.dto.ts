import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Motivo opcional (desistência, cancelamento da inscrição, denúncia). */
export class OptionalReasonDto {
  @IsOptional()
  @IsString({ message: 'Motivo inválido — informe um texto' })
  @MaxLength(300, { message: 'O motivo deve ter no máximo 300 caracteres' })
  reason?: string;
}
