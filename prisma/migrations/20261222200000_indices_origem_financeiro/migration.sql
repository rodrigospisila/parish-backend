-- Auditoria de lançamento (22/12/2026, WFIN-01): GET /finance/transactions consulta a origem e o estorno
-- de cada lançamento por estas colunas (IN com até 2.000 ids) — só aditiva
-- CreateIndex
CREATE INDEX IF NOT EXISTS "financial_transactions_reversalOfId_idx" ON "financial_transactions"("reversalOfId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "tithe_contributions_financialTransactionId_idx" ON "tithe_contributions"("financialTransactionId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "catechesis_fee_payments_transactionId_idx" ON "catechesis_fee_payments"("transactionId");
