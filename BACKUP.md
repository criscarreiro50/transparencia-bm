# Backup do banco

O plano gratuito do Supabase não tem restauração. Por isso o GitHub faz uma
cópia do banco toda semana e guarda **criptografada**.

## Como funciona

- **Quando:** todo domingo, por volta das 03:30 (horário de Brasília). Também
  dá para rodar na hora: aba **Actions** → **Backup do banco** → **Run workflow**.
- **O que copia:** o banco inteiro (`pg_dump`, formato custom), incluindo as
  tabelas do site, os usuários do painel e a lista de arquivos do Storage.
- **O que NÃO copia:** os arquivos que estão dentro dos buckets do Storage
  (PDFs, planilhas). O backup guarda só a lista deles, não o conteúdo.
- **Onde fica:** na página de cada execução, em **Artifacts**, por 90 dias
  (cerca de 13 cópias). O arquivo se chama `odinheiroenosso-DATA-HORA.dump.age`.
- **Segurança:** o repositório é público, então o arquivo sai do GitHub
  fechado com o programa [age](https://age-encryption.org). Só abre com a
  **chave privada**, que não está no GitHub nem neste repositório.
- **Se falhar:** o GitHub manda um e-mail para a dona do repositório. Também
  é falha quando a cópia sai vazia, pequena demais ou sem as tabelas do site.

## Cuidados

1. **Sem a chave privada, nenhum backup abre.** Ela começa com
   `AGE-SECRET-KEY-` e deve existir em dois lugares seguros, fora do
   computador. Nunca vai para o GitHub, e-mail ou conversa.
2. **O GitHub desliga a agenda depois de 60 dias sem atividade no
   repositório.** Ele avisa por e-mail antes. Para religar: aba **Actions** →
   **Backup do banco** → **Enable workflow**.
   O mesmo vale para as coletas automáticas e para o Vigia (veja
   `collectors/LEIA-ME.md`).
3. **O secret `DIRECT_URL` precisa acompanhar a senha do banco.** Se a senha
   mudar no Supabase, atualize em **Settings → Secrets and variables →
   Actions**. Senão o backup falha.
4. **Projeto pausado:** se o Supabase pausar o projeto por falta de uso, o
   backup falha até o projeto ser reativado.

## Como restaurar

Você precisa de três coisas no computador:

- o programa **age** (no Windows: `winget install FiloSottile.age`);
- o **pg_restore versão 17** (vem nos binários do PostgreSQL 17);
- o arquivo da **chave privada** (um arquivo de texto com a linha que começa
  com `AGE-SECRET-KEY-`).

Os comandos abaixo são para o PowerShell.

### 1. Baixar

1. Abra o repositório no GitHub, logada na conta dona.
2. Aba **Actions** → **Backup do banco** → clique na execução desejada
   (marcada com ✓ verde).
3. No fim da página, em **Artifacts**, clique em `backup-banco-...`. Vem um
   arquivo `.zip`.
4. Descompacte. Dentro está o arquivo `.dump.age`.

### 2. Descriptografar

```powershell
age --decrypt --identity C:\caminho\chave-privada.txt --output banco.dump odinheiroenosso-DATA-HORA.dump.age
```

O `banco.dump` é a cópia **aberta** do banco. Não envie para ninguém e apague
quando terminar.

### 3. Conferir se a cópia está inteira

```powershell
pg_restore --list banco.dump
```

Tem que aparecer uma lista longa, com linhas como
`TABLE DATA public municipalities`. Se der erro, baixe outra cópia.

### 4. Restaurar

O caminho mais seguro é restaurar num **projeto novo** do Supabase, e não por
cima do banco atual.

1. Crie o projeto novo no Supabase (mesma região, PostgreSQL 17).
2. Copie a "connection string" da conexão direta ou do "Session pooler"
   (porta 5432) e guarde numa variável, sem gravar em arquivo:

   ```powershell
   $env:URL_DESTINO = Read-Host "Cole a URL do banco de destino"
   ```

3. Restaure as tabelas do site:

   ```powershell
   pg_restore --no-owner --schema=public --dbname=$env:URL_DESTINO banco.dump
   ```

4. Refaça a trava de segurança. Abra o arquivo
   `prisma/migrations/20261216180100_seguranca_e_busca/migration.sql`, copie
   as linhas de `REVOKE` e de `ALTER DEFAULT PRIVILEGES` e rode no
   **SQL Editor** do projeto novo.
5. Confira, no SQL Editor, que todas as tabelas estão com a proteção ligada
   (a consulta abaixo tem que voltar vazia):

   ```sql
   SELECT tablename FROM pg_tables
   WHERE schemaname = 'public' AND NOT rowsecurity;
   ```

6. Recrie os buckets rodando no SQL Editor o conteúdo de
   `prisma/migrations/20261216180200_storage_buckets/migration.sql`.
7. Atualize o `.env`, as variáveis da Vercel e o secret `DIRECT_URL` do
   GitHub com os dados do projeto novo.
8. Apague o `banco.dump` e limpe a variável: `Remove-Item Env:URL_DESTINO`.

Os usuários do painel (`auth`) e a lista de arquivos (`storage`) também estão
no backup, mas o projeto novo já nasce com essas estruturas. Trazer esses
dados pede um passo a mais, com `--data-only`, feito com calma por quem
desenvolve.

> **Importante:** os passos 1 a 3 foram testados com uma cópia real. A restauração completa num projeto novo (passo 4) ainda não foi
> ensaiada do começo ao fim. Vale fazer um ensaio antes de depender dela.
