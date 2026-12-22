import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

/** Link do arquivo e validade continuam validados no service (só https; AAAA-MM-DD). */
export class CreateDocumentDto {
  @IsString()
  @IsNotEmpty({ message: 'Informe o título' })
  @MaxLength(200, { message: 'O título pode ter no máximo 200 caracteres' })
  title: string;

  @IsString()
  @IsNotEmpty({ message: 'Informe a categoria' })
  @MaxLength(80, { message: 'A categoria pode ter no máximo 80 caracteres' })
  category: string;

  @IsOptional()
  @IsString()
  communityId?: string;

  @IsOptional()
  @IsString()
  communityPastoralId?: string;

  @IsOptional()
  @IsString()
  responsibleMemberId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  storageKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Link do arquivo inválido' })
  fileUrl?: string;

  @IsOptional()
  @IsString()
  validUntil?: string;
}

export class AddDocumentVersionDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  storageKey?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000, { message: 'Link do arquivo inválido' })
  fileUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'A observação pode ter no máximo 1.000 caracteres' })
  notes?: string;
}

export class ArchiveDocumentDto {
  @IsBoolean({ message: 'Informe se o documento fica arquivado' })
  isArchived: boolean;
}

/** Correção dos dados do documento. `communityId` null = paróquia inteira; `validUntil` null = sem validade. */
export class UpdateDocumentDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Informe o título' })
  @MaxLength(200, { message: 'O título pode ter no máximo 200 caracteres' })
  title?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'Informe a categoria' })
  @MaxLength(80, { message: 'A categoria pode ter no máximo 80 caracteres' })
  category?: string;

  @IsOptional()
  @IsString()
  communityId?: string | null;

  @IsOptional()
  @IsString()
  validUntil?: string | null;
}
