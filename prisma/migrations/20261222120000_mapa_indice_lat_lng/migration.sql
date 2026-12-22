-- Auditoria de lançamento (22/12/2026, BAGE-10): índice do retângulo do mapa público — só aditiva
-- CreateIndex
CREATE INDEX IF NOT EXISTS "communities_latitude_longitude_idx" ON "communities"("latitude", "longitude");
