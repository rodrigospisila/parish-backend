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
  @IsEmail({}, { message: 'E-mail inválido' })
  @IsNotEmpty({ message: 'Informe o e-mail' })
  email: string;

  @IsString({ message: 'Informe a senha' })
  @IsNotEmpty({ message: 'Senha é obrigatória' })
  @MinLength(8, { message: 'Senha deve ter no mínimo 8 caracteres' })
  password: string;

  @IsString({ message: 'Informe o nome' })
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
  @IsString({ message: 'Diocese inválida' })
  @IsOptional()
  dioceseId?: string;

  @IsString({ message: 'Paróquia inválida' })
  @IsOptional()
  parishId?: string;

  @IsString({ message: 'Comunidade inválida' })
  @IsOptional()
  communityId?: string;

  // Aceite dos termos/política no cadastro público (M4, LGPD art. 8º §2º).
  // `false` explícito: 400. AUSENTE (app 1.0.0, que não mandava o campo —
  // revisão #30/#35): a conta é criada com o aceite PENDENTE (acceptedTermsAt
  // nulo) e o aviso de aceite cobra no primeiro acesso (termsAcceptanceRequired).
  @IsOptional()
  @Equals(true, { message: 'É preciso aceitar os termos de uso e a política de privacidade' })
  @IsBoolean({ message: 'Consentimento inválido' })
  consentGiven?: boolean;

  @IsString()
  @IsOptional()
  verifiedPhoneToken?: string;
}

