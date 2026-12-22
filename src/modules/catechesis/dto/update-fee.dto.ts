import { IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';

/** Correção da taxa de material (só os campos enviados mudam; dueDate null limpa). */
export class UpdateFeeDto {
  @IsOptional()
  @IsString({ message: 'Descrição inválida — informe um texto' })
  @MaxLength(80, { message: 'A descrição deve ter no máximo 80 caracteres' })
  description?: string;

  @IsOptional()
  @IsNumber({}, { message: 'Valor da taxa inválido' })
  amount?: number;

  @IsOptional()
  @IsString({ message: 'Vencimento inválido — use AAAA-MM-DD' })
  @MaxLength(30, { message: 'Vencimento inválido — use AAAA-MM-DD' })
  dueDate?: string | null;
}
