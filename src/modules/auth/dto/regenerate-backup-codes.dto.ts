import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/** Gera códigos de recuperação novos do 2FA: senha atual + código do autenticador (ou um de recuperação). */
export class RegenerateBackupCodesDto {
  @IsString({ message: 'Digite a sua senha' })
  @IsNotEmpty({ message: 'Digite a sua senha' })
  @MaxLength(256, { message: 'Senha inválida' })
  password: string;

  @IsString({ message: 'Digite o código do autenticador' })
  @IsNotEmpty({ message: 'Digite o código do autenticador' })
  @MaxLength(32, { message: 'Código inválido' })
  code: string;
}
