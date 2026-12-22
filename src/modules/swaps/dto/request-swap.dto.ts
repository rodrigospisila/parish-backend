import { IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class RequestSwapDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe a escala que você quer trocar' })
  assignmentId: string;

  /** Colega convidado (troca direcionada); ausente = troca ABERTA à pastoral */
  @IsOptional()
  @IsString()
  targetMemberId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'A mensagem pode ter no máximo 500 caracteres' })
  message?: string;
}
