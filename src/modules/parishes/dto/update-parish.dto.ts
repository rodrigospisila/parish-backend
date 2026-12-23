import { OmitType, PartialType } from '@nestjs/mapped-types';
import { IsOptional, IsString } from 'class-validator';
import { CreateParishDto } from './create-parish.dto';

export class UpdateParishDto extends PartialType(OmitType(CreateParishDto, ['zipCode'] as const)) {
  /**
   * CEP opcional na edição (pode ficar vazio): as paróquias da carga do
   * território vieram sem CEP, e corrigir só o telefone não pode exigir o CEP.
   */
  @IsOptional()
  @IsString({ message: 'O CEP precisa ser um texto' })
  zipCode?: string;
}
