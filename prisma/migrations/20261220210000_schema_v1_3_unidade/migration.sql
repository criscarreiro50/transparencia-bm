-- ============================================================
-- Schema v1.3: unidade do valor em fiscal_entries.
--
-- Os relatórios do SICONFI trazem colunas em reais e colunas em
-- percentual na mesma tabela. Este campo separa as duas coisas.
-- REGRA: toda soma ou total filtra por "unit". Nunca somar percentual
-- com reais.
--
-- Gerado com "prisma migrate diff" (banco atual -> schema v1.3).
-- AJUSTE MANUAL (regra 1 do AGENTS.md): o diff trouxe
--   DROP INDEX "contracts_search_vector_idx";
--   DROP INDEX "gazette_acts_search_vector_idx";
--   ALTER TABLE "contracts" DROP COLUMN "search_vector";
--   ALTER TABLE "gazette_acts" DROP COLUMN "search_vector";
-- Essas linhas foram REMOVIDAS. O índice manual dos contratos
-- (contracts_agency_number_sem_pncp_key) não apareceu no diff.
--
-- A tabela fiscal_entries estava vazia. Nenhuma tabela nova.
-- ============================================================

-- CreateEnum
CREATE TYPE "FiscalUnit" AS ENUM ('brl', 'percent');

-- AlterTable
ALTER TABLE "fiscal_entries" ADD COLUMN     "unit" "FiscalUnit" NOT NULL DEFAULT 'brl';
