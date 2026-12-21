// Coletor do IBGE: indicadores da cidade (população, PIB, área).
// As regras de cada campo estão explicadas em collectors/LEIA-ME.md.
//
// Como funciona:
// 1. Faz 4 consultas. Cada uma traz todas as cidades do banco de uma vez.
// 2. Grava a definição de cada indicador (indicators) e um valor por
//    cidade e ano (indicator_values). Valor que mudou gera ChangeLog.
// 3. Indicador que volta vazio onde já havia dado não é tocado.
import { Prisma } from "@prisma/client";
import { atomic } from "./core/db";
import type { Collector, CollectorContext, NormalizedResult, RawItem } from "./core/types";

// Página pública para o botão "Ver no site oficial". {uf} e {slug} são
// trocados pelos dados da cidade (ex.: rj e barra-mansa).
export const IBGE_PUBLIC_URL_TEMPLATE = "https://cidades.ibge.gov.br/brasil/{uf}/{slug}/panorama";

// ---------- Consultas ----------

type RequestKey = "populacao_estimada" | "pib" | "censo" | "pib_per_capita";

// codes = códigos IBGE de 7 dígitos das cidades.
const REQUESTS: Record<RequestKey, (base: string, codes: string[]) => string> = {
  // Agregado 6579: Estimativas de População.
  populacao_estimada: (base, codes) =>
    `${base}v3/agregados/6579/periodos/all/variaveis/9324?localidades=N6[${codes.join(",")}]`,
  // Agregado 5938: PIB dos Municípios (PIB e valor adicionado por setor).
  pib: (base, codes) =>
    `${base}v3/agregados/5938/periodos/all/variaveis/37|513|517|6575|525?localidades=N6[${codes.join(",")}]`,
  // Agregado 4714: Censo Demográfico (população, área e densidade).
  censo: (base, codes) =>
    `${base}v3/agregados/4714/periodos/all/variaveis/93|6318|614?localidades=N6[${codes.join(",")}]`,
  // API de pesquisas, pesquisa 38 (PIB dos Municípios), indicador 47001.
  // Documentação: https://servicodados.ibge.gov.br/api/docs/pesquisas
  pib_per_capita: (base, codes) =>
    `${base}v1/pesquisas/38/indicadores/47001/resultados/${codes.join("|")}`,
};

// ---------- Indicadores ----------

export type IndicatorDef = {
  slug: string;
  name: string;
  theme: "populacao" | "economia" | "territorio";
  unit: "pessoas" | "R$" | "km²" | "hab/km²";
  description: string;
  request: RequestKey;
  // Código da variável (agregados) ou do indicador (pesquisas) na fonte.
  variable: string;
  // A fonte entrega PIB e valor adicionado em "mil reais": multiplicamos
  // por 1000 para gravar em reais.
  multiplier: 1 | 1000;
};

const VAB =
  "Valor adicionado é a riqueza que o setor produziu no ano, antes dos impostos sobre produtos. " +
  "A soma dos quatro setores, mais esses impostos, dá o PIB da cidade.";

