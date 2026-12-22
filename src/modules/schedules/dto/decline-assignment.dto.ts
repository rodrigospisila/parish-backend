import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export class DeclineAssignmentDto {
  /** Justificativa opcional, vista pela coordenação */
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'O motivo pode ter no máximo 500 caracteres' })
  reason?: string;

  /** Recusa também o cônjuge escalado na mesma pastoral (casais servem juntos) */
  @IsOptional()
  @IsBoolean()
  declineCouple?: boolean;
}
