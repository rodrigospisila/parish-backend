import { IsString, IsNotEmpty, MinLength } from 'class-validator';

export class ChangePasswordDto {
  @IsString({ message: 'Informe a senha atual' })
  @IsNotEmpty({ message: 'Informe a senha atual' })
  currentPassword: string;

  @IsString({ message: 'Informe a nova senha' })
  @IsNotEmpty({ message: 'Informe a nova senha' })
  @MinLength(8, { message: 'A nova senha deve ter no mínimo 8 caracteres' })
  newPassword: string;
}
