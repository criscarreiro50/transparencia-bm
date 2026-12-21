# Coletores

Programas que buscam os dados nas fontes oficiais e gravam no banco.

## Como rodar

```
pnpm collect --source=siconfi
pnpm collect --source=ibge
pnpm collect --source=transparencia_federal
pnpm collect --source=pncp
```

| Opção | O que faz |
|---|---|
| `--source=<fonte>` | Qual fonte coletar. Hoje: `siconfi`, `ibge`, `transparencia_federal` (CGU) e `pncp` |
| `--forcar` | Baixa tudo de novo, mesmo que a fonte não indique novidade |
| `--simular-vazio` | Só para teste: usa respostas vazias, sem acessar a fonte |
| `--incluir-desligada` | Roda mesmo com a fonte desligada. Só à mão, para testar um coletor novo antes de ligar a fonte. Nunca para fonte desligada por bloqueio |
| `--agendada` | Marca a rodada como disparada pela agenda (`trigger = "cron"`) |
| `--ci` | Coleta automática: o código de saída é 1 só quando a rodada deve virar aviso |
| `--vigia` | Não coleta: confere se alguma fonte ligada está parada (sem `--source`) |

Sem `--ci`, o comando termina com código 0 (sucesso), 1 (falha), 2
(coleta suspeita), 3 (`partial`: a fonte não entregou alguma parte) ou 5
(fonte desligada, nada acessado).

O comando lê o `.env` se ele existir. No GitHub Actions não há `.env`: as
variáveis vêm dos secrets.

## Coleta automática (GitHub Actions)

Os 4 coletores rodam sozinhos. Cada fonte tem o seu workflow em
`.github/workflows/`, todos usando o modelo comum `_coleta.yml`.

| Workflow | Fonte | Quando (horário de Brasília) | Custo de uma rodada normal |
|---|---|---|---|
| Coleta · SICONFI | `siconfi` | todo dia, 01:17 | menos de 10 consultas |
| Coleta · PNCP | `pncp` | todo dia, 02:07 | cerca de 110 consultas, 30 minutos |
| Coleta · CGU | `transparencia_federal` | quarta, 04:23 | cerca de 25 consultas |
| Coleta · IBGE | `ibge` | quinta, 04:23 | 4 consultas |
| Vigia das coletas | (nenhuma: só lê o banco) | todo dia, 06:41 | 0 |

- A agenda do GitHub é em UTC e **pode atrasar horas**. Não afeta os
  dados. Pode coincidir com o backup de domingo sem problema: o backup
  copia um retrato consistente do banco.
- A mesma agenda fica em `data_sources.schedule` (vem do seed). Ao mudar
  um horário, mude nos dois lugares: o Vigia calcula o intervalo de cada
  fonte por esse campo.
- Cada workflow também roda à mão: aba **Actions** → escolha o workflow →
  **Run workflow**. Opções: "Baixar tudo de novo" e "TESTE: falhar de
  propósito" (não acessa nada; serve para testar o e-mail de aviso).
- A mesma fonte nunca roda duas vezes ao mesmo tempo, e o problema de uma
  fonte não segura as outras.
- Nada roda em pull request.

**Secrets** (Settings → Secrets and variables → Actions):

| Secret | Quem usa | Observação |
|---|---|---|
| `DIRECT_URL` | todos (e o backup) | O coletor usa a mesma conexão do backup. Se a senha do banco mudar, atualize |
| `PORTAL_TRANSPARENCIA_KEY` | só "Coleta · CGU" | A chave da API da CGU |

A `service_role` **não** vai para o GitHub. Ela só serve para guardar no
Storage uma resposta acima de 1 MB, o que nenhuma fonte mandou até hoje.
Se acontecer, a rodada falha com a mensagem "NEXT_PUBLIC_SUPABASE_URL ou
SUPABASE_SERVICE_ROLE_KEY não estão definidas": pare e decida com a
responsável.

### Os 60 dias do GitHub (decisão de 21/12/2026)

O GitHub desliga a agenda de repositório público depois de 60 dias sem
atividade no repositório. Isso atinge as coletas, o Vigia e o backup.

- **Por enquanto, nada automático.** O GitHub avisa por e-mail antes de
  desligar. Para religar: aba **Actions** → cada workflow → **Enable
  workflow**. Enquanto o projeto recebe commits, a contagem nem começa.
- **Limite:** se a agenda for desligada, o Vigia para junto e não avisa.
  O único aviso é o e-mail do GitHub.
- **PENDENTE, antes do lançamento:** implementar um commit automático a
  cada 50 dias (um workflow que atualiza uma data em um arquivo próprio).
  Vai pedir permissão de escrita no código só para esse workflow.
- Religar os workflows pela API, sem commit, foi descartado por ora: a
  documentação do GitHub não confirma que isso zera a contagem.

### O log é público

O repositório é público, e o log de cada execução também. Por isso:

- o coletor só escreve contagens, tempos, endereços das consultas e
  resultados;
- toda mensagem passa pelo filtro de `core/log.ts`, que esconde segredos,
  URL e servidor do banco, CPF (inteiro ou formatado) e os dados de linha
  que o banco cita em erros. De um erro do banco ficam só o tipo, o
  código e a última linha;
- em toda execução, o passo "Conferir o log" procura no log por URL de
  banco, chave, CPF e pelo valor dos secrets. Se achar, o job fica
  vermelho, mostrando só as contagens.

Ao escrever um `ctx.log` novo: nunca nome de pessoa física, CPF, resposta
bruta ou dado de linha.

### Quando chega um aviso

O aviso é o e-mail que o GitHub manda quando um job fica vermelho. O job
fica vermelho assim (`core/saude.ts`):

