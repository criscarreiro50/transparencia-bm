<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

## Regras do banco

1. **Objetos criados por SQL manual.** Estes objetos existem no banco e estão ausentes do `prisma/schema.prisma` de propósito. Toda migration que gerar `DROP` de qualquer um deles deve ter essas linhas removidas antes de aplicar:
   - a coluna `search_vector` das tabelas `contracts` e `gazette_acts`;
   - os índices GIN `contracts_search_vector_idx` e `gazette_acts_search_vector_idx`;
   - o índice único parcial `contracts_agency_number_sem_pncp_key` (impede dois contratos sem `pncp_id` com o mesmo órgão e o mesmo `number_key`).

   Existem também quatro travas (`CHECK`) que o Prisma não enxerga e que não podem ser removidas: `contracts_pncp_ou_documento_check` (todo contrato tem `pncp_id` ou `document_id`), `source_documents_dados_pessoais_bucket_check` (documento com dados pessoais só no bucket restrito), `federal_transfers_beneficiarios_so_familias_check` (quantidade de beneficiados só nos totais pagos às famílias) e `suppliers_sem_cpf_completo_check` (fornecedor nunca tem CPF completo).
2. **RLS.** Toda tabela nova precisa de RLS ligado (`ALTER TABLE ... ENABLE ROW LEVEL SECURITY`) na mesma migration que a cria, sem nenhuma política para `anon` ou `authenticated`. O site lê o banco só pelo servidor, com o Prisma. Ao criar tabela, aumente também o `MIN_PUBLIC_TABLES` em `.github/workflows/backup.yml`.
3. **Busca.** A busca do Portal só indexa atos de interesse público (contratos, licitações, decretos, leis). Em `gazette_acts`, o ato só entra na busca com `is_searchable = true`; o padrão é `false` e a `search_vector` fica vazia nesse caso. Nunca marque como pesquisável ato com dado de saúde ou de pessoa sem interesse público. O texto inteiro da edição (`gazette_editions.full_text`) nunca alimenta a busca.
4. **Unidade em `fiscal_entries`.** A tabela guarda valores em reais (`unit = brl`) e percentuais (`unit = percent`) lado a lado. Toda soma, total ou média de `fiscal_entries` filtra por `unit`. Nunca some percentual com reais.
5. **Somas em `federal_transfers`.** Toda soma ou total filtra por `kind` e por `recipient_kind`. "Repasses à Prefeitura" são só `constitucional` e `legal_voluntaria` com `recipient_kind = municipal_government`. Convênio (`kind = convenio`) nunca entra em soma de repasses: o valor é acumulado e pode repetir o repasse mensal. Benefício pago às famílias (`recipient_kind = families`) aparece separado, só com número, fonte e data, sem texto de avaliação.

## Rotina de todo commit

1. Antes do commit: `pnpm lint` e `pnpm build`.
2. Depois do push: conferir que o deploy da Vercel ficou `success`. O `pnpm build` local não basta, porque a Vercel reaproveita cache de uma instalação anterior. A consulta é pública e não pede login:
   `https://api.github.com/repos/criscarreiro50/transparencia-bm/commits/<commit>/status`
   O campo `state` deve ser `success` (enquanto o build roda, vem `pending`). Se vier `failure`, o site no ar continua no commit anterior: parar e avisar.
3. O script `build` roda `prisma generate` antes do `next build` de propósito. Sem isso, a Vercel pode compilar com um Prisma Client gerado de um schema antigo (aconteceu nos commits `3e49836` e `9763643`). Não tirar, nem o `postinstall`.

## Coletores

