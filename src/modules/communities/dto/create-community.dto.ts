import { IsString, IsNotEmpty, IsOptional, IsEnum, IsNumber, IsBoolean, IsIn, Matches, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { GeoPrecision, EntityStatus } from '@prisma/client';

/** '' ou só espaços → null (o painel manda o campo vazio ao apagar o contato). */
const emptyToNull = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? (value.trim() === '' ? null : value.trim()) : value;

/** Apara o texto; o resto passa como veio para a validação. */
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Endereço com as mesmas regras do PATCH de localização (UpdateCommunityLocationDto). */
export class CreateCommunityDto {
  @Transform(trim)
  @IsString({ message: 'Informe o nome da comunidade' })
  @IsNotEmpty({ message: 'Informe o nome da comunidade' })
  @MaxLength(200, { message: 'O nome pode ter no máximo 200 caracteres' })
  name: string;

  @Transform(trim)
  @IsString({ message: 'Informe o endereço' })
  @IsNotEmpty({ message: 'O endereço não pode ficar vazio' })
  @MaxLength(300, { message: 'O endereço pode ter no máximo 300 caracteres' })
  address: string;

  @Transform(trim)
  @IsString({ message: 'Informe a cidade' })
  @IsNotEmpty({ message: 'A cidade não pode ficar vazia' })
  @MaxLength(120, { message: 'A cidade pode ter no máximo 120 caracteres' })
  city: string;

  /** UF com 2 letras (define o fuso dos horários da comunidade). */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z]{2}$/, { message: 'UF inválida: use a sigla com 2 letras' })
  state: string;

  @Transform(trim)
  @IsString({ message: 'Informe o CEP' })
  @IsNotEmpty({ message: 'O CEP não pode ficar vazio' })
  @MaxLength(12, { message: 'O CEP pode ter no máximo 12 caracteres' })
  zipCode: string;

  @Transform(emptyToNull)
  @IsString()
  @IsOptional()
  phone?: string | null;

  @Transform(emptyToNull)
  @IsString()
  @IsOptional()
  email?: string | null;

  @IsString()
  @IsOptional()
  website?: string;

  @IsString()
  @IsOptional()
  logoUrl?: string;

  @IsString()
  @IsOptional()
  coordinatorName?: string;

  @IsNumber()
  @IsOptional()
  latitude?: number;

  @IsNumber()
  @IsOptional()
  longitude?: number;

  /** Origem da coordenada: MANUAL (pino posto no mapa), STREET ou CITY. */
  @IsOptional()
  @IsEnum(GeoPrecision)
  geoPrecision?: GeoPrecision | null;

  /** Origem declarada pelo cliente: 'manual' (pino no mapa) ou 'gps' (celular no local). */
  @IsOptional()
  @IsIn(['manual', 'gps'])
  geoSource?: 'manual' | 'gps' | null;

  @IsString()
  @IsNotEmpty()
  parishId: string;

  @IsEnum(EntityStatus)
  @IsOptional()
  status?: EntityStatus;

  // Habilita o fallback de notificação por SMS para membros sem app (custo por comunidade)
  @IsBoolean()
  @IsOptional()
  smsEnabled?: boolean;
}