| O que aconteceu | Situação da rodada | Quando avisa |
|---|---|---|
| A fonte não respondeu (rede, erro 5xx, limite) | `failed` ou `partial` | Na 3ª rodada seguida sem sucesso. Antes disso o job fica verde, com um alerta amarelo |
| A fonte voltou vazia onde já havia dado | `suspicious` | Na hora |
| Bloqueio (403) | `failed`, e a fonte é desligada | Na hora |
| Resposta fora do formato, erro do banco ou do programa | `failed` | Na hora |
| Fonte ligada sem sucesso há mais que o dobro do intervalo | (Vigia) | No Vigia do dia |
| O log pode ter dado que não devia ser público | (passo "Conferir o log") | Na hora |

O que fazer:

1. Abra a execução vermelha (o link vem no e-mail). A página mostra um
   resumo e a linha de erro. O motivo completo fica em
   `collection_runs.error_message`.
2. **A fonte não respondeu, 3 vezes seguidas:** veja se o site da fonte
   está no ar. Se voltou, rode o workflow à mão: a rodada retoma o que
   ficou pendente. Se continua fora, espere; nada foi perdido.
3. **Coleta suspeita:** nada foi sobrescrito. Confira no site da fonte se
   o dado sumiu mesmo ou se foi uma falha dela. Não "corrija" o banco.
4. **Bloqueio:** a fonte foi desligada sozinha (`is_active = false`, com
   o motivo em `data_sources.config.blocked`). **Não tente de novo, nem em
   outra página do mesmo site, e não contorne.** Avise a responsável, que
   decide o que fazer. Só ela religa a fonte (`is_active = true`).
5. **Erro de formato, do banco ou do programa:** a fonte mudou a resposta
   ou há um defeito. Precisa de quem desenvolve. Nenhum lote ficou pela
   metade.
6. **Vigia:** uma fonte ligada não tem sucesso há muito tempo. Veja na
   aba Actions se o workflow dela está rodando. O GitHub desliga a agenda
   de repositório público depois de 60 dias sem atividade: se foi isso,
   **Actions** → o workflow → **Enable workflow**.
7. **Log com dado indevido:** na página da execução, menu **···** →
   **Delete all logs**, e avise quem desenvolve.

Fonte desligada (à mão ou por bloqueio) não gera aviso repetido: a rodada
agendada não acessa nada e termina verde, com um alerta amarelo.

### Parte pendente e situação "partial"

No PNCP e na CGU, cada consulta de um período é uma **parte** (um ano de
um órgão ou de uma modalidade; um mês). As partes passam por `ctx.part`:

- a resposta bruta de cada parte é guardada assim que chega;
- se a fonte não entregar uma parte depois das novas tentativas, ela fica
  **pendente** e a rodada segue com as outras;
- as partes que vieram são lidas e conferidas inteiras antes de gravar, e
  gravadas em lotes, como sempre. Nenhum lote fica pela metade;
- parte pendente não é tocada, não é marcada como baixada e não gera
  "sumiu da fonte";
- a rodada termina como `partial` e **não** atualiza a data do último
  sucesso. A rodada seguinte baixa de novo o que ficou pendente;
- ligação que dependia da parte pendente (por exemplo, contrato cuja
  licitação não veio) é feita quando a parte chegar;
- depois de 5 partes seguidas sem resposta, a fonte é considerada fora do
  ar: o resto fica pendente sem novas consultas;
- se nenhuma parte veio, a rodada é `failed` (falha passageira).

Bloqueio (403) e resposta fora do formato **não** são tolerados: param a
coleta inteira. SICONFI e IBGE não usam partes: são poucas consultas.


## O motor (`core/`)

Todo coletor passa pelas mesmas etapas (`core/runner.ts`):

0. **Fonte desligada não é acessada.** Se `data_sources.is_active` é
   falso, o comando termina sem criar execução e sem nenhuma consulta.
1. Cria uma execução (`collection_runs`) com a situação "running".
2. **Baixa** os dados da fonte (`core/http.ts`):
   - espera o intervalo mínimo da fonte (`data_sources.min_interval_seconds`);
   - se identifica como `odinheiroenosso-coletor`;
   - em caso de falha de rede ou erro do servidor, tenta de novo até 3
     vezes, esperando 2, 4 e 8 segundos;
   - nunca tenta passar por login, CAPTCHA ou bloqueio.
3. **Guarda a resposta bruta** (`raw_snapshots`), com o SHA-256
   (`core/snapshot.ts`):
   - até 1 MB, o conteúdo fica no banco e entra no backup;
   - acima de 1 MB, vai para o bucket privado `documentos-restritos`
     (atenção: o Storage não entra no backup);
   - resposta idêntica à última do mesmo pedido não é guardada de novo.
4. **Confere se veio vazio.** Se a coleta trouxe 0 itens e a última coleta
   boa trouxe mais de 0, a execução fica "suspicious" e nada é gravado nas
   tabelas. A mesma regra vale por parte: um relatório que já existe no
   banco e volta vazio não é tocado.
5. **Normaliza**: grava nas tabelas de destino.
   - Valor que mudou em relação à coleta anterior gera um registro em
     `change_logs`, com o antes e o depois.
   - Linha que sumiu da fonte não é apagada: fica um registro
     "removed_from_source" em `change_logs`.
6. Fecha a execução como "success", "partial", "failed" ou "suspicious".
   Só o sucesso atualiza `data_sources.last_success_at`.
7. **Bloqueio (403):** a coleta para na hora, nada é gravado nas tabelas
   e a fonte é desligada (`is_active = false`), com data e motivo em
   `data_sources.config.blocked`.

Rodadas de teste (`--simular-vazio`) ficam no histórico com
`trigger = "test"` e não contam como coleta anterior nem para alertas.

