// Coletor do SICONFI (Tesouro Nacional): RREO, RGF e DCA dos municípios
// ativos. As regras de cada campo estão explicadas em collectors/LEIA-ME.md.
//
// Como funciona:
// 1. Consulta o "extrato de entregas" de cada ano, que diz quais
//    relatórios o município entregou e quando.
// 2. Baixa só os relatórios novos ou reenviados (data de entrega mudou).
//    A última data vista fica em data_sources.config.
// 3. Grava cada valor em fiscal_entries. Valor que mudou gera ChangeLog.
import type { Prisma } from "@prisma/client";
import { atomic } from "./core/db";
import type { Collector, CollectorContext, NormalizedResult, RawItem } from "./core/types";

// ---------- Escopo desta etapa ----------
export const FIRST_YEAR = 2023;
const RREO_ANNEXES = ["RREO-Anexo 01", "RREO-Anexo 02", "RREO-Anexo 03"];
const RGF_ANNEXES: Record<string, string[]> = {
  E: ["RGF-Anexo 01", "RGF-Anexo 02"], // Executivo: pessoal e dívida
  L: ["RGF-Anexo 01"], // Legislativo: pessoal
};
const DCA_ANNEXES = ["DCA-Anexo I-C", "DCA-Anexo I-D", "DCA-Anexo I-E"];

// Página pública do SICONFI para o botão "Ver no site oficial". O SICONFI
// não tem link direto para um relatório: a pessoa escolhe ano, período,
// ente e anexo nessa página.
export const SICONFI_PUBLIC_URL =
  "https://siconfi.tesouro.gov.br/siconfi/pages/public/declaracao/declaracao_list.jsf";

// ---------- Tipos ----------
type ReportType = "rreo" | "rgf" | "dca";
type Category = "revenue" | "expense" | "personnel" | "debt" | "other";
type Stage = "budgeted" | "budgeted_updated" | "committed" | "liquidated" | "paid" | "not_applicable";
type Scope = "in_period" | "year_to_date" | "not_applicable";
type Unit = "brl" | "percent";

type SiconfiItem = { cod_conta: string; conta: string; coluna: string; valor: number | null };

type Delivery = {
  entregavel: string;
  periodo: number;
  periodicidade: string;
  instituicao: string;
  exercicio: number;
  data_status: string;
  status_relatorio: string | null;
};

type ReportMeta = {
  municipalityId: string;
  reportType: ReportType;
  year: number;
  period: number;
  annex: string;
  power: string;
  deliveryKey: string;
  deliveryStamp: string;
};

export type DerivedRow = {
  accountCode: string;
  accountName: string;
  columnName: string;
  amount: string;
  category: Category;
  function: string | null;
  subfunction: string | null;
  stage: Stage;
  periodScope: Scope;
  unit: Unit;
};

// ---------- Regras de cada campo ----------

// As 28 funções de governo (Portaria MOG nº 42/1999), com o código oficial,
// e a Reserva de Contingência (99).
const FUNCTIONS: Record<string, string> = {
  "01": "Legislativa",
  "02": "Judiciária",
  "03": "Essencial à Justiça",
  "04": "Administração",
  "05": "Defesa Nacional",
  "06": "Segurança Pública",
  "07": "Relações Exteriores",
  "08": "Assistência Social",
  "09": "Previdência Social",
  "10": "Saúde",
  "11": "Trabalho",
  "12": "Educação",
  "13": "Cultura",
  "14": "Direitos da Cidadania",
  "15": "Urbanismo",
  "16": "Habitação",
  "17": "Saneamento",
  "18": "Gestão Ambiental",
  "19": "Ciência e Tecnologia",
  "20": "Agricultura",
  "21": "Organização Agrária",
  "22": "Indústria",
  "23": "Comércio e Serviços",
  "24": "Comunicações",
  "25": "Energia",
  "26": "Transporte",
  "27": "Desporto e Lazer",
  "28": "Encargos Especiais",
  // Não é uma das 28 funções, mas aparece nos relatórios no mesmo nível delas.
  "99": "Reserva de Contingência",
};

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim();

const FUNCTION_BY_NAME = new Map(Object.values(FUNCTIONS).map((name) => [plain(name), name]));
const CODE_BY_FUNCTION = new Map(Object.entries(FUNCTIONS).map(([code, name]) => [name, code]));

// Unidade: coluna com "%" é percentual; o resto é em reais.
export function unitOf(column: string): Unit {
  return column.includes("%") ? "percent" : "brl";
}

