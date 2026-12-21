-- ============================================================
-- Schema v1.5: o que o coletor do PNCP precisa.
--
-- 1. agencies: CNPJ confirmado (sim/não) e as fontes da confirmação.
-- 2. price_registries (tabela nova): atas de registro de preços. No PNCP
--    a ata não traz fornecedor nem valor, então não cabe em contracts.
-- 3. contracts: ligação opcional com a ata de origem; "status" passa a
--    ser opcional e sem valor padrão (o PNCP não informa a situação e o
--    coletor não deduz "encerrado" pela data).
-- 4. suppliers: chave única nova ("supplier_key"). O CPF mascarado pode
--    ser igual para duas pessoas, então "document" deixa de ser único.
--
-- Gerado com "prisma migrate diff" (banco atual -> schema v1.5).
-- AJUSTE MANUAL (regra 1 do AGENTS.md): o diff trouxe DROP da coluna
-- "search_vector" (contracts e gazette_acts) e dos índices
-- "contracts_search_vector_idx" e "gazette_acts_search_vector_idx".
-- Essas linhas foram REMOVIDAS. O diff não trouxe DROP do índice
-- "contracts_agency_number_sem_pncp_key".
--
-- Dados existentes: agencies, suppliers e contracts estavam vazias
-- quando esta migration foi escrita (conferido em 21/12/2026). Nenhuma
-- linha é apagada nem alterada.
-- ============================================================

-- DropIndex ("document" deixa de ser único; a tabela está vazia)
DROP INDEX "suppliers_document_key";

-- AlterTable
ALTER TABLE "agencies" ADD COLUMN     "cnpj_confirmed" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "cnpj_sources" TEXT;

-- AlterTable
ALTER TABLE "contracts" ADD COLUMN     "price_registry_id" TEXT,
ALTER COLUMN "status" DROP NOT NULL,
ALTER COLUMN "status" DROP DEFAULT;

-- AlterTable
ALTER TABLE "suppliers" ADD COLUMN     "supplier_key" TEXT NOT NULL;

-- CreateTable
CREATE TABLE "price_registries" (
    "id" TEXT NOT NULL,
    "pncp_id" TEXT NOT NULL,
    "agency_id" TEXT NOT NULL,
    "procurement_id" TEXT,
    "procurement_pncp_id" TEXT,
    "number" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "object" TEXT NOT NULL,
    "signed_at" DATE,
    "starts_at" DATE,
    "ends_at" DATE,
    "published_at" DATE,
    "is_cancelled" BOOLEAN NOT NULL DEFAULT false,
    "cancelled_at" DATE,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "record_hash" TEXT NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "price_registries_pkey" PRIMARY KEY ("id")
);

-- AJUSTE MANUAL (regra 2 do AGENTS.md): RLS ligado na tabela nova, sem
-- nenhuma política. As permissões de anon e authenticated já são
-- retiradas por padrão (migration 20261216180100); o REVOKE abaixo é
-- só uma garantia a mais.
ALTER TABLE "price_registries" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "price_registries" FROM anon, authenticated;

-- CreateIndex
CREATE UNIQUE INDEX "price_registries_pncp_id_key" ON "price_registries"("pncp_id");

-- CreateIndex
CREATE INDEX "price_registries_agency_id_signed_at_idx" ON "price_registries"("agency_id", "signed_at");

-- CreateIndex
CREATE INDEX "price_registries_procurement_id_idx" ON "price_registries"("procurement_id");

-- CreateIndex
CREATE INDEX "contracts_price_registry_id_idx" ON "contracts"("price_registry_id");

-- CreateIndex
CREATE UNIQUE INDEX "suppliers_supplier_key_key" ON "suppliers"("supplier_key");

-- CreateIndex
CREATE INDEX "suppliers_document_idx" ON "suppliers"("document");

-- AddForeignKey
ALTER TABLE "price_registries" ADD CONSTRAINT "price_registries_agency_id_fkey" FOREIGN KEY ("agency_id") REFERENCES "agencies"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_registries" ADD CONSTRAINT "price_registries_procurement_id_fkey" FOREIGN KEY ("procurement_id") REFERENCES "procurements"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_registries" ADD CONSTRAINT "price_registries_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_price_registry_id_fkey" FOREIGN KEY ("price_registry_id") REFERENCES "price_registries"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ============================================================
-- TRAVA MANUAL (o Prisma não enxerga e não gera DROP dela):
-- o banco recusa fornecedor com CPF completo. O PNCP entrega o CPF
-- inteiro de fornecedor pessoa física; o coletor mascara antes de
-- guardar (***.123.456-**). Se um CPF inteiro chegar até aqui por
-- defeito do coletor, a gravação falha.
-- ============================================================
ALTER TABLE "suppliers"
  ADD CONSTRAINT "suppliers_sem_cpf_completo_check"
  CHECK ("document" !~ '^\d{11}$' AND "document" !~ '^\d{3}\.\d{3}\.\d{3}-\d{2}$');
