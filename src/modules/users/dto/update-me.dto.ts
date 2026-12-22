import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * PATCH /users/me — correção dos próprios dados de acesso (LGPD art. 18, III).
 * E-mail e celular são os canais de login e de recuperação da senha: trocar
 * qualquer um exige a senha atual, e o celular novo só entra verificado por
 * SMS (`verifiedPhoneToken` de POST /auth/otp/verify), como no cadastro.
 */
export class UpdateMeDto {
  @IsString({ message: 'Informe o nome' })
  @IsNotEmpty({ message: 'Informe o nome' })
  @MaxLength(120, { message: 'O nome pode ter no máximo 120 caracteres' })
  @IsOptional()
  name?: string;

  @IsEmail({}, { message: 'E-mail inválido' })
  @MaxLength(254, { message: 'E-mail inválido' })
  @IsOptional()
  email?: string;

  @IsString({ message: 'Confirme o celular pelo código enviado por SMS' })
  @IsNotEmpty({ message: 'Confirme o celular pelo código enviado por SMS' })
  @IsOptional()
  verifiedPhoneToken?: string;

  @IsString({ message: 'Digite a sua senha atual' })
  @MaxLength(256, { message: 'Senha inválida' })
  @IsOptional()
  currentPassword?: string;
}
