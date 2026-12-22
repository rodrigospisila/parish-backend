import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** Nome é aparado e limitado no service; aqui só tipo e tamanho dos textos livres. */
export class CreateFormationTrackDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe o nome da trilha' })
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'A descrição pode ter no máximo 2.000 caracteres' })
  description?: string;
}

export class CreateFormationCourseDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe o nome do curso' })
  name: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'A descrição pode ter no máximo 2.000 caracteres' })
  description?: string;

  @IsOptional()
  @IsString()
  trackId?: string;

  @IsOptional()
  @IsInt({ message: 'Validade inválida — informe os meses (1 a 240)' })
  @Min(1, { message: 'Validade inválida — informe os meses (1 a 240)' })
  @Max(240, { message: 'Validade inválida — informe os meses (1 a 240)' })
  validityMonths?: number;

  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'A função exigida pode ter no máximo 80 caracteres' })
  requiredForRole?: string;
}

export class EnrollFormationDto {
  @IsString()
  @IsNotEmpty({ message: 'Escolha o participante' })
  memberId: string;
}

export class CompleteFormationDto {
  /** Dia da conclusão (AAAA-MM-DD); validado no service. Sem data: hoje. */
  @IsOptional()
  @IsString()
  date?: string;
}

/** Correção da trilha. Descrição vazia/null limpa. */
export class UpdateFormationTrackDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Informe o nome da trilha' })
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'A descrição pode ter no máximo 2.000 caracteres' })
  description?: string | null;
}

/** Correção do curso. `trackId`/`validityMonths`/`requiredForRole` null limpam o campo. */
export class UpdateFormationCourseDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Informe o nome do curso' })
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'A descrição pode ter no máximo 2.000 caracteres' })
  description?: string | null;

  @IsOptional()
  @IsString()
  trackId?: string | null;

  @IsOptional()
  @IsInt({ message: 'Validade inválida — informe os meses (1 a 240)' })
  @Min(1, { message: 'Validade inválida — informe os meses (1 a 240)' })
  @Max(240, { message: 'Validade inválida — informe os meses (1 a 240)' })
  validityMonths?: number | null;

  @IsOptional()
  @IsString()
  @MaxLength(80, { message: 'A função exigida pode ter no máximo 80 caracteres' })
  requiredForRole?: string | null;
}
