import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsBoolean, IsDateString, IsOptional } from 'class-validator';

/** Teto de datas por duplicação (cada data cria um evento, e com copyTeam também as escalas). */
export const DUPLICATE_EVENT_MAX_DATES = 120;

export class DuplicateEventDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Escolha pelo menos uma data' })
  @ArrayMaxSize(DUPLICATE_EVENT_MAX_DATES, {
    message: `Escolha no máximo ${DUPLICATE_EVENT_MAX_DATES} datas por vez`,
  })
  @IsDateString({}, { each: true })
  dates: string[]; // Array de datas para duplicar o evento

  @IsOptional()
  @IsBoolean()
  copyTeam?: boolean; // Quando true, clona a escala (e a equipe) do evento original para cada nova data
}
