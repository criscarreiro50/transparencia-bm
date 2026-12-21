// Coletor do PNCP: licitações (contratações), atas de registro de preços
// e contratos dos órgãos cadastrados em "agencies".
// As regras de cada campo estão explicadas em collectors/LEIA-ME.md.
//
// DADOS PESSOAIS (regra do projeto). O PNCP entrega o CPF inteiro do
// fornecedor pessoa física e o nome do usuário que publicou o registro.
// Antes de guardar QUALQUER coisa (inclusive a resposta bruta):
// - o CPF vira ***.123.456-** (só os 6 dígitos do meio);
// - os campos de usuário ("usuarioNome", "usuario") são retirados.
// O SHA-256 da resposta bruta é calculado sobre a versão já mascarada.
//
// Como funciona:
// 1. Licitações: uma consulta paginada por cidade, ano e modalidade (a API
//    exige a modalidade). Só são gravadas as dos órgãos cadastrados.
// 2. Atas e contratos: uma consulta paginada por órgão e ano.
// 3. Rodada normal: baixa o ano corrente, o anterior e o que nunca foi
//    baixado. --forcar baixa tudo de novo.
// 4. Gravação em duas fases: primeiro TODAS as respostas são lidas e
//    conferidas, sem gravar nada; só depois cada lote (órgão + ano + tipo)
//    é gravado, em uma transação própria, na ordem licitações, atas,
//    contratos. Resposta fora do formato interrompe a coleta antes da
//    primeira linha.
// 5. Nada é apagado. Registro que some da fonte só ganha um ChangeLog.
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { atomic } from "./core/db";
import type { Collector, CollectorContext, NormalizedResult, RawItem } from "./core/types";

// Páginas públicas para o botão "Ver no site oficial" (uma por registro).
// Conferidas no navegador em 21/12/2026 (edital, contrato e ata).
export const PNCP_PUBLIC_URLS = {
  procurement: "https://pncp.gov.br/app/editais/{cnpj}/{ano}/{sequencial}",
  contract: "https://pncp.gov.br/app/contratos/{cnpj}/{ano}/{sequencial}",
  priceRegistry: "https://pncp.gov.br/app/atas/{cnpj}/{ano}/{sequencialCompra}/{sequencialAta}",
} as const;

const START_YEAR = 2023;
// Códigos de modalidade de contratação do PNCP (a consulta exige um).
const MODALITIES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
// Contratos e atas: 200 por página mantém cada resposta bem abaixo de 1 MB
// (acima disso a resposta bruta iria para o Storage, fora do backup).
const PAGE_SIZE = { licitacoes: 50, atas: 200, contratos: 200 } as const;
// Trava contra paginação sem fim.
const MAX_PAGES = 100;

type Dataset = keyof typeof PAGE_SIZE;

// ---------- Dados pessoais: mascarar antes de guardar ----------

const CPF_IN_TEXT = /\b\d{3}\.(\d{3})\.(\d{3})-\d{2}\b/g;
const MASKED_CPF = /^\*\*\*\.\d{3}\.\d{3}-\*\*$/;
const isUserKey = (key: string) => /^usuario/i.test(key);
// niFornecedor, niFornecedorSubContratado...
const isIdentifierKey = (key: string) => /^ni[A-Z]/.test(key);

export const maskCpf = (digits: string) => `***.${digits.slice(3, 6)}.${digits.slice(6, 9)}-**`;

export type SanitizeStats = { userFields: number; cpfs: number };

// Devolve uma cópia sem os campos de usuário e com todo CPF mascarado.
export function sanitize(value: unknown, stats: SanitizeStats, key = ""): unknown {
  if (Array.isArray(value)) return value.map((v) => sanitize(v, stats, key));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isUserKey(k)) {
        stats.userFields++;
        continue;
      }
      out[k] = sanitize(v, stats, k);
    }
    return out;
  }
  if (isIdentifierKey(key) && (typeof value === "string" || typeof value === "number")) {
    const digits = String(value).replace(/\D/g, "");
    if (digits.length === 11 && !MASKED_CPF.test(String(value))) {
      stats.cpfs++;
      return maskCpf(digits);
    }
    return value;
  }
  if (typeof value === "string") {
    // CPF escrito por extenso dentro de um texto (objeto, informação complementar).
    return value.replace(CPF_IN_TEXT, (_m, a: string, b: string) => {
      stats.cpfs++;
      return `***.${a}.${b}-**`;
    });
  }
  return value;
}

// Segunda trava: confere que nada pessoal sobrou. Se sobrou, a coleta para.
export function assertSanitized(value: unknown, where: string, key = ""): void {
  if (Array.isArray(value)) {
    for (const v of value) assertSanitized(v, where, key);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (isUserKey(k)) throw new Error(`Campo de usuário ("${k}") não foi retirado. Coleta interrompida: ${where}`);
      assertSanitized(v, where, k);
    }
  } else if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    const bare = isIdentifierKey(key) && !MASKED_CPF.test(text) && text.replace(/\D/g, "").length === 11;
    CPF_IN_TEXT.lastIndex = 0;
    if (bare || CPF_IN_TEXT.test(text)) {
      CPF_IN_TEXT.lastIndex = 0;
      throw new Error(`CPF completo não foi mascarado (campo "${key}"). Coleta interrompida: ${where}`);
    }
  }
}

// ---------- Regras de campo ----------

const plain = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();

const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : fallback;

// Número "limpo": sem espaços, sem zeros à esquerda e com o ano.
// "033/2026" -> "33/2026"; "35" (ano 2026) -> "35/2026".
export function numberKeyOf(raw: string, year: number): string {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  const m = compact.match(/^(.*?)\/(\d{4})$/);
  const base = (m ? m[1] : compact).replace(/^0+(?=.)/, "");
  return `${base}/${m ? m[2] : year}`;
}

// Chave do processo da licitação. Sem número de processo aproveitável
// (vazio, só zeros, sem dígito), cada registro vira a sua própria licitação.
export function processKeyOf(processo: string | null, year: number, pncpId: string): string {
  const compact = (processo ?? "").replace(/\s+/g, "").toUpperCase();
  const base = compact.replace(/\/\d{4}$/, "");
  if (!/[1-9]/.test(base)) return `pncp:${pncpId}`;
  return numberKeyOf(compact, year);
}

