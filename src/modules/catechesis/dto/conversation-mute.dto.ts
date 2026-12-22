import { IsBoolean } from 'class-validator';

/** Silenciar (true) ou voltar a receber (false) os avisos de uma conversa da catequese. */
export class ConversationMuteDto {
  @IsBoolean({ message: 'Informe se a conversa fica silenciada (sim ou não)' })
  muted!: boolean;
}
