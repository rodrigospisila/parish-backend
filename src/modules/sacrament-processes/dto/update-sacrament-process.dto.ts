import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Remarcar a data prevista e/ou trocar o celebrante (null limpa o campo). */
export class UpdateSacramentProcessDto {
  @IsOptional()
  @IsString({ message: 'Data agendada inválida — use AAAA-MM-DD' })
  @MaxLength(10, { message: 'Data agendada inválida — use AAAA-MM-DD' })
  scheduledDate?: string | null;

  @IsOptional()
  @IsString({ message: 'Celebrante inválido — informe um texto' })
  @MaxLength(120, { message: 'O celebrante deve ter no máximo 120 caracteres' })
  celebrant?: string | null;
}