// Estágio, pelo nome da coluna.
export function stageOf(column: string): Stage {
  const c = plain(column);
  if (c.includes("%") || c.startsWith("saldo")) return "not_applicable";
  if (c.startsWith("previsao inicial") || c.startsWith("dotacao inicial")) return "budgeted";
  if (c.startsWith("previsao atualizada") || c.startsWith("dotacao atualizada")) return "budgeted_updated";
  if (c.includes("empenhadas")) return "committed";
  if (c.includes("liquidadas")) return "liquidated";
  if (c.startsWith("despesas pagas")) return "paid";
  return "not_applicable";
}

// "No bimestre" (só o período) ou "até o bimestre" (acumulado no ano).
export function scopeOf(column: string): Scope {
  const c = plain(column);
  if (c.includes("%")) return "not_applicable";
  if (c.includes("ate o bimestre")) return "year_to_date";
  if (c.includes("no bimestre")) return "in_period";
  return "not_applicable";
}

const CATEGORY_BY_ANNEX: Record<string, Category> = {
  "RREO-Anexo 02": "expense",
  "RREO-Anexo 03": "revenue",
  "RGF-Anexo 01": "personnel",
  "RGF-Anexo 02": "debt",
  "DCA-Anexo I-C": "revenue",
  "DCA-Anexo I-D": "expense",
  "DCA-Anexo I-E": "expense",
};

const accountKey = (item: { cod_conta: string; conta: string }) => `${item.cod_conta}\u0000${item.conta}`;

// RREO Anexo 01 mistura receitas e despesas. A conta é de receita se tem
// coluna de "previsão" e de despesa se tem coluna de "dotação".
function annex01Categories(items: SiconfiItem[]): Map<string, Category> {
  const result = new Map<string, Category>();
  for (const item of items) {
    const key = accountKey(item);
    const c = plain(item.coluna);
    if (c.startsWith("previsao")) result.set(key, "revenue");
    else if (c.startsWith("dotacao")) result.set(key, "expense");
    else if (!result.has(key)) result.set(key, "other");
  }
  return result;
}

type FunctionPair = { function: string | null; subfunction: string | null };

// RREO Anexo 02: função e subfunção vêm em sequência (a função e, logo
// abaixo, as subfunções dela), até a linha de total do bloco.
// - Nome que está na lista oficial é FUNÇÃO. Vale pelo nome, sempre.
// - "FU04 - Administração Geral" traz o código da função. Vale pelo
//   código, sempre.
// - Os outros nomes são SUBFUNÇÕES da função que veio logo acima.
// - Linha toda em maiúsculas é cabeçalho ou total: não tem função.
// LIMITE: a fonte às vezes acrescenta linhas fora da sequência (visto em
// 2024 e 2025: "Abastecimento" solto, "Judiciária" seguida de subfunções
// de outras áreas). A sequência deixa de valer em dois casos:
//   (a) depois da linha de total do bloco;
//   (b) quando aparece uma função com código MENOR que o da anterior
//       (na sequência certa os códigos só crescem: 01, 04, 08...).
// Daí em diante, subfunção sem código fica SEM função, em vez de
// receber a função errada.
function rreo02Functions(items: SiconfiItem[]): Map<string, FunctionPair> {
  const result = new Map<string, FunctionPair>();
  let currentBlock = "";
  let current: string | null = null;
  let seenFunction = false; // já apareceu alguma função neste bloco?
  let closed = false; // a sequência já deixou de valer neste bloco?
  let lastCode = "";
  for (const item of items) {
    const key = accountKey(item);
    if (result.has(key)) continue;
    if (item.cod_conta !== currentBlock) {
      currentBlock = item.cod_conta;
      current = null;
      seenFunction = false;
      closed = false;
      lastCode = "";
    }
    const name = item.conta.trim();
    const prefixed = name.match(/^FU(\d{2})\s*-\s*(.+)$/);
    const asFunction = FUNCTION_BY_NAME.get(plain(name));
    if (prefixed) {
      result.set(key, { function: FUNCTIONS[prefixed[1]] ?? null, subfunction: prefixed[2].trim() });
    } else if (asFunction) {
      seenFunction = true;
      const code = CODE_BY_FUNCTION.get(asFunction) ?? "";
      if (code < lastCode) closed = true; // função fora de ordem: a sequência acabou
      lastCode = code;
      current = closed ? null : asFunction;
      result.set(key, { function: asFunction, subfunction: null });
    } else if (name === name.toUpperCase()) {
      if (seenFunction) closed = true;
      current = null;
      result.set(key, { function: null, subfunction: null });
    } else {
      result.set(key, { function: current, subfunction: current ? name : null });
    }
  }
  return result;
}

