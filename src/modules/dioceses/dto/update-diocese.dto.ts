import { OmitType, PartialType } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { CreateDioceseDto } from './create-diocese.dto';

export class UpdateDioceseDto extends PartialType(OmitType(CreateDioceseDto, ['zipCode'] as const)) {
  /**
   * CEP opcional na edição (pode ficar vazio): as 281 dioceses da carga do
   * território vieram sem CEP, e corrigir só o telefone não pode exigir o CEP.
   */
  @IsOptional()
  @IsString({ message: 'O CEP precisa ser um texto' })
  zipCode?: string;
}
