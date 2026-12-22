import { IsNotEmpty, IsString, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @IsString({ message: 'Informe o código de redefinição' })
  @IsNotEmpty({ message: 'Informe o código de redefinição' })
  token: string;

  @IsString({ message: 'Informe a nova senha' })
  @IsNotEmpty({ message: 'Informe a nova senha' })
  @MinLength(8, { message: 'A nova senha deve ter no mínimo 8 caracteres' })
  newPassword: string;
}
