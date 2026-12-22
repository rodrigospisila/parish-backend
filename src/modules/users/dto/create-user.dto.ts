import {
  IsString,
  IsNotEmpty,
  IsEmail,
  IsEnum,
  IsOptional,
  MinLength,
  IsArray,
  IsBoolean,
  IsString as IsStringEach,
} from 'class-validator';
import { UserRole, ClergyTitle } from '@prisma/client';

export class CreateUserDto {
  @IsEmail({}, { message: 'E-mail inválido' })
  @IsNotEmpty({ message: 'Informe o e-mail' })
  email: string;

  @IsString({ message: 'Informe a senha' })
  @IsNotEmpty({ message: 'Informe a senha' })
  @MinLength(8, { message: 'A senha deve ter no mínimo 8 caracteres' })
  password: string;

  @IsString({ message: 'Informe o nome' })
  @IsNotEmpty({ message: 'Informe o nome' })
  name: string;

  // null limpa o telefone (users.phone é unique; vazio é normalizado para null no service)
  @IsString({ message: 'Celular inválido' })
  @IsOptional()
  phone?: string | null;

  @IsEnum(UserRole, { message: 'Perfil inválido' })
  @IsNotEmpty({ message: 'Escolha o perfil' })
  role: UserRole;

  // Cargo eclesiástico (opcional): Bispo/Pároco/Diácono. null limpa.
  @IsEnum(ClergyTitle, { message: 'Cargo inválido' })
  @IsOptional()
  clergyTitle?: ClergyTitle | null;

  @IsString({ message: 'Diocese inválida' })
  @IsOptional()
  dioceseId?: string;

  @IsString({ message: 'Paróquia inválida' })
  @IsOptional()
  parishId?: string;

  @IsString({ message: 'Comunidade inválida' })
  @IsOptional()
  communityId?: string;

  @IsArray({ message: 'Lista de comunidades inválida' })
  @IsOptional()
  communityIds?: string[];

  @IsArray({ message: 'Lista de pastorais inválida' })
  @IsOptional()
  @IsStringEach({ each: true, message: 'Lista de pastorais inválida' })
  pastoralIds?: string[];

  @IsBoolean({ message: 'Resposta inválida para o aceite do cadastro' })
  @IsOptional()
  consentGiven?: boolean;
}
