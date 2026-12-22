import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** PATCH /rooms/:id — só o que é do espaço; a comunidade não muda. */
export class UpdateRoomDto {
  @IsOptional()
  @IsString({ message: 'Informe o nome do espaço' })
  @IsNotEmpty({ message: 'Informe o nome do espaço' })
  @MaxLength(120, { message: 'O nome do espaço pode ter no máximo 120 caracteres' })
  name?: string;

  /** `null` apaga a capacidade. */
  @IsOptional()
  @IsInt({ message: 'Capacidade inválida — informe um número inteiro' })
  @Min(1, { message: 'Capacidade inválida — informe um número inteiro' })
  @Max(100000, { message: 'Capacidade inválida — informe um número inteiro' })
  capacity?: number | null;

  /** `null` ou texto vazio apaga os recursos. */
  @IsOptional()
  @IsString({ message: 'Recursos inválidos — informe um texto' })
  @MaxLength(500, { message: 'Os recursos podem ter no máximo 500 caracteres' })
  resources?: string | null;
}
