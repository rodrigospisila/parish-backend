import { IsString, IsNotEmpty } from 'class-validator';

export class SendOtpDto {
  @IsString({ message: 'Informe o celular' })
  @IsNotEmpty({ message: 'Celular é obrigatório' })
  phone: string;
}