// DCA Anexo I-E: o código vem no nome ("04 - Administração",
// "04.123 - Administração Financeira").
function dcaFunction(name: string): FunctionPair {
  const fu = name.trim().match(/^FU(\d{2})\s*-\s*(.+)$/); // ex.: "FU23 - Demais Subfunções"
  if (fu && FUNCTIONS[fu[1]]) return { function: FUNCTIONS[fu[1]], subfunction: fu[2].trim() };
  const m = name.trim().match(/^(\d{2})(?:\.(\d{3}))?\s*-\s*(.+)$/);
  if (!m || !FUNCTIONS[m[1]]) return { function: null, subfunction: null };
  return { function: FUNCTIONS[m[1]], subfunction: m[2] ? m[3].trim() : null };
}

export function deriveRows(annex: string, items: SiconfiItem[]): DerivedRow[] {
  const cat01 = annex === "RREO-Anexo 01" ? annex01Categories(items) : null;
  const fn02 = annex === "RREO-Anexo 02" ? rreo02Functions(items) : null;
  const rows: DerivedRow[] = [];
  for (const item of items) {
    if (item.valor === null || item.valor === undefined) continue; // célula vazia na fonte
    // Valor que não é número é erro de formato: a coleta para antes de gravar.
    if (typeof item.valor === "boolean" || !Number.isFinite(Number(item.valor))) {
      throw new Error(`Valor do SICONFI fora do formato esperado (${JSON.stringify(item.valor)}) em "${item.conta}" / "${item.coluna}" (${annex}).`);
    }
    const key = accountKey(item);
    const pair: FunctionPair = fn02
      ? (fn02.get(key) ?? { function: null, subfunction: null })
      : annex === "DCA-Anexo I-E"
        ? dcaFunction(item.conta)
        : { function: null, subfunction: null };
    rows.push({
      accountCode: item.cod_conta,
      accountName: item.conta,
      columnName: item.coluna,
      amount: Number(item.valor).toFixed(2),
      category: cat01 ? (cat01.get(key) ?? "other") : (CATEGORY_BY_ANNEX[annex] ?? "other"),
      function: pair.function,
      subfunction: pair.subfunction,
      stage: stageOf(item.coluna),
      periodScope: scopeOf(item.coluna),
      unit: unitOf(item.coluna),
    });
  }
  return rows;
}

// ---------- Fetch ----------

type SourceConfig = { publicUrl?: string; deliveries?: Record<string, string> };

function readConfig(config: unknown): SourceConfig {
  return config && typeof config === "object" && !Array.isArray(config) ? (config as SourceConfig) : {};
}

function parseItems<T>(body: Buffer, url: string): T[] {
  const parsed = JSON.parse(body.toString("utf8")) as { items?: T[]; hasMore?: boolean };
  if (!Array.isArray(parsed.items)) throw new Error(`Resposta do SICONFI sem a lista "items": ${url}`);
  if (parsed.hasMore) {
    throw new Error(`Resposta do SICONFI veio em mais de uma página, o que este coletor não prevê: ${url}`);
  }
  return parsed.items;
}

type Wanted = Omit<ReportMeta, "annex"> & { annexes: string[]; url: (annex: string) => string };

function wantedReports(
  base: string,
  municipalityId: string,
  ibge: string,
  deliveries: Delivery[],
): Wanted[] {
  const byKey = new Map<string, Wanted>();
  const q = (params: Record<string, string | number>) =>
    Object.entries(params)
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
      .join("&");

  for (const d of deliveries) {
    const stamp = `${d.data_status}|${d.status_relatorio ?? ""}`;
    let wanted: Wanted | null = null;

    if (d.entregavel === "Relatório Resumido de Execução Orçamentária") {
      wanted = {
        municipalityId,
        reportType: "rreo",
        year: d.exercicio,
        period: d.periodo,
        power: "",
        deliveryKey: `${ibge}:rreo:${d.exercicio}:${d.periodo}`,
        deliveryStamp: stamp,
        annexes: RREO_ANNEXES,
        url: (annex) =>
          `${base}rreo?${q({ an_exercicio: d.exercicio, nr_periodo: d.periodo, co_tipo_demonstrativo: "RREO", no_anexo: annex, co_esfera: "M", id_ente: ibge })}`,
      };
    } else if (d.entregavel === "Relatório de Gestão Fiscal") {
      const power = d.instituicao.startsWith("Prefeitura") ? "E" : d.instituicao.startsWith("Câmara") ? "L" : null;
      if (!power) continue;
      wanted = {
        municipalityId,
        reportType: "rgf",
        year: d.exercicio,
        period: d.periodo,
        power,
        deliveryKey: `${ibge}:rgf:${d.exercicio}:${d.periodo}:${power}`,
        deliveryStamp: stamp,
        annexes: RGF_ANNEXES[power],
        url: (annex) =>
          `${base}rgf?${q({ an_exercicio: d.exercicio, in_periodicidade: d.periodicidade, nr_periodo: d.periodo, co_tipo_demonstrativo: "RGF", no_anexo: annex, co_esfera: "M", co_poder: power, id_ente: ibge })}`,
      };
    } else if (d.entregavel === "Balanço Anual (DCA)") {
      wanted = {
        municipalityId,
        reportType: "dca",
        year: d.exercicio,
        period: 0,
        power: "",
        deliveryKey: `${ibge}:dca:${d.exercicio}`,
        deliveryStamp: stamp,
        annexes: DCA_ANNEXES,
        url: (annex) => `${base}dca?${q({ an_exercicio: d.exercicio, no_anexo: annex, id_ente: ibge })}`,
      };
    }
    if (!wanted) continue;
    // Se o extrato listar a mesma entrega mais de uma vez, vale a mais recente.
    const previous = byKey.get(wanted.deliveryKey);
    if (!previous || previous.deliveryStamp < wanted.deliveryStamp) byKey.set(wanted.deliveryKey, wanted);
  }
  return [...byKey.values()];
}

