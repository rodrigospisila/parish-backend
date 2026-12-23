import { Transform } from 'class-transformer';
import { IsEnum, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { ActionStatus, PlanStatus } from '@prisma/client';

/** Apara espaços das pontas (texto só com espaços vira vazio e cai no IsNotEmpty). */
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /planning/plans */
export class CreatePlanDto {
  @Transform(trim)
  @IsString({ message: 'Informe o título do plano' })
  @IsNotEmpty({ message: 'Informe o título do plano' })
  @MaxLength(160, { message: 'O título do plano pode ter no máximo 160 caracteres' })
  title: string;

  @IsInt({ message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  @Min(2000, { message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  @Max(2100, { message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  year: number;

  /** Sem comunidade: plano da paróquia inteira. */
  @IsOptional()
  @IsString({ message: 'Comunidade inválida' })
  communityId?: string;
}

/** PATCH /planning/plans/:id — corrige título e ano. */
export class UpdatePlanDto {
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Informe o título do plano' })
  @IsNotEmpty({ message: 'Informe o título do plano' })
  @MaxLength(160, { message: 'O título do plano pode ter no máximo 160 caracteres' })
  title?: string;

  @IsOptional()
  @IsInt({ message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  @Min(2000, { message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  @Max(2100, { message: 'Ano inválido — informe um ano entre 2000 e 2100' })
  year?: number;
}

/** PATCH /planning/plans/:id/status */
export class UpdatePlanStatusDto {
  @IsEnum(PlanStatus, { message: 'Situação do plano inválida' })
  status: PlanStatus;
}

/** POST /planning/plans/:id/objectives */
export class CreateObjectiveDto {
  @Transform(trim)
  @IsString({ message: 'Descreva o objetivo' })
  @IsNotEmpty({ message: 'Descreva o objetivo' })
  @MaxLength(2000, { message: 'O objetivo pode ter no máximo 2000 caracteres' })
  description: string;
}

/** PATCH /planning/objectives/:id — corrige o texto do objetivo. */
export class UpdateObjectiveDto extends CreateObjectiveDto {}

/** POST /planning/objectives/:id/goals */
export class CreateGoalDto {
  @Transform(trim)
  @IsString({ message: 'Descreva a meta' })
  @IsNotEmpty({ message: 'Descreva a meta' })
  @MaxLength(2000, { message: 'A meta pode ter no máximo 2000 caracteres' })
  description: string;

  @IsOptional()
  @IsString({ message: 'Indicador inválido' })
  @MaxLength(500, { message: 'O indicador pode ter no máximo 500 caracteres' })
  indicator?: string;

  @IsOptional()
  @IsString({ message: 'Valor da meta inválido' })
  @MaxLength(200, { message: 'O valor da meta pode ter no máximo 200 caracteres' })
  targetValue?: string;
}

/** PATCH /planning/goals/:id — corrige a meta; `null` ou vazio apaga indicador/valor. */
export class UpdateGoalDto {
  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Descreva a meta' })
  @IsNotEmpty({ message: 'Descreva a meta' })
  @MaxLength(2000, { message: 'A meta pode ter no máximo 2000 caracteres' })
  description?: string;

  @IsOptional()
  @IsString({ message: 'Indicador inválido' })
  @MaxLength(500, { message: 'O indicador pode ter no máximo 500 caracteres' })
  indicator?: string | null;

  @IsOptional()
  @IsString({ message: 'Valor da meta inválido' })
  @MaxLength(200, { message: 'O valor da meta pode ter no máximo 200 caracteres' })
  targetValue?: string | null;
}

/** PATCH /planning/goals/:id/progress */
export class UpdateGoalProgressDto {
  @IsString({ message: 'Informe o valor atual da meta' })
  @MaxLength(200, { message: 'O valor atual pode ter no máximo 200 caracteres' })
  currentValue: string;
}

/** POST /planning/objectives/:id/actions */
export class CreateActionDto {
  @Transform(trim)
  @IsString({ message: 'Informe o título da ação' })
  @IsNotEmpty({ message: 'Informe o título da ação' })
  @MaxLength(160, { message: 'O título da ação pode ter no máximo 160 caracteres' })
  title: string;

  /** 'AAAA-MM-DD' (ou ISO); o service confere a data e grava às 12:00Z. */
  @IsOptional()
  @IsString({ message: 'Prazo inválido. Use uma data no formato AAAA-MM-DD' })
  dueDate?: string;

  @IsOptional()
  @IsString({ message: 'Responsável inválido' })
  responsibleMemberId?: string;
}

/** PATCH /planning/actions/:id */
export class UpdateActionDto {
  @IsOptional()
  @IsEnum(ActionStatus, { message: 'Situação da ação inválida' })
  status?: ActionStatus;

  @IsOptional()
  @IsString({ message: 'Resultado inválido' })
  @MaxLength(2000, { message: 'O resultado pode ter no máximo 2000 caracteres' })
  resultNotes?: string;

  /** `null` ou vazio apaga o prazo. */
  @IsOptional()
  @IsString({ message: 'Prazo inválido. Use uma data no formato AAAA-MM-DD' })
  dueDate?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsString({ message: 'Informe o título da ação' })
  @IsNotEmpty({ message: 'Informe o título da ação' })
  @MaxLength(160, { message: 'O título da ação pode ter no máximo 160 caracteres' })
  title?: string;
}

/** PATCH /planning/events/:eventId/objective — `null` desvincula. */
export class LinkEventObjectiveDto {
  @IsOptional()
  @IsString({ message: 'Objetivo inválido' })
  objectiveId?: string | null;
}