Nenhum segredo aparece em log: toda mensagem passa pelo filtro de
`core/log.ts`.

Coletor nenhum usa o cliente global do banco: usa sempre `ctx.db`, a
conexão que o motor entrega. É isso que permite rodar uma coleta inteira
dentro de uma transação e desfazer tudo no fim, como fazem as provas.

**Carga que falha no meio não deixa dado pela metade.** Todos os
coletores gravam em duas fases:

1. leem e conferem TODAS as respostas, sem gravar nada. Resposta ou valor
   fora do formato interrompe a coleta aqui, antes da primeira linha;
2. gravam cada parte (um relatório, um indicador, um mês, um lote) com
   `atomic` (`core/db.ts`): ou a parte inteira entra, ou nada dela.

Se o banco falhar no meio da gravação, ficam só partes inteiras, e a
rodada seguinte completa o resto.

**O coletor nunca apaga linha.** Apagar linha de qualquer tabela, à mão
ou por script, só com aprovação da responsável pelo projeto. A única
exceção é dentro de transação de teste, que é desfeita no fim.

**Ao primeiro bloqueio, pare naquela fonte.** Resposta 403 ou tela de
verificação antirrobô não se tenta de novo, nem em outra página do mesmo
site. Registre e avise. O motor faz isso sozinho no 403: desliga a fonte,
e a agenda não a acessa mais até a responsável religar. Tela antirrobô
que responde 200 cai como "resposta fora do formato" e vira aviso na
hora: nesse caso, desligue a fonte à mão.

## Provas (`testes/provas.ts`)

```
pnpm collect:provas
```

Confere o motor sem gravar nada e sem acessar nenhuma fonte real. Cada
prova que mexe no banco roda numa transação desfeita no fim, e as
respostas das fontes são as já guardadas em `raw_snapshots` ou vêm de um
servidor falso neste computador. Precisa de uma carga já feita do IBGE,
do SICONFI, da CGU e do PNCP.

| Prova | O que confere |
|---|---|
| 1 | Novas tentativas: fonte que falha 2 vezes e responde; fonte sempre fora do ar (desiste depois de 2, 4 e 8 s); erro 404 não é repetido |
| 2 e 3 | Valor que muda gera `change_logs` com o antes e o depois (IBGE e SICONFI) |
| 4 | Uma parte vazia no meio de uma coleta boa: a rodada fica "suspicious", a parte vazia não é tocada e o resto é gravado |
| 5 | CGU, com um servidor falso e uma chave falsa: a chave vai só no cabeçalho e não aparece em log, endereço nem resposta guardada; registro de pessoa física é recusado; registros do mesmo mês são somados; valor corrigido gera `change_logs`; o banco recusa quantidade de beneficiados fora dos totais das famílias |
| 6 | CGU, falha no meio da carga: valor fora do formato no 3º mês não deixa nenhuma linha gravada (nem as dos 2 meses certos); falha do banco no meio de um mês desfaz o mês inteiro e mantém os meses já gravados |
| 7 | CGU, um mês vazio no meio de uma coleta boa: rodada "suspicious", o mês não é tocado, o resto é gravado e o mês continua marcado para ser baixado de novo |
| 8 | CGU com `--simular-vazio`: nenhuma requisição sai do computador, rodada "suspicious" de teste, nenhuma linha, resposta guardada ou configuração muda |
| 9 | PNCP, com um servidor falso: o CPF inteiro e o nome do usuário não aparecem em log, resposta guardada nem tabela; dois registros do mesmo processo viram uma licitação; a ata é ligada à licitação e o contrato às duas; valor atual pelo acumulado, global ou inicial; nenhum contrato recebe situação; duas pessoas com o mesmo CPF mascarado não se misturam; a segunda rodada não grava nada; valor corrigido gera `change_logs`; o banco recusa fornecedor com CPF inteiro |
| 10 | PNCP, falha no meio da carga: valor fora do formato em um contrato não deixa nada gravado (nem licitações, nem atas); falha do banco no lote das atas desfaz o lote e mantém as licitações já gravadas |
| 11 | PNCP, contratos vazios no meio de uma coleta boa: rodada "suspicious", contratos intactos e o resto gravado. E `--simular-vazio` sobre os dados reais: nenhuma requisição, nada muda |
| 12 | PNCP: contrato que entrou só pelo Boletim (sem `pncp_id`) é completado quando aparece no PNCP, sem criar outro; o documento continua ligado |
| 13 | SICONFI e IBGE: resposta ou valor fora do formato no meio da carga não grava nada, nem o que foi lido antes |
| 14 | Parte pendente (PNCP e CGU): erro 500 em uma parte deixa a rodada "partial", o resto é gravado inteiro, a parte não é marcada como baixada e não gera "sumiu da fonte"; a rodada seguinte retoma e faz as ligações que faltavam; depois de 5 partes seguidas sem resposta, nenhuma outra consulta é feita |
| 15 | Bloqueio (403): a coleta para na hora, nada é gravado, a fonte é desligada com o motivo, e a rodada seguinte não faz nenhuma consulta |
| 16 | Avisos: falha passageira só avisa na 3ª rodada seguida sem sucesso (teste não conta; um sucesso zera); suspeita e erro de formato avisam na hora; o Vigia acusa fonte parada há mais que o dobro do intervalo |
| 17 | Log público: o filtro esconde CPF, URL e servidor do banco e os dados de linha de um erro do banco; o log de uma rodada do PNCP não tem CPF, nome de pessoa física nem usuário |

Rode depois de mexer no motor ou em um coletor.

## SICONFI (`siconfi.ts`)

Fonte: API do Tesouro Nacional,
`https://apidatalake.tesouro.gov.br/ords/siconfi/tt/`, sem chave.

### O que é coletado