async function fetchSiconfi(ctx: CollectorContext): Promise<RawItem[]> {
  const base = ctx.source.baseUrl.endsWith("/") ? ctx.source.baseUrl : `${ctx.source.baseUrl}/`;
  const seen = readConfig(ctx.source.config).deliveries ?? {};
  const municipalities = await ctx.db.municipality.findMany({ where: { isActive: true } });
  const currentYear = new Date().getFullYear();
  const raw: RawItem[] = [];

  for (const m of municipalities) {
    for (let year = FIRST_YEAR; year <= currentYear; year++) {
      const extratoUrl = `${base}extrato_entregas?id_ente=${m.ibgeCode}&an_referencia=${year}`;
      const extrato = await ctx.http.get(extratoUrl);
      const deliveries = parseItems<Delivery>(extrato.body, extratoUrl);
      raw.push({
        externalId: `siconfi:${m.ibgeCode}:extrato:${year}`,
        url: extratoUrl,
        contentType: "json",
        body: extrato.body,
        itemCount: deliveries.length,
        fetchedAt: extrato.fetchedAt,
      });

      for (const report of wantedReports(base, m.id, m.ibgeCode, deliveries)) {
        if (!ctx.options.force && seen[report.deliveryKey] === report.deliveryStamp) continue;
        ctx.log(`${m.name}: baixando ${report.deliveryKey} (${report.annexes.length} anexos)`);
        for (const annex of report.annexes) {
          const url = report.url(annex);
          const response = await ctx.http.get(url);
          const items = parseItems<SiconfiItem>(response.body, url);
          const meta: ReportMeta = {
            municipalityId: report.municipalityId,
            reportType: report.reportType,
            year: report.year,
            period: report.period,
            annex,
            power: report.power,
            deliveryKey: report.deliveryKey,
            deliveryStamp: report.deliveryStamp,
          };
          raw.push({
            externalId: `siconfi:${report.deliveryKey}:${annex}`,
            url,
            contentType: "json",
            body: response.body,
            itemCount: items.length,
            fetchedAt: response.fetchedAt,
            meta,
          });
        }
      }
    }
  }
  return raw;
}

// ---------- Normalize ----------

const rowKey = (r: { accountCode: string; accountName: string; columnName: string }) =>
  `${r.accountCode}\u0000${r.accountName}\u0000${r.columnName}`;

