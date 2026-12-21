// Coletor da CGU: repasses da União (API do Portal da Transparência federal).
// As regras de cada campo estão explicadas em collectors/LEIA-ME.md.
//
// PROIBIDO (regra do projeto): consultar ou gravar beneficiário pessoa
// física. Este coletor só usa os endpoints da lista ENDPOINTS, que
// devolvem totais por município, e recusa todo registro cujo favorecido
// não seja um CNPJ. O registro recusado não é gravado nem guardado.
//
// Como funciona:
// 1. Transferências: uma consulta paginada por mês e cidade. Os registros
//    são somados por mês, tipo, órgão, ação e "quem recebeu".
// 2. Bolsa Família e BPC: só o total do mês e a quantidade de beneficiados.
// 3. Convênios: a lista inteira da cidade, a cada rodada.
// 4. Rodada normal: baixa os meses que faltam e os mais recentes (a fonte
//    pode corrigir). --forcar baixa tudo de novo.
// 5. Gravação em duas fases: primeiro TODAS as respostas são lidas e
//    conferidas, sem gravar nada; só depois cada parte (um mês de um
//    conjunto, ou os convênios) é gravada, em uma transação própria.
//    Resposta fora do formato interrompe a coleta antes da primeira linha.
import { Prisma, type TransferRecipient } from "@prisma/client";
import { atomic } from "./core/db";
import type { Collector, CollectorContext, NormalizedResult, RawItem } from "./core/types";

// Página pública para o botão "Ver no site oficial". {ibge} e {slug} são
// trocados pelos dados da cidade (ex.: 3300407 e barra-mansa).
// Conferido no navegador em 21/12/2026 para Barra Mansa.
export const CGU_PUBLIC_URL_TEMPLATE = "https://portaldatransparencia.gov.br/localidades/{ibge}-{slug}";

const START_YEAR = 2023;
// Além dos meses que faltam, a rodada normal baixa de novo o mês corrente
// e os 3 anteriores.
const RECENT_MONTHS = 3;
// A API devolve páginas de 15 registros.
const PAGE_SIZE = 15;
// Trava contra paginação sem fim.
const MAX_PAGES = 200;

// Únicos endpoints que este coletor pode usar. Nenhum devolve dado por pessoa.
const ENDPOINTS = {
  transferencias: "despesas/transferencias",
  novo_bolsa_familia: "novo-bolsa-familia-por-municipio",
  bpc: "bpc-por-municipio",
  convenios: "convenios",
} as const;
type Dataset = keyof typeof ENDPOINTS;
const BENEFITS = ["novo_bolsa_familia", "bpc"] as const;

const KIND_BY_TRANSFER_TYPE: Record<string, string> = {
  "Constitucionais e Royalties": "constitucional",
  "Legais, Voluntárias e Específicas": "legal_voluntaria",
};

const CNPJ = /^\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}$/;
// Códigos de modalidade de aplicação que indicam repasse ao município:
// 40 (Transferências a Municípios), 41 e 45 (Fundo a Fundo aos Municípios).
const MUNICIPAL_MODALITIES = new Set(["40", "41", "45"]);
// Nome de favorecido que é, sem dúvida, do governo municipal.
const MUNICIPAL_NAME = /^(FUNDO MUNICIPAL|MUNICIPIO DE|PREFEITURA)\b/i;

// ---------- Formato das respostas ----------

type Coded = { codigo?: string | null; descricao?: string | null };
type TransferRecord = {
  mesAno: number;
  id: number;
  tipoTransferencia: string;
  orgao: Coded;
  tipoFavorecido: string;
  favorecido: Coded;
  acao: Coded;
  modalidadeAplicacaoDespesa?: Coded;
  valor: string;
};
type BenefitRecord = {
  dataReferencia: string;
  municipio: { codigoIBGE: string };
  tipo: { descricao?: string; descricaoDetalhada?: string };
  valor: number;
  quantidadeBeneficiados: number;
};
type AgreementRecord = {
  id: number;
  dataInicioVigencia: string | null;
  dataPublicacao: string | null;
  dataUltimaLiberacao: string | null;
  dimConvenio: { codigo: string; objeto: string | null; numero: string | null };
  situacao: string | null;
  convenente: { cpfFormatado?: string | null; cnpjFormatado?: string | null; tipo?: string | null; nome?: string | null };
  orgao: { nome?: string | null };
  valorLiberado: number | null;
};