Municípios ativos (hoje, Barra Mansa), de 2023 em diante:

| Relatório | Anexos |
|---|---|
| RREO (a cada bimestre) | 01 (receitas e despesas), 02 (despesa por função), 03 (receita corrente líquida) |
| RGF (a cada quadrimestre) | 01 do Executivo e do Legislativo (pessoal), 02 do Executivo (dívida) |
| DCA (balanço anual) | I-C (receitas), I-D (despesa por natureza), I-E (despesa por função) |

Ficam de fora, por enquanto: anos anteriores a 2023, os outros anexos e a
matriz de saldos contábeis.

Os percentuais mínimos de educação e saúde não estão no RREO do SICONFI.
Eles virão do SIOPE e do SIOPS.

### Só baixa o que mudou

O coletor consulta primeiro o "extrato de entregas" de cada ano, que diz
quais relatórios o município entregou e em que data. Um relatório é
baixado quando é novo ou quando a data de entrega mudou (reenvio). A
última data vista fica em `data_sources.config`.

### Regra de cada campo de `fiscal_entries`

| Campo | Regra |
|---|---|
| `year`, `period` | Como na fonte. Bimestre no RREO, quadrimestre no RGF, 0 no DCA |
| `report_type`, `annex` | Tipo do relatório e nome do anexo como na fonte ("RREO-Anexo 02") |
| `power` | RGF: "E" (Executivo) ou "L" (Legislativo). RREO e DCA: vazio |
| `account_code`, `account_name`, `column_name` | Código da conta, nome da conta e nome da coluna, sem alterar o texto da fonte |
| `amount` | O valor da fonte, com 2 casas |
| `unit` | **`percent` se o nome da coluna tem "%"; senão `brl`** |
| `category` | Pelo anexo (ver abaixo) |
| `function`, `subfunction` | Só no RREO 02 e no DCA I-E (ver abaixo) |
| `stage` | Pelo nome da coluna (ver abaixo) |
| `period_scope` | "NO BIMESTRE" = `in_period`; "ATÉ O BIMESTRE" = `year_to_date`; o resto = `not_applicable` |
| `source_url` | Endereço exato da consulta à API oficial que trouxe aquele valor |
| `collected_at` | Quando o valor foi baixado |
| `agency_id` | Vazio por enquanto (os órgãos ainda não estão cadastrados) |

**Unidade.** Reais e percentuais vêm na mesma tabela. Toda soma ou total
filtra por `unit`. Nunca some `percent` com `brl`. Colunas em percentual
vistas até agora: `% (b/a)`, `% (c/a)`, `% (b/total b)`, `% (d/total d)`,
`% (b/III b)`, `% (d/III d)` e `% sobre a RCL Ajustada`.

**Categoria.**

| Anexo | Categoria |
|---|---|
| RREO 02, DCA I-D, DCA I-E | `expense` |
| RREO 03, DCA I-C | `revenue` |
| RGF 01 | `personnel` |
| RGF 02 | `debt` |
| RREO 01 | Conta com coluna de "previsão" é `revenue`; com coluna de "dotação" é `expense`; as demais (poucas, como "SUPERÁVIT") são `other` |

**Estágio.**

| Nome da coluna começa com ou contém | `stage` |
|---|---|
| "PREVISÃO INICIAL", "DOTAÇÃO INICIAL" | `budgeted` |
| "PREVISÃO ATUALIZADA", "DOTAÇÃO ATUALIZADA" | `budgeted_updated` |
| "EMPENHADAS" | `committed` |
| "LIQUIDADAS" | `liquidated` |
| "DESPESAS PAGAS" | `paid` |
| "%", "SALDO" e todo o resto (meses, restos a pagar, receita realizada) | `not_applicable` |

**Função e subfunção.**

- As funções são as 28 da Portaria MOG nº 42/1999, mais a Reserva de
  Contingência.
- **DCA I-E:** o código vem no nome da conta ("04 - Administração",
  "04.123 - Administração Financeira"). Vale o código.
- **RREO 02:**
  - nome que está na lista oficial é função, e isso vale sempre;
  - "FU04 - Administração Geral" traz o código da função, e isso vale
    sempre;
  - os outros nomes são subfunções da função que veio logo acima;
  - linha toda em maiúsculas é cabeçalho ou total, sem função.
- **Limite conhecido do RREO 02.** A fonte às vezes manda linhas fora da
  sequência (visto em 2024 e 2025). A sequência deixa de valer depois da
  linha de total do bloco, ou quando aparece uma função com código menor
  que o da anterior. Daí em diante, a subfunção sem código fica **sem
  função**, em vez de receber a função errada. Na carga de 20/12/2026
  isso atingiu 121 das cerca de 11.700 linhas de subfunção.
- Para "despesas por área", use as linhas de função (`subfunction` vazio).
  Elas não dependem da sequência.

### "Ver no site oficial"

O SICONFI não tem link direto para um relatório. O botão do Portal deve
levar à página pública "Consultar Declaração"
(`data_sources.config.publicUrl`), dizendo ao lado o que escolher: ano,
período, ente e anexo. O `source_url` de cada linha serve como segundo
link, "dados desta consulta", em formato técnico.

## IBGE (`ibge.ts`)

Fonte: APIs do IBGE em `https://servicodados.ibge.gov.br/api/`, sem
chave. São duas, as duas documentadas:

- agregados (v3): https://servicodados.ibge.gov.br/api/docs/agregados
- pesquisas (v1): https://servicodados.ibge.gov.br/api/docs/pesquisas
  (endpoint `/api/v1/pesquisas/{pesquisa}/indicadores/{posicao}`)

### O que é coletado

Todas as cidades do banco (a ativa e as de comparação). São 4 consultas
por rodada; cada uma traz todas as cidades de uma vez.

