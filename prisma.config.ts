// Configuração do Prisma 7 (usada pela linha de comando: validate, generate, migrate).
// As migrations usam DIRECT_URL: conexão direta com o banco (porta 5432),
// porque o pooler do Supabase não serve para alterar a estrutura do banco.
// O site e os coletores NÃO usam este arquivo: eles usam lib/prisma.ts com DATABASE_URL.
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    url: env("DIRECT_URL"),
  },
});
