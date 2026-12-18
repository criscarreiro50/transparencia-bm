# transparencia-bm

Código do portal cidadão de transparência pública. O nome, a frase e as cores
do site ficam em `config/site.ts`.

O portal é multicidade: cada cidade é uma configuração no banco de dados.
Começa por Barra Mansa (RJ).

## Como rodar no computador

1. Instale as dependências: `pnpm install`
2. Copie `.env.example` para `.env` e preencha os valores (o `.env` nunca vai para o Git).
3. Gere o cliente do banco: `pnpm prisma generate`
4. Suba o site: `pnpm dev` e abra http://localhost:3000

## Tecnologias

Next.js (App Router, TypeScript), Tailwind CSS, Prisma 7 e PostgreSQL no Supabase.

## Banco de dados

O desenho do banco fica em `prisma/schema.prisma`.

## Backup

O banco é copiado toda semana pelo GitHub Actions, com criptografia. O passo a passo para restaurar está em [BACKUP.md](BACKUP.md).
