-- ============================================================
-- Schema v1.4: quem recebeu o repasse federal e quantidade de
-- beneficiados, em federal_transfers.
--
-- A CGU informa repasses à prefeitura e aos fundos municipais, a
-- entidades sem fins lucrativos da cidade e, só como total do mês,
-- benefícios pagos direto às famílias (Bolsa Família e BPC).
-- REGRA: toda soma filtra por "kind" e por "recipient_kind".
-- PROIBIDO gravar beneficiário pessoa física: só totais por município.
--
-- Gerado com "prisma migrate diff" (banco atual -> schema v1.4).
-- AJUSTE MANUAL (regra 1 do AGENTS.md): o diff trouxe
--   DROP INDEX "contracts_search_vector_idx";
--   DROP INDEX "gazette_acts_search_vector_idx";
--   ALTER TABLE "contracts" DROP COLUMN "search_vector";
--   ALTER TABLE "gazette_acts" DROP COLUMN "search_vector";
-- Essas linhas foram REMOVIDAS. O índice manual dos contratos
-- (contracts_agency_number_sem_pncp_key) não apareceu no diff.
--
-- A tabela federal_transfers estava vazia. Nenhuma tabela nova.
-- ============================================================

-- CreateEnum
CREATE TYPE "TransferRecipient" AS ENUM ('municipal_government', 'entity', 'families', 'other');

-- AlterTable
ALTER TABLE "federal_transfers" ADD COLUMN     "beneficiary_count" INTEGER,
ADD COLUMN     "recipient_kind" "TransferRecipient" NOT NULL;

-- CreateIndex
CREATE INDEX "federal_transfers_municipality_id_kind_recipient_kind_idx" ON "federal_transfers"("municipality_id", "kind", "recipient_kind");

-- SQL MANUAL (o Prisma não enxerga esta trava; não remover):
-- a quantidade de beneficiados só existe nos totais pagos às famílias.
ALTER TABLE "federal_transfers"
  ADD CONSTRAINT "federal_transfers_beneficiarios_so_familias_check"
  CHECK ("beneficiary_count" IS NULL OR ("recipient_kind" = 'families' AND "beneficiary_count" >= 0));