function parseList(body: Buffer, url: string): unknown[] {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (!Array.isArray(parsed)) throw new Error(`Resposta da CGU fora do formato esperado (lista): ${url}`);
  return parsed;
}

// "7.448.845,34" -> "7448845.34". Valor negativo (devolução, estorno) vem
// como "- 842.782,43", com espaço depois do sinal.
// Formato diferente desses é erro: não adivinhamos.
export function parseBrl(text: unknown): Prisma.Decimal {
  const clean = typeof text === "string" ? text.trim().replace(/^-\s+/, "-") : "";
  if (!/^-?\d{1,3}(\.\d{3})*,\d{2}$/.test(clean)) {
    throw new Error(`Valor da CGU fora do formato esperado ("1.234,56"): ${JSON.stringify(text)}`);
  }
  return new Prisma.Decimal(clean.replace(/\./g, "").replace(",", "."));
}

// ---------- Trava: nada de pessoa física ----------

const isLegalEntityTransfer = (r: TransferRecord) => CNPJ.test(String(r.favorecido?.codigo ?? ""));
const isLegalEntityAgreement = (r: AgreementRecord) =>
  CNPJ.test(String(r.convenente?.cnpjFormatado ?? "")) && !r.convenente?.cpfFormatado;

// Nos totais por município não pode existir nenhum campo de pessoa.
function assertNoPersonFields(value: unknown, url: string): void {
  if (Array.isArray(value)) {
    for (const v of value) assertNoPersonFields(v, url);
  } else if (value && typeof value === "object") {
    for (const [key, v] of Object.entries(value)) {
      if (/cpf|^nis$|beneficiario|titular|favorecido/i.test(key)) {
        throw new Error(`A CGU devolveu campo de pessoa ("${key}") em um total por município. Coleta interrompida: ${url}`);
      }
      assertNoPersonFields(v, url);
    }
  }
}

// ---------- Quem recebeu ----------

export function recipientOf(
  type: string | null | undefined,
  modality?: string | null,
  name?: string | null,
): TransferRecipient {
  if (type === "Administração Pública Municipal") return "municipal_government";
  if (type === "Entidades Sem Fins Lucrativos") return "entity";
  // "Administração Pública" sem dizer a esfera (é como vem o Fundo Municipal
  // de Saúde): vale a modalidade do repasse ou o nome do favorecido.
  if (
    type === "Administração Pública" &&
    ((modality && MUNICIPAL_MODALITIES.has(modality)) || MUNICIPAL_NAME.test((name ?? "").trim()))
  ) {
    return "municipal_government";
  }
  return "other";
}

// ---------- Meses ----------

const monthKey = (year: number, month: number) => `${year}${String(month).padStart(2, "0")}`;

function allMonths(now: Date): string[] {
  const out: string[] = [];
  for (let y = START_YEAR; y <= now.getUTCFullYear(); y++) {
    const last = y === now.getUTCFullYear() ? now.getUTCMonth() + 1 : 12;
    for (let m = 1; m <= last; m++) out.push(monthKey(y, m));
  }
  return out;
}

type CguConfig = {
  // "<dataset>:<ibge>:<AAAAMM>" -> quantos registros vieram na última vez.
  months?: Record<string, number>;
  publicUrlTemplate?: string;
  [key: string]: unknown;
};

const readConfig = (config: unknown): CguConfig =>
  config && typeof config === "object" && !Array.isArray(config) ? (config as CguConfig) : {};

// ---------- Fetch ----------

type CguMeta = {
  dataset: Dataset;
  ibge: string;
  // AAAAMM; vazio nos convênios.
  month: string;
  page: number;
  // Registros recusados pela trava de pessoa física (retirados da resposta).
  refused: number;
};

