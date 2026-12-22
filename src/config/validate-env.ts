/**
 * Validação de variáveis de ambiente críticas de segurança.
 * A aplicação NÃO deve subir com segredos ausentes, vazios ou placeholders.
 */

const MIN_SECRET_LENGTH = 32;

const PLACEHOLDER_PATTERN = /(your|change|example|placeholder|secret-key|default)/i;

function assertStrongSecret(name: string): void {
  const value = process.env[name];

  if (!value || value.trim().length === 0) {
    throw new Error(
      `[SEGURANÇA] Variável de ambiente ${name} não definida. ` +
        `Gere um segredo forte (ex.: openssl rand -hex 32) e defina no .env ou no ambiente de deploy.`,
    );
  }

  if (value.trim().length < MIN_SECRET_LENGTH) {
    throw new Error(
      `[SEGURANÇA] ${name} muito curto (mínimo ${MIN_SECRET_LENGTH} caracteres). ` +
        `Gere um segredo forte: openssl rand -hex 32`,
    );
  }

  if (PLACEHOLDER_PATTERN.test(value)) {
    throw new Error(
      `[SEGURANÇA] ${name} parece ser um placeholder. Substitua por um segredo real.`,
    );
  }
}

export function validateEnv(): void {
  assertStrongSecret('JWT_SECRET');
  assertStrongSecret('JWT_REFRESH_SECRET');

  if (!process.env.DATABASE_URL) {
    throw new Error('[SEGURANÇA] DATABASE_URL não definida.');
  }

  const production = process.env.NODE_ENV === 'production';

  // Provedores de pagamento (dízimo D3) e segredo do 2FA: sem a chave, o
  // cadastro de provedor e o 2FA são recusados com mensagem clara em vez de
  // derrubar o servidor. Em produção é erro de configuração (no log, sem
  // impedir a subida): as credenciais já cifradas dependem desta chave.
  if (!process.env.PAYMENTS_ENCRYPTION_KEY) {
    const message = 'PAYMENTS_ENCRYPTION_KEY não definida — provedores de pagamento do dízimo e 2FA ficam indisponíveis.';
    if (production) console.error(`[CONFIG] ${message} Defina a MESMA chave de antes (nunca troque).`);
    else console.warn(`[AVISO] ${message}`);
  }

  // Sem PLAN_ENFORCEMENT o bloqueio de plano cai em "log" (parseEnforcement):
  // os recursos pagos ficam liberados para todos. Em produção é quase sempre
  // um serviço recriado sem a variável.
  if (production && !process.env.PLAN_ENFORCEMENT?.trim()) {
    console.error('[CONFIG] PLAN_ENFORCEMENT não definida — o bloqueio de plano está em "log" e libera os recursos pagos. Em produção use PLAN_ENFORCEMENT=on.');
  }

  // Em produção, CORS aberto ("*") não é aceitável com credenciais
  if (production) {
    const corsOrigin = process.env.CORS_ORIGIN?.trim();
    if (!corsOrigin || corsOrigin === '*') {
      throw new Error(
        '[SEGURANÇA] Em produção, CORS_ORIGIN deve listar explicitamente as origens permitidas (separadas por vírgula).',
      );
    }
  }
}
