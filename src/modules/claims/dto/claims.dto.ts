import {
  Equals,
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ParishClaimStatus } from '@prisma/client';

/** POST /public/parishes/:parishId/claims — "Sou da equipe desta paróquia". */
export class CreateClaimDto {
  @IsString({ message: 'Nome inválido' })
  @IsNotEmpty({ message: 'Nome é obrigatório' })
  @MinLength(2, { message: 'Nome muito curto' })
  @MaxLength(120, { message: 'Nome muito longo' })
  name: string;

  @IsEmail({}, { message: 'E-mail inválido' })
  @MaxLength(160, { message: 'E-mail muito longo' })
  email: string;

  @IsOptional()
  @IsString({ message: 'Celular inválido' })
  @MaxLength(30, { message: 'Celular inválido' })
  phone?: string;

  /** Cargo declarado: pároco, administrador paroquial, vigário, secretária, coordenador, ecônomo... */
  @IsString({ message: 'Informe a sua função na paróquia' })
  @IsNotEmpty({ message: 'Informe a sua função na paróquia' })
  @MaxLength(60, { message: 'Função muito longa' })
  role: string;

  @IsOptional()
  @IsString({ message: 'Mensagem inválida' })
  @MaxLength(1000, { message: 'Mensagem muito longa (até 1000 caracteres)' })
  message?: string;

  /** Link da provisão do pároco / carta da cúria (revisão manual) */
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'Link do documento inválido (use https://)' })
  @MaxLength(500, { message: 'Link do documento muito longo (até 500 caracteres)' })
  evidenceUrl?: string;

  @IsOptional()
  @IsString({ message: 'Comunidade inválida' })
  @MaxLength(40, { message: 'Comunidade inválida' })
  communityId?: string;

  @IsBoolean({ message: 'Consentimento inválido' })
  @Equals(true, {
    message: 'É preciso concordar com o uso dos seus dados para analisarmos o pedido',
  })
  consent: boolean;
}

export class SendClaimCodeDto {
  @IsIn(['PHONE', 'EMAIL'], { message: 'Canal inválido (PHONE ou EMAIL)' })
  channel: 'PHONE' | 'EMAIL';
}

export class VerifyClaimCodeDto {
  @IsString({ message: 'Código inválido' })
  @Matches(/^\d{6}$/, { message: 'O código tem 6 números' })
  code: string;
}

/** Página máxima da fila de reivindicações (GET /platform/claims). */
export const CLAIMS_PAGE_MAX = 300;

export class ListClaimsQueryDto {
  @IsOptional()
  @IsIn(Object.values(ParishClaimStatus), { message: 'Situação inválida' })
  status?: ParishClaimStatus;

  /** Paróquia, cidade, nome, e-mail ou celular de quem pediu */
  @IsOptional()
  @IsString({ message: 'Busca inválida' })
  @MaxLength(80, { message: 'Busca muito longa (até 80 caracteres)' })
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Quantidade inválida' })
  @Min(1, { message: 'Quantidade inválida' })
  @Max(CLAIMS_PAGE_MAX, { message: `Quantidade inválida (até ${CLAIMS_PAGE_MAX})` })
  limit?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Posição inválida' })
  @Min(0, { message: 'Posição inválida' })
  offset?: number;
}

export class ReviewClaimDto {
  @IsIn(['APPROVE', 'REJECT'], { message: 'Ação inválida (APPROVE ou REJECT)' })
  action: 'APPROVE' | 'REJECT';

  @IsOptional()
  @IsString({ message: 'Observação inválida' })
  @MaxLength(1000, { message: 'Observação muito longa (até 1000 caracteres)' })
  note?: string;
}