| Indicador (`slug`) | Unidade | De onde sai | Anos (em 20/12/2026) |
|---|---|---|---|
| `populacao_estimada` | pessoas | agregado 6579, variável 9324 | 2001 a 2026, menos 2007, 2010, 2022 e 2023 |
| `populacao_censo` | pessoas | agregado 4714, variável 93 | 2022 |
| `area_territorial` | km² | agregado 4714, variável 6318 | 2022 |
| `densidade_demografica` | hab/km² | agregado 4714, variável 614 | 2022 |
| `pib` | R$ | agregado 5938, variável 37 | 2002 a 2023 |
| `pib_per_capita` | R$ | API de pesquisas, pesquisa 38, indicador 47001 | 2010 a 2023 |
| `vab_agropecuaria` | R$ | agregado 5938, variável 513 | 2002 a 2021 |
| `vab_industria` | R$ | agregado 5938, variável 517 | 2002 a 2021 |
| `vab_servicos` | R$ | agregado 5938, variável 6575 | 2002 a 2021 |
| `vab_administracao_publica` | R$ | agregado 5938, variável 525 | 2002 a 2021 |

O estado do RJ não é coletado: `indicator_values` exige um município.
Fica para a etapa das telas.

### Regras

- **PIB e valor adicionado em reais.** A fonte entrega em "mil reais".
  O coletor multiplica por 1000 e grava em R$. A resposta bruta fica
  guardada como veio. Os outros indicadores são gravados sem conta.
- **Estimativa e Censo são números diferentes.** A população estimada de
  2026 (181.675 em Barra Mansa) e a do Censo 2022 (169.894) são dois
  indicadores separados. A tela tem de dizer qual está mostrando.
- **Ano sem dado não vira linha.** Quando a fonte manda "...", "-", "X"
  ou vazio, nada é gravado. É o caso da estimativa nos anos de censo e do
  valor adicionado por setor em 2022 e 2023 (a fonte ainda manda "...").
- **Valores em reais da época**, sem correção pela inflação.
- **PIB per capita é o do IBGE**, não uma conta nossa. Nessa API a cidade
  vem com o código de 6 dígitos (`municipalities.ibge_code_6`).
- `indicator_values.value` tem 4 casas; `source_url` é o endereço exato
  da consulta; `confidence` é `automatic`.
- A descrição de cada indicador, em linguagem simples, fica em
  `indicators.description` e é escrita em `ibge.ts`.
- Indicador que volta vazio onde já havia dado não é tocado, e a rodada
  fica "suspicious". Valor que some da fonte não é apagado: fica um
  registro "removed_from_source".

### "Ver no site oficial"

Página da cidade no IBGE Cidades. O modelo fica em
`data_sources.config.publicUrlTemplate`:
`https://cidades.ibge.gov.br/brasil/{uf}/{slug}/panorama`, trocando `{uf}`
pela sigla do estado em minúsculas e `{slug}` pelo `slug` da cidade.

O IBGE Cidades responde com verificação antirrobô a programas, então esse
endereço **não é conferido pelo coletor**: precisa ser conferido à mão,
no navegador, para cada cidade nova. As 4 cidades de hoje (Barra Mansa,
Volta Redonda, Resende e Barra do Piraí) foram conferidas no navegador em
20/12/2026 e abrem. O `source_url` de cada valor serve como segundo link,
"dados desta consulta".

## CGU (`cgu.ts`, fonte `transparencia_federal`)

Fonte: API do Portal da Transparência do Governo Federal,
`https://api.portaldatransparencia.gov.br/api-de-dados/`. Documentação
técnica: `https://api.portaldatransparencia.gov.br/v3/api-docs`.

**Chave.** A API pede uma chave, lida de `PORTAL_TRANSPARENCIA_KEY` no
`.env` e enviada só no cabeçalho `chave-api-dados`. Ela nunca entra em
endereço, log, resposta guardada ou arquivo.

**Intervalo.** 2 segundos entre consultas (30 por minuto). O limite
oficial não foi localizado; uma fonte não oficial cita 400 por minuto de
dia, 700 de madrugada e 180 nas APIs restritas. Resposta 429 (excesso): o
motor espera e tenta de novo. Resposta 403: para.

### PROIBIDO: beneficiário pessoa física

Este coletor só trabalha com **totais por município**. Nunca consultar
nem gravar dado de beneficiário por pessoa (Bolsa Família, BPC, auxílios
e afins).

- Só são usados os 4 endpoints da lista `ENDPOINTS` em `cgu.ts`. Nenhum
  endpoint com "beneficiario" no nome pode entrar nela.
- Registro cujo favorecido não é um CNPJ é recusado: não vai para a
  tabela e é retirado da resposta antes de ela ser guardada. A rodada
  avisa no log.
- Nos totais de Bolsa Família e BPC, se a resposta trouxer qualquer campo
  de pessoa (CPF, NIS, beneficiário, titular, favorecido), a coleta para.

### O que é coletado

Cidades ativas (hoje, Barra Mansa), de 2023 em diante:

| `kind` | Endpoint | O que é |
|---|---|---|
| `constitucional` | `despesas/transferencias` | Transferências constitucionais e royalties (FPM, FUNDEB, ITR, petróleo...) |
| `legal_voluntaria` | `despesas/transferencias` | Transferências legais, voluntárias e específicas (saúde, merenda, assistência social...) |
| `beneficio_social` | `novo-bolsa-familia-por-municipio` e `bpc-por-municipio` | Só o total pago no mês e a quantidade de beneficiados |
| `convenio` | `convenios` | Convênios e contratos de repasse com órgãos federais, desde os anos 1990 |

