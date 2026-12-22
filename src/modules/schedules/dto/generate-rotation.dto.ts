import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreateSchedulePastoralSettingDto } from './create-schedule.dto';

/** Limite do lote: o painel manda as escalas abertas do período listado. */
export const GENERATE_ROTATION_MAX_SCHEDULES = 500;

export class GenerateRotationSlotOverrideDto {
  @IsString()
  @IsNotEmpty()
  scheduleId: string;

  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateSchedulePastoralSettingDto)
  settings: CreateSchedulePastoralSettingDto[];
}

/** Gerador de rodízio: prévia (dryRun) ou publicação em lote. */
export class GenerateRotationDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Escolha ao menos uma escala para o rodízio' })
  @ArrayMaxSize(GENERATE_ROTATION_MAX_SCHEDULES, {
    message: `Escolha no máximo ${GENERATE_ROTATION_MAX_SCHEDULES} escalas por vez`,
  })
  @IsString({ each: true })
  scheduleIds: string[];

  @IsOptional()
  @IsBoolean()
  dryRun?: boolean;

  /** Vagas por pastoral definidas na própria geração (persistidas ao publicar) */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(GENERATE_ROTATION_MAX_SCHEDULES)
  @ValidateNested({ each: true })
  @Type(() => GenerateRotationSlotOverrideDto)
  slotOverrides?: GenerateRotationSlotOverrideDto[];

  /** Casais juntos (política preferencial) nas pastorais com a regra ativa; default true */
  @IsOptional()
  @IsBoolean()
  couplesTogether?: boolean;
}
