# Coletores

Programas que buscam os dados nas fontes oficiais e gravam no banco.

## Como rodar

```
pnpm collect --source=siconfi
pnpm collect --source=ibge
pnpm collect --source=transparencia_federal
```

| Opção | O que faz |
|---|---|
| `--source=<fonte>` | Qual fonte coletar. Hoje: `siconfi`, `ibge` e `transparencia_federal` (CGU) |
| `--forcar` | Baixa tudo de novo, mesmo que a fonte não indique novidade |
| `--simular-vazio` | Só para teste: usa respostas vazias, sem acessar a fonte |

O comando termina com código 0 (sucesso), 1 (falha) ou 2 (coleta suspeita).

O agendamento automático ainda não existe. Por enquanto as coletas são
manuais.

## O motor (`core/`)

Todo coletor passa pelas mesmas etapas (`core/runner.ts`):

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
6. Fecha a execução como "success", "failed" ou "suspicious". Só o sucesso
   atualiza `data_sources.last_success_at`.

Rodadas de teste (`--simular-vazio`) ficam no histórico com
`trigger = "test"` e não contam como coleta anterior nem para alertas.

Nenhum segredo aparece em log: toda mensagem passa pelo filtro de
`core/log.ts`.

Coletor nenhum usa o cliente global do banco: usa sempre `ctx.db`, a
conexão que o motor entrega. É isso que permite rodar uma coleta inteira
dentro de uma transação e desfazer tudo no fim, como fazem as provas.

**Carga que falha no meio não deixa dado pela metade.** Cada parte (um
relatório, um indicador, um mês) é gravada com `atomic` (`core/db.ts`):
ou a parte inteira entra, ou nada dela. Onde a leitura pode falhar por
formato, o coletor lê e confere tudo antes de gravar a primeira linha (é
o caso da CGU).

**O coletor nunca apaga linha.** Apagar linha de qualquer tabela, à mão
ou por script, só com aprovação da responsável pelo projeto. A única
exceção é dentro de transação de teste, que é desfeita no fim.

**Ao primeiro bloqueio, pare naquela fonte.** Resposta 403 ou tela de
verificação antirrobô não se tenta de novo, nem em outra página do mesmo
site. Registre e avise.

## Provas (`testes/provas.ts`)

```
pnpm collect:provas
```

Confere o motor sem gravar nada e sem acessar nenhuma fonte real. Cada
prova que mexe no banco roda numa transação desfeita no fim, e as
respostas das fontes são as já guardadas em `raw_snapshots`. Precisa de
uma carga já feita do IBGE, do SICONFI e da CGU.

| Prova | O que confere |
|---|---|
| 1 | Novas tentativas: fonte que falha 2 vezes e responde; fonte sempre fora do ar (desiste depois de 2, 4 e 8 s); erro 404 não é repetido |
| 2 e 3 | Valor que muda gera `change_logs` com o antes e o depois (IBGE e SICONFI) |
| 4 | Uma parte vazia no meio de uma coleta boa: a rodada fica "suspicious", a parte vazia não é tocada e o resto é gravado |
| 5 | CGU, com um servidor falso e uma chave falsa: a chave vai só no cabeçalho e não aparece em log, endereço nem resposta guardada; registro de pessoa física é recusado; registros do mesmo mês são somados; valor corrigido gera `change_logs`; o banco recusa quantidade de beneficiados fora dos totais das famílias |
| 6 | CGU, falha no meio da carga: valor fora do formato no 3º mês não deixa nenhuma linha gravada (nem as dos 2 meses certos); falha do banco no meio de um mês desfaz o mês inteiro e mantém os meses já gravados |
| 7 | CGU, um mês vazio no meio de uma coleta boa: rodada "suspicious", o mês não é tocado, o resto é gravado e o mês continua marcado para ser baixado de novo |
| 8 | CGU com `--simular-vazio`: nenhuma requisição sai do computador, rodada "suspicious" de teste, nenhuma linha, resposta guardada ou configuração muda |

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
