-- Schema v1.6: situação "partial" nas execuções de coleta.
-- A fonte não entregou alguma parte (rede, erro 5xx): o que veio foi gravado
-- inteiro e o que faltou fica para a rodada seguinte.
--
-- Gerado com "prisma migrate diff". As linhas de DROP da coluna
-- search_vector (contracts e gazette_acts) e dos dois índices GIN foram
-- REMOVIDAS à mão, como manda a regra 1 do AGENTS.md.
-- Nenhuma tabela nova: nada a fazer em RLS.

-- AlterEnum
ALTER TYPE "RunStatus" ADD VALUE 'partial';
