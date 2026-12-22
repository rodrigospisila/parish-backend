import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEnum,
  IsBoolean,
  IsDateString,
  MaxLength,
} from 'class-validator';
import { MemberStatus, MemberType, Gender, MaritalStatus } from '@prisma/client';
import { Transform } from 'class-transformer';
import { normalizeBrazilianPhone } from '../../messaging/log-mask';

export class CreateMemberDto {
  @IsString({ message: 'Nome completo precisa ser um texto' })
  @IsNotEmpty({ message: 'Preencha o campo Nome completo' })
  fullName: string;

  @IsEnum(MemberType, { message: 'Tipo de membro com valor inválido' })
  @IsOptional()
  memberType?: MemberType;

  @IsString({ message: 'Nome do contato de emergência precisa ser um texto' })
  @IsOptional()
  emergencyContactName?: string;

  @IsString({ message: 'Telefone do contato de emergência precisa ser um texto' })
  @IsOptional()
  emergencyContactPhone?: string;

  @IsString({ message: 'Parentesco do contato de emergência precisa ser um texto' })
  @IsOptional()
  emergencyContactRelation?: string;

  @IsDateString({}, { message: 'Data de nascimento inválida' })
  @IsOptional()
  birthDate?: string;

  @IsString({ message: 'CPF precisa ser um texto' })
  @IsOptional()
  cpf?: string;

  @IsString({ message: 'RG precisa ser um texto' })
  @IsOptional()
  rg?: string;

  @IsEnum(Gender, { message: 'Sexo com valor inválido' })
  @IsOptional()
  gender?: Gender;

  @IsEnum(MaritalStatus, { message: 'Estado civil com valor inválido' })
  @IsOptional()
  maritalStatus?: MaritalStatus;

  @IsString({ message: 'Profissão precisa ser um texto' })
  @IsOptional()
  occupation?: string;

  @IsString({ message: 'As observações precisam ser um texto' })
  @IsOptional()
  @MaxLength(2000, { message: 'As observações podem ter até 2.000 caracteres' })
  notes?: string;

  @IsString({ message: 'Foto inválida' })
  @IsOptional()
  photoUrl?: string;

  // E.164 (+55…) sempre que der para normalizar (A23): a adoção do cadastro
  // pelo app compara com o celular verificado por SMS, que vem em E.164.
  // Número que não normaliza (estrangeiro, incompleto) fica como digitado.
  @Transform(({ value }) => (typeof value === 'string' ? normalizeBrazilianPhone(value) ?? value.trim() : value))
  @IsString({ message: 'Celular precisa ser um texto' })
  @IsOptional()
  phone?: string;

  @IsString({ message: 'E-mail precisa ser um texto' })
  @IsOptional()
  email?: string;

  @IsString({ message: 'CEP precisa ser um texto' })
  @IsOptional()
  zipCode?: string;

  @IsString({ message: 'Rua precisa ser um texto' })
  @IsOptional()
  street?: string;

  @IsString({ message: 'Número precisa ser um texto' })
  @IsOptional()
  number?: string;

  @IsString({ message: 'Complemento precisa ser um texto' })
  @IsOptional()
  complement?: string;

  @IsString({ message: 'Bairro precisa ser um texto' })
  @IsOptional()
  neighborhood?: string;

  @IsString({ message: 'Cidade precisa ser um texto' })
  @IsOptional()
  city?: string;

  @IsString({ message: 'Estado (UF) precisa ser um texto' })
  @IsOptional()
  state?: string;

  @IsString({ message: 'Nome do pai precisa ser um texto' })
  @IsOptional()
  fatherName?: string;

  @IsString({ message: 'Nome da mãe precisa ser um texto' })
  @IsOptional()
  motherName?: string;

  @IsString({ message: 'Cônjuge inválido' })
  @IsOptional()
  spouseId?: string;

  @IsEnum(MemberStatus, { message: 'Situação com valor inválido' })
  @IsOptional()
  status?: MemberStatus;

  @IsBoolean({ message: 'Consentimento precisa ser sim ou não' })
  @IsOptional()
  consentGiven?: boolean;

  // `userId` NÃO é aceito aqui nem no update (PartialType): ligar a ficha a uma
  // conta é fluxo próprio (cadastro/adoção por telefone verificado) — pelo
  // corpo, um gestor religaria o cadastro à conta de outra pessoa.

  @IsString({ message: 'Responsável inválido' })
  @IsOptional()
  responsibleId?: string;

  @IsString({ message: 'Comunidade inválida' })
  @IsNotEmpty({ message: 'Preencha o campo Comunidade' })
  communityId: string;
}