async function fetchPages(
  ctx: CollectorContext,
  headers: Record<string, string>,
  dataset: Dataset,
  ibge: string,
  month: string,
  urlOf: (page: number) => string,
  keep: (record: never) => boolean,
): Promise<RawItem[]> {
  const items: RawItem[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = urlOf(page);
    const response = await ctx.http.get(url, headers);
    // Na rodada de teste (--simular-vazio) a resposta é falsa e vale como vazia.
    const records = ctx.options.simulateEmpty ? [] : parseList(response.body, url);
    const kept = records.filter((r) => keep(r as never));
    const refused = records.length - kept.length;
    if (refused > 0) {
      ctx.log(`  AVISO: ${refused} registro(s) recusado(s) por não ter CNPJ (não gravados nem guardados): ${url}`);
    }
    const meta: CguMeta = { dataset, ibge, month, page, refused };
    items.push({
      externalId: `cgu:${dataset}:${ibge}:${month || "todos"}:p${page}`,
      url,
      contentType: "json",
      // Se algo foi recusado, a resposta guardada é a lista já sem esses registros.
      body: refused > 0 ? Buffer.from(JSON.stringify(kept)) : response.body,
      itemCount: kept.length,
      fetchedAt: response.fetchedAt,
      meta,
    });
    if (records.length < PAGE_SIZE) return items;
  }
  throw new Error(`Mais de ${MAX_PAGES} páginas em ${urlOf(1)}: paginação interrompida.`);
}

async function fetchCgu(ctx: CollectorContext): Promise<RawItem[]> {
  const key = process.env.PORTAL_TRANSPARENCIA_KEY ?? "";
  if (!key && !ctx.options.simulateEmpty) {
    throw new Error("Falta a variável PORTAL_TRANSPARENCIA_KEY (no .env ou, no GitHub Actions, nos secrets).");
  }
  // A chave vai só no cabeçalho: nunca em endereço, log ou resposta guardada.
  const headers = { "chave-api-dados": key };
  const base = ctx.source.baseUrl.endsWith("/") ? ctx.source.baseUrl : `${ctx.source.baseUrl}/`;
  const municipalities = await ctx.db.municipality.findMany({
    where: { isActive: true },
    orderBy: { ibgeCode: "asc" },
  });
  if (municipalities.length === 0) throw new Error("Nenhuma cidade ativa (rode o seed).");

  const known = readConfig(ctx.source.config).months ?? {};
  const months = allMonths(new Date());
  const recent = new Set(months.slice(-(RECENT_MONTHS + 1)));
  const wanted = (dataset: Dataset, ibge: string, month: string) =>
    ctx.options.force || recent.has(month) || known[`${dataset}:${ibge}:${month}`] === undefined;

  const raw: RawItem[] = [];
  for (const m of municipalities) {
    const ibge = m.ibgeCode;
    for (const month of months) {
      if (wanted("transferencias", ibge, month)) {
        // ctx.part: se a fonte não responder, só este mês fica pendente
        // (não entra em config.months) e a rodada seguinte o baixa de novo.
        raw.push(
          ...(await ctx.part(`transferencias:${ibge}:${month}`, () =>
            fetchPages(
              ctx,
              headers,
              "transferencias",
              ibge,
              month,
              (page) => `${base}${ENDPOINTS.transferencias}?mesAno=${month}&codigoIbge=${ibge}&pagina=${page}`,
              isLegalEntityTransfer,
            ),
          )),
        );
      }
      for (const benefit of BENEFITS) {
        if (!wanted(benefit, ibge, month)) continue;
        // A conferência de campo de pessoa acontece ANTES de a resposta ser
        // guardada: se houver, a coleta para e nada daquela resposta fica.
        const items = await ctx.part(`${benefit}:${ibge}:${month}`, async () => {
          const pages = await fetchPages(
            ctx,
            headers,
            benefit,
            ibge,
            month,
            (page) => `${base}${ENDPOINTS[benefit]}?mesAno=${month}&codigoIbge=${ibge}&pagina=${page}`,
            () => true,
          );
          if (!ctx.options.simulateEmpty) {
            for (const item of pages) assertNoPersonFields(parseList(item.body, item.url), item.url);
          }
          return pages;
        });
        raw.push(...items);
      }
    }
    raw.push(
      ...(await ctx.part(`convenios:${ibge}`, () =>
        fetchPages(
          ctx,
          headers,
          "convenios",
          ibge,
          "",
          (page) => `${base}${ENDPOINTS.convenios}?codigoIBGE=${ibge}&pagina=${page}`,
          isLegalEntityAgreement,
        ),
      )),
    );
  }
  return raw;
}

// ---------- Normalize ----------

type Row = {
  externalId: string;
  kind: string;
  program: string;
  originAgency: string;
  amount: string;
  recipientKind: TransferRecipient;
  beneficiaryCount: number | null;
  referenceAt: Date;
  situation: string | null;
  sourceUrl: string;
  collectedAt: Date;
};

