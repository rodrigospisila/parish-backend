import { ArrayMaxSize, IsArray, IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

export class RegisterVisitDto {
  @IsDateString({}, { message: 'Informe a data da visita' })
  date: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20, { message: 'Informe no máximo 20 visitadores' })
  @IsString({ each: true })
  visitorMemberIds?: string[];

  @IsOptional()
  @IsString()
  @MaxLength(5000, { message: 'As anotações podem ter no máximo 5.000 caracteres' })
  notes?: string;
}