// Valor do contrato: acumulado; se zerado, global; se zerado, inicial.
export type ValueSource = "acumulado" | "global" | "inicial" | "nenhum";
export function currentValueOf(
  acumulado: string | null,
  global: string | null,
  inicial: string | null,
): { value: string; source: ValueSource } {
  const positive = (v: string | null) => v !== null && new Prisma.Decimal(v).greaterThan(0);
  if (positive(acumulado)) return { value: acumulado as string, source: "acumulado" };
  if (positive(global)) return { value: global as string, source: "global" };
  if (positive(inicial)) return { value: inicial as string, source: "inicial" };
  return { value: "0.00", source: "nenhum" };
}

// Fornecedor. A esta altura o CPF já foi mascarado (sanitize).
export function supplierOf(ni: unknown, name: unknown): { key: string; document: string; isCompany: boolean; name: string } {
  const raw = String(ni ?? "").trim();
  const displayName = text(name, "Não informado pela fonte");
  if (MASKED_CPF.test(raw)) {
    return { key: `cpf:${raw}:${plain(displayName)}`, document: raw, isCompany: false, name: displayName };
  }
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 14) return { key: digits, document: digits, isCompany: true, name: displayName };
  if (digits.length === 11) throw new Error("CPF completo chegou à gravação sem máscara. Coleta interrompida.");
  // Nem CNPJ nem CPF (ex.: fornecedor estrangeiro).
  const document = raw || "não informado";
  return { key: `outro:${document}:${plain(displayName)}`, document, isCompany: true, name: displayName };
}

function money(value: unknown, field: string, where: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) >= 1e12) {
    throw new Error(`Valor do PNCP fora do formato esperado em "${field}" (${JSON.stringify(value)}): ${where}`);
  }
  return new Prisma.Decimal(value).toFixed(2);
}

function day(value: unknown, field: string, where: string): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const m = typeof value === "string" ? value.match(/^\d{4}-\d{2}-\d{2}/) : null;
  const date = m ? new Date(`${m[0]}T00:00:00Z`) : null;
  if (!date || Number.isNaN(date.getTime())) {
    throw new Error(`Data do PNCP fora do formato esperado em "${field}" (${JSON.stringify(value)}): ${where}`);
  }
  return date;
}

// "30658272000144-1-000006/2026" ou, na ata, "...-000006/2026-000001".
const CONTROL = /^(\d{14})-\d-(\d{1,6})\/(\d{4})(?:-(\d{1,6}))?$/;
function publicUrl(kind: keyof typeof PNCP_PUBLIC_URLS, pncpId: string, where: string): string {
  const m = pncpId.match(CONTROL);
  if (!m || (kind === "priceRegistry") !== Boolean(m[4])) {
    throw new Error(`Identificador do PNCP fora do formato esperado (${JSON.stringify(pncpId)}): ${where}`);
  }
  return PNCP_PUBLIC_URLS[kind]
    .replace("{cnpj}", m[1])
    .replace("{ano}", m[3])
    .replace("{sequencial}", String(Number(m[2])))
    .replace("{sequencialCompra}", String(Number(m[2])))
    .replace("{sequencialAta}", String(Number(m[4] ?? 0)));
}