const firstDay = (month: string) => new Date(`${month.slice(0, 4)}-${month.slice(4, 6)}-01T00:00:00Z`);
const text = (value: string | null | undefined, fallback: string) => (value && value.trim() ? value.trim() : fallback);

// Transferências de um mês: somadas por tipo, órgão, ação e quem recebeu.
function transferRows(ibge: string, month: string, items: RawItem[]): Row[] {
  const groups = new Map<string, Row & { sum: Prisma.Decimal }>();
  for (const item of items) {
    for (const r of parseList(item.body, item.url) as TransferRecord[]) {
      if (!isLegalEntityTransfer(r)) continue; // trava (também no fetch)
      if (String(r.mesAno) !== month) throw new Error(`Registro de outro mês (${r.mesAno}) em ${item.url}`);
      const kind = KIND_BY_TRANSFER_TYPE[r.tipoTransferencia];
      if (!kind) throw new Error(`Tipo de transferência desconhecido ("${r.tipoTransferencia}") em ${item.url}`);
      const recipientKind = recipientOf(r.tipoFavorecido, r.modalidadeAplicacaoDespesa?.codigo, r.favorecido?.descricao);
      const agencyCode = text(r.orgao?.codigo, "-1");
      const actionCode = text(r.acao?.codigo, "-1");
      const externalId = `cgu:transf:${ibge}:${month}:${kind}:${agencyCode}:${actionCode}:${recipientKind}`;
      const value = parseBrl(r.valor);
      const group = groups.get(externalId);
      if (group) {
        group.sum = group.sum.add(value);
        continue;
      }
      groups.set(externalId, {
        externalId,
        kind,
        program: `${actionCode} - ${text(r.acao?.descricao, "Sem informação")}`,
        originAgency: text(r.orgao?.descricao, "Sem informação"),
        amount: "",
        sum: value,
        recipientKind,
        beneficiaryCount: null,
        referenceAt: firstDay(month),
        situation: null,
        // Endereço da primeira página do mês (a consulta que traz o valor).
        sourceUrl: items[0].url,
        collectedAt: item.fetchedAt,
      });
    }
  }
  return [...groups.values()].map(({ sum, ...row }) => ({ ...row, amount: sum.toFixed(2) }));
}

// Bolsa Família e BPC: só o total do mês e a quantidade. Nenhum dado por pessoa.
function benefitRows(dataset: Dataset, ibge: string, month: string, items: RawItem[]): Row[] {
  const records = items.flatMap((item) => {
    const list = parseList(item.body, item.url);
    assertNoPersonFields(list, item.url);
    return (list as BenefitRecord[]).map((r) => ({ r, item }));
  });
  if (records.length === 0) return [];
  if (records.length > 1) throw new Error(`Esperado 1 total por mês, vieram ${records.length}: ${items[0].url}`);
  const { r, item } = records[0];
  if (r.municipio?.codigoIBGE !== ibge || typeof r.valor !== "number") {
    throw new Error(`Total por município fora do formato esperado: ${item.url}`);
  }
  return [
    {
      externalId: `cgu:beneficio:${ibge}:${month}:${dataset}`,
      kind: "beneficio_social",
      program: text(r.tipo?.descricaoDetalhada ?? r.tipo?.descricao, dataset),
      // A resposta não traz o órgão pagador.
      originAgency: "Não informado pela fonte",
      amount: new Prisma.Decimal(r.valor).toFixed(2),
      recipientKind: "families",
      beneficiaryCount: Number.isInteger(r.quantidadeBeneficiados) ? r.quantidadeBeneficiados : null,
      referenceAt: firstDay(month),
      situation: null,
      sourceUrl: item.url,
      collectedAt: item.fetchedAt,
    },
  ];
}

