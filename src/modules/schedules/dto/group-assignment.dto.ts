import { IsBoolean, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class GroupAssignmentDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe a escala' })
  scheduleId: string;

  @IsString()
  @IsNotEmpty({ message: 'Informe o grupo' })
  pastoralGroupId: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'A função pode ter no máximo 120 caracteres' })
  role?: string;

  /** Confirma mesmo com conflito global de horário (auditado) */
  @IsOptional()
  @IsBoolean()
  overrideConflict?: boolean;

  /** Troca atômica: remove este grupo na mesma transação em que escala o novo */
  @IsOptional()
  @IsString()
  replaceGroupId?: string;
}

export class RespondGroupAssignmentDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe a escala' })
  scheduleId: string;

  @IsString()
  @IsNotEmpty({ message: 'Informe o grupo' })
  pastoralGroupId: string;

  @IsIn(['confirm', 'decline'], { message: 'Ação inválida: escolha confirmar ou recusar' })
  action: 'confirm' | 'decline';

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'O motivo pode ter no máximo 500 caracteres' })
  reason?: string;
}
