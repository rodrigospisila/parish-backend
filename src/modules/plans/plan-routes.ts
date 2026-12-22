/**
 * Regras do plano declaradas por ROTA (Controller.método), sem mexer nos
 * controllers dos módulos. O PlanFeatureGuard consulta esta tabela antes de
 * decidir:
 *
 * - `personal`: rota "minhas" (sem recurso na URL) — a decisão sai das
 *   comunidades dos RECURSOS do próprio usuário (turma do filho, turma em que
 *   é catequista, escala em que foi escalado, pastoral de que participa), não
 *   da comunidade principal dele. A família da capela com a turma na Matriz
 *   paga passa; quem tem a comunidade principal paga mas só tem recursos em
 *   comunidades sem plano, não.
 * - `free`: parte da rota que fica aberta sem plano. Só vale quando
 *   `when(req)` é verdadeiro; o resto da rota continua pago (ex.: o fiel
 *   DESLIGAR o lembrete do dízimo passa; LIGAR continua pago).
 *
 * O spec (plan-routes.spec.ts) confere que cada chave existe de verdade no
 * controller — renomear o método sem atualizar aqui quebra o teste.
 */
export type PlanRouteRule =
  | { kind: 'personal' }
  | { kind: 'free'; reason: string; when: (req: { query?: any; params?: any; body?: any }) => boolean };

export const PLAN_ROUTE_RULES: Readonly<Record<string, PlanRouteRule>> = {
  // A21 — rotas "minhas": vale a comunidade do recurso
  'CatechesisController.myClasses': { kind: 'personal' },
  'CatechesisController.myFamily': { kind: 'personal' },
  'SchedulesController.findMyAssignments': { kind: 'personal' },
  'SwapsController.mine': { kind: 'personal' },
  'JoinRequestsController.mine': { kind: 'personal' },

  // A B12 (escalas de UM evento para o calendário grátis — GET
  // /schedules?eventId=) saiu no lançamento de 11/11/2026: evento passou a ser
  // recurso pago.

  // PATCH /tithe/my/preferences: retirar o consentimento (desligar lembrete e
  // WhatsApp) nunca depende do plano da paróquia; ligar continua pago
  'TitheController.preferences': {
    kind: 'free',
    reason: 'fiel desliga o lembrete/WhatsApp do dízimo',
    when: (req) => onlyTurnsOffTithePreferences(req.body),
  },
};

/** O pedido só DESLIGA (dia do lembrete nulo e/ou WhatsApp false), sem ligar nada. */
function onlyTurnsOffTithePreferences(body: unknown): boolean {
  if (!body || typeof body !== 'object') return true;
  const { reminderDay, whatsappOptIn } = body as { reminderDay?: unknown; whatsappOptIn?: unknown };
  return (reminderDay === undefined || reminderDay === null) && (whatsappOptIn === undefined || whatsappOptIn === false);
}

export function planRouteRule(cls: { name?: string } | undefined, handler: { name?: string } | undefined): PlanRouteRule | null {
  if (!cls?.name || !handler?.name) return null;
  return PLAN_ROUTE_RULES[`${cls.name}.${handler.name}`] ?? null;
}
