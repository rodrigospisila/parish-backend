import {
  Equals,
  IsBoolean,
  IsEmail,
  IsNotEmpty,
  IsString,
  MinLength,
  IsEnum,
  IsOptional,
} from 'class-validator';
import { UserRole } from '@prisma/client';

export class RegisterDto {
  @IsEmail({}, { message: 'Email inválido' })
  @IsNotEmpty({ message: 'Email é obrigatório' })
  email: string;

  @IsString({ message: 'Senha deve ser uma string' })
  @IsNotEmpty({ message: 'Senha é obrigatória' })
  @MinLength(8, { message: 'Senha deve ter no mínimo 8 caracteres' })
  password: string;

  @IsString({ message: 'Nome deve ser uma string' })
  @IsNotEmpty({ message: 'Nome é obrigatório' })
  name: string;

  // Mantido para o app 1.2.0, que ainda manda o celular digitado: o servidor
  // o ignora (só vale o verifiedPhoneToken), mas tirá-lo daria 400 no cadastro
  // (forbidNonWhitelisted). Coberto por app-contract.spec.ts.
  @IsString({ message: 'Celular inválido' })
  @IsOptional()
  phone?: string;

  @IsEnum(UserRole, { message: 'Perfil de usuário inválido' })
  @IsOptional()
  role?: UserRole;

  // IDs são cuid (não UUID) — validar apenas como string
  @IsString({ message: 'ID da diocese inválido' })
  @IsOptional()
  dioceseId?: string;

  @IsString({ message: 'ID da paróquia inválido' })
  @IsOptional()
  parishId?: string;

  @IsString({ message: 'ID da comunidade inválido' })
  @IsOptional()
  communityId?: string;

  // Aceite dos termos/política no cadastro público (M4, LGPD art. 8º §2º).
  // `false` explícito: 400. AUSENTE (app 1.0.0, que não mandava o campo —
  // revisão #30/#35): a conta é criada com o aceite PENDENTE (acceptedTermsAt
  // nulo) e o aviso de aceite cobra no primeiro acesso (termsAcceptanceRequired).
  @IsOptional()
  @Equals(true, { message: 'É preciso aceitar os termos de uso e a política de privacidade' })
  @IsBoolean({ message: 'Consentimento deve ser um booleano' })
  consentGiven?: boolean;

  @IsString()
  @IsOptional()
  verifiedPhoneToken?: string;
}