async function normalizeReport(
  ctx: CollectorContext,
  item: RawItem,
  meta: ReportMeta,
  rows: DerivedRow[],
): Promise<{ upserted: number; changed: number; suspicious: boolean }> {
  const where = {
    municipalityId: meta.municipalityId,
    year: meta.year,
    period: meta.period,
    reportType: meta.reportType,
    annex: meta.annex,
    power: meta.power,
  };
  const existing = await ctx.db.fiscalEntry.findMany({ where });

  // Veio vazio onde já havia dado: não toca em nada.
  if (rows.length === 0 && existing.length > 0) return { upserted: 0, changed: 0, suspicious: true };

  const existingByKey = new Map(existing.map((e) => [rowKey(e), e]));
  const seenKeys = new Set<string>();
  const toCreate: Prisma.FiscalEntryCreateManyInput[] = [];
  const updates: { id: string; data: Prisma.FiscalEntryUpdateInput }[] = [];
  const changes: Prisma.ChangeLogCreateManyInput[] = [];
  let changed = 0;

  for (const row of rows) {
    const key = rowKey(row);
    seenKeys.add(key);
    const old = existingByKey.get(key);
    if (!old) {
      toCreate.push({ ...where, ...row, sourceUrl: item.url, collectedAt: item.fetchedAt });
      continue;
    }
    const valueChanged = old.amount.toFixed(2) !== row.amount;
    const rulesChanged =
      old.category !== row.category ||
      old.function !== row.function ||
      old.subfunction !== row.subfunction ||
      old.stage !== row.stage ||
      old.periodScope !== row.periodScope ||
      old.unit !== row.unit ||
      old.sourceUrl !== item.url;
    if (!valueChanged && !rulesChanged) continue;
    updates.push({
      id: old.id,
      data: { ...row, sourceUrl: item.url, collectedAt: item.fetchedAt },
    });
    if (valueChanged) {
      changed++;
      changes.push({
        runId: ctx.runId,
        entity: "fiscal_entries",
        entityId: old.id,
        changeType: "updated",
        before: { amount: old.amount.toFixed(2) },
        after: { amount: row.amount },
      });
    }
  }

  // Linha que sumiu da fonte (retificação): não é apagada, só registrada.
  const missing = existing.filter((e) => !seenKeys.has(rowKey(e)));
  if (missing.length > 0) {
    const already = await ctx.db.changeLog.findMany({
      where: {
        entity: "fiscal_entries",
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
        runId: ctx.runId,
        entity: "fiscal_entries",
        entityId: e.id,
        changeType: "removed_from_source",
        before: { amount: e.amount.toFixed(2) },
      });
    }
  }

  // O relatório inteiro é gravado de uma vez: ou tudo, ou nada.
  if (toCreate.length + updates.length + changes.length > 0) {
    await atomic(ctx.db, async (tx) => {
      for (let i = 0; i < toCreate.length; i += 500) {
        await tx.fiscalEntry.createMany({ data: toCreate.slice(i, i + 500) });
      }
      for (const u of updates) await tx.fiscalEntry.update({ where: { id: u.id }, data: u.data });
      if (changes.length > 0) await tx.changeLog.createMany({ data: changes });
    });
  }

  return { upserted: toCreate.length + updates.length, changed, suspicious: false };
}

async function normalizeSiconfi(ctx: CollectorContext, raw: RawItem[]): Promise<NormalizedResult> {
  const result: NormalizedResult = { upserted: 0, changed: 0, suspicious: [] };
  // Uma entrega só é dada como "vista" se todos os anexos dela foram gravados.
  const delivered = new Map<string, { stamp: string; ok: boolean }>();

  // Fase 1: lê e confere TODOS os relatórios. Nada é gravado aqui. Se uma
  // resposta estiver fora do formato esperado, a coleta para neste ponto e
  // nenhuma linha entra na tabela (nem as dos relatórios que estavam certos).
  const prepared: { item: RawItem; meta: ReportMeta; rows: DerivedRow[] }[] = [];
  for (const item of raw) {
    const meta = item.meta as ReportMeta | undefined;
    if (!meta) continue; // extrato de entregas: não vai para fiscal_entries
    prepared.push({ item, meta, rows: deriveRows(meta.annex, parseItems<SiconfiItem>(item.body, item.url)) });
  }

  // Fase 2: grava. Cada relatório (anexo) entra em uma transação própria.
  for (const { item, meta, rows } of prepared) {
    const outcome = await normalizeReport(ctx, item, meta, rows);
    result.upserted += outcome.upserted;
    result.changed += outcome.changed;
    const state = delivered.get(meta.deliveryKey) ?? { stamp: meta.deliveryStamp, ok: true };
    if (outcome.suspicious) {
      state.ok = false;
      result.suspicious.push(`${meta.deliveryKey} ${meta.annex}`);
    }
    delivered.set(meta.deliveryKey, state);
  }

  // Guarda a data de cada entrega já gravada, para a próxima rodada pular.
  const fresh = await ctx.db.dataSource.findUniqueOrThrow({ where: { id: ctx.source.id } });
  const config = readConfig(fresh.config);
  const deliveries = { ...(config.deliveries ?? {}) };
  for (const [key, state] of delivered) if (state.ok) deliveries[key] = state.stamp;
  await ctx.db.dataSource.update({
    where: { id: ctx.source.id },
    data: { config: { ...config, publicUrl: SICONFI_PUBLIC_URL, deliveries } },
  });
  return result;
}

export const siconfi: Collector = {
  sourceSlug: "siconfi",
  fetch: fetchSiconfi,
  normalize: normalizeSiconfi,
};