// Convênios. O valor é o liberado até hoje (acumulado): fica fora das somas.
function agreementRows(ctx: CollectorContext, items: RawItem[]): Row[] {
  const rows = new Map<string, Row>();
  let withoutDate = 0;
  for (const item of items) {
    for (const r of parseList(item.body, item.url) as AgreementRecord[]) {
      if (!isLegalEntityAgreement(r)) continue; // trava (também no fetch)
      const date = r.dataUltimaLiberacao ?? r.dataInicioVigencia ?? r.dataPublicacao;
      if (!date || !/^\d{4}-\d{2}-\d{2}/.test(date)) {
        withoutDate++;
        continue;
      }
      const externalId = `cgu:convenio:${r.id}`;
      if (rows.has(externalId)) throw new Error(`Convênio repetido na fonte (id ${r.id}): ${item.url}`);
      rows.set(externalId, {
        externalId,
        kind: "convenio",
        program: `${text(r.dimConvenio?.numero, String(r.dimConvenio?.codigo ?? r.id))} - ${text(r.dimConvenio?.objeto, "Sem informação")}`,
        originAgency: text(r.orgao?.nome, "Sem informação"),
        amount: new Prisma.Decimal(r.valorLiberado ?? 0).toFixed(2),
        recipientKind: recipientOf(r.convenente?.tipo, null, r.convenente?.nome),
        beneficiaryCount: null,
        referenceAt: new Date(`${date.slice(0, 10)}T00:00:00Z`),
        situation: r.situacao ? r.situacao.trim() : null,
        sourceUrl: item.url,
        collectedAt: item.fetchedAt,
      });
    }
  }
  if (withoutDate > 0) ctx.log(`  AVISO: ${withoutDate} convênio(s) sem nenhuma data na fonte: não gravados.`);
  return [...rows.values()];
}

const snapshotOf = (row: { amount: string; situation: string | null; beneficiaryCount: number | null }) => ({
  amount: row.amount,
  situation: row.situation,
  beneficiaryCount: row.beneficiaryCount,
});

// Grava uma parte (um mês de um conjunto, ou os convênios de uma cidade).
async function writePart(
  ctx: CollectorContext,
  municipalityId: string,
  prefix: string,
  rows: Row[],
): Promise<{ upserted: number; changed: number; suspicious: boolean }> {
  const existing = await ctx.db.federalTransfer.findMany({
    where: { municipalityId, externalId: { startsWith: prefix } },
  });
  // Veio vazio onde já havia dado: não toca em nada.
  if (rows.length === 0 && existing.length > 0) return { upserted: 0, changed: 0, suspicious: true };
  if (rows.length === 0) return { upserted: 0, changed: 0, suspicious: false };

  const existingById = new Map(existing.map((e) => [e.externalId, e]));
  const seen = new Set<string>();
  const toCreate: Row[] = [];
  const updates: { id: string; row: Row }[] = [];
  const changes: Omit<Prisma.ChangeLogCreateManyInput, "runId">[] = [];
  let changed = 0;

  for (const row of rows) {
    seen.add(row.externalId);
    const old = existingById.get(row.externalId);
    if (!old) {
      toCreate.push(row);
      continue;
    }
    const before = snapshotOf({
      amount: old.amount.toFixed(2),
      situation: old.situation,
      beneficiaryCount: old.beneficiaryCount,
    });
    const after = snapshotOf(row);
    const valueChanged = JSON.stringify(before) !== JSON.stringify(after);
    const detailChanged =
      old.program !== row.program ||
      old.originAgency !== row.originAgency ||
      old.kind !== row.kind ||
      old.recipientKind !== row.recipientKind ||
      old.referenceAt.getTime() !== row.referenceAt.getTime() ||
      old.sourceUrl !== row.sourceUrl;
    if (!valueChanged && !detailChanged) continue;
    updates.push({ id: old.id, row });
    if (valueChanged) {
      changed++;
      changes.push({ entity: "federal_transfers", entityId: old.id, changeType: "updated", before, after });
    }
  }

  // Linha que sumiu da fonte: não é apagada, só registrada (uma vez).
  const missing = existing.filter((e) => !seen.has(e.externalId));
  if (missing.length > 0) {
    const already = await ctx.db.changeLog.findMany({
      where: {
        entity: "federal_transfers",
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
        entity: "federal_transfers",
        entityId: e.id,
        changeType: "removed_from_source",
        before: snapshotOf({ amount: e.amount.toFixed(2), situation: e.situation, beneficiaryCount: e.beneficiaryCount }),
      });
    }
  }

  if (toCreate.length + updates.length + changes.length > 0) {
    // A parte inteira é gravada de uma vez: ou tudo, ou nada.
    await atomic(ctx.db, async (tx) => {
      if (toCreate.length > 0) {
        await tx.federalTransfer.createMany({ data: toCreate.map((row) => ({ ...row, municipalityId })) });
      }
      for (const u of updates) {
        await tx.federalTransfer.update({ where: { id: u.id }, data: u.row });
      }
      if (changes.length > 0) {
        await tx.changeLog.createMany({ data: changes.map((c) => ({ ...c, runId: ctx.runId })) });
      }
    });
  }
  return { upserted: toCreate.length + updates.length, changed, suspicious: false };
}

