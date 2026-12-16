// Cliente único (singleton) do Prisma para o site e os coletores.
// Usa DATABASE_URL: o pooler do Supabase (porta 6543), próprio para muitas
// conexões curtas, como as da Vercel.
// SOMENTE SERVIDOR: nunca importe este arquivo em componente com "use client".
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

function createPrismaClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "DATABASE_URL não está definida. Preencha o arquivo .env (veja o .env.example).",
    );
  }
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

// O cliente verdadeiro só é criado no primeiro uso. Guardar em globalThis
// evita abrir uma conexão nova a cada recarga do Next.js em desenvolvimento.
function getPrismaClient(): PrismaClient {
  if (!globalForPrisma.prisma) {
    globalForPrisma.prisma = createPrismaClient();
  }
  return globalForPrisma.prisma;
}

// "prisma" é um atalho: importar este arquivo não cria o cliente nem exige
// DATABASE_URL. Assim o build funciona sem as variáveis do banco, e o erro
// só aparece quando alguma página realmente consulta o banco.
export const prisma = new Proxy({} as PrismaClient, {
  get(_target, property) {
    const client = getPrismaClient();
    const value = Reflect.get(client, property, client);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
