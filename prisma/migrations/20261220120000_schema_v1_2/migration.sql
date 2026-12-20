-- ============================================================
-- Schema v1.2: o que a Fase 0 encontrou nas fontes.
--
-- Gerado com "prisma migrate diff" (banco atual -> schema v1.2) e
-- ajustado à mão. Cada ajuste está marcado com "AJUSTE MANUAL".
--
-- Dados existentes: só "municipalities" e "data_sources" tinham linhas
-- (4 cada). Elas só ganham colunas. As outras tabelas alteradas
-- estavam vazias.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Tipos (enums)
-- ------------------------------------------------------------
-- CreateEnum
CREATE TYPE "FiscalPeriodScope" AS ENUM ('in_period', 'year_to_date', 'not_applicable');

-- CreateEnum
CREATE TYPE "ObtainedByKind" AS ENUM ('person', 'agent');

-- CreateEnum
CREATE TYPE "StorageBucket" AS ENUM ('documentos', 'documentos-restritos');

-- AlterEnum
ALTER TYPE "AgencyKind" ADD VALUE 'fundo';

-- AlterEnum
ALTER TYPE "ExpenseStage" ADD VALUE 'budgeted_updated';

-- ------------------------------------------------------------
-- 2. Índices que saem
--
-- AJUSTE MANUAL (regra 1 do AGENTS.md): o diff trouxe
--   DROP INDEX "contracts_search_vector_idx";
--   DROP INDEX "gazette_acts_search_vector_idx";
--   ALTER TABLE "contracts" DROP COLUMN "search_vector";
--   ALTER TABLE "gazette_acts" DROP COLUMN "search_vector";
-- Essas linhas foram REMOVIDAS. A busca de "contracts" não muda. A de
-- "gazette_acts" é recriada de propósito na seção 9.
-- ------------------------------------------------------------
-- DropIndex
DROP INDEX "fiscal_entries_municipality_id_year_period_report_type_anne_key";

-- DropIndex
DROP INDEX "procurements_pncp_id_key";

-- ------------------------------------------------------------
-- 3. Contratos
-- ------------------------------------------------------------
-- AlterTable
ALTER TABLE "contracts"
ADD COLUMN     "number_key" TEXT NOT NULL,
ADD COLUMN     "published_at" DATE,
ALTER COLUMN "pncp_id" DROP NOT NULL;

-- ------------------------------------------------------------
-- 4. Fontes, orçamento e atos do Boletim
-- ------------------------------------------------------------
-- AlterTable
ALTER TABLE "data_sources" ADD COLUMN     "min_interval_seconds" INTEGER NOT NULL DEFAULT 1;

-- AlterTable
ALTER TABLE "fiscal_entries" ADD COLUMN     "column_name" TEXT NOT NULL,
ADD COLUMN     "period_scope" "FiscalPeriodScope" NOT NULL DEFAULT 'not_applicable',
ADD COLUMN     "power" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "subfunction" TEXT;

-- AlterTable
ALTER TABLE "gazette_acts"
ADD COLUMN     "is_searchable" BOOLEAN NOT NULL DEFAULT false;

-- ------------------------------------------------------------
-- 5. Municípios: código IBGE de 6 dígitos
--
-- AJUSTE MANUAL: o diff trazia ADD COLUMN ... NOT NULL direto, o que
-- falharia porque a tabela já tem 4 cidades. Aqui a coluna é criada,
-- preenchida com os 6 primeiros dígitos do código de 7 e só então
-- passa a ser obrigatória.
-- ------------------------------------------------------------
ALTER TABLE "municipalities" ADD COLUMN "ibge_code_6" TEXT;
UPDATE "municipalities" SET "ibge_code_6" = left("ibge_code", 6);
ALTER TABLE "municipalities" ALTER COLUMN "ibge_code_6" SET NOT NULL;

-- ------------------------------------------------------------
-- 6. Licitações: uma linha por processo
-- ------------------------------------------------------------
-- AlterTable
ALTER TABLE "procurements" DROP COLUMN "pncp_id",
ADD COLUMN     "process_key" TEXT NOT NULL,
ADD COLUMN     "process_number" TEXT;

-- ------------------------------------------------------------
-- 7. Documentos
--
-- AJUSTE MANUAL: o diff apagava "official_url" e criava "file_url".
-- Aqui a coluna e o índice são RENOMEADOS, e a coluna deixa de ser
-- obrigatória. O resultado é o mesmo.
-- ------------------------------------------------------------
ALTER TABLE "source_documents" RENAME COLUMN "official_url" TO "file_url";
ALTER TABLE "source_documents" ALTER COLUMN "file_url" DROP NOT NULL;
ALTER INDEX "source_documents_official_url_idx" RENAME TO "source_documents_file_url_idx";

-- AlterTable
ALTER TABLE "source_documents"
ADD COLUMN     "contains_personal_data" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "obtained_by_id" TEXT,
ADD COLUMN     "obtained_by_kind" "ObtainedByKind" NOT NULL,
ADD COLUMN     "obtained_by_name" TEXT NOT NULL,
ADD COLUMN     "obtained_note" TEXT,
ADD COLUMN     "original_filename" TEXT,
ADD COLUMN     "source_page_url" TEXT NOT NULL,
ADD COLUMN     "storage_bucket" "StorageBucket" NOT NULL DEFAULT 'documentos-restritos';

