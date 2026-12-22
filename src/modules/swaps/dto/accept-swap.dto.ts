import { IsBoolean, IsOptional } from 'class-validator';

export class AcceptSwapDto {
  /** Assume a escala mesmo com conflito global de horário (auditado) */
  @IsOptional()
  @IsBoolean()
  overrideConflict?: boolean;
}
