/**
 * Senha inicial das contas criadas pelos seeds e scripts de administração
 * (achado INFR-02 da auditoria): nunca uma senha fixa no código nem na
 * documentação, que é pública no GitHub.
 *
 *   const { seedPassword } = require('./lib/seed-password.cjs');
 *   const { password, generated } = seedPassword();
 *
 * Usa SEED_ADMIN_PASSWORD quando definida (pelo menos 12 caracteres); senão
 * gera uma aleatória. O script imprime a senha gerada UMA vez e grava a conta
 * com forcePasswordChange: true (troca obrigatória no primeiro acesso).
 */
const crypto = require('crypto');

const MIN_LENGTH = 12;

function seedPassword(env = process.env) {
  const fromEnv = String(env.SEED_ADMIN_PASSWORD || '').trim();
  if (fromEnv) {
    if (fromEnv.length < MIN_LENGTH) {
      throw new Error(`SEED_ADMIN_PASSWORD precisa ter pelo menos ${MIN_LENGTH} caracteres.`);
    }
    return { password: fromEnv, generated: false };
  }
  // 24 caracteres aleatórios + maiúscula, minúscula, número e símbolo (regra de senha forte)
  return { password: `${crypto.randomBytes(18).toString('base64url')}Aa1!`, generated: true };
}

/** Linha para o terminal: a senha gerada (uma vez) ou de onde ela veio. */
function describeSeedPassword({ password, generated }) {
  return generated ? `${password}  (gerada agora — anote; não será mostrada de novo)` : 'a definida em SEED_ADMIN_PASSWORD';
}

module.exports = { seedPassword, describeSeedPassword };
