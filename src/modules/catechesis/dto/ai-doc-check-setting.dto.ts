import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/** Liga/desliga a conferência de documentos da catequese por IA na paróquia. */
export class AiDocCheckSettingDto {
  @IsBoolean({ message: 'Informe se a conferência por IA fica ligada (sim ou não)' })
  enabled!: boolean;

  // Administração diocesana/plataforma informa a paróquia; o pároco usa a própria
  @IsOptional()
  @IsString({ message: 'Paróquia inválida' })
  @MaxLength(64, { message: 'Paróquia inválida' })
  parishId?: string;
}
