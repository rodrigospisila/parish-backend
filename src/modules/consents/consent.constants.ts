import { NotificationType } from '@prisma/client';

/**
 * Versão vigente da política de privacidade / termos de uso.
 * Incrementar quando o texto mudar de forma material (novo aceite é exigido).
 * O texto aceito é o das páginas /privacidade e /termos do painel, que mostram
 * esta versão (GET /legal/policy-version); cada versão publicada fica
 * arquivada em docs/politicas/<versão>.md (LGPD-10).
 */
export const CURRENT_POLICY_VERSION = '2026-07-14';

/**
 * Notificações ESSENCIAIS (operacionais/transacionais): sempre enviadas,
 * independentemente do opt-out de comunicações. São necessárias para a pessoa
 * exercer seu serviço pastoral ou para segurança da conta — não são marketing.
 * Aviso de segurança enviado com um tipo comum (ex.: TEAM_BROADCAST no aviso
 * de reivindicação da paróquia) não entra aqui — o tipo inteiro deixaria de
 * respeitar o opt-out: quem envia marca `essential: true` no NotifyOptions.
 */
export const ESSENTIAL_NOTIFICATION_TYPES: ReadonlySet<NotificationType> = new Set([
  NotificationType.ASSIGNMENT_CREATED,
  NotificationType.ASSIGNMENT_DECLINED,
  NotificationType.ASSIGNMENT_REPLACED,
  NotificationType.SCHEDULE_CANCELLED,
  NotificationType.SCHEDULE_REMINDER,
  // Dízimo: confirmação/conferência de um pagamento feito pelo fiel é transacional
  NotificationType.TITHE,
]);

/**
 * true quando o tipo de notificação respeita o opt-out de comunicações
 * (informativo/não essencial). Ex.: NEWS, DAILY_LITURGY, EVENT_REMINDER.
 */
export function isOptOutable(type: NotificationType): boolean {
  return !ESSENTIAL_NOTIFICATION_TYPES.has(type);
}