Ficam de fora: as cidades de comparação, `despesas/recursos-recebidos` e
`emendas/favorecido` (não aceitam só o município) e o Auxílio Brasil
(janeiro e fevereiro de 2023, antes do Novo Bolsa Família).

**Transferências somadas.** A fonte manda um registro por pagamento (por
exemplo, um por conselho escolar no "Dinheiro Direto na Escola"). O
coletor soma tudo em uma linha por mês, tipo, órgão, ação e "quem
recebeu". Nome de entidade não vai para a tabela; fica só na resposta
guardada.

**Gravação em duas fases.** Primeiro o coletor lê e confere todas as
respostas, sem gravar nada: valor fora do formato, tipo desconhecido ou
campo de pessoa interrompem a coleta antes da primeira linha. Só depois
grava, uma parte por vez (um mês de transferências, um mês de um
benefício, ou os convênios), cada uma em uma transação própria. Se o
banco falhar no meio, ficam só partes inteiras; a lista de meses baixados
não é atualizada e a próxima rodada baixa e completa tudo.

**Só baixa o que falta.** A rodada normal baixa os meses que ainda não
tem e, de novo, o mês corrente e os 3 anteriores (a fonte pode corrigir).
Os convênios são baixados inteiros a cada rodada. A lista de meses já
baixados fica em `data_sources.config.months`. `--forcar` baixa tudo.

### Regra de cada campo de `federal_transfers`

| Campo | Transferências | Bolsa Família e BPC | Convênios |
|---|---|---|---|
| `external_id` | `cgu:transf:<cidade>:<AAAAMM>:<kind>:<código do órgão>:<código da ação>:<quem recebeu>` | `cgu:beneficio:<cidade>:<AAAAMM>:<programa>` | `cgu:convenio:<id do convênio na CGU>` |
| `kind` | pelo tipo da fonte (tabela acima) | `beneficio_social` | `convenio` |
| `program` | código e nome da ação, como na fonte ("0045 - TRANSFERENCIA AO FUNDO DE PARTICIPACAO DOS MUNICIPIOS - FPM...") | nome do programa na fonte | número e objeto do convênio |
| `origin_agency` | órgão, como na fonte (inclusive "Sem informação", que é o que vem nas constitucionais) | "Não informado pela fonte" (a resposta não traz o órgão) | órgão concedente |
| `amount` | soma do mês, convertida do formato "7.448.845,34"; devolução vem negativa, como "- 842.782,43" | total pago no mês | valor liberado até a data da coleta (acumulado) |
| `recipient_kind` | pelo tipo de favorecido (ver abaixo) | `families` | pelo tipo do convenente |
| `beneficiary_count` | vazio | quantidade de beneficiados no mês | vazio |
| `reference_at` | dia 1 do mês | dia 1 do mês | data da última liberação; sem ela, início da vigência; sem ela, publicação |
| `situation` | vazio (a fonte não informa) | vazio | situação, como na fonte ("CONCLUÍDO", "CONVÊNIO ANULADO"...) |
| `source_url` | consulta da primeira página do mês | a consulta exata | a página da consulta que trouxe o convênio |

**Quem recebeu (`recipient_kind`).**

| Tipo de favorecido na fonte | `recipient_kind` |
|---|---|
| "Administração Pública Municipal" | `municipal_government` (prefeitura e fundos municipais) |
| "Administração Pública", com modalidade 40, 41 ou 45 (transferência a município, fundo a fundo) ou com nome começando por "FUNDO MUNICIPAL", "MUNICIPIO DE" ou "PREFEITURA" | `municipal_government` (é como vem o Fundo Municipal de Saúde) |
| "Entidades Sem Fins Lucrativos" | `entity` (conselhos escolares, hospitais filantrópicos) |
| total de Bolsa Família ou BPC | `families` |
| qualquer outro | `other` (revisar) |

**Somas.**

- Toda soma ou total de `federal_transfers` filtra por `kind` e por
  `recipient_kind`.
- "Repasses à Prefeitura" = `constitucional` e `legal_voluntaria` com
  `recipient_kind = municipal_government`.
- **Convênio nunca entra em soma de repasses.** O valor é acumulado de
  vários anos e o dinheiro liberado pode já aparecer nas transferências
  do mês.
- Benefício pago às famílias não é repasse à Prefeitura: aparece
  separado, só com número, fonte e data.

**Valor líquido do FUNDEB.** Nas transferências constitucionais, a CGU
mostra o FPM já sem os 20% retidos para o FUNDEB. O RREO do SICONFI
mostra a receita bruta. Os dois números estão certos e são diferentes: a
tela precisa dizer qual está mostrando. A conferência de 2025 está em
"Conferência do FPM", abaixo.

Mês que já tinha dado e volta vazio não é tocado, e a rodada fica
"suspicious". Linha que some da fonte não é apagada: fica um registro
"removed_from_source".

### Conferência do FPM (2025, Barra Mansa)

Feita em 21/12/2026, com as duas fontes já no banco. Nenhum número foi
corrigido: são versões diferentes do mesmo repasse.

| Versão | Valor | Fonte |
|---|---|---|
| FPM, soma dos 12 meses (ação 0045) | R$ 103.646.400,46 | CGU |
| Cota-Parte do FPM, receita bruta (mensal + extraordinárias) | R$ 145.530.162,16 | SICONFI: RREO do 6º bimestre e balanço anual (DCA) |
| ... só a cota mensal, bruta | R$ 129.557.999,72 | SICONFI, DCA |
| ... só as cotas extraordinárias | R$ 15.972.162,44 | SICONFI, DCA |
| Dedução para o FUNDEB | R$ 25.911.599,26 | SICONFI, DCA |