export const INDICATORS: IndicatorDef[] = [
  {
    slug: "populacao_estimada",
    name: "População estimada",
    theme: "populacao",
    unit: "pessoas",
    description:
      "Quantas pessoas o IBGE calcula que moram na cidade em 1º de julho de cada ano. " +
      "É uma estimativa, não uma contagem. Não existe para os anos de censo ou contagem " +
      "(2007, 2010, 2022 e 2023). Por ser calculada de outro jeito, é diferente do número do Censo.",
    request: "populacao_estimada",
    variable: "9324",
    multiplier: 1,
  },
  {
    slug: "populacao_censo",
    name: "População no Censo",
    theme: "populacao",
    unit: "pessoas",
    description:
      "Quantas pessoas moravam na cidade segundo o Censo Demográfico, que visita todos os " +
      "domicílios. É uma contagem, feita a cada dez anos mais ou menos.",
    request: "censo",
    variable: "93",
    multiplier: 1,
  },
  {
    slug: "area_territorial",
    name: "Área territorial",
    theme: "territorio",
    unit: "km²",
    description: "Tamanho do território do município, em quilômetros quadrados, usado no Censo.",
    request: "censo",
    variable: "6318",
    multiplier: 1,
  },
  {
    slug: "densidade_demografica",
    name: "Densidade demográfica",
    theme: "territorio",
    unit: "hab/km²",
    description:
      "Quantas pessoas moram, em média, em cada quilômetro quadrado da cidade: a população " +
      "do Censo dividida pela área.",
    request: "censo",
    variable: "614",
    multiplier: 1,
  },
  {
    slug: "pib",
    name: "PIB (Produto Interno Bruto)",
    theme: "economia",
    unit: "R$",
    description:
      "Soma de tudo o que foi produzido na cidade no ano, em reais da época (sem correção " +
      "pela inflação). O IBGE publica com cerca de dois anos de atraso.",
    request: "pib",
    variable: "37",
    multiplier: 1000,
  },
  {
    slug: "pib_per_capita",
    name: "PIB per capita",
    theme: "economia",
    unit: "R$",
    description:
      "O PIB da cidade dividido pelo número de moradores, calculado pelo próprio IBGE. " +
      "Serve para comparar cidades de tamanhos diferentes. Não é a renda das pessoas.",
    request: "pib_per_capita",
    variable: "47001",
    multiplier: 1,
  },
  {
    slug: "vab_agropecuaria",
    name: "Valor adicionado da agropecuária",
    theme: "economia",
    unit: "R$",
    description: `Agricultura, pecuária, produção florestal e pesca. ${VAB}`,
    request: "pib",
    variable: "513",
    multiplier: 1000,
  },
  {
    slug: "vab_industria",
    name: "Valor adicionado da indústria",
    theme: "economia",
    unit: "R$",
    description: `Indústria, construção, energia, água e esgoto. ${VAB}`,
    request: "pib",
    variable: "517",
    multiplier: 1000,
  },
  {
    slug: "vab_servicos",
    name: "Valor adicionado dos serviços",
    theme: "economia",
    unit: "R$",
    description:
      `Comércio e serviços privados. Não inclui a administração pública, que aparece separada. ${VAB}`,
    request: "pib",
    variable: "6575",
    multiplier: 1000,
  },
  {
    slug: "vab_administracao_publica",
    name: "Valor adicionado da administração pública",
    theme: "economia",
    unit: "R$",
    description:
      `Administração, defesa, educação e saúde públicas e seguridade social. ${VAB}`,
    request: "pib",
    variable: "525",
    multiplier: 1000,
  },
];

// ---------- Leitura das respostas ----------

// Um valor lido da fonte, ainda sem multiplicar.
export type SourceValue = { variable: string; locality: string; year: number; value: string };

const isNumber = (text: unknown): text is string =>
  typeof text === "string" && /^-?\d+(\.\d+)?$/.test(text);

// API de agregados (v3): [{ id, resultados: [{ series: [{ localidade: { id }, serie: { ano: valor } }] }] }]
// Valores como "-", "..." e "X" (sem dado) são ignorados.
function parseAgregados(parsed: unknown): SourceValue[] {
  type Variable = {
    id: string;
    resultados: { series: { localidade: { id: string }; serie: Record<string, string> }[] }[];
  };
  const out: SourceValue[] = [];
  for (const variable of parsed as Variable[]) {
    for (const result of variable.resultados ?? []) {
      for (const series of result.series ?? []) {
        for (const [year, value] of Object.entries(series.serie ?? {})) {
          if (!isNumber(value) || !/^\d{4}$/.test(year)) continue;
          out.push({
            variable: String(variable.id),
            locality: String(series.localidade.id),
            year: Number(year),
            value,
          });
        }
      }
    }
  }
  return out;
}

// API de pesquisas (v1): [{ id, res: [{ localidade, res: { ano: valor ou null } }] }]
// Atenção: aqui a localidade vem com 6 dígitos (sem o verificador).
function parsePesquisas(parsed: unknown): SourceValue[] {
  type Indicator = { id: number; res: { localidade: string; res: Record<string, string | null> }[] };
  const out: SourceValue[] = [];
  for (const indicator of parsed as Indicator[]) {
    for (const place of indicator.res ?? []) {
      for (const [year, value] of Object.entries(place.res ?? {})) {
        if (!isNumber(value) || !/^\d{4}$/.test(year)) continue;
        out.push({
          variable: String(indicator.id),
          locality: String(place.localidade),
          year: Number(year),
          value,
        });
      }
    }
  }
  return out;
}

export function parseResponse(request: RequestKey, body: Buffer, url: string): SourceValue[] {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (!Array.isArray(parsed)) throw new Error(`Resposta do IBGE fora do formato esperado (lista): ${url}`);
  return request === "pib_per_capita" ? parsePesquisas(parsed) : parseAgregados(parsed);
}

