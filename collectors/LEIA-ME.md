# Coletores

Programas que buscam os dados nas fontes oficiais e gravam no banco.

## Como rodar

```
pnpm collect --source=siconfi
```

| Opção | O que faz |
|---|---|
| `--source=<fonte>` | Qual fonte coletar. Hoje só `siconfi` |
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
