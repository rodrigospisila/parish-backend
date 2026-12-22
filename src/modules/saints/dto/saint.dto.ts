import { PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, IsUrl, Max, MaxLength, Min } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Santo do catálogo global (POST /saints). */
export class CreateSaintDto {
  @Transform(trim)
  @IsString({ message: 'Informe o nome do santo' })
  @IsNotEmpty({ message: 'Informe o nome do santo' })
  @MaxLength(200, { message: 'O nome do santo pode ter até 200 caracteres' })
  name: string;

  @IsOptional()
  @IsInt({ message: 'Mês da festa deve estar entre 1 e 12' })
  @Min(1, { message: 'Mês da festa deve estar entre 1 e 12' })
  @Max(12, { message: 'Mês da festa deve estar entre 1 e 12' })
  feastMonth?: number | null;

  @IsOptional()
  @IsInt({ message: 'Dia da festa deve estar entre 1 e 31' })
  @Min(1, { message: 'Dia da festa deve estar entre 1 e 31' })
  @Max(31, { message: 'Dia da festa deve estar entre 1 e 31' })
  feastDay?: number | null;

  @IsOptional()
  @IsString({ message: 'O padroado precisa ser um texto' })
  @MaxLength(500, { message: 'O campo "padroeiro de" pode ter até 500 caracteres' })
  patronOf?: string | null;

  @IsOptional()
  @IsString({ message: 'A biografia precisa ser um texto' })
  @MaxLength(20000, { message: 'A biografia pode ter até 20.000 caracteres' })
  biography?: string | null;

  @IsOptional()
  @Transform(trim)
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true },
    { message: 'Informe o endereço completo da imagem (começando com https://)' },
  )
  @MaxLength(1000, { message: 'O endereço da imagem pode ter até 1.000 caracteres' })
  imageUrl?: string | null;
}

/** Edição do santo (PATCH /saints/:id): todos os campos opcionais. */
export class UpdateSaintDto extends PartialType(CreateSaintDto) {}

/** Vínculo de padroeiro (POST /saints/:id/patronages): exatamente um nível. */
export class AddPatronageDto {
  @IsOptional()
  @IsString({ message: 'Diocese inválida' })
  dioceseId?: string;

  @IsOptional()
  @IsString({ message: 'Paróquia inválida' })
  parishId?: string;

  @IsOptional()
  @IsString({ message: 'Comunidade inválida' })
  communityId?: string;

  @IsOptional()
  @IsBoolean({ message: 'Padroeiro principal precisa ser sim ou não' })
  isPrimary?: boolean;

  @IsOptional()
  @IsString({ message: 'A observação precisa ser um texto' })
  @MaxLength(500, { message: 'A observação pode ter até 500 caracteres' })
  notes?: string;
}