-- ------------------------------------------------------------
-- 8. Tabela nova: registros do PNCP de cada licitação
-- ------------------------------------------------------------
-- CreateTable
CREATE TABLE "procurement_records" (
    "id" TEXT NOT NULL,
    "procurement_id" TEXT NOT NULL,
    "pncp_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "process_number" TEXT,
    "object" TEXT NOT NULL,
    "estimated_value" DECIMAL(14,2),
    "homologated_value" DECIMAL(14,2),
    "published_at" DATE,
    "source_url" TEXT NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL,
    "confidence" "ConfidenceLevel" NOT NULL DEFAULT 'automatic',
    "document_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "procurement_records_pkey" PRIMARY KEY ("id")
);

-- AJUSTE MANUAL (regra 2 do AGENTS.md): RLS ligado na tabela nova, sem
-- nenhuma política. As permissões de anon e authenticated já são
-- retiradas por padrão (migration 20261216180100); o REVOKE abaixo é
-- só uma garantia a mais.
ALTER TABLE "procurement_records" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "procurement_records" FROM anon, authenticated;

-- CreateIndex
CREATE UNIQUE INDEX "procurement_records_pncp_id_key" ON "procurement_records"("pncp_id");

-- CreateIndex
CREATE INDEX "procurement_records_procurement_id_idx" ON "procurement_records"("procurement_id");

-- CreateIndex
CREATE INDEX "contracts_agency_id_number_key_idx" ON "contracts"("agency_id", "number_key");

-- CreateIndex
CREATE UNIQUE INDEX "fiscal_entries_municipality_id_year_period_report_type_anne_key" ON "fiscal_entries"("municipality_id", "year", "period", "report_type", "annex", "power", "account_code", "account_name", "column_name");

-- CreateIndex
CREATE UNIQUE INDEX "municipalities_ibge_code_6_key" ON "municipalities"("ibge_code_6");

-- CreateIndex
CREATE UNIQUE INDEX "procurements_agency_id_process_key_key" ON "procurements"("agency_id", "process_key");

-- CreateIndex
CREATE INDEX "source_documents_source_page_url_idx" ON "source_documents"("source_page_url");

-- AddForeignKey
ALTER TABLE "source_documents" ADD CONSTRAINT "source_documents_obtained_by_id_fkey" FOREIGN KEY ("obtained_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurement_records" ADD CONSTRAINT "procurement_records_procurement_id_fkey" FOREIGN KEY ("procurement_id") REFERENCES "procurements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "procurement_records" ADD CONSTRAINT "procurement_records_document_id_fkey" FOREIGN KEY ("document_id") REFERENCES "source_documents"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- ============================================================
-- 9. SQL MANUAL: travas e busca.
--
--    ATENÇÃO: nada desta seção aparece no schema.prisma.
--    - As travas (CHECK) não são vistas pelo Prisma e ficam quietas.
--    - A coluna "search_vector", os índices GIN e o índice único
--      parcial "contracts_agency_number_sem_pncp_key" SÃO vistos: se
--      uma migration futura, gerada por "prisma migrate diff", trouxer
--      DROP de qualquer um deles, REMOVA essas linhas antes de aplicar.
-- ============================================================

-- 9.1 Documento com dados pessoais só pode estar no bucket restrito.
ALTER TABLE "source_documents"
  ADD CONSTRAINT "source_documents_dados_pessoais_bucket_check"
  CHECK (NOT "contains_personal_data" OR "storage_bucket" = 'documentos-restritos');

-- 9.2 Todo contrato tem pncp_id OU document_id. Sem nenhum dos dois,
--     o banco recusa.
ALTER TABLE "contracts"
  ADD CONSTRAINT "contracts_pncp_ou_documento_check"
  CHECK ("pncp_id" IS NOT NULL OR "document_id" IS NOT NULL);

-- 9.3 Entre os contratos SEM pncp_id (os que vieram do Boletim), não
--     pode haver dois com o mesmo órgão e o mesmo número normalizado.
--     Quando o contrato aparecer no PNCP, o coletor preenche o pncp_id
--     nesse mesmo registro (regra escrita no schema.prisma).
CREATE UNIQUE INDEX "contracts_agency_number_sem_pncp_key"
  ON "contracts" ("agency_id", "number_key")
  WHERE "pncp_id" IS NULL;

-- 9.4 Busca dos atos do Boletim: só o que foi marcado com
--     is_searchable = true. A coluna é recriada (a tabela está vazia)
--     para ficar vazia (NULL) quando o ato não entra na busca.
DROP INDEX "gazette_acts_search_vector_idx";
ALTER TABLE "gazette_acts" DROP COLUMN "search_vector";

ALTER TABLE "gazette_acts"
  ADD COLUMN "search_vector" tsvector
  GENERATED ALWAYS AS (
    CASE WHEN "is_searchable"
      THEN to_tsvector('portuguese'::regconfig, coalesce("text", ''))
    END
  ) STORED;

CREATE INDEX "gazette_acts_search_vector_idx" ON "gazette_acts" USING GIN ("search_vector");