const required = (value: unknown, field: string, where: string): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Registro do PNCP sem o campo "${field}": ${where}`);
  }
  return value.trim();
};

const hashOf = (record: unknown) => createHash("sha256").update(JSON.stringify(record)).digest("hex");
const iso = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : null);
const sameDay = (a: Date | null, b: Date | null) => iso(a) === iso(b);
const decimal = (value: Prisma.Decimal | null) => (value === null ? null : value.toFixed(2));

// ---------- Configuração guardada na fonte ----------

type PncpConfig = {
  // "<tipo>:<cnpj ou ibge>:<ano>[:m<modalidade>]" -> quantos registros vieram na última vez.
  parts?: Record<string, number>;
  publicUrls?: Record<string, string>;
  [key: string]: unknown;
};
const readConfig = (config: unknown): PncpConfig =>
  config && typeof config === "object" && !Array.isArray(config) ? (config as PncpConfig) : {};

// ---------- Fetch ----------

type PncpMeta = { dataset: Dataset; partKey: string; year: number; owner: string; page: number };

function parseEnvelope(body: Buffer, url: string): { envelope: Record<string, unknown>; remaining: number } {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as { data?: unknown }).data)) {
    throw new Error(`Resposta do PNCP fora do formato esperado (objeto com a lista "data"): ${url}`);
  }
  const envelope = parsed as Record<string, unknown>;
  return { envelope, remaining: Number(envelope.paginasRestantes ?? 0) || 0 };
}

async function fetchPart(
  ctx: CollectorContext,
  stats: SanitizeStats,
  meta: Omit<PncpMeta, "page">,
  urlOf: (page: number) => string,
): Promise<RawItem[]> {
  const items: RawItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = urlOf(page);
    const response = await ctx.http.get(url);
    // Sem registros, o PNCP responde 204, sem corpo: fica guardado {"data":[]}.
    // Na rodada de teste (--simular-vazio) a resposta é falsa e vale como vazia.
    let envelope: Record<string, unknown> = { data: [] };
    let remaining = 0;
    if (!ctx.options.simulateEmpty && response.body.length > 0) {
      ({ envelope, remaining } = parseEnvelope(response.body, url));
    }
    const clean = sanitize(envelope, stats) as { data: unknown[] };
    assertSanitized(clean, url);
    items.push({
      externalId: `pncp:${meta.partKey}:p${page}`,
      url,
      contentType: "json",
      // O que fica guardado é sempre a versão já mascarada.
      body: Buffer.from(JSON.stringify(clean)),
      itemCount: clean.data.length,
      fetchedAt: response.fetchedAt,
      meta: { ...meta, page } satisfies PncpMeta,
    });
    if (remaining <= 0 || clean.data.length === 0) return items;
  }
  throw new Error(`Mais de ${MAX_PAGES} páginas em ${urlOf(1)}: paginação interrompida.`);
}

// Data de hoje no horário de Brasília, como AAAAMMDD.
const todayInBrazil = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10).replace(/-/g, "");

async function fetchPncp(ctx: CollectorContext): Promise<RawItem[]> {
  const base = ctx.source.baseUrl.replace(/\/+$/, "");
  const municipalities = await ctx.db.municipality.findMany({
    where: { isActive: true },
    include: { agencies: { orderBy: { cnpj: "asc" } } },
    orderBy: { ibgeCode: "asc" },
  });
  if (municipalities.length === 0) throw new Error("Nenhuma cidade ativa (rode o seed).");
  if (municipalities.every((m) => m.agencies.length === 0)) throw new Error("Nenhum órgão cadastrado (rode o seed).");

  const known = readConfig(ctx.source.config).parts ?? {};
  const today = todayInBrazil();
  const currentYear = Number(today.slice(0, 4));
  const wanted = (partKey: string, year: number) =>
    ctx.options.force || year >= currentYear - 1 || known[partKey] === undefined;
  // Licitações e contratos são filtrados pela data de publicação no PNCP:
  // no ano corrente, a consulta vai até hoje.
  const until = (year: number) => (year === currentYear ? today : `${year}1231`);

  const stats: SanitizeStats = { userFields: 0, cpfs: 0 };
  // Cada parte (um ano de uma modalidade, ou de um órgão) passa por
  // ctx.part: se a fonte não responder, só aquela parte fica pendente e a
  // rodada seguinte a baixa de novo (ela não entra em config.parts, ou é
  // do ano corrente ou do anterior, que são sempre baixados).
  const raw: RawItem[] = [];
  for (const m of municipalities) {
    if (m.agencies.length === 0) continue;
    for (let year = START_YEAR; year <= currentYear; year++) {
      for (const modality of MODALITIES) {
        const partKey = `licitacoes:${m.ibgeCode}:${year}:m${modality}`;
        if (!wanted(partKey, year)) continue;
        raw.push(
          ...(await ctx.part(partKey, () => fetchPart(ctx, stats, { dataset: "licitacoes", partKey, year, owner: m.ibgeCode }, (page) =>
            `${base}/v1/contratacoes/publicacao?dataInicial=${year}0101&dataFinal=${until(year)}` +
            `&codigoModalidadeContratacao=${modality}&codigoMunicipioIbge=${m.ibgeCode}&pagina=${page}&tamanhoPagina=${PAGE_SIZE.licitacoes}`,
          ))),
        );
      }
    }
    for (const agency of m.agencies) {
      for (let year = START_YEAR; year <= currentYear; year++) {
        const partKey = `atas:${agency.cnpj}:${year}`;
        if (!wanted(partKey, year)) continue;
        // As atas são filtradas pelo período de VIGÊNCIA: a mesma ata pode
        // aparecer em mais de um ano. O coletor junta pelo identificador.
        raw.push(
          ...(await ctx.part(partKey, () => fetchPart(ctx, stats, { dataset: "atas", partKey, year, owner: agency.cnpj }, (page) =>
            `${base}/v1/atas?dataInicial=${year}0101&dataFinal=${year}1231&cnpj=${agency.cnpj}&pagina=${page}&tamanhoPagina=${PAGE_SIZE.atas}`,
          ))),
        );
      }
    }
    for (const agency of m.agencies) {
      for (let year = START_YEAR; year <= currentYear; year++) {
        const partKey = `contratos:${agency.cnpj}:${year}`;
        if (!wanted(partKey, year)) continue;
        raw.push(
          ...(await ctx.part(partKey, () => fetchPart(ctx, stats, { dataset: "contratos", partKey, year, owner: agency.cnpj }, (page) =>
            `${base}/v1/contratos?dataInicial=${year}0101&dataFinal=${until(year)}&cnpjOrgao=${agency.cnpj}&pagina=${page}&tamanhoPagina=${PAGE_SIZE.contratos}`,
          ))),
        );
      }
    }
  }
  ctx.log(
    `Dados pessoais retirados antes de guardar: ${stats.cpfs} CPF(s) mascarado(s), ${stats.userFields} campo(s) de usuário removido(s).`,
  );
  return raw;
}

// ---------- Normalize: leitura (fase 1) ----------

type ProcurementRow = {
  pncpId: string;
  agencyId: string;
  processKey: string;
  processNumber: string | null;
  number: string;
  modality: string;
  object: string;
  status: string;
  estimatedValue: string | null;
  homologatedValue: string | null;
  publishedAt: Date | null;
  sourceUrl: string;
  collectedAt: Date;
  updatedStamp: string;
};

type RegistryRow = {
  pncpId: string;
  agencyId: string;
  procurementPncpId: string | null;
  number: string;
  year: number;
  object: string;
  signedAt: Date | null;
  startsAt: Date | null;
  endsAt: Date | null;
  publishedAt: Date | null;
  isCancelled: boolean;
  cancelledAt: Date | null;
  sourceUrl: string;
  collectedAt: Date;
  recordHash: string;
  updatedStamp: string;
};

type ContractRow = {
  pncpId: string;
  agencyId: string;
  supplierKey: string;
  procurementPncpId: string | null;
  registryPncpId: string | null;
  number: string;
  numberKey: string;
  object: string;
  initialValue: string;
  currentValue: string;
  valueSource: ValueSource;
  signedAt: Date | null;
  publishedAt: Date | null;
  startsAt: Date | null;
  endsAt: Date | null;
  sourceUrl: string;
  collectedAt: Date;
  recordHash: string;
  updatedStamp: string;
};

type SupplierRow = { key: string; document: string; isCompany: boolean; name: string; stamp: string };

type Rec = Record<string, unknown>;
const obj = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {});
const stampOf = (r: Rec) => `${text(r.dataAtualizacaoGlobal ?? r.dataAtualizacao ?? r.dataPublicacaoPncp, "")}`;

function procurementRow(r: Rec, agencyId: string, item: RawItem): ProcurementRow {
  const pncpId = required(r.numeroControlePNCP, "numeroControlePNCP", item.url);
  const year = typeof r.anoCompra === "number" ? r.anoCompra : Number(pncpId.match(CONTROL)?.[3]);
  const processNumber = typeof r.processo === "string" && r.processo.trim() ? r.processo.trim() : null;
  return {
    pncpId,
    agencyId,
    processKey: processKeyOf(processNumber, year, pncpId),
    processNumber,
    number: text(r.numeroCompra, "s/n"),
    modality: text(r.modalidadeNome, "Não informada pela fonte"),
    object: text(r.objetoCompra, "Não informado pela fonte"),
    status: text(r.situacaoCompraNome, "Não informada pela fonte"),
    estimatedValue: money(r.valorTotalEstimado, "valorTotalEstimado", item.url),
    homologatedValue: money(r.valorTotalHomologado, "valorTotalHomologado", item.url),
    publishedAt: day(r.dataPublicacaoPncp, "dataPublicacaoPncp", item.url),
    sourceUrl: publicUrl("procurement", pncpId, item.url),
    collectedAt: item.fetchedAt,
    updatedStamp: stampOf(r),
  };
}

function registryRow(r: Rec, agencyId: string, item: RawItem): RegistryRow {
  const pncpId = required(r.numeroControlePNCPAta, "numeroControlePNCPAta", item.url);
  return {
    pncpId,
    agencyId,
    procurementPncpId: typeof r.numeroControlePNCPCompra === "string" ? r.numeroControlePNCPCompra : null,
    number: text(r.numeroAtaRegistroPreco, "s/n"),
    year: typeof r.anoAta === "number" ? r.anoAta : Number(pncpId.match(CONTROL)?.[3]),
    object: text(r.objetoContratacao, "Não informado pela fonte"),
    signedAt: day(r.dataAssinatura, "dataAssinatura", item.url),
    startsAt: day(r.vigenciaInicio, "vigenciaInicio", item.url),
    endsAt: day(r.vigenciaFim, "vigenciaFim", item.url),
    publishedAt: day(r.dataPublicacaoPncp, "dataPublicacaoPncp", item.url),
    isCancelled: r.cancelado === true,
    cancelledAt: day(r.dataCancelamento, "dataCancelamento", item.url),
    sourceUrl: publicUrl("priceRegistry", pncpId, item.url),
    collectedAt: item.fetchedAt,
    recordHash: hashOf(r),
    updatedStamp: stampOf(r),
  };
}

function contractRow(r: Rec, agencyId: string, item: RawItem): { row: ContractRow; supplier: SupplierRow } {
  const pncpId = required(r.numeroControlePNCP, "numeroControlePNCP", item.url);
  const year = typeof r.anoContrato === "number" ? r.anoContrato : Number(pncpId.match(CONTROL)?.[3]);
  const number = text(r.numeroContratoEmpenho, "s/n");
  const initial = money(r.valorInicial, "valorInicial", item.url);
  const current = currentValueOf(
    money(r.valorAcumulado, "valorAcumulado", item.url),
    money(r.valorGlobal, "valorGlobal", item.url),
    initial,
  );
  const supplier = supplierOf(r.niFornecedor, r.nomeRazaoSocialFornecedor);
  const updatedStamp = stampOf(r);
  return {
    supplier: { ...supplier, stamp: `${updatedStamp}|${pncpId}` },
    row: {
      pncpId,
      agencyId,
      supplierKey: supplier.key,
      procurementPncpId: typeof r.numeroControlePncpCompra === "string" ? r.numeroControlePncpCompra : null,
      registryPncpId: typeof r.numeroControlePncpAta === "string" ? r.numeroControlePncpAta : null,
      number,
      numberKey: numberKeyOf(number, year),
      object: text(r.objetoContrato, "Não informado pela fonte"),
      initialValue: initial ?? "0.00",
      currentValue: current.value,
      valueSource: current.source,
      signedAt: day(r.dataAssinatura, "dataAssinatura", item.url),
      publishedAt: day(r.dataPublicacaoPncp, "dataPublicacaoPncp", item.url),
      startsAt: day(r.dataVigenciaInicio, "dataVigenciaInicio", item.url),
      endsAt: day(r.dataVigenciaFim, "dataVigenciaFim", item.url),
      sourceUrl: publicUrl("contract", pncpId, item.url),
      collectedAt: item.fetchedAt,
      recordHash: hashOf(r),
      updatedStamp,
    },
  };
}

// Se o mesmo registro vier em mais de uma resposta, vale o atualizado por último.
function keepLatest<T extends { pncpId: string; updatedStamp: string }>(map: Map<string, T>, row: T): void {
  const old = map.get(row.pncpId);
  if (!old || old.updatedStamp <= row.updatedStamp) map.set(row.pncpId, row);
}

type Outcome = { upserted: number; changed: number };
type Change = Omit<Prisma.ChangeLogCreateManyInput, "runId">;

function groupBy<T>(rows: Iterable<T>, keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const list = out.get(key);
    if (list) list.push(row);
    else out.set(key, [row]);
  }
  return out;
}

const yearOf = (date: Date | null, fallback: number) => (date ? date.getUTCFullYear() : fallback);
// Ordem dos registros de um mesmo processo: data de publicação e, no empate, identificador.
const orderOf = (publishedAt: Date | null, pncpId: string) => `${iso(publishedAt) ?? "0000-00-00"}|${pncpId}`;

// ---------- Normalize: gravação (fase 2) ----------

// Um lote de licitações: os processos de um órgão cujo registro mais
// recente foi publicado no mesmo ano.
async function writeProcurementLot(ctx: CollectorContext, agencyId: string, groups: ProcurementRow[][]): Promise<Outcome> {
  const keys = groups.map((g) => g[0].processKey);
  const pncpIds = groups.flatMap((g) => g.map((r) => r.pncpId));
  const [existingProcurements, existingRecords] = await Promise.all([
    ctx.db.procurement.findMany({ where: { agencyId, processKey: { in: keys } }, include: { records: true } }),
    ctx.db.procurementRecord.findMany({ where: { pncpId: { in: pncpIds } } }),
  ]);
  const procurementByKey = new Map(existingProcurements.map((p) => [p.processKey, p]));
  const recordByPncpId = new Map(existingRecords.map((r) => [r.pncpId, r]));

  type ProcurementData = Omit<Prisma.ProcurementCreateManyInput, "agencyId" | "processKey">;
  const toCreate: Prisma.ProcurementCreateManyInput[] = [];
  const procurementUpdates: { id: string; data: ProcurementData }[] = [];
  const recordCreates: { processKey: string; row: ProcurementRow }[] = [];
  const recordUpdates: { id: string; processKey: string; row: ProcurementRow }[] = [];
  const changes: Change[] = [];
  let changed = 0;

  for (const group of groups) {
    const processKey = group[0].processKey;
    const existing = procurementByKey.get(processKey);
    // Registro mais recente do processo, contando os que já estão no banco.
    const fetchedIds = new Set(group.map((r) => r.pncpId));
    const latestFetched = group.reduce((a, b) => (orderOf(a.publishedAt, a.pncpId) >= orderOf(b.publishedAt, b.pncpId) ? a : b));
    const latestStored = (existing?.records ?? [])
      .filter((r) => !fetchedIds.has(r.pncpId))
      .map((r) => orderOf(r.publishedAt, r.pncpId))
      .sort()
      .pop();
    const head = !latestStored || latestStored < orderOf(latestFetched.publishedAt, latestFetched.pncpId) ? latestFetched : null;

    if (!existing) {
      toCreate.push({
        agencyId,
        processKey,
        processNumber: latestFetched.processNumber,
        number: latestFetched.number,
        modality: latestFetched.modality,
        object: latestFetched.object,
        estimatedValue: latestFetched.estimatedValue,
        status: latestFetched.status,
        publishedAt: latestFetched.publishedAt,
        sourceUrl: latestFetched.sourceUrl,
        collectedAt: latestFetched.collectedAt,
      });
    } else if (
      head &&
      (existing.processNumber !== head.processNumber ||
        existing.number !== head.number ||
        existing.modality !== head.modality ||
        existing.object !== head.object ||
        decimal(existing.estimatedValue) !== head.estimatedValue ||
        existing.status !== head.status ||
        !sameDay(existing.publishedAt, head.publishedAt) ||
        existing.sourceUrl !== head.sourceUrl)
    ) {
      procurementUpdates.push({
        id: existing.id,
        data: {
          processNumber: head.processNumber,
          number: head.number,
          modality: head.modality,
          object: head.object,
          estimatedValue: head.estimatedValue,
          status: head.status,
          publishedAt: head.publishedAt,
          sourceUrl: head.sourceUrl,
          collectedAt: head.collectedAt,
        },
      });
    }

    for (const row of group) {
      const old = recordByPncpId.get(row.pncpId);
      if (!old) {
        recordCreates.push({ processKey, row });
        continue;
      }
      const before = { estimatedValue: decimal(old.estimatedValue), homologatedValue: decimal(old.homologatedValue) };
      const after = { estimatedValue: row.estimatedValue, homologatedValue: row.homologatedValue };
      const valueChanged = JSON.stringify(before) !== JSON.stringify(after);
      const moved = !existing || old.procurementId !== existing.id;
      const detailChanged =
        old.number !== row.number ||
        old.processNumber !== row.processNumber ||
        old.object !== row.object ||
        !sameDay(old.publishedAt, row.publishedAt) ||
        old.sourceUrl !== row.sourceUrl;
      if (!valueChanged && !detailChanged && !moved) continue;
      if (moved) ctx.log(`  AVISO: o registro ${row.pncpId} mudou de processo na fonte e foi ligado à licitação ${processKey}.`);
      recordUpdates.push({ id: old.id, processKey, row });
      if (valueChanged) {
        changed++;
        changes.push({ entity: "procurement_records", entityId: old.id, changeType: "updated", before, after });
      }
    }
  }

  if (toCreate.length + procurementUpdates.length + recordCreates.length + recordUpdates.length > 0) {
    await atomic(ctx.db, async (tx) => {
      const idByKey = new Map(existingProcurements.map((p) => [p.processKey, p.id]));
      if (toCreate.length > 0) {
        const created = await tx.procurement.createManyAndReturn({ data: toCreate, select: { id: true, processKey: true } });
        for (const c of created) idByKey.set(c.processKey, c.id);
      }
      for (const u of procurementUpdates) await tx.procurement.update({ where: { id: u.id }, data: u.data });
      const recordData = (processKey: string, row: ProcurementRow) => ({
        procurementId: idByKey.get(processKey) as string,
        number: row.number,
        processNumber: row.processNumber,
        object: row.object,
        estimatedValue: row.estimatedValue,
        homologatedValue: row.homologatedValue,
        publishedAt: row.publishedAt,
        sourceUrl: row.sourceUrl,
        collectedAt: row.collectedAt,
      });
      for (let i = 0; i < recordCreates.length; i += 500) {
        await tx.procurementRecord.createMany({
          data: recordCreates.slice(i, i + 500).map(({ processKey, row }) => ({ pncpId: row.pncpId, ...recordData(processKey, row) })),
        });
      }
      for (const u of recordUpdates) {
        await tx.procurementRecord.update({ where: { id: u.id }, data: recordData(u.processKey, u.row) });
      }
      if (changes.length > 0) await tx.changeLog.createMany({ data: changes.map((c) => ({ ...c, runId: ctx.runId })) });
    });
  }
  return { upserted: recordCreates.length + recordUpdates.length, changed };
}

// Um lote de atas: as atas de um órgão de um mesmo ano.
async function writeRegistryLot(ctx: CollectorContext, rows: RegistryRow[]): Promise<Outcome> {
  const procurementPncpIds = [...new Set(rows.map((r) => r.procurementPncpId).filter((v): v is string => v !== null))];
  const [existing, links] = await Promise.all([
    ctx.db.priceRegistry.findMany({ where: { pncpId: { in: rows.map((r) => r.pncpId) } } }),
    ctx.db.procurementRecord.findMany({ where: { pncpId: { in: procurementPncpIds } }, select: { pncpId: true, procurementId: true } }),
  ]);
  const oldByPncpId = new Map(existing.map((e) => [e.pncpId, e]));
  const procurementIdOf = new Map(links.map((l) => [l.pncpId, l.procurementId]));

  const dataOf = (row: RegistryRow) => ({
    agencyId: row.agencyId,
    procurementId: (row.procurementPncpId && procurementIdOf.get(row.procurementPncpId)) || null,
    procurementPncpId: row.procurementPncpId,
    number: row.number,
    year: row.year,
    object: row.object,
    signedAt: row.signedAt,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    publishedAt: row.publishedAt,
    isCancelled: row.isCancelled,
    cancelledAt: row.cancelledAt,
    sourceUrl: row.sourceUrl,
    collectedAt: row.collectedAt,
    recordHash: row.recordHash,
  });
  const toCreate: Prisma.PriceRegistryCreateManyInput[] = [];
  const updates: { id: string; data: ReturnType<typeof dataOf> }[] = [];
  const changes: Change[] = [];
  let changed = 0;
  for (const row of rows) {
    const data = dataOf(row);
    const old = oldByPncpId.get(row.pncpId);
    if (!old) {
      toCreate.push({ pncpId: row.pncpId, ...data });
      continue;
    }
    if (old.recordHash === row.recordHash && old.procurementId === data.procurementId && old.sourceUrl === row.sourceUrl) continue;
    updates.push({ id: old.id, data });
    const before = { isCancelled: old.isCancelled, endsAt: iso(old.endsAt) };
    const after = { isCancelled: row.isCancelled, endsAt: iso(row.endsAt) };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changed++;
      changes.push({ entity: "price_registries", entityId: old.id, changeType: "updated", before, after });
    }
  }
  if (toCreate.length + updates.length > 0) {
    await atomic(ctx.db, async (tx) => {
      if (toCreate.length > 0) await tx.priceRegistry.createMany({ data: toCreate });
      for (const u of updates) await tx.priceRegistry.update({ where: { id: u.id }, data: u.data });
      if (changes.length > 0) await tx.changeLog.createMany({ data: changes.map((c) => ({ ...c, runId: ctx.runId })) });
    });
  }
  return { upserted: toCreate.length + updates.length, changed };
}

// Um lote de contratos: os contratos de um órgão publicados em um mesmo ano.
async function writeContractLot(
  ctx: CollectorContext,
  agencyId: string,
  rows: ContractRow[],
  suppliers: Map<string, SupplierRow>,
): Promise<Outcome> {
  const supplierKeys = [...new Set(rows.map((r) => r.supplierKey))];
  const procurementPncpIds = [...new Set(rows.map((r) => r.procurementPncpId).filter((v): v is string => v !== null))];
  const registryPncpIds = [...new Set(rows.map((r) => r.registryPncpId).filter((v): v is string => v !== null))];
  const [existing, withoutPncp, existingSuppliers, procurementLinks, registryLinks] = await Promise.all([
    ctx.db.contract.findMany({ where: { pncpId: { in: rows.map((r) => r.pncpId) } } }),
    // Contratos que entraram só pelo Boletim (sem pncpId) com o mesmo número.
    ctx.db.contract.findMany({ where: { agencyId, pncpId: null, numberKey: { in: rows.map((r) => r.numberKey) } } }),
    ctx.db.supplier.findMany({ where: { supplierKey: { in: supplierKeys } } }),
    ctx.db.procurementRecord.findMany({
      where: { pncpId: { in: procurementPncpIds } },
      select: { pncpId: true, procurementId: true, procurement: { select: { modality: true } } },
    }),
    ctx.db.priceRegistry.findMany({ where: { pncpId: { in: registryPncpIds } }, select: { pncpId: true, id: true } }),
  ]);
  const oldByPncpId = new Map(existing.map((e) => [e.pncpId as string, e]));
  const boletimByKey = groupBy(withoutPncp, (c) => c.numberKey);
  const fetchedByKey = groupBy(rows, (r) => r.numberKey);
  const supplierByKey = new Map(existingSuppliers.map((s) => [s.supplierKey, s]));
  const procurementOf = new Map(procurementLinks.map((l) => [l.pncpId, l]));
  const registryIdOf = new Map(registryLinks.map((l) => [l.pncpId, l.id]));

  const newSuppliers = supplierKeys.filter((key) => !supplierByKey.has(key)).map((key) => suppliers.get(key) as SupplierRow);
  const supplierUpdates = existingSuppliers.flatMap((s) => {
    const fresh = suppliers.get(s.supplierKey) as SupplierRow;
    return s.name !== fresh.name || s.document !== fresh.document || s.isCompany !== fresh.isCompany ? [{ id: s.id, fresh }] : [];
  });

  type Planned = { row: ContractRow; oldId: string | null; mergedFromBoletim: boolean };
  const planned: Planned[] = [];
  const changes: Change[] = [];
  let changed = 0;
  const procurementIdFor = (row: ContractRow) => (row.procurementPncpId && procurementOf.get(row.procurementPncpId)?.procurementId) || null;
  const modalityFor = (row: ContractRow) => (row.procurementPncpId && procurementOf.get(row.procurementPncpId)?.procurement.modality) || null;
  const registryIdFor = (row: ContractRow) => (row.registryPncpId && registryIdOf.get(row.registryPncpId)) || null;

  for (const row of rows) {
    let old = oldByPncpId.get(row.pncpId) ?? null;
    let mergedFromBoletim = false;
    if (!old) {
      // REGRA: contrato que veio do Boletim e agora apareceu no PNCP é o
      // MESMO contrato. Completa o registro que já existe, sem criar outro.
      const candidates = boletimByKey.get(row.numberKey) ?? [];
      const sameNumberNow = fetchedByKey.get(row.numberKey) ?? [];
      if (candidates.length === 1 && sameNumberNow.length === 1) {
        old = candidates[0];
        mergedFromBoletim = true;
      } else if (candidates.length > 0) {
        ctx.log(`  AVISO: o contrato ${row.numberKey} existe sem PNCP, mas há mais de um candidato. Nada foi juntado: revisar.`);
      }
    }
    if (!old) {
      planned.push({ row, oldId: null, mergedFromBoletim });
      continue;
    }
    const supplierId = supplierByKey.get(row.supplierKey)?.id ?? null;
    const unchanged =
      !mergedFromBoletim &&
      old.recordHash === row.recordHash &&
      old.supplierId === supplierId &&
      old.procurementId === procurementIdFor(row) &&
      old.priceRegistryId === registryIdFor(row) &&
      old.modality === modalityFor(row) &&
      old.sourceUrl === row.sourceUrl;
    if (unchanged) continue;
    planned.push({ row, oldId: old.id, mergedFromBoletim });
    const before = {
      ...(mergedFromBoletim ? { pncpId: old.pncpId } : {}),
      initialValue: old.initialValue.toFixed(2),
      currentValue: old.currentValue.toFixed(2),
      endsAt: iso(old.endsAt),
    };
    const after = {
      ...(mergedFromBoletim ? { pncpId: row.pncpId } : {}),
      initialValue: row.initialValue,
      currentValue: row.currentValue,
      endsAt: iso(row.endsAt),
    };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changed++;
      changes.push({ entity: "contracts", entityId: old.id, changeType: "updated", before, after });
    }
  }

  if (newSuppliers.length + supplierUpdates.length + planned.length > 0) {
    await atomic(ctx.db, async (tx) => {
      const supplierIdByKey = new Map(existingSuppliers.map((s) => [s.supplierKey, s.id]));
      if (newSuppliers.length > 0) {
        const created = await tx.supplier.createManyAndReturn({
          data: newSuppliers.map((s) => ({ supplierKey: s.key, document: s.document, isCompany: s.isCompany, name: s.name })),
          select: { id: true, supplierKey: true },
        });
        for (const c of created) supplierIdByKey.set(c.supplierKey, c.id);
      }
      for (const u of supplierUpdates) {
        await tx.supplier.update({ where: { id: u.id }, data: { name: u.fresh.name, document: u.fresh.document, isCompany: u.fresh.isCompany } });
      }
      const dataOf = (row: ContractRow) => ({
        pncpId: row.pncpId,
        agencyId: row.agencyId,
        supplierId: supplierIdByKey.get(row.supplierKey) as string,
        procurementId: procurementIdFor(row),
        priceRegistryId: registryIdFor(row),
        number: row.number,
        numberKey: row.numberKey,
        object: row.object,
        modality: modalityFor(row),
        initialValue: row.initialValue,
        currentValue: row.currentValue,
        signedAt: row.signedAt,
        publishedAt: row.publishedAt,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        // status fica vazio: o PNCP não informa a situação do contrato e o
        // coletor não deduz "encerrado" pela data (ver LEIA-ME).
        sourceUrl: row.sourceUrl,
        collectedAt: row.collectedAt,
        recordHash: row.recordHash,
      });
      const creates = planned.filter((p) => p.oldId === null).map((p) => dataOf(p.row));
      for (let i = 0; i < creates.length; i += 500) await tx.contract.createMany({ data: creates.slice(i, i + 500) });
      for (const p of planned) {
        if (p.oldId !== null) await tx.contract.update({ where: { id: p.oldId }, data: dataOf(p.row) });
      }
      if (changes.length > 0) await tx.changeLog.createMany({ data: changes.map((c) => ({ ...c, runId: ctx.runId })) });
    });
  }
  return { upserted: planned.length, changed };
}

// Registro que estava no banco, pertence a um período baixado agora e não
// veio em nenhuma resposta: não é apagado, só registrado (uma vez).
async function logMissing(
  ctx: CollectorContext,
  entity: "contracts" | "procurement_records",
  missing: { id: string; before: Prisma.InputJsonObject }[],
): Promise<number> {
  if (missing.length === 0) return 0;
  const already = await ctx.db.changeLog.findMany({
    where: { entity, changeType: "removed_from_source", entityId: { in: missing.map((m) => m.id) } },
    select: { entityId: true },
  });
  const logged = new Set(already.map((a) => a.entityId));
  const fresh = missing.filter((m) => !logged.has(m.id));
  if (fresh.length === 0) return 0;
  await atomic(ctx.db, async (tx) => {
    await tx.changeLog.createMany({
      data: fresh.map((m) => ({ runId: ctx.runId, entity, entityId: m.id, changeType: "removed_from_source" as const, before: m.before })),
    });
  });
  return fresh.length;
}

const yearRange = (year: number) => ({ gte: new Date(`${year}-01-01T00:00:00Z`), lte: new Date(`${year}-12-31T00:00:00Z`) });

async function normalizePncp(ctx: CollectorContext, raw: RawItem[]): Promise<NormalizedResult> {
  const result: NormalizedResult = { upserted: 0, changed: 0, suspicious: [] };
  const agencies = await ctx.db.agency.findMany({ where: { municipality: { isActive: true } } });
  const agencyIdByCnpj = new Map(agencies.map((a) => [a.cnpj, a.id]));
  const known = readConfig(ctx.source.config).parts ?? {};

  // ---- Fase 1: lê e confere TODAS as respostas. Nada é gravado aqui. ----
  const partCounts = new Map<string, { meta: PncpMeta; count: number }>();
  const procurements = new Map<string, ProcurementRow>();
  const registries = new Map<string, RegistryRow>();
  const contracts = new Map<string, ContractRow>();
  const suppliers = new Map<string, SupplierRow>();
  const unknownAgencies = new Map<string, string>();

  for (const item of raw) {
    const meta = item.meta as PncpMeta | undefined;
    if (!meta) continue;
    const part = partCounts.get(meta.partKey) ?? { meta, count: 0 };
    partCounts.set(meta.partKey, part);
    if (ctx.options.simulateEmpty) continue;
    const { envelope } = parseEnvelope(item.body, item.url);
    assertSanitized(envelope, item.url);
    for (const entry of envelope.data as unknown[]) {
      const r = obj(entry);
      part.count++;
      const entity = obj(r.orgaoEntidade);
      const cnpj = text(meta.dataset === "atas" ? r.cnpjOrgao : entity.cnpj, "");
      const agencyId = agencyIdByCnpj.get(cnpj);
      if (!agencyId) {
        // Licitações vêm pela cidade: órgão municipal fora do cadastro é avisado.
        if (entity.esferaId === "M") unknownAgencies.set(cnpj, text(entity.razaoSocial, "sem nome"));
        continue;
      }
      if (meta.dataset === "licitacoes") {
        keepLatest(procurements, procurementRow(r, agencyId, item));
      } else if (meta.dataset === "atas") {
        keepLatest(registries, registryRow(r, agencyId, item));
      } else {
        const { row, supplier } = contractRow(r, agencyId, item);
        keepLatest(contracts, row);
        // Nome do fornecedor: vale o do contrato atualizado por último.
        const old = suppliers.get(supplier.key);
        if (!old || old.stamp <= supplier.stamp) suppliers.set(supplier.key, supplier);
      }
    }
  }
  for (const [cnpj, name] of unknownAgencies) {
    ctx.log(`  AVISO: órgão municipal fora do cadastro, não gravado: ${cnpj} ${name}`);
  }
  const bySource = [...contracts.values()].reduce<Record<string, number>>((acc, c) => {
    acc[c.valueSource] = (acc[c.valueSource] ?? 0) + 1;
    return acc;
  }, {});
  ctx.log(
    `Lido e conferido: ${procurements.size} registros de licitação, ${registries.size} atas, ${contracts.size} contratos, ` +
      `${suppliers.size} fornecedores (${[...suppliers.values()].filter((s) => !s.isCompany).length} pessoa física, CPF mascarado). ` +
      `Valor atual dos contratos: ${JSON.stringify(bySource)}.`,
  );

  // Parte que veio vazia onde já tinha vindo dado: suspeita. Como o coletor
  // só acrescenta e atualiza, nada dela é tocado.
  const suspiciousParts = new Set<string>();
  for (const [key, part] of partCounts) {
    if (part.count === 0 && (known[key] ?? 0) > 0) {
      suspiciousParts.add(key);
      result.suspicious.push(`${part.meta.dataset} de ${part.meta.year} (${part.meta.owner}${key.includes(":m") ? `, modalidade ${key.split(":m")[1]}` : ""})`);
    }
  }

  // ---- Fase 2: grava. Cada lote entra em uma transação própria. ----
  const add = (outcome: Outcome) => {
    result.upserted += outcome.upserted;
    result.changed += outcome.changed;
  };

  // 1. Licitações: um processo = uma licitação, com um ou mais registros.
  const processes = groupBy(procurements.values(), (r) => `${r.agencyId}\u0000${r.processKey}`);
  const procurementLots = groupBy(processes.values(), (group) => {
    const latest = group.reduce((a, b) => (orderOf(a.publishedAt, a.pncpId) >= orderOf(b.publishedAt, b.pncpId) ? a : b));
    return `${latest.agencyId}\u0000${yearOf(latest.publishedAt, 0)}`;
  });
  for (const [lot, groups] of procurementLots) add(await writeProcurementLot(ctx, lot.split("\u0000")[0], groups));

  // 2. Atas.
  for (const rows of groupBy(registries.values(), (r) => `${r.agencyId}\u0000${r.year}`).values()) {
    add(await writeRegistryLot(ctx, rows));
  }

  // 3. Contratos (e os fornecedores deles).
  const contractLots = groupBy(contracts.values(), (r) => `${r.agencyId}\u0000${yearOf(r.publishedAt, 0)}`);
  for (const [lot, rows] of contractLots) add(await writeContractLot(ctx, lot.split("\u0000")[0], rows, suppliers));

  if (!ctx.options.simulateEmpty) {
    // 4. O que sumiu da fonte (só em períodos baixados agora e não suspeitos).
    // Atas ficam de fora: são filtradas pela vigência, não pela publicação.
    for (const [key, part] of partCounts) {
      if (part.meta.dataset !== "contratos" || suspiciousParts.has(key)) continue;
      const agencyId = agencyIdByCnpj.get(part.meta.owner);
      if (!agencyId) continue;
      const stored = await ctx.db.contract.findMany({
        where: { agencyId, pncpId: { not: null }, publishedAt: yearRange(part.meta.year) },
        select: { id: true, pncpId: true, currentValue: true },
      });
      const missing = stored
        .filter((c) => !contracts.has(c.pncpId as string))
        .map((c) => ({ id: c.id, before: { pncpId: c.pncpId, currentValue: c.currentValue.toFixed(2) } }));
      result.changed += await logMissing(ctx, "contracts", missing);
    }
    const yearsOfProcurements = groupBy(
      [...partCounts.entries()].filter(([, p]) => p.meta.dataset === "licitacoes"),
      ([, p]) => `${p.meta.owner}\u0000${p.meta.year}`,
    );
    for (const parts of yearsOfProcurements.values()) {
      // Só confere o ano se todas as modalidades dele foram baixadas e nenhuma é suspeita.
      if (parts.length < MODALITIES.length || parts.some(([key]) => suspiciousParts.has(key))) continue;
      const year = parts[0][1].meta.year;
      const stored = await ctx.db.procurementRecord.findMany({
        where: { publishedAt: yearRange(year), procurement: { agency: { municipality: { ibgeCode: parts[0][1].meta.owner } } } },
        select: { id: true, pncpId: true },
      });
      const missing = stored.filter((r) => !procurements.has(r.pncpId)).map((r) => ({ id: r.id, before: { pncpId: r.pncpId } }));
      result.changed += await logMissing(ctx, "procurement_records", missing);
    }

    // 5. Guarda o que já foi baixado e os modelos dos endereços públicos.
    const fresh = await ctx.db.dataSource.findUniqueOrThrow({ where: { id: ctx.source.id } });
    const config = readConfig(fresh.config);
    const parts = { ...(config.parts ?? {}) };
    for (const [key, part] of partCounts) if (!suspiciousParts.has(key)) parts[key] = part.count;
    const next = { ...config, parts, publicUrls: { ...PNCP_PUBLIC_URLS } };
    if (JSON.stringify(next) !== JSON.stringify(config)) {
      await ctx.db.dataSource.update({ where: { id: ctx.source.id }, data: { config: next as Prisma.InputJsonObject } });
    }
  }
  return result;
}

export const pncp: Collector = {
  sourceSlug: "pncp",
  fetch: fetchPncp,
  normalize: normalizePncp,
};
