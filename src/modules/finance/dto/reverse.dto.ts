import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Estorno de lançamento manual ou de contribuição de dízimo: motivo opcional (vai na descrição e na auditoria). */
export class ReverseDto {
  @IsOptional()
  @IsString({ message: 'Motivo inválido' })
  @MaxLength(200, { message: 'Motivo muito longo (até 200 caracteres)' })
  reason?: string;
}
