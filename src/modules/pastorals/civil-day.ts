import { BadRequestException } from '@nestjs/common';
import { civilDateAt, civilDayOrNull } from '../catechesis/civil-date';

/**
 * Data "só dia" vinda do painel (data da visita, validade do documento,
 * fundação da pastoral). O DateInput manda 'AAAA-MM-DD' ou a meia-noite UTC
 * desse dia — gravada assim, aparece como o dia ANTERIOR em Brasília (21h da
 * véspera) e o documento "vence" na noite da véspera. Esses dois formatos são
 * ancorados ao meio-dia de Brasília (mesmo dia em qualquer fuso brasileiro e
 * em UTC); instante com hora real é gravado como veio. `null` = sem data.
 */
export function parseDayInput(raw: string | null | undefined, label: string): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  const instant = new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new BadRequestException(`${label} inválida — use AAAA-MM-DD`);
  }
  const day = civilDayOrNull(value);
  const onlyDay = value.length === 10 || instant.toISOString().endsWith('T00:00:00.000Z');
  return day && onlyDay ? civilDateAt(day) : instant;
}
