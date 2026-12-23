-- Auditoria de lançamento (22/12/2026, BDAD-10) — só aditiva: índices de expressão para a busca de
-- telefone por dígitos (login e recuperação por celular quando o E.164 exato não acha: phone-lookup.ts;
-- membro sem conta adotado no cadastro pelo app: phone-adoption.ts). Antes, cada busca varria a tabela.
-- A expressão é IDÊNTICA à das consultas (regexp_replace(phone, '\D', '', 'g')) e o predicado parcial
-- é implicado pelo WHERE delas; mudar uma sem a outra faz o Postgres deixar de usar o índice.
-- O Prisma não declara índice de expressão no schema.prisma (fica só aqui, com nota nos models).

-- CreateIndex
CREATE INDEX IF NOT EXISTS "users_phone_digits_idx" ON "users"(regexp_replace("phone", '\D', '', 'g')) WHERE "phone" IS NOT NULL;

-- CreateIndex
CREATE INDEX IF NOT EXISTS "members_phone_digits_idx" ON "members"(regexp_replace("phone", '\D', '', 'g')) WHERE "phone" IS NOT NULL AND "deletedAt" IS NULL AND "userId" IS NULL;
