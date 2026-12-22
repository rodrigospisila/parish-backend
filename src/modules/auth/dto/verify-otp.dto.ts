import { IsString, IsNotEmpty, Length } from 'class-validator';

export class VerifyOtpDto {
  @IsString({ message: 'Informe o celular' })
  @IsNotEmpty({ message: 'Celular é obrigatório' })
  phone: string;

  @IsString({ message: 'Informe o código de 6 dígitos' })
  @IsNotEmpty({ message: 'Código é obrigatório' })
  @Length(6, 6, { message: 'Código deve ter 6 dígitos' })
  code: string;
}
