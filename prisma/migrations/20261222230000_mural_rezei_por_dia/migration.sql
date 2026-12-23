-- Auditoria de lançamento (22/12/2026, BESC-18) — só aditiva: tabela nova (vazia) para o "Rezei por
-- isso" do mural de oração contar uma vez por pessoa, pedido e dia (dia civil de Brasília).
-- O contador prayer_requests."prayerCount" continua sendo o número exibido.

-- CreateTable
CREATE TABLE IF NOT EXISTS "prayer_request_prayers" (
    "id" TEXT NOT NULL,
    "prayerRequestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "prayer_request_prayers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "prayer_request_prayers_userId_idx" ON "prayer_request_prayers"("userId");

-- CreateIndex (tabela nova e vazia: o único não traz risco de duplicata)
CREATE UNIQUE INDEX IF NOT EXISTS "prayer_request_prayers_prayerRequestId_userId_day_key" ON "prayer_request_prayers"("prayerRequestId", "userId", "day");

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'prayer_request_prayers_prayerRequestId_fkey') THEN
    ALTER TABLE "prayer_request_prayers" ADD CONSTRAINT "prayer_request_prayers_prayerRequestId_fkey" FOREIGN KEY ("prayerRequestId") REFERENCES "prayer_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'prayer_request_prayers_userId_fkey') THEN
    ALTER TABLE "prayer_request_prayers" ADD CONSTRAINT "prayer_request_prayers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