// ---------- Fetch ----------

type IbgeMeta = { request: RequestKey };

async function fetchIbge(ctx: CollectorContext): Promise<RawItem[]> {
  const base = ctx.source.baseUrl.endsWith("/") ? ctx.source.baseUrl : `${ctx.source.baseUrl}/`;
  // Todas as cidades do banco: a ativa e as de comparação.
  const municipalities = await ctx.db.municipality.findMany({ orderBy: { ibgeCode: "asc" } });
  const codes = municipalities.map((m) => m.ibgeCode);
  if (codes.length === 0) throw new Error("Nenhuma cidade cadastrada (rode o seed).");

  const raw: RawItem[] = [];
  for (const request of Object.keys(REQUESTS) as RequestKey[]) {
    const url = REQUESTS[request](base, codes);
    const response = await ctx.http.get(url);
    // Na rodada de teste (--simular-vazio) a resposta é falsa e vale como vazia.
    const values = ctx.options.simulateEmpty ? [] : parseResponse(request, response.body, url);
    const meta: IbgeMeta = { request };
    raw.push({
      externalId: `ibge:${request}`,
      url,
      contentType: "json",
      body: response.body,
      itemCount: values.length,
      fetchedAt: response.fetchedAt,
      meta,
    });
  }
  return raw;
}

// ---------- Normalize ----------

const valueKey = (municipalityId: string, year: number) => `${municipalityId}\u0000${year}`;

type IndicatorRow = { municipalityId: string; year: number; value: string };

// Linhas de um indicador, já na unidade final e com 4 casas.
// Só lê e confere: não grava nada.
function indicatorRows(def: IndicatorDef, values: SourceValue[], municipalityByCode: Map<string, string>): IndicatorRow[] {
  const rows: IndicatorRow[] = [];
  for (const v of values) {
    if (v.variable !== def.variable) continue;
    const municipalityId = municipalityByCode.get(v.locality);
    if (!municipalityId) continue; // cidade que não está no banco
    const value = new Prisma.Decimal(v.value).mul(def.multiplier);
    if (!value.isFinite()) {
      throw new Error(`Valor do IBGE fora do formato esperado (${JSON.stringify(v.value)}) no indicador ${def.slug}, ano ${v.year}.`);
    }
    rows.push({ municipalityId, year: v.year, value: value.toFixed(4) });
  }
  return rows;
}

async function normalizeIndicator(
  ctx: CollectorContext,
  def: IndicatorDef,
  item: RawItem,
  rows: IndicatorRow[],
): Promise<{ upserted: number; changed: number; suspicious: boolean }> {

  const known = await ctx.db.indicator.findUnique({ where: { slug: def.slug } });
  const existing = known
    ? await ctx.db.indicatorValue.findMany({ where: { indicatorId: known.id } })
    : [];

  // Veio vazio onde já havia dado: não toca em nada.
  if (rows.length === 0 && existing.length > 0) return { upserted: 0, changed: 0, suspicious: true };
  // Nunca veio nada: não cria indicador sem valor.
  if (rows.length === 0) return { upserted: 0, changed: 0, suspicious: false };

  const definition = {
    name: def.name,
    theme: def.theme,
    unit: def.unit,
    description: def.description,
    sourceSlug: ctx.source.slug,
  };
  const definitionChanged =
    !known ||
    known.name !== definition.name ||
    known.theme !== definition.theme ||
    known.unit !== definition.unit ||
    known.description !== definition.description ||
    known.sourceSlug !== definition.sourceSlug;

  const existingByKey = new Map(existing.map((e) => [valueKey(e.municipalityId, e.year), e]));
  const seenKeys = new Set<string>();
  const toCreate: IndicatorRow[] = [];
  const updates: { id: string; value: string }[] = [];
  const changes: Omit<Prisma.ChangeLogCreateManyInput, "runId">[] = [];
  let changed = 0;

  for (const row of rows) {
    const key = valueKey(row.municipalityId, row.year);
    seenKeys.add(key);
    const old = existingByKey.get(key);
    if (!old) {
      toCreate.push(row);
      continue;
    }
    const valueChanged = old.value.toFixed(4) !== row.value;
    if (!valueChanged && old.sourceUrl === item.url) continue;
    updates.push({ id: old.id, value: row.value });
    if (valueChanged) {
      changed++;
      changes.push({
        entity: "indicator_values",
        entityId: old.id,
        changeType: "updated",
        before: { value: old.value.toFixed(4) },
        after: { value: row.value },
      });
    }
  }

  // Valor que sumiu da fonte: não é apagado, só registrado (uma vez).
  const missing = existing.filter((e) => !seenKeys.has(valueKey(e.municipalityId, e.year)));
  if (missing.length > 0) {
    const already = await ctx.db.changeLog.findMany({
      where: {
        entity: "indicator_values",
        changeType: "removed_from_source",
        entityId: { in: missing.map((e) => e.id) },
      },
      select: { entityId: true },
    });
    const logged = new Set(already.map((a) => a.entityId));
    for (const e of missing) {
      if (logged.has(e.id)) continue;
      changed++;
      changes.push({
        entity: "indicator_values",
        entityId: e.id,
        changeType: "removed_from_source",
        before: { value: e.value.toFixed(4) },
      });
    }
  }

  if (definitionChanged || toCreate.length + updates.length + changes.length > 0) {
    // O indicador inteiro é gravado de uma vez: ou tudo, ou nada.
    await atomic(ctx.db, async (tx) => {
      const indicator = await tx.indicator.upsert({
        where: { slug: def.slug },
        create: { slug: def.slug, ...definition },
        update: definition,
      });
      if (toCreate.length > 0) {
        await tx.indicatorValue.createMany({
          data: toCreate.map((row) => ({
            indicatorId: indicator.id,
            municipalityId: row.municipalityId,
            year: row.year,
            value: row.value,
            sourceUrl: item.url,
            collectedAt: item.fetchedAt,
          })),
        });
      }
      for (const u of updates) {
        await tx.indicatorValue.update({
          where: { id: u.id },
          data: { value: u.value, sourceUrl: item.url, collectedAt: item.fetchedAt },
        });
      }
      if (changes.length > 0) {
        await tx.changeLog.createMany({ data: changes.map((c) => ({ ...c, runId: ctx.runId })) });
      }
    });
  }

  return { upserted: toCreate.length + updates.length, changed, suspicious: false };
}