- O motor fica em `collectors/core/` e cada fonte em `collectors/<fonte>.ts`. As regras do motor e de cada campo estão em `collectors/LEIA-ME.md`: leia antes de mexer e atualize junto com o código.
- Todo acesso a uma fonte passa por `collectors/core/http.ts` (intervalo mínimo da fonte, identificação do projeto, novas tentativas). Nunca burlar login, CAPTCHA ou bloqueio. Ao primeiro bloqueio (403, verificação antirrobô), pare naquela fonte: não tente de novo, nem em outras páginas do mesmo site.
- **Proibido dado de beneficiário pessoa física.** Nenhum coletor consulta nem grava dado por pessoa de programa social (Bolsa Família, BPC, auxílios e afins): só totais por município. Se um endpoint devolve dado por pessoa, não use. No coletor da CGU, a lista de endpoints permitidos é fixa (`ENDPOINTS` em `collectors/cgu.ts`) e registro cujo favorecido não é CNPJ é recusado, sem ser gravado nem guardado.
- **CPF sempre mascarado e nome de usuário nunca guardado.** O PNCP entrega o CPF inteiro do fornecedor pessoa física e o nome do usuário que publicou o registro. O coletor troca o CPF por `***.123.456-**` e retira os campos de usuário antes de guardar qualquer coisa, inclusive a resposta bruta (o SHA-256 dela é o da versão mascarada). De pessoa física ficam só o nome e o CPF mascarado. Fonte nova que traga CPF segue a mesma regra.
- **Situação de contrato não se deduz.** O PNCP não informa a situação do contrato: `contracts.status` fica vazio. Nunca escrever "encerrado" (ou "ativo") a partir da data. A tela diz só o fato, com `ends_at`: "vigência terminada em dd/mm/aaaa".
- **Atas não são gasto.** As atas de registro de preços ficam em `price_registries` (teto de preços, sem fornecedor nem valor) e nunca entram em soma de contratos.
- Coleta que volta vazia onde já havia dado não sobrescreve nada. Linhas nunca são apagadas pelo coletor.
- **Apagar linhas só com aprovação da Cris.** Nenhum `DELETE`, `TRUNCATE` ou `deleteMany` em tabela nenhuma, à mão ou por script, sem ela aprovar antes. Se parecer necessário apagar (carga errada, linha duplicada), pare e explique o motivo, quais linhas e a alternativa. A única exceção é dentro de transação de teste que é desfeita no fim (como em `collectors/testes/provas.ts`).
- **Carga que falha no meio não deixa dado pela metade.** Todo coletor grava em duas fases: lê e confere tudo antes de gravar a primeira linha e, depois, grava cada parte (relatório, indicador, mês, lote) em uma transação própria, com `atomic` (`collectors/core/db.ts`).
- Coletor nenhum usa o cliente global do banco: usa `ctx.db`. Depois de mexer no motor ou em um coletor, rode `pnpm collect:provas` (não grava nada e não acessa nenhuma fonte).
- **Coleta automática.** Os 4 coletores rodam pelo GitHub Actions (`.github/workflows/coleta-*.yml`, modelo comum em `_coleta.yml`) e o `vigia.yml` confere todo dia se alguma fonte parou. A agenda, os secrets e o que fazer em cada aviso estão em `collectors/LEIA-ME.md`. Ao mudar um horário, mude no workflow e no `schedule` da fonte em `prisma/seed.ts`.
- **O log das coletas é público.** Nenhum `ctx.log` escreve nome de pessoa física, CPF, resposta bruta ou dado de linha: só contagens, tempos, endereços de consulta e resultados. Não enfraqueça o filtro de `collectors/core/log.ts` nem o passo "Conferir o log" do `_coleta.yml`.
- **Fonte bloqueada fica desligada.** No 403 o motor desliga a fonte (`is_active = false`, motivo em `config.blocked`). Só a Cris religa. Nunca use `--incluir-desligada` em fonte desligada por bloqueio.
- **Secrets do GitHub:** só `DIRECT_URL` e `PORTAL_TRANSPARENCIA_KEY`. A `service_role` não vai para o GitHub. Workflow novo: permissão mínima (`contents: read`), ações fixadas pelo commit, nada em pull request.
- **Pendente antes do lançamento (decisão de 21/12/2026):** o GitHub desliga agendas de repositório público depois de 60 dias sem atividade. Hoje não há proteção automática (o GitHub avisa por e-mail e religa-se à mão). Antes do lançamento, implementar um commit automático a cada 50 dias. Detalhes em `collectors/LEIA-ME.md`.
- Rodada à mão: `pnpm collect --source=<fonte>`.

## Documentos com dados pessoais (decisão de 18/12/2026)

- O documento oficial e público (por exemplo, o Boletim Oficial) fica sempre disponível para download no Portal, inteiro.
- Se o documento tem dados pessoais, marque `contains_personal_data = true` em `source_documents`. O arquivo fica no bucket privado `documentos-restritos`; o banco recusa outra combinação.
- O download desses arquivos é feito por uma rota do próprio Portal (`/documentos/[id]`), que lê o bucket privado no servidor e responde com o cabeçalho `X-Robots-Tag: noindex`. O `robots.txt` deve bloquear `/documentos/`, mesmo depois que o site abrir para os buscadores.
- **Pendente:** a rota `/documentos/[id]` ainda não existe. Ela será criada na etapa das telas. Até lá, nenhum arquivo do bucket privado é servido.
- A `service_role` só é usada no servidor. Nunca gere link público ou assinado de longa duração para arquivo do bucket privado.

## Documentos baixados à mão

Documentos que uma pessoa baixa entram pela pasta `entrada/` (fora do Git), com uma linha por arquivo na planilha `entrada/MANIFESTO.csv`. O modelo da planilha está em `modelos/manifesto-entrada.csv` e a explicação das colunas em `modelos/LEIA-ME.md`. O script de importação ainda não existe.
