-- Auditoria de lançamento (22/12/2026, lote f-api parte 2) — só aditiva: colunas opcionais ou com
-- padrão, tabelas novas (vazias) e índices.
-- BCAT-14/BDAD-03: o histórico de avisos da turma passa a filtrar por coluna com índice
--   (antes: JSON data->>'classId' em todas as notificações de catequese do país).
-- CAPP-10: sistema do aparelho do token de push (push de dízimo não vai a iPhone).
-- LGPD-06/ALOJ-02: conferência de documentos da catequese por IA ligada pela paróquia e
--   autorizada pela família, por matrícula.
-- BESC-04/ADIZ-02: denúncias e bloqueio de autor no mural de oração.
-- ACAT-02: silenciar os avisos de uma conversa da catequese.

-- AlterTable
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pushPlatform" TEXT;

-- AlterTable
ALTER TABLE "parishes" ADD COLUMN IF NOT EXISTS "catechesisAiDocCheck" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "notifications" ADD COLUMN IF NOT EXISTS "classId" TEXT;

-- AlterTable
ALTER TABLE "catechesis_enrollments" ADD COLUMN IF NOT EXISTS "aiDocCheckConsentAt" TIMESTAMP(3);

-- Preenche a coluna nova nos avisos de catequese já gravados (só onde está vazia)
UPDATE "notifications"
SET "classId" = "data"->>'classId'
WHERE "classId" IS NULL
  AND "type" = 'CATECHESIS'
  AND jsonb_typeof("data") = 'object'
  AND jsonb_typeof("data"->'classId') = 'string';

-- CreateTable
CREATE TABLE IF NOT EXISTS "prayer_request_reports" (
    "id" TEXT NOT NULL,
    "prayerRequestId" TEXT NOT NULL,
    "reporterUserId" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prayer_request_reports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "prayer_request_author_blocks" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "blockedMemberId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prayer_request_author_blocks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "catechesis_conversation_mutes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "enrollmentId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "catechesis_conversation_mutes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "prayer_request_reports_reporterUserId_idx" ON "prayer_request_reports"("reporterUserId");

-- CreateIndex (tabela nova e vazia: o único não traz risco de duplicata)
CREATE UNIQUE INDEX IF NOT EXISTS "prayer_request_reports_prayerRequestId_reporterUserId_key" ON "prayer_request_reports"("prayerRequestId", "reporterUserId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "prayer_request_author_blocks_blockedMemberId_idx" ON "prayer_request_author_blocks"("blockedMemberId");

-- CreateIndex (tabela nova e vazia)
CREATE UNIQUE INDEX IF NOT EXISTS "prayer_request_author_blocks_userId_blockedMemberId_key" ON "prayer_request_author_blocks"("userId", "blockedMemberId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "catechesis_conversation_mutes_enrollmentId_idx" ON "catechesis_conversation_mutes"("enrollmentId");

-- CreateIndex (tabela nova e vazia)
CREATE UNIQUE INDEX IF NOT EXISTS "catechesis_conversation_mutes_userId_enrollmentId_key" ON "catechesis_conversation_mutes"("userId", "enrollmentId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notifications_type_createdAt_idx" ON "notifications"("type", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "notifications_classId_createdAt_idx" ON "notifications"("classId", "createdAt");

-- AddForeignKey
ALTER TABLE "prayer_request_reports" ADD CONSTRAINT "prayer_request_reports_prayerRequestId_fkey" FOREIGN KEY ("prayerRequestId") REFERENCES "prayer_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prayer_request_reports" ADD CONSTRAINT "prayer_request_reports_reporterUserId_fkey" FOREIGN KEY ("reporterUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prayer_request_author_blocks" ADD CONSTRAINT "prayer_request_author_blocks_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prayer_request_author_blocks" ADD CONSTRAINT "prayer_request_author_blocks_blockedMemberId_fkey" FOREIGN KEY ("blockedMemberId") REFERENCES "members"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "catechesis_conversation_mutes" ADD CONSTRAINT "catechesis_conversation_mutes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "catechesis_conversation_mutes" ADD CONSTRAINT "catechesis_conversation_mutes_enrollmentId_fkey" FOREIGN KEY ("enrollmentId") REFERENCES "catechesis_enrollments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
