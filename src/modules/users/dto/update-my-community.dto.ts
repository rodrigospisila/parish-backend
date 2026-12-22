import { IsBoolean, IsNotEmpty, IsOptional, IsString } from 'class-validator';

/** PATCH /users/me/community — escolha da comunidade (assistente do app / "Tornar principal"). */
export class UpdateMyCommunityDto {
  @IsString({ message: 'Escolha uma comunidade' })
  @IsNotEmpty({ message: 'Escolha uma comunidade' })
  communityId: string;

  @IsBoolean({ message: 'Resposta inválida para o aceite do cadastro' })
  @IsOptional()
  consentGiven?: boolean;
}
