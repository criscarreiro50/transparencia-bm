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

// Em desenvolvimento, o Next.js recarrega os arquivos a cada mudança.
// Guardar o cliente em globalThis evita abrir uma conexão nova a cada recarga.
export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