- **No ano, fecha no centavo:** cota mensal bruta menos a dedução do
  FUNDEB = 129.557.999,72 - 25.911.599,26 = 103.646.400,46, o total da
  CGU. A CGU mostra o FPM líquido do FUNDEB e só a cota mensal.
- **Cotas extraordinárias** (as parcelas extras de julho, setembro e
  dezembro): estão na receita do município, mas **não aparecem** na lista
  de transferências constitucionais da CGU para Barra Mansa, em nenhuma
  ação.
- **Mês a mês:** em 8 meses a CGU é exatamente 80% do valor mensal do
  RREO. Em julho, setembro e dezembro o RREO é maior (as extras). Em
  junho a CGU fica R$ 337.582,68 acima de 80% do RREO: **sem
  explicação** no mês; no ano a diferença some.

### "Ver no site oficial"

Página da cidade no Portal da Transparência. O modelo fica em
`data_sources.config.publicUrlTemplate`:
`https://portaldatransparencia.gov.br/localidades/{ibge}-{slug}`. Para
Barra Mansa: `.../localidades/3300407-barra-mansa`, conferido no
navegador em 21/12/2026. O site responde com verificação humana a
programas, então o endereço **não é conferido pelo coletor**: cada cidade
nova precisa ser conferida à mão.

## PNCP (`pncp.ts`)

Fonte: API de consulta do Portal Nacional de Contratações Públicas,
`https://pncp.gov.br/api/consulta`, sem chave.

Intervalo entre acessos: **5 segundos** (`min_interval_seconds`). Na
medição de 21/12/2026 o PNCP respondeu 429 (limite) na 8ª consulta feita
com 1,2 segundo de intervalo; com 5 segundos, nenhum bloqueio. Se vier
429, o motor espera e tenta de novo; se vier 403, a coleta para.

### Dados pessoais: mascarar ANTES de guardar

O PNCP entrega o **CPF inteiro** do fornecedor pessoa física e o **nome
do usuário** que publicou cada registro. Antes de guardar qualquer coisa
(tabela, log ou resposta bruta), o coletor:

- troca o CPF por `***.123.456-**` (ficam só os 6 dígitos do meio). Vale
  para o campo do fornecedor e para CPF escrito dentro de um texto
  (objeto, informação complementar);
- retira os campos de usuário (`usuarioNome`, `usuario`).

Consequências:

- **A resposta bruta guardada em `raw_snapshots` é a versão já
  mascarada**, e o SHA-256 dela é calculado sobre essa versão. Ele não é
  igual ao SHA-256 da resposta original do PNCP.
- O campo que diz "pessoa física ou jurídica" (`tipoPessoa`) não serve:
  veio igual para todos. O coletor decide pelo tamanho do identificador
  (14 dígitos = CNPJ; 11 = CPF).
- Depois de mascarar, uma segunda conferência procura CPF inteiro e campo
  de usuário. Se achar, a coleta para sem guardar nada.
- O banco também recusa fornecedor com CPF inteiro (trava
  `suppliers_sem_cpf_completo_check`).

De pessoa física ficam só o nome e o CPF mascarado, como o PRD pede.

### O que é coletado

Órgãos cadastrados em `agencies` das cidades ativas (hoje, os 11 de Barra
Mansa), de 2023 em diante:

| O que | Endpoint | Como é pedido | Filtro de data da API |
|---|---|---|---|
| Licitações | `/v1/contratacoes/publicacao` | por cidade, ano e modalidade (a API exige a modalidade; são 14) | publicação no PNCP |
| Atas de registro de preços | `/v1/atas` | por órgão e ano | **vigência** da ata |
| Contratos | `/v1/contratos` | por órgão e ano | publicação no PNCP |

- Cada consulta cobre um ano. Sem registros, o PNCP responde 204, sem
  corpo; fica guardado `{"data":[]}`.
- As licitações vêm pela cidade inteira. Só são gravadas as dos órgãos
  cadastrados. Órgão municipal fora do cadastro aparece no log como
  aviso, para ser avaliado.
- Como as atas são filtradas pela vigência, a mesma ata aparece em mais
  de um ano (e atas assinadas em 2022 que valiam em 2023 também vêm). O
  coletor junta pelo identificador.
- Rodada normal: baixa o ano corrente, o anterior e o que nunca foi
  baixado (inclusive o que ficou pendente numa rodada "partial"). `--forcar` baixa tudo. O que já foi baixado fica em
  `data_sources.config.parts`.

Ficam de fora, por enquanto: os itens de cada licitação (e, com eles, o
vencedor e o valor de cada ata), os termos aditivos, os anexos (PDFs) e
anos anteriores a 2023.

### Documentos (PDFs): só o link

Nesta etapa nenhum PDF é baixado nem listado. Os anexos de cada registro
aparecem na página pública dele, que é o "Ver no site oficial". Motivo:
são milhares de arquivos (estimativa de 3 a 10 GB, para 1 GB de Storage
no plano Free) e listar os anexos pede uma consulta por registro.

### Regra de cada tabela

**Licitação (`procurements` e `procurement_records`).** Cada registro do
PNCP vira uma linha em `procurement_records`. Registros do mesmo órgão
com o mesmo processo são UMA licitação (`procurements`).

| Campo | Regra |
|---|---|
| `process_key` | Número do processo sem espaços, sem zeros à esquerda e com o ano: "00001025/2026" e "1025/2026" viram "1025/2026". Se o processo não traz o ano, entra o ano da compra. Processo vazio, sem dígito ou só com zeros: `pncp:` + identificador, e o registro vira a sua própria licitação |
| `number`, `modality`, `object`, `status`, `estimated_value`, `published_at`, `source_url` de `procurements` | Vêm do registro publicado por último (no empate de data, o de maior identificador) |
| `status` | Texto da situação da compra no PNCP (`situacaoCompraNome`), como veio |
| `estimated_value`, `homologated_value` | `valorTotalEstimado` e `valorTotalHomologado`. Vazio na fonte fica vazio |