async function normalizeCgu(ctx: CollectorContext, raw: RawItem[]): Promise<NormalizedResult> {
  const result: NormalizedResult = { upserted: 0, changed: 0, suspicious: [] };
  const municipalities = await ctx.db.municipality.findMany();
  const municipalityByCode = new Map(municipalities.map((m) => [m.ibgeCode, m.id]));

  // Junta as páginas de cada parte.
  const parts = new Map<string, { meta: CguMeta; items: RawItem[] }>();
  for (const item of raw) {
    const meta = item.meta as CguMeta | undefined;
    if (!meta) continue;
    const key = `${meta.dataset}:${meta.ibge}:${meta.month}`;
    const part = parts.get(key) ?? { meta, items: [] };
    part.items.push(item);
    parts.set(key, part);
  }

  // Fase 1: lê e confere TODAS as partes. Nada é gravado aqui. Se uma
  // resposta estiver fora do formato esperado, a coleta para neste ponto
  // e nenhuma linha entra na tabela (nem as dos meses que estavam certos).
  type Prepared = { key: string; meta: CguMeta; municipalityId: string; items: RawItem[]; rows: Row[]; prefix: string; label: string };
  const prepared: Prepared[] = [];
  for (const [key, { meta, items }] of parts) {
    const municipalityId = municipalityByCode.get(meta.ibge);
    if (!municipalityId) continue;
    items.sort((a, b) => (a.meta as CguMeta).page - (b.meta as CguMeta).page);
    const empty = ctx.options.simulateEmpty;
    let rows: Row[];
    let prefix: string;
    let label: string;
    if (meta.dataset === "transferencias") {
      rows = empty ? [] : transferRows(meta.ibge, meta.month, items);
      prefix = `cgu:transf:${meta.ibge}:${meta.month}:`;
      label = `transferências de ${meta.month}`;
    } else if (meta.dataset === "convenios") {
      rows = empty ? [] : agreementRows(ctx, items);
      prefix = "cgu:convenio:";
      label = "convênios";
    } else {
      rows = empty ? [] : benefitRows(meta.dataset, meta.ibge, meta.month, items);
      prefix = `cgu:beneficio:${meta.ibge}:${meta.month}:${meta.dataset}`;
      label = `${meta.dataset} de ${meta.month}`;
    }
    prepared.push({ key, meta, municipalityId, items, rows, prefix, label });
  }

  // Fase 2: grava. Cada parte entra em uma transação própria (writePart):
  // ou a parte inteira é gravada, ou nada dela. Se o banco falhar no meio
  // da carga, ficam só partes inteiras, e a próxima rodada completa o resto.
  const done: Record<string, number> = {};
  for (const { key, meta, municipalityId, items, rows, prefix, label } of prepared) {
    const outcome = await writePart(ctx, municipalityId, prefix, rows);
    result.upserted += outcome.upserted;
    result.changed += outcome.changed;
    if (outcome.suspicious) {
      result.suspicious.push(label);
    } else if (meta.month) {
      done[key] = items.reduce((sum, item) => sum + item.itemCount, 0);
    }
  }

  // Guarda os meses já baixados e o modelo do endereço público.
  if (!ctx.options.simulateEmpty) {
    const fresh = await ctx.db.dataSource.findUniqueOrThrow({ where: { id: ctx.source.id } });
    const config = readConfig(fresh.config);
    const months = { ...(config.months ?? {}), ...done };
    const changedConfig =
      JSON.stringify(months) !== JSON.stringify(config.months ?? {}) ||
      config.publicUrlTemplate !== CGU_PUBLIC_URL_TEMPLATE;
    if (changedConfig) {
      await ctx.db.dataSource.update({
        where: { id: ctx.source.id },
        data: {
          config: { ...config, months, publicUrlTemplate: CGU_PUBLIC_URL_TEMPLATE } as Prisma.InputJsonObject,
        },
      });
    }
  }
  return result;
}

export const cgu: Collector = {
  sourceSlug: "transparencia_federal",
  fetch: fetchCgu,
  normalize: normalizeCgu,
};
