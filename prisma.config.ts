// Configuração do Prisma 7 (usada pela linha de comando: validate, generate, migrate).
// As migrations usam DIRECT_URL: conexão direta com o banco (porta 5432),
// porque o pooler do Supabase não serve para alterar a estrutura do banco.
// O site e os coletores NÃO usam este arquivo: eles usam lib/prisma.ts com DATABASE_URL.
import "dotenv/config";
import { defineConfig } from "prisma/config";

// "prisma generate" e "prisma validate" não conectam ao banco, então precisam
// funcionar sem DIRECT_URL (é o caso do build na Vercel).
// Sem a variável, o bloco "datasource" fica de fora, e os comandos de migrate
// param com erro pedindo a URL.
const directUrl = process.env.DIRECT_URL;

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  ...(directUrl ? { datasource: { url: directUrl } } : {}),
});