A regra do processo pode juntar o que não devia (dois processos
diferentes com o mesmo número no mesmo órgão). Os registros originais
continuam inteiros em `procurement_records`.

**Ata (`price_registries`).** A ata é um teto de preços, não é gasto. A
consulta do PNCP não traz fornecedor nem valor da ata.

| Campo | Regra |
|---|---|
| `pncp_id` | `numeroControlePNCPAta` |
| `procurement_id` | Licitação de origem, achada pelo `numeroControlePNCPCompra`. Vazio se essa licitação não está no banco (por exemplo, anterior a 2023) |
| `signed_at`, `starts_at`, `ends_at`, `published_at` | `dataAssinatura`, `vigenciaInicio`, `vigenciaFim`, `dataPublicacaoPncp` |
| `is_cancelled`, `cancelled_at` | `cancelado`, `dataCancelamento` |

**Contrato (`contracts`).**

| Campo | Regra |
|---|---|
| `pncp_id` | `numeroControlePNCP` |
| `number` | `numeroContratoEmpenho`, como veio (ex.: "35") |
| `number_key` | Número sem espaços, sem zeros à esquerda e com o ano. O PNCP manda o número sem o ano: entra o `anoContrato` ("35" de 2026 vira "35/2026") |
| `initial_value` | `valorInicial` |
| `current_value` | `valorAcumulado`; se zerado, `valorGlobal`; se zerado, `valorInicial`. Os quatro campos originais ficam na resposta bruta |
| `signed_at`, `published_at`, `starts_at`, `ends_at` | `dataAssinatura`, `dataPublicacaoPncp`, `dataVigenciaInicio`, `dataVigenciaFim` |
| `procurement_id` | Licitação de origem (`numeroControlePncpCompra`), se estiver no banco |
| `price_registry_id` | Ata de origem (`numeroControlePncpAta`), se estiver no banco |
| `modality` | A modalidade da licitação de origem; vazio se não há ligação |
| `status` | **Sempre vazio.** Ver abaixo |
| `is_price_registry` | Sempre `false` (em desuso: as atas têm tabela própria) |
| `record_hash` | SHA-256 do registro (já mascarado). Serve para pular o que não mudou |

**Situação do contrato: o coletor não afirma nada.** O PNCP não informa
se o contrato está ativo, encerrado ou rescindido. O coletor deixa
`status` vazio e **nunca** deduz "encerrado" pela data: o contrato pode
ter sido prorrogado por um aditivo que ainda não coletamos, ou
rescindido antes do fim. A tela deve usar `ends_at` e dizer só o fato:
"vigência terminada em dd/mm/aaaa" (ou "vigência até dd/mm/aaaa").
`status` só será preenchido quando uma fonte oficial disser a situação.

**Contrato que veio do Boletim.** Antes de criar um contrato, o coletor
procura um contrato do mesmo órgão, com o mesmo `number_key` e sem
`pncp_id`. Se achar exatamente um, é o mesmo contrato: esse registro
recebe o `pncp_id` e os dados do PNCP, o documento do Boletim continua
ligado a ele e a junção fica em `change_logs`. Se houver mais de um
candidato, nada é juntado e o log avisa.

**Fornecedor (`suppliers`).**

| Campo | Regra |
|---|---|
| `document` | CNPJ com 14 dígitos, ou CPF mascarado. Nunca o CPF inteiro |
| `supplier_key` (chave única) | Empresa: o CNPJ. Pessoa física: `cpf:` + CPF mascarado + `:` + nome em maiúsculas e sem acento (duas pessoas diferentes podem ter o mesmo CPF mascarado). Identificador que não é CNPJ nem CPF: `outro:` + identificador + `:` + nome |
| `name` | O nome que veio no contrato atualizado por último |

**Órgãos (`agencies`).** Vêm do seed, não do coletor. `cnpj_confirmed`
diz se o CNPJ foi visto em duas fontes oficiais diferentes;
`cnpj_sources` diz quais. Órgão com confirmação pendente é coletado do
mesmo jeito.

### Gravação em duas fases e o que muda

Primeiro o coletor lê e confere todas as respostas, sem gravar nada.
Valor que não é número, data fora do formato ou identificador estranho
interrompem a coleta antes da primeira linha. Depois grava em lotes, cada
um em uma transação própria, nesta ordem: licitações (por órgão e ano),
atas (por órgão e ano) e contratos (por órgão e ano de publicação).

`change_logs` registra: valor estimado ou homologado de um registro de
licitação; cancelamento ou fim da vigência de uma ata; valor inicial,
valor atual ou fim da vigência de um contrato. Contrato ou registro de
licitação que some da fonte ganha "removed_from_source" e não é apagado.
Para as atas essa conferência não é feita, porque elas são filtradas
pela vigência.

Uma consulta que volta vazia onde antes veio dado deixa a rodada
"suspicious". Como o coletor só acrescenta e atualiza, nada é tocado.

### "Ver no site oficial"

Cada registro tem a sua página pública, guardada em `source_url`:

- licitação: `https://pncp.gov.br/app/editais/<cnpj>/<ano>/<sequencial>`
- contrato: `https://pncp.gov.br/app/contratos/<cnpj>/<ano>/<sequencial>`
- ata: `https://pncp.gov.br/app/atas/<cnpj>/<ano>/<sequencial da compra>/<sequencial da ata>`

Os três modelos foram conferidos no navegador em 21/12/2026 (edital
2026/6 e ata 2026/6/1 da Fundação de Cultura; contrato 2026/33 da
Prefeitura). A consulta exata à API fica em `raw_snapshots.url`.
