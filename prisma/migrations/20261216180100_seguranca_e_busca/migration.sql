-- ============================================================
-- Segurança e busca (SQL escrito à mão; não é gerado pelo Prisma)
-- ============================================================

-- ------------------------------------------------------------
-- 1. RLS ligado em TODAS as tabelas do schema public,
--    incluindo a _prisma_migrations. Nenhuma política é criada:
--    as chaves públicas do Supabase (anon / authenticated) não leem
--    nem gravam nada. O site lê pelo servidor (Prisma), que conecta
--    como dono das tabelas e por isso não é barrado pelo RLS.
--
--    REGRA: toda tabela nova precisa de RLS ligado na própria
--    migration que a cria, sem política pública.
-- ------------------------------------------------------------
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT schemaname, tablename FROM pg_tables WHERE schemaname = 'public'
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.schemaname, t.tablename);
  END LOOP;
END
$$;

-- ------------------------------------------------------------
-- 2. Segunda trava: retirar as permissões que o Supabase concede
--    por padrão a anon e authenticated no schema public,
--    para o que já existe e para o que for criado depois.
-- ------------------------------------------------------------
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

-- ------------------------------------------------------------
-- 3. Busca em português (full-text).
--
--    ATENÇÃO: as colunas "search_vector" e seus índices NÃO estão no
--    schema.prisma. Elas são geradas pelo próprio banco a partir do
--    texto. Se uma migration futura, gerada por "prisma migrate diff",
--    trouxer DROP de "search_vector" ou destes índices, REMOVA essas
--    linhas antes de aplicar.
-- ------------------------------------------------------------
ALTER TABLE "gazette_acts"
  ADD COLUMN "search_vector" tsvector
  GENERATED ALWAYS AS (to_tsvector('portuguese'::regconfig, coalesce("text", ''))) STORED;

CREATE INDEX "gazette_acts_search_vector_idx" ON "gazette_acts" USING GIN ("search_vector");

ALTER TABLE "contracts"
  ADD COLUMN "search_vector" tsvector
  GENERATED ALWAYS AS (to_tsvector('portuguese'::regconfig, coalesce("object", ''))) STORED;

CREATE INDEX "contracts_search_vector_idx" ON "contracts" USING GIN ("search_vector");
