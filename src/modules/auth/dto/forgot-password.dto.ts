import { IsEmail, IsOptional, IsString, MaxLength, ValidateIf } from 'class-validator';

/**
 * Identifica a conta por e-mail OU telefone. Pelo menos um deve ser informado.
 * A resposta é sempre genérica (não revela se a conta existe).
 * `email` sem "@" é tratado como celular: o app 1.2.0 só tem o campo "E-mail"
 * e quem entrou só com o celular digita o número nele.
 */
export class ForgotPasswordDto {
  @ValidateIf((dto: ForgotPasswordDto) => typeof dto.email !== 'string' || dto.email.includes('@'))
  @IsEmail({}, { message: 'E-mail inválido' })
  @IsOptional()
  email?: string;

  @IsString({ message: 'Celular inválido' })
  @MaxLength(30, { message: 'Celular inválido' })
  @IsOptional()
  phone?: string;
}