async function normalizeIbge(ctx: CollectorContext, raw: RawItem[]): Promise<NormalizedResult> {
  const result: NormalizedResult = { upserted: 0, changed: 0, suspicious: [] };
  const municipalities = await ctx.db.municipality.findMany();
  // A API de agregados usa o código de 7 dígitos; a de pesquisas, o de 6.
  const municipalityByCode = new Map<string, string>();
  for (const m of municipalities) {
    municipalityByCode.set(m.ibgeCode, m.id);
    municipalityByCode.set(m.ibgeCode6, m.id);
  }

  // Fase 1: lê e confere TODAS as respostas. Nada é gravado aqui. Se uma
  // estiver fora do formato esperado, a coleta para neste ponto e nenhum
  // indicador é gravado (nem os que estavam certos).
  const prepared: { def: IndicatorDef; item: RawItem; rows: IndicatorRow[] }[] = [];
  for (const item of raw) {
    const meta = item.meta as IbgeMeta | undefined;
    if (!meta) continue;
    const values = ctx.options.simulateEmpty ? [] : parseResponse(meta.request, item.body, item.url);
    for (const def of INDICATORS.filter((d) => d.request === meta.request)) {
      prepared.push({ def, item, rows: indicatorRows(def, values, municipalityByCode) });
    }
  }

  // Fase 2: grava. Cada indicador entra em uma transação própria.
  for (const { def, item, rows } of prepared) {
    const outcome = await normalizeIndicator(ctx, def, item, rows);
    result.upserted += outcome.upserted;
    result.changed += outcome.changed;
    if (outcome.suspicious) result.suspicious.push(`indicador ${def.slug}`);
  }

  // Guarda o modelo do endereço público, para o "Ver no site oficial".
  const fresh = await ctx.db.dataSource.findUniqueOrThrow({ where: { id: ctx.source.id } });
  const config =
    fresh.config && typeof fresh.config === "object" && !Array.isArray(fresh.config)
      ? (fresh.config as Record<string, unknown>)
      : {};
  if (config.publicUrlTemplate !== IBGE_PUBLIC_URL_TEMPLATE) {
    await ctx.db.dataSource.update({
      where: { id: ctx.source.id },
      data: { config: { ...config, publicUrlTemplate: IBGE_PUBLIC_URL_TEMPLATE } as Prisma.InputJsonObject },
    });
  }
  return result;
}

export const ibge: Collector = {
  sourceSlug: "ibge",
  fetch: fetchIbge,
  normalize: normalizeIbge,
};
