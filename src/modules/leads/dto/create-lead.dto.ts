import { Equals, IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

/**
 * Origens aceitas no formulário público (as demais — CLAIM, SUGGESTION, MANUAL — são internas).
 * PLAN_REQUEST: "Pedir contratação" em Plano e assinatura quando o checkout online está fechado (WCAS-08).
 */
export const PUBLIC_LEAD_SOURCES = ['SITE', 'DEMO_REQUEST', 'PLAN_REQUEST'] as const;

/**
 * POST /public/leads — "Quero o Parish na minha paróquia" / "Agendar demonstração".
 * E-mail OU telefone é obrigatório (checado no serviço). `website` é o honeypot:
 * campo escondido no formulário, que pessoas deixam vazio e robôs preenchem.
 */
export class CreateLeadDto {
  @IsString({ message: 'Informe o seu nome' })
  @MinLength(2, { message: 'Informe o seu nome' })
  @MaxLength(120, { message: 'Nome muito longo (até 120 caracteres)' })
  name: string;

  @IsOptional()
  @IsEmail({}, { message: 'E-mail inválido' })
  @MaxLength(160, { message: 'E-mail muito longo' })
  email?: string;

  @IsOptional()
  @IsString({ message: 'Telefone inválido' })
  @MaxLength(30, { message: 'Telefone inválido' })
  @Matches(/^[\d\s()+.-]*$/, { message: 'Telefone inválido' })
  phone?: string;

  /** Cargo declarado: pároco, secretária, coordenador... */
  @IsOptional()
  @IsString({ message: 'Função inválida' })
  @MaxLength(80, { message: 'Função muito longa (até 80 caracteres)' })
  role?: string;

  @IsOptional()
  @IsString({ message: 'Nome da paróquia inválido' })
  @MaxLength(160, { message: 'Nome da paróquia muito longo (até 160 caracteres)' })
  parishName?: string;

  @IsOptional()
  @IsString({ message: 'Cidade inválida' })
  @MaxLength(100, { message: 'Nome da cidade muito longo (até 100 caracteres)' })
  city?: string;

  @IsOptional()
  @IsString({ message: 'UF inválida' })
  @Matches(/^[A-Za-z]{2}$/, { message: 'UF inválida' })
  state?: string;

  /** Paróquia do território (busca no site); id fora do formato ou inexistente é descartado */
  @IsOptional()
  @IsString({ message: 'Paróquia inválida' })
  @MaxLength(40, { message: 'Paróquia inválida' })
  parishId?: string;

  @IsOptional()
  @IsString({ message: 'Mensagem inválida' })
  @MaxLength(2000, { message: 'Mensagem muito longa (até 2000 caracteres)' })
  message?: string;

  @IsOptional()
  @IsIn(PUBLIC_LEAD_SOURCES, { message: 'Origem do contato inválida' })
  source?: (typeof PUBLIC_LEAD_SOURCES)[number];

  @Equals(true, { message: 'É preciso autorizar o contato para enviar' })
  consent: boolean;

  /** Honeypot — deve chegar vazio */
  @IsOptional()
  @IsString({ message: 'Campo inválido' })
  @MaxLength(300, { message: 'Campo inválido' })
  website?: string;
}
