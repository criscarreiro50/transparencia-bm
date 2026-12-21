// Provas do motor de coleta. Rodar com: pnpm collect:provas
//
// NADA fica gravado e NENHUMA fonte real é acessada:
// - cada prova que mexe no banco roda dentro de uma transação que é
//   desfeita no fim;
// - as respostas das fontes são as que já estão guardadas em
//   raw_snapshots (ou um servidor falso neste computador).
//
// Precisa de uma carga já feita do IBGE, do SICONFI, da CGU e do PNCP.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "../../lib/prisma";
import { cgu, parseBrl, recipientOf } from "../cgu";
import type { Db } from "../core/db";
import { createHttpClient, HttpError, type HttpClient } from "../core/http";
import { errorMessage, redact } from "../core/log";
import { MAX_CONSECUTIVE_PENDING, runCollector, TEST_TRIGGER, type RunSummary } from "../core/runner";
import { intervalHours, runsWithoutSuccess, sourcesHealth, verdictOf } from "../core/saude";
import { ibge } from "../ibge";
import { assertSanitized, currentValueOf, maskCpf, numberKeyOf, pncp, processKeyOf } from "../pncp";
import { siconfi } from "../siconfi";

const OPTIONS = { force: false, simulateEmpty: false };
const TX = { timeout: 180_000, maxWait: 20_000 };

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`  ${ok ? "PASSOU" : "FALHOU"}  ${label}${detail ? `  (${detail})` : ""}`);
}

// Desfaz a transação de propósito, guardando o que a prova quer mostrar.
class Rollback extends Error {}
async function rolledBack(fn: (tx: Db) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    }, TX);
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

// "Fonte" de mentira: devolve a última resposta guardada para cada
// endereço. overrides troca a resposta de endereços escolhidos.
function replayHttp(db: Db, overrides: (url: string) => string | null = () => null): HttpClient {
  let requestCount = 0;
  return {
    get requestCount() {
      return requestCount;
    },
    async get(url) {
      requestCount++;
      const forced = overrides(url);
      let text = forced;
      if (text === null) {
        const snapshot = await db.rawSnapshot.findFirst({
          where: { url },
          orderBy: { collectedAt: "desc" },
          select: { payload: true },
        });
        if (!snapshot?.payload) throw new Error(`Prova: não há resposta guardada para ${url}`);
        text = JSON.stringify(snapshot.payload);
      }
      return {
        url,
        status: 200,
        contentType: "application/json",
        body: Buffer.from(text),
        fetchedAt: new Date(),
      };
    },
  };
}

async function counts(db: Db) {
  const [transfers, fiscal, indicators, values, snapshots, changeLogs, runs, contracts, procurements, records, registries, suppliers, agencies, cities, documents] = await Promise.all([
    db.federalTransfer.count(),
    db.fiscalEntry.count(),
    db.indicator.count(),
    db.indicatorValue.count(),
    db.rawSnapshot.count(),
    db.changeLog.count(),
    db.collectionRun.count(),
    db.contract.count(),
    db.procurement.count(),
    db.procurementRecord.count(),
    db.priceRegistry.count(),
    db.supplier.count(),
    db.agency.count(),
    db.municipality.count(),
    db.sourceDocument.count(),
  ]);
  return { transfers, fiscal, indicators, values, snapshots, changeLogs, runs, contracts, procurements, records, registries, suppliers, agencies, cities, documents };
}

// ---------- Prova 1: novas tentativas ----------

async function provaNovasTentativas(): Promise<void> {
  console.log("\nPROVA 1 · Novas tentativas quando a fonte falha (servidor falso em 127.0.0.1)");
  const hits: Record<string, number> = {};
  const server = createServer((req, res) => {
    const path = req.url ?? "/";
    hits[path] = (hits[path] ?? 0) + 1;
    if (path === "/falha-2-vezes" && hits[path] <= 2) {
      res.writeHead(500).end("erro");
    } else if (path === "/falha-sempre") {
      res.writeHead(503).end("fora do ar");
    } else if (path === "/nao-existe") {
      res.writeHead(404).end("nada");
    } else {
      res.writeHead(200, { "content-type": "application/json" }).end("[1]");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const lines: string[] = [];
  const http = createHttpClient(1, (m) => {
    lines.push(m);
    console.log(`    ${m.trim()}`);
  });

  try {
    let started = Date.now();
    const ok = await http.get(`${base}/falha-2-vezes`);
    let seconds = (Date.now() - started) / 1000;
    check("falhou 2 vezes e respondeu na 3ª", ok.status === 200 && hits["/falha-2-vezes"] === 3);
    check("esperou 2 s e depois 4 s", seconds >= 6 && seconds < 9, `${seconds.toFixed(1)} s`);

    started = Date.now();
    let gaveUp: unknown = null;
    try {
      await http.get(`${base}/falha-sempre`);
    } catch (error) {
      gaveUp = error;
    }
    seconds = (Date.now() - started) / 1000;
    check("fonte sempre fora do ar: 4 tentativas e desiste com erro", gaveUp instanceof HttpError && hits["/falha-sempre"] === 4);
    check("esperou 2, 4 e 8 s", seconds >= 14 && seconds < 19, `${seconds.toFixed(1)} s`);

    let notFound: unknown = null;
    try {
      await http.get(`${base}/nao-existe`);
    } catch (error) {
      notFound = error;
    }
    check("erro 404 não é tentado de novo", notFound instanceof HttpError && hits["/nao-existe"] === 1);
    check("o log avisou cada nova tentativa", lines.filter((l) => l.includes("nova tentativa")).length === 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------- Prova 2: ChangeLog com mudança real (IBGE) ----------

async function provaChangeLogIbge(): Promise<void> {
  console.log("\nPROVA 2 · ChangeLog com o antes e o depois (IBGE, transação desfeita)");
  await rolledBack(async (tx) => {
    const row = await tx.indicatorValue.findFirstOrThrow({
      where: {
        year: 2026,
        indicator: { slug: "populacao_estimada" },
        municipality: { slug: "barra-mansa" },
      },
    });
    const real = row.value.toFixed(4);
    await tx.indicatorValue.update({ where: { id: row.id }, data: { value: "999" } });
    console.log(`    valor no banco trocado de ${real} para 999.0000 (como se a fonte tivesse corrigido o número)`);

    const summary = await runCollector(ibge, OPTIONS, { db: tx, http: replayHttp(tx), trigger: TEST_TRIGGER });
    const logs = await tx.changeLog.findMany({ where: { runId: summary.runId } });
    const after = await tx.indicatorValue.findUniqueOrThrow({ where: { id: row.id } });
    console.log(`    change_logs: ${JSON.stringify(logs.map((l) => ({ entity: l.entity, type: l.changeType, before: l.before, after: l.after })))}`);

    check("a rodada terminou com sucesso e contou 1 valor alterado", summary.status === "success" && summary.itemsChanged === 1);
    check("gravou exatamente 1 ChangeLog", logs.length === 1);
    const log = logs[0];
    check(
      "o ChangeLog traz o antes (999) e o depois (valor da fonte)",
      log?.entity === "indicator_values" &&
        log.entityId === row.id &&
        log.changeType === "updated" &&
        (log.before as { value?: string })?.value === "999.0000" &&
        (log.after as { value?: string })?.value === real,
    );
    check("o valor no banco voltou a ser o da fonte", after.value.toFixed(4) === real, after.value.toFixed(4));
  });
}

// ---------- Prova 3: ChangeLog com mudança real (SICONFI) ----------

async function provaChangeLogSiconfi(): Promise<void> {
  console.log("\nPROVA 3 · ChangeLog com o antes e o depois (SICONFI, transação desfeita)");
  await rolledBack(async (tx) => {
    const row = await tx.fiscalEntry.findFirstOrThrow({
      where: {
        year: 2026,
        period: 4,
        reportType: "rreo",
        annex: "RREO-Anexo 02",
        accountName: "Desporto e Lazer",
        columnName: { startsWith: "DOTAÇÃO ATUALIZADA" },
        municipality: { slug: "barra-mansa" },
      },
      include: { municipality: true },
    });
    const real = row.amount.toFixed(2);
    await tx.fiscalEntry.update({ where: { id: row.id }, data: { amount: "1.00" } });

    // Esquece a data de entrega desse relatório, para o coletor baixá-lo
    // de novo (é o que acontece quando a prefeitura reenvia o relatório).
    const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "siconfi" } });
    const config = source.config as { deliveries: Record<string, string> };
    const deliveryKey = `${row.municipality.ibgeCode}:rreo:2026:4`;
    const { [deliveryKey]: forgotten, ...deliveries } = config.deliveries;
    await tx.dataSource.update({ where: { id: source.id }, data: { config: { ...config, deliveries } } });
    console.log(`    valor no banco trocado de ${real} para 1.00; entrega ${deliveryKey} (${forgotten}) esquecida`);

    const http = replayHttp(tx);
    const summary = await runCollector(siconfi, OPTIONS, { db: tx, http, trigger: TEST_TRIGGER });
    const logs = await tx.changeLog.findMany({ where: { runId: summary.runId } });
    const after = await tx.fiscalEntry.findUniqueOrThrow({ where: { id: row.id } });
    const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "siconfi" } });
    console.log(`    change_logs: ${JSON.stringify(logs.map((l) => ({ entity: l.entity, type: l.changeType, before: l.before, after: l.after })))}`);

    check("baixou só o relatório reenviado (4 extratos + 3 anexos)", http.requestCount === 7, `${http.requestCount} consultas`);
    check("a rodada terminou com sucesso e contou 1 valor alterado", summary.status === "success" && summary.itemsChanged === 1);
    check(
      "gravou 1 ChangeLog com o antes (1.00) e o depois (valor da fonte)",
      logs.length === 1 &&
        logs[0].entity === "fiscal_entries" &&
        logs[0].entityId === row.id &&
        (logs[0].before as { amount?: string })?.amount === "1.00" &&
        (logs[0].after as { amount?: string })?.amount === real,
    );
    check("o valor no banco voltou a ser o da fonte", after.amount.toFixed(2) === real, after.amount.toFixed(2));
    check(
      "a data de entrega foi guardada de novo",
      (sourceAfter.config as { deliveries: Record<string, string> }).deliveries[deliveryKey] === forgotten,
    );
  });
}

// ---------- Prova 4: "suspicious" de uma parte só ----------

async function provaSuspeitaParcial(): Promise<void> {
  console.log('\nPROVA 4 · "Suspicious" só no PIB, no meio de uma coleta boa (IBGE, transação desfeita)');
  await rolledBack(async (tx) => {
    const fingerprint = async (slugs: { startsWith: string } | { in: string[] }) => {
      const rows = await tx.indicatorValue.findMany({
        where: { indicator: { slug: slugs } },
        select: { id: true, value: true, collectedAt: true },
        orderBy: { id: "asc" },
      });
      return JSON.stringify(rows);
    };
    const pibSlugs = { in: ["pib", "vab_agropecuaria", "vab_industria", "vab_servicos", "vab_administracao_publica"] };
    const pibBefore = await fingerprint(pibSlugs);
    const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "ibge" } });

    // Para mostrar que o resto da coleta é gravado normalmente.
    const row = await tx.indicatorValue.findFirstOrThrow({
      where: { year: 2026, indicator: { slug: "populacao_estimada" }, municipality: { slug: "barra-mansa" } },
    });
    const real = row.value.toFixed(4);
    await tx.indicatorValue.update({ where: { id: row.id }, data: { value: "999" } });

    // A consulta do PIB (agregado 5938) volta vazia; as outras 3 voltam boas.
    const http = replayHttp(tx, (url) => (url.includes("/agregados/5938/") ? "[]" : null));
    const summary: RunSummary = await runCollector(ibge, OPTIONS, { db: tx, http, trigger: TEST_TRIGGER });
    console.log(`    mensagem da rodada: ${summary.message}`);

    const after = await tx.indicatorValue.findUniqueOrThrow({ where: { id: row.id } });
    const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "ibge" } });
    check('a rodada ficou "suspicious"', summary.status === "suspicious");
    check(
      "a mensagem cita os 5 indicadores do PIB e só eles",
      pibSlugs.in.every((s) => summary.message?.includes(`indicador ${s}`)) &&
        (summary.message?.match(/indicador /g) ?? []).length === 5,
    );
    check("os valores do PIB e do valor adicionado ficaram idênticos", (await fingerprint(pibSlugs)) === pibBefore);
    check("o resto da coleta foi gravado (população corrigida)", after.value.toFixed(4) === real && summary.itemsChanged === 1);
    check(
      "a data do último sucesso da fonte não mudou",
      sourceAfter.lastSuccessAt?.getTime() === sourceBefore.lastSuccessAt?.getTime(),
    );
  });
}

// ---------- Prova 5: CGU (chave, trava de pessoa física, soma, mudança) ----------

// Servidor falso no lugar da API da CGU. Responde só a setembro de 2026.
const FAKE_KEY = "chave-falsa-so-para-a-prova-0123456789";
const cnpjTransfer = (
  id: number,
  favorecido: string,
  tipoFavorecido: string,
  acao: string,
  valor: string,
  mesAno = 202609,
) => ({
  mesAno,
  id,
  tipoTransferencia: "Constitucionais e Royalties",
  orgao: { codigo: "-1", descricao: "Sem informação" },
  tipoFavorecido,
  favorecido: { codigo: "11.111.111/0001-11", descricao: favorecido },
  acao: { codigo: acao, descricao: `ACAO DE TESTE ${acao}` },
  modalidadeAplicacaoDespesa: { codigo: "40", descricao: "Transferências a Municípios" },
  valor,
});

async function provaCgu(): Promise<void> {
  console.log("\nPROVA 5 · CGU: chave fora de log e de resposta guardada, trava de pessoa física (servidor falso, transação desfeita)");
  const state = { fpm: "100,00", keysSeen: new Set<string>(), paths: new Set<string>() };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.keysSeen.add(String(req.headers["chave-api-dados"] ?? ""));
    state.paths.add(url.pathname);
    let body: unknown = [];
    const month = url.searchParams.get("mesAno");
    if (url.pathname === "/despesas/transferencias" && month === "202609" && url.searchParams.get("pagina") === "1") {
      body = [
        cnpjTransfer(1, "MUNICIPIO DE TESTE", "Administração Pública Municipal", "0045", state.fpm),
        cnpjTransfer(2, "CONSELHO ESCOLAR A", "Entidades Sem Fins Lucrativos", "0515", "1.000,50"),
        cnpjTransfer(3, "CONSELHO ESCOLAR B", "Entidades Sem Fins Lucrativos", "0515", "2.000,25"),
        // Registro de pessoa física: tem de ser recusado.
        {
          ...cnpjTransfer(4, "FULANO DE TAL DA PROVA", "Pessoa Física", "0515", "999,99"),
          favorecido: { codigo: "***.123.456-**", descricao: "FULANO DE TAL DA PROVA" },
        },
      ];
    } else if (url.pathname === "/bpc-por-municipio" && month === "202609") {
      body = [
        {
          id: 1,
          dataReferencia: "2026-09-01",
          municipio: { codigoIBGE: url.searchParams.get("codigoIbge"), nomeIBGE: "TESTE", uf: { sigla: "RJ", nome: "RIO DE JANEIRO" } },
          tipo: { id: 5, descricao: "BPC", descricaoDetalhada: "Benefício de Prestação Continuada" },
          valor: 500.5,
          quantidadeBeneficiados: 7,
        },
      ];
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  // Cliente sem intervalo (a "fonte" é este computador), que manda os cabeçalhos de verdade.
  const directHttp = (): HttpClient => {
    let requestCount = 0;
    return {
      get requestCount() {
        return requestCount;
      },
      async get(url, headers = {}) {
        requestCount++;
        const response = await fetch(url, { headers });
        return {
          url,
          status: response.status,
          contentType: "application/json",
          body: Buffer.from(await response.arrayBuffer()),
          fetchedAt: new Date(),
        };
      },
    };
  };

  check('valor negativo da fonte ("- 842.782,43") é lido como -842782.43', parseBrl("- 842.782,43").toFixed(2) === "-842782.43");
  let badValue = false;
  try {
    parseBrl("842782.43");
  } catch {
    badValue = true;
  }
  check("valor em formato desconhecido é recusado, não adivinhado", badValue);
  check(
    'quem recebeu: Fundo Municipal de Saúde é governo municipal; órgão desconhecido fica "other"',
    recipientOf("Administração Pública", "MU", "FUNDO MUNICIPAL DE SAUDE") === "municipal_government" &&
      recipientOf("Administração Pública", "41", "QUALQUER NOME") === "municipal_government" &&
      recipientOf("Administração Pública", "MU", "UNIVERSIDADE DE TESTE") === "other" &&
      recipientOf("Pessoa Física", "40", "FULANO") === "other",
  );

  const realKey = process.env.PORTAL_TRANSPARENCIA_KEY;
  const realLog = console.log;
  const logged: string[] = [];
  process.env.PORTAL_TRANSPARENCIA_KEY = FAKE_KEY;
  console.log = (...args: unknown[]) => {
    logged.push(args.join(" "));
  };
  try {
    await rolledBack(async (tx) => {
      const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });
      await tx.dataSource.update({ where: { id: source.id }, data: { baseUrl: base, config: {} } });
      // A prova parte de uma tabela vazia, para não misturar com os dados
      // reais. Vale só dentro desta transação, que é desfeita no fim.
      await tx.federalTransfer.deleteMany();
      const prefix = { externalId: { contains: ":202609:" }, sourceUrl: { startsWith: base } };

      const first = await runCollector(cgu, OPTIONS, { db: tx, http: directHttp(), trigger: TEST_TRIGGER });
      const rows = await tx.federalTransfer.findMany({ where: prefix, orderBy: { externalId: "asc" } });
      const snapshots = await tx.rawSnapshot.findMany({ where: { runId: first.runId } });
      const stored = JSON.stringify(snapshots) + JSON.stringify(rows);

      // Segunda rodada: a "fonte" corrige o valor do FPM.
      state.fpm = "150,00";
      const second = await runCollector(cgu, OPTIONS, { db: tx, http: directHttp(), trigger: TEST_TRIGGER });
      const logs = await tx.changeLog.findMany({ where: { runId: second.runId } });
      const pddeRow = rows.find((r) => r.externalId.includes(":0515:"));
      const bpcRow = rows.find((r) => r.kind === "beneficio_social");

      console.log = realLog;
      check("a chave foi enviada no cabeçalho em todas as consultas", state.keysSeen.size === 1 && state.keysSeen.has(FAKE_KEY));
      check("só os 4 endpoints permitidos foram consultados", [...state.paths].sort().join(",") === "/bpc-por-municipio,/convenios,/despesas/transferencias,/novo-bolsa-familia-por-municipio");
      check("a chave não aparece em nenhuma linha de log", logged.length > 0 && !logged.some((l) => l.includes(FAKE_KEY)), `${logged.length} linhas`);
      check("a chave não aparece em resposta guardada, endereço ou linha gravada", !stored.includes(FAKE_KEY));
      check("o filtro de log esconde a chave se ela aparecer num erro", !redact(`erro com ${FAKE_KEY} no meio`).includes(FAKE_KEY));
      check("o registro de pessoa física foi recusado e não ficou guardado", !stored.includes("FULANO") && !stored.includes("123.456") && logged.some((l) => l.includes("recusado")));
      check("3 linhas gravadas: FPM, soma dos 2 conselhos e total do BPC", first.status === "success" && rows.length === 3, `${rows.length} linhas`);
      check(
        "os 2 conselhos escolares viraram 1 linha somada (3000.75), marcada como entidade",
        pddeRow?.amount.toFixed(2) === "3000.75" && pddeRow.recipientKind === "entity" && pddeRow.kind === "constitucional",
      );
      check("nome de entidade não vai para a tabela", !JSON.stringify(rows).includes("CONSELHO ESCOLAR"));
      check(
        "BPC: total do mês, 7 beneficiados, quem recebeu = famílias",
        bpcRow?.amount.toFixed(2) === "500.50" && bpcRow.beneficiaryCount === 7 && bpcRow.recipientKind === "families",
      );
      console.log(`    change_logs da 2ª rodada: ${JSON.stringify(logs.map((l) => ({ type: l.changeType, before: l.before, after: l.after })))}`);
      check(
        "valor corrigido na fonte gera 1 ChangeLog (100.00 -> 150.00)",
        second.status === "success" &&
          second.itemsChanged === 1 &&
          logs.length === 1 &&
          (logs[0].before as { amount?: string })?.amount === "100.00" &&
          (logs[0].after as { amount?: string })?.amount === "150.00",
      );

      // Trava do banco: quantidade de beneficiados só com "famílias".
      let refused = false;
      try {
        await tx.$executeRaw`SAVEPOINT trava`;
        await tx.federalTransfer.update({ where: { id: rows.find((r) => r.externalId.includes(":0045:"))!.id }, data: { beneficiaryCount: 5 } });
      } catch {
        refused = true;
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT trava`;
      }
      check("o banco recusa quantidade de beneficiados em repasse que não é para famílias", refused);
    });
  } finally {
    console.log = realLog;
    if (realKey === undefined) delete process.env.PORTAL_TRANSPARENCIA_KEY;
    else process.env.PORTAL_TRANSPARENCIA_KEY = realKey;
    await new Promise((resolve) => server.close(resolve));
  }
}

// ---------- Provas 6 e 7: CGU, falha no meio da carga e mês vazio ----------

// Cliente sem intervalo, para falar com o servidor falso deste computador.
function localHttp(): HttpClient {
  let requestCount = 0;
  return {
    get requestCount() {
      return requestCount;
    },
    async get(url, headers = {}) {
      requestCount++;
      const response = await fetch(url, { headers });
      return {
        url,
        status: response.status,
        contentType: "application/json",
        body: Buffer.from(await response.arrayBuffer()),
        fetchedAt: new Date(),
      };
    },
  };
}

// Servidor falso da CGU com 3 meses de transferências (julho a setembro de
// 2026). "months" diz o que cada mês devolve; os outros endpoints e meses
// voltam vazios.
const TEST_MONTHS = ["202607", "202608", "202609"] as const;
type TestMonth = (typeof TEST_MONTHS)[number];
const goodMonth = (month: TestMonth, fpm = "100,00") => [
  cnpjTransfer(1, "MUNICIPIO DE TESTE", "Administração Pública Municipal", "0045", fpm, Number(month)),
  cnpjTransfer(2, "MUNICIPIO DE TESTE", "Administração Pública Municipal", "0999", "50,00", Number(month)),
];

async function withFakeCgu(
  fn: (
    months: Record<TestMonth, unknown[]>,
    prepare: (tx: Db) => Promise<void>,
    // status(url) diferente de 200 simula erro da fonte (prova 14).
    control: { status: (url: URL) => number },
  ) => Promise<void>,
): Promise<void> {
  const months = Object.fromEntries(TEST_MONTHS.map((m) => [m, goodMonth(m)])) as Record<TestMonth, unknown[]>;
  const control: { status: (url: URL) => number } = { status: () => 200 };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const status = control.status(url);
    if (status !== 200) {
      res.writeHead(status, { "content-type": "text/plain" }).end("erro simulado");
      return;
    }
    const month = url.searchParams.get("mesAno") as TestMonth | null;
    const isTransfer = url.pathname === "/despesas/transferencias" && url.searchParams.get("pagina") === "1";
    const body = isTransfer && month && months[month] ? months[month] : [];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const realKey = process.env.PORTAL_TRANSPARENCIA_KEY;
  process.env.PORTAL_TRANSPARENCIA_KEY = FAKE_KEY;
  // Aponta a fonte para o servidor falso e parte de uma tabela vazia.
  // Vale só dentro da transação da prova, que é desfeita no fim.
  const prepare = async (tx: Db) => {
    const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });
    await tx.dataSource.update({ where: { id: source.id }, data: { baseUrl: base, config: {} } });
    await tx.federalTransfer.deleteMany();
  };
  try {
    await fn(months, prepare, control);
  } finally {
    if (realKey === undefined) delete process.env.PORTAL_TRANSPARENCIA_KEY;
    else process.env.PORTAL_TRANSPARENCIA_KEY = realKey;
    await new Promise((resolve) => server.close(resolve));
  }
}

const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const realLog = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = realLog;
  }
};

const rowsOfMonth = (tx: Db, month: string) =>
  tx.federalTransfer.findMany({
    where: { externalId: { contains: `:${month}:` } },
    select: { id: true, externalId: true, amount: true, collectedAt: true },
    orderBy: { externalId: "asc" },
  });

const monthsConfig = async (tx: Db): Promise<Record<string, number>> => {
  const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });
  return (source.config as { months?: Record<string, number> }).months ?? {};
};

async function provaCguFalhaNoMeio(): Promise<void> {
  console.log("\nPROVA 6 · CGU: carga que falha no meio não deixa dado pela metade (servidor falso, transação desfeita)");

  // 6a. O defeito de 21/12/2026: um valor fora do formato no 3º mês.
  await withFakeCgu(async (months, prepare) => {
    await rolledBack(async (tx) => {
      await prepare(tx);
      months["202609"] = [cnpjTransfer(1, "MUNICIPIO DE TESTE", "Administração Pública Municipal", "0045", "842782.43", 202609)];
      const run = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      console.log(`    6a · mensagem da rodada: ${run.message}`);
      check("6a · valor fora do formato no 3º mês: a rodada falha", run.status === "failed" && (run.message ?? "").includes("fora do formato"));
      check("6a · nenhuma linha foi gravada, nem as dos 2 meses certos", (await tx.federalTransfer.count()) === 0);
      check("6a · nenhum mês foi marcado como baixado", Object.keys(await monthsConfig(tx)).length === 0);
      check("6a · as respostas brutas ficaram guardadas", (await tx.rawSnapshot.count({ where: { runId: run.runId } })) > 0);

      // A fonte "corrige" o valor: a rodada seguinte grava tudo.
      months["202609"] = goodMonth("202609");
      const retry = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      check("6a · com o valor certo, a rodada seguinte grava os 3 meses (6 linhas)", retry.status === "success" && (await tx.federalTransfer.count()) === 6);
    });
  });

  // 6b. O banco falha no meio da gravação de um mês.
  await withFakeCgu(async (_months, prepare) => {
    await rolledBack(async (tx) => {
      await prepare(tx);
      // Banco "com defeito": grava as linhas de agosto e falha logo depois.
      let insertedBeforeFailure = 0;
      // O defeito acompanha a transação interna que o coletor abre para cada parte.
      type Nested = { $transaction?: (run: (inner: Db) => Promise<unknown>, options?: unknown) => Promise<unknown> };
      const withFault = (db: Db): Db =>
        new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "$transaction") {
              const nested = (target as Nested).$transaction;
              if (typeof nested !== "function") return undefined;
              return (run: (inner: Db) => Promise<unknown>, options?: unknown) =>
                nested.call(target, (inner) => run(withFault(inner)), options);
            }
            if (prop !== "federalTransfer") return Reflect.get(target, prop, receiver);
            return new Proxy(target.federalTransfer, {
              get(model, method, modelReceiver) {
                if (method !== "createMany") return Reflect.get(model, method, modelReceiver);
                return async (args: Parameters<typeof model.createMany>[0]) => {
                  const outcome = await model.createMany(args);
                  if (JSON.stringify(args?.data).includes(":202608:")) {
                    insertedBeforeFailure = await target.federalTransfer.count({ where: { externalId: { contains: ":202608:" } } });
                    throw new Error("Falha simulada do banco no meio da gravação de agosto");
                  }
                  return outcome;
                };
              },
            });
          },
        }) as Db;
      const faulty = withFault(tx);
      const run = await quiet(() => runCollector(cgu, OPTIONS, { db: faulty, http: localHttp(), trigger: TEST_TRIGGER }));
      const [july, august, september] = await Promise.all(TEST_MONTHS.map((m) => rowsOfMonth(tx, m)));
      console.log(`    6b · mensagem da rodada: ${run.message}`);
      check("6b · a rodada falha com o erro do banco", run.status === "failed" && (run.message ?? "").includes("Falha simulada"));
      check("6b · as linhas de agosto chegaram a ser inseridas antes da falha", insertedBeforeFailure === 2, `${insertedBeforeFailure} linhas`);
      check("6b · agosto foi desfeito inteiro: 0 linhas", august.length === 0, `${august.length} linhas`);
      check("6b · julho, gravado antes, ficou inteiro (2 linhas)", july.length === 2, `${july.length} linhas`);
      check("6b · setembro não foi gravado (a carga parou)", september.length === 0);
      check("6b · nenhum mês foi marcado como baixado", Object.keys(await monthsConfig(tx)).length === 0);

      // Rodada seguinte, com o banco bom: completa sem duplicar julho.
      const retry = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const julyAfter = await rowsOfMonth(tx, "202607");
      check(
        "6b · a rodada seguinte completa a carga (6 linhas) sem duplicar nem alterar julho",
        retry.status === "success" &&
          (await tx.federalTransfer.count()) === 6 &&
          retry.itemsUpserted === 4 &&
          retry.itemsChanged === 0 &&
          JSON.stringify(julyAfter) === JSON.stringify(july),
        `${retry.itemsUpserted} linhas gravadas`,
      );
    });
  });
}

async function provaCguMesVazio(): Promise<void> {
  console.log('\nPROVA 7 · CGU: "suspicious" de um mês só, no meio de uma coleta boa (servidor falso, transação desfeita)');
  await withFakeCgu(async (months, prepare) => {
    await rolledBack(async (tx) => {
      await prepare(tx);
      const first = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const augustBefore = await rowsOfMonth(tx, "202608");
      const configBefore = await monthsConfig(tx);
      const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });
      const augustKey = Object.keys(configBefore).find((k) => k.startsWith("transferencias:") && k.endsWith(":202608")) ?? "";

      // Agosto volta vazio; setembro volta com o FPM corrigido. --forcar
      // faz o coletor pedir de novo os meses que já tem.
      months["202608"] = [];
      months["202609"] = goodMonth("202609", "150,00");
      const second = await quiet(() =>
        runCollector(cgu, { force: true, simulateEmpty: false }, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }),
      );
      console.log(`    mensagem da rodada: ${second.message}`);
      const logs = await tx.changeLog.findMany({ where: { runId: second.runId } });
      const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });
      const configAfter = await monthsConfig(tx);

      check("a primeira rodada gravou os 3 meses (6 linhas)", first.status === "success" && (await tx.federalTransfer.count()) === 6);
      check('a segunda rodada ficou "suspicious"', second.status === "suspicious");
      check(
        "a mensagem cita agosto e só agosto",
        (second.message ?? "").includes("transferências de 202608") && ((second.message ?? "").match(/ de 20\d{4}/g) ?? []).length === 1,
      );
      check("as linhas de agosto ficaram idênticas", JSON.stringify(await rowsOfMonth(tx, "202608")) === JSON.stringify(augustBefore) && augustBefore.length === 2);
      check(
        "o resto da coleta foi gravado: FPM de setembro corrigido, com 1 ChangeLog (100.00 -> 150.00)",
        second.itemsChanged === 1 &&
          logs.length === 1 &&
          (logs[0].before as { amount?: string })?.amount === "100.00" &&
          (logs[0].after as { amount?: string })?.amount === "150.00",
      );
      check(
        "a contagem guardada de agosto não mudou (continua 2 registros)",
        augustKey !== "" && configBefore[augustKey] === 2 && configAfter[augustKey] === 2,
      );
      check(
        "a data do último sucesso da fonte não mudou",
        sourceAfter.lastSuccessAt?.getTime() === sourceBefore.lastSuccessAt?.getTime(),
      );
    });
  });
}

// ---------- Prova 8: CGU com --simular-vazio ----------

async function provaCguSimularVazio(): Promise<void> {
  console.log("\nPROVA 8 · CGU com --simular-vazio, sobre os dados reais (transação desfeita, nenhuma requisição)");
  // Qualquer tentativa de sair do computador durante esta prova é contada e recusada.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (() => {
    networkCalls++;
    throw new Error("Prova 8: tentativa de acessar a rede");
  }) as typeof fetch;
  try {
    await rolledBack(async (tx) => {
      const fingerprint = async () =>
        JSON.stringify(
          await tx.federalTransfer.findMany({
            select: { id: true, amount: true, situation: true, beneficiaryCount: true, collectedAt: true },
            orderBy: { id: "asc" },
          }),
        );
      const before = await fingerprint();
      const countsBefore = await counts(tx);
      const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });

      // Igual ao comando: pnpm collect --source=cgu --simular-vazio
      const run = await quiet(() => runCollector(cgu, { force: false, simulateEmpty: true }, { db: tx }));
      console.log(`    mensagem da rodada: ${run.message}`);
      const stored = await tx.collectionRun.findUniqueOrThrow({ where: { id: run.runId } });
      const countsAfter = await counts(tx);
      const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "transparencia_federal" } });

      check("havia dados reais da CGU para proteger", countsBefore.transfers > 0, `${countsBefore.transfers} linhas`);
      check("nenhuma requisição saiu do computador", networkCalls === 0);
      check('a rodada ficou "suspicious" e marcada como teste', run.status === "suspicious" && stored.trigger === TEST_TRIGGER);
      check("nenhuma linha de federal_transfers foi criada, alterada ou apagada", (await fingerprint()) === before && run.itemsUpserted === 0);
      check(
        "nenhuma resposta bruta nem ChangeLog novo",
        countsAfter.snapshots === countsBefore.snapshots && countsAfter.changeLogs === countsBefore.changeLogs,
      );
      check(
        "a fonte ficou igual: meses baixados e data do último sucesso",
        JSON.stringify(sourceAfter.config) === JSON.stringify(sourceBefore.config) &&
          sourceAfter.lastSuccessAt?.getTime() === sourceBefore.lastSuccessAt?.getTime(),
      );
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ---------- Provas 9 a 12: PNCP (servidor falso) ----------

// Órgão e cidade de mentira, criados dentro da transação da prova. Barra
// Mansa fica desligada dentro da transação, para a prova não tocar nos
// dados reais nem consultar a "fonte" pelos órgãos de verdade.
const PNCP_CNPJ = "99999999000199";
const PNCP_IBGE = "9999999";
// CPF de exemplo (dígitos verificadores válidos, não é de ninguém conhecido).
const TEST_CPF = "52998224725";
const TEST_CPF_MASKED = "***.982.247-**";
// Outro CPF que, mascarado, fica igual ao primeiro.
const OTHER_CPF = "00098224700";
const TEST_USER = "USUARIO DA PROVA";

type FakePncp = {
  licitacoes: Record<string, unknown>[];
  atas: Record<string, unknown>[];
  contratos: Record<string, unknown>[];
  // Chamado antes de responder; pode esvaziar uma consulta.
  empty: (path: string) => boolean;
  // Status da resposta (200 = normal). Serve para simular erro 500 e bloqueio 403.
  status: (url: URL) => number;
  // Quantas consultas chegaram ao servidor falso (total e por endereço).
  hits: number;
  hitsByPath: Record<string, number>;
};

const fakeProcurement = (seq: number, number: string, processo: string, published: string, extra: Record<string, unknown> = {}) => ({
  numeroControlePNCP: `${PNCP_CNPJ}-1-${String(seq).padStart(6, "0")}/2026`,
  anoCompra: 2026,
  sequencialCompra: seq,
  numeroCompra: number,
  processo,
  modalidadeId: 6,
  modalidadeNome: "Pregão - Eletrônico",
  objetoCompra: `OBJETO DE TESTE ${seq}`,
  situacaoCompraNome: "Divulgada no PNCP",
  valorTotalEstimado: 1000.5,
  valorTotalHomologado: null,
  dataPublicacaoPncp: `${published}T10:00:00`,
  dataAtualizacaoGlobal: `${published}T10:00:00`,
  orgaoEntidade: { cnpj: PNCP_CNPJ, esferaId: "M", razaoSocial: "ORGAO DA PROVA" },
  usuarioNome: TEST_USER,
  ...extra,
});

const fakeContract = (seq: number, number: string, ni: string, name: string, values: [number, number, number], extra: Record<string, unknown> = {}) => ({
  numeroControlePNCP: `${PNCP_CNPJ}-2-${String(seq).padStart(6, "0")}/2026`,
  anoContrato: 2026,
  sequencialContrato: seq,
  numeroContratoEmpenho: number,
  objetoContrato: `CONTRATO DE TESTE ${seq}`,
  niFornecedor: ni,
  nomeRazaoSocialFornecedor: name,
  tipoPessoa: "PE",
  valorInicial: values[0],
  valorGlobal: values[1],
  valorAcumulado: values[2],
  valorParcela: values[0],
  dataAssinatura: "2026-08-01",
  dataVigenciaInicio: "2026-08-01",
  dataVigenciaFim: "2026-10-31",
  dataPublicacaoPncp: "2026-08-05T16:00:16",
  dataAtualizacaoGlobal: "2026-08-05T16:00:17",
  numeroControlePncpCompra: null,
  numeroControlePncpAta: null,
  orgaoEntidade: { cnpj: PNCP_CNPJ, esferaId: "M", razaoSocial: "ORGAO DA PROVA" },
  usuarioNome: TEST_USER,
  ...extra,
});

const ATA_ID = `${PNCP_CNPJ}-1-000006/2026-000001`;
const freshPncp = (): FakePncp => ({
  licitacoes: [
    // O mesmo processo publicado duas vezes, com números diferentes.
    fakeProcurement(5, "035/2026", "1025/2026", "2026-06-29"),
    fakeProcurement(6, "27", "00001025/2026", "2026-07-24", { valorTotalHomologado: 900 }),
    fakeProcurement(7, "001/2026", "200/2026", "2026-03-10", { modalidadeId: 8, modalidadeNome: "Dispensa" }),
    // Órgão municipal que não está no cadastro: tem de ser avisado e não gravado.
    fakeProcurement(1, "9/2026", "9/2026", "2026-02-02", {
      numeroControlePNCP: "88888888000188-1-000001/2026",
      orgaoEntidade: { cnpj: "88888888000188", esferaId: "M", razaoSocial: "ORGAO FORA DO CADASTRO" },
    }),
  ],
  atas: [
    {
      numeroControlePNCPAta: ATA_ID,
      numeroAtaRegistroPreco: "6",
      anoAta: 2026,
      numeroControlePNCPCompra: `${PNCP_CNPJ}-1-000006/2026`,
      cancelado: false,
      dataCancelamento: null,
      dataAssinatura: "2026-07-27",
      vigenciaInicio: "2026-07-28",
      vigenciaFim: "2027-07-28",
      dataPublicacaoPncp: "2026-07-28",
      dataAtualizacaoGlobal: "2026-07-28",
      objetoContratacao: "ATA DE TESTE",
      cnpjOrgao: PNCP_CNPJ,
      usuario: TEST_USER,
    },
  ],
  contratos: [
    fakeContract(1, "033", "11222333000181", "EMPRESA DA PROVA LTDA", [100, 0, 150], {
      numeroControlePncpCompra: `${PNCP_CNPJ}-1-000006/2026`,
      numeroControlePncpAta: ATA_ID,
    }),
    fakeContract(2, "34", TEST_CPF, "FULANA DE TAL DA PROVA", [180, 200, 0], {
      informacaoComplementar: "Contratada inscrita no CPF 529.982.247-25, conforme o processo.",
    }),
    fakeContract(3, "35", OTHER_CPF, "BELTRANO DA PROVA", [50, 0, 0]),
    fakeContract(4, "36", "11222333000181", "EMPRESA DA PROVA LTDA", [0, 0, 0]),
  ],
  empty: () => false,
  status: () => 200,
  hits: 0,
  hitsByPath: {},
});

async function withFakePncp(fn: (state: FakePncp, prepare: (tx: Db) => Promise<{ agencyId: string }>) => Promise<void>): Promise<void> {
  const state = freshPncp();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.hits++;
    state.hitsByPath[url.pathname] = (state.hitsByPath[url.pathname] ?? 0) + 1;
    const status = state.status(url);
    if (status !== 200) {
      res.writeHead(status, { "content-type": "text/plain" }).end("erro simulado");
      return;
    }
    const year = (url.searchParams.get("dataInicial") ?? "").slice(0, 4);
    let data: Record<string, unknown>[] = [];
    if (year === "2026" && !state.empty(url.pathname)) {
      if (url.pathname === "/v1/contratacoes/publicacao" && url.searchParams.get("codigoMunicipioIbge") === PNCP_IBGE) {
        data = state.licitacoes.filter((r) => String(r.modalidadeId) === url.searchParams.get("codigoModalidadeContratacao"));
      } else if (url.pathname === "/v1/atas" && url.searchParams.get("cnpj") === PNCP_CNPJ) {
        data = state.atas;
      } else if (url.pathname === "/v1/contratos" && url.searchParams.get("cnpjOrgao") === PNCP_CNPJ) {
        data = state.contratos;
      }
    }
    // Como o PNCP: sem registros, responde 204, sem corpo.
    if (data.length === 0) {
      res.writeHead(204).end();
      return;
    }
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ data, totalRegistros: data.length, totalPaginas: 1, numeroPagina: 1, paginasRestantes: 0, empty: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const prepare = async (tx: Db) => {
    await tx.municipality.updateMany({ where: { isActive: true }, data: { isActive: false } });
    const city = await tx.municipality.create({
      data: { ibgeCode: PNCP_IBGE, ibgeCode6: "999999", slug: "cidade-da-prova", name: "Cidade da Prova", isActive: true },
    });
    const agency = await tx.agency.create({
      data: { municipalityId: city.id, name: "Órgão da Prova", kind: "prefeitura", cnpj: PNCP_CNPJ },
    });
    const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
    await tx.dataSource.update({ where: { id: source.id }, data: { baseUrl: base, config: {} } });
    return { agencyId: agency.id };
  };
  try {
    await fn(state, prepare);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const pncpRows = async (tx: Db, agencyId: string) => {
  const [procurements, registries, contracts] = await Promise.all([
    tx.procurement.findMany({ where: { agencyId }, include: { records: { orderBy: { pncpId: "asc" } } }, orderBy: { processKey: "asc" } }),
    tx.priceRegistry.findMany({ where: { agencyId } }),
    tx.contract.findMany({ where: { agencyId }, include: { supplier: true }, orderBy: { numberKey: "asc" } }),
  ]);
  return { procurements, registries, contracts };
};

// Banco "com defeito": grava as atas pedidas e falha logo depois.
// O defeito acompanha a transação interna que o coletor abre para cada lote.
function faultyRegistryDb(db: Db, onInsert: () => Promise<void>): Db {
  type Nested = { $transaction?: (run: (inner: Db) => Promise<unknown>, options?: unknown) => Promise<unknown> };
  const wrap = (target: Db): Db =>
    new Proxy(target, {
      get(t, prop, receiver) {
        if (prop === "$transaction") {
          const nested = (t as Nested).$transaction;
          if (typeof nested !== "function") return undefined;
          return (run: (inner: Db) => Promise<unknown>, options?: unknown) => nested.call(t, (inner) => run(wrap(inner)), options);
        }
        if (prop !== "priceRegistry") return Reflect.get(t, prop, receiver);
        return new Proxy(t.priceRegistry, {
          get(model, method, modelReceiver) {
            if (method !== "createMany") return Reflect.get(model, method, modelReceiver);
            return async (args: Parameters<typeof model.createMany>[0]) => {
              await model.createMany(args);
              await onInsert();
              throw new Error("Falha simulada do banco no meio da gravação das atas");
            };
          },
        });
      },
    }) as Db;
  return wrap(db);
}

async function provaPncp(): Promise<void> {
  console.log("\nPROVA 9 · PNCP: CPF e usuário fora de tudo, processo repetido, valores, ata e 2ª rodada (servidor falso, transação desfeita)");
  check('número do contrato: "033/2026" e "33" (ano 2026) viram "33/2026"', numberKeyOf("033/2026", 2026) === "33/2026" && numberKeyOf(" 33 ", 2026) === "33/2026");
  check(
    'processo: "00001025/2026" e "1025/2026" têm a mesma chave; processo vazio ou só com zeros não junta nada',
    processKeyOf("00001025/2026", 2026, "x") === "1025/2026" &&
      processKeyOf("1025/2026", 2026, "x") === "1025/2026" &&
      processKeyOf(null, 2026, "x") === "pncp:x" &&
      processKeyOf("000/2026", 2026, "y") === "pncp:y",
  );
  check(
    "valor atual: acumulado; se zerado, global; se zerado, inicial",
    currentValueOf("150.00", "0.00", "100.00").source === "acumulado" &&
      currentValueOf("0.00", "200.00", "180.00").value === "200.00" &&
      currentValueOf(null, "0.00", "50.00").source === "inicial" &&
      currentValueOf("0.00", "0.00", "0.00").source === "nenhum",
  );
  check("máscara do CPF: só os 6 dígitos do meio ficam (***.123.456-**)", maskCpf("00012345699") === "***.123.456-**");
  let leaked = false;
  try {
    assertSanitized({ data: [{ niFornecedor: TEST_CPF }] }, "prova");
  } catch {
    leaked = true;
  }
  check("a segunda trava interrompe a coleta se um CPF completo sobrar", leaked);

  await withFakePncp(async (state, prepare) => {
    const realLog = console.log;
    const logged: string[] = [];
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      console.log = (...args: unknown[]) => {
        logged.push(args.join(" "));
      };
      let first: RunSummary, second: RunSummary, third: RunSummary;
      try {
        first = await runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER });
        second = await runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER });
        // A "fonte" corrige o valor acumulado do contrato 033.
        state.contratos[0] = { ...state.contratos[0], valorAcumulado: 175, dataAtualizacaoGlobal: "2026-09-01T09:00:00" };
        third = await runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER });
      } finally {
        console.log = realLog;
      }
      const { procurements, registries, contracts } = await pncpRows(tx, agencyId);
      const runIds = [first.runId, second.runId, third.runId];
      const snapshots = await tx.rawSnapshot.findMany({ where: { runId: { in: runIds } } });
      const suppliers = await tx.supplier.findMany({ where: { contracts: { some: { agencyId } } }, orderBy: { supplierKey: "asc" } });
      const runs = await tx.collectionRun.findMany({ where: { id: { in: runIds } } });
      const everything = JSON.stringify([procurements, registries, contracts, suppliers, snapshots, runs]) + logged.join("\n");
      const stored = JSON.stringify(snapshots);

      check("a primeira rodada terminou com sucesso", first.status === "success", first.message ?? "");
      check(
        "o CPF completo não aparece em log, resposta guardada nem tabela",
        !everything.includes(TEST_CPF) && !everything.includes(OTHER_CPF) && !everything.includes("529.982.247-25"),
      );
      check("o que fica guardado na resposta bruta é o CPF mascarado", stored.includes(TEST_CPF_MASKED) && stored.includes("CPF ***.982.247-**"));
      check("o nome do usuário que publicou não aparece em lugar nenhum", !everything.includes(TEST_USER) && !/"usuario/i.test(stored));
      check(
        "o log diz quantos CPFs foram mascarados e quantos campos de usuário saíram",
        logged.some((l) => l.includes("3 CPF(s) mascarado(s)") && l.includes("9 campo(s) de usuário")),
      );

      const natal = procurements.find((p) => p.processKey === "1025/2026");
      check("3 registros de licitação viraram 2 licitações", procurements.length === 2 && procurements.reduce((n, p) => n + p.records.length, 0) === 3);
      check(
        'o processo 1025/2026 é UMA licitação com 2 registros ("035/2026" e "27")',
        natal?.records.length === 2 && natal.records.map((r) => r.number).join(",") === "035/2026,27",
      );
      check('a licitação mostra os dados do registro publicado por último ("27")', natal?.number === "27" && natal.processNumber === "00001025/2026");
      check(
        "o órgão fora do cadastro foi avisado e não gravado",
        logged.some((l) => l.includes("88888888000188")) && !JSON.stringify(procurements).includes("88888888000188"),
      );

      const ata = registries[0];
      check("a ata 6/2026 foi gravada e ligada à licitação do processo 1025/2026", registries.length === 1 && ata.number === "6" && ata.procurementId === natal?.id);
      check("o endereço público da ata segue o modelo conferido", ata?.sourceUrl === `https://pncp.gov.br/app/atas/${PNCP_CNPJ}/2026/6/1`);

      const byKey = new Map(contracts.map((c) => [c.numberKey, c]));
      const c33 = byKey.get("33/2026");
      check("4 contratos gravados", contracts.length === 4);
      check(
        "contrato 033: ligado à licitação e à ata, com a modalidade da licitação",
        c33?.procurementId === natal?.id && c33?.priceRegistryId === ata?.id && c33?.modality === "Pregão - Eletrônico",
      );
      check(
        "valores: 175.00 (acumulado, já corrigido), 200.00 (global), 50.00 (inicial) e 0.00",
        c33?.currentValue.toFixed(2) === "175.00" &&
          c33.initialValue.toFixed(2) === "100.00" &&
          byKey.get("34/2026")?.currentValue.toFixed(2) === "200.00" &&
          byKey.get("35/2026")?.currentValue.toFixed(2) === "50.00" &&
          byKey.get("36/2026")?.currentValue.toFixed(2) === "0.00",
      );
      check('nenhum contrato tem situação: o coletor não afirma "ativo" nem "encerrado"', contracts.every((c) => c.status === null));
      check("a data do fim da vigência fica guardada, para a tela dizer só o fato", c33?.endsAt?.toISOString().slice(0, 10) === "2026-10-31");
      check(
        "3 fornecedores: 1 empresa (CNPJ) e 2 pessoas com o MESMO CPF mascarado, sem se misturar",
        suppliers.length === 3 &&
          suppliers.filter((s) => s.isCompany && s.document === "11222333000181").length === 1 &&
          suppliers.filter((s) => !s.isCompany && s.document === TEST_CPF_MASKED).length === 2,
      );
      check(
        "segunda rodada: nada novo (0 gravados, 0 alterados, 0 respostas brutas novas)",
        second.status === "success" && second.itemsUpserted === 0 && second.itemsChanged === 0 && second.snapshotsSaved === 0,
        `${second.itemsUpserted} gravados, ${second.snapshotsSaved} respostas`,
      );
      const logs = await tx.changeLog.findMany({ where: { runId: third.runId } });
      console.log(`    change_logs da 3ª rodada: ${JSON.stringify(logs.map((l) => ({ entity: l.entity, before: l.before, after: l.after })))}`);
      check(
        "valor corrigido na fonte gera 1 ChangeLog (150.00 -> 175.00)",
        third.itemsChanged === 1 &&
          logs.length === 1 &&
          logs[0].entity === "contracts" &&
          (logs[0].before as { currentValue?: string })?.currentValue === "150.00" &&
          (logs[0].after as { currentValue?: string })?.currentValue === "175.00",
      );

      // Trava do banco: fornecedor com CPF completo é recusado.
      let refused = 0;
      for (const document of [TEST_CPF, "529.982.247-25"]) {
        try {
          await tx.$executeRaw`SAVEPOINT trava_cpf`;
          await tx.supplier.create({ data: { supplierKey: `prova:${document}`, document, isCompany: false, name: "PROVA" } });
        } catch {
          refused++;
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT trava_cpf`;
        }
      }
      check("o banco recusa fornecedor com CPF completo (com ou sem pontuação)", refused === 2);
    });
  });
}

async function provaPncpFalhaNoMeio(): Promise<void> {
  console.log("\nPROVA 10 · PNCP: carga que falha no meio não deixa dado pela metade (servidor falso, transação desfeita)");

  // 10a. Um valor fora do formato no último contrato.
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      const good = state.contratos[3];
      state.contratos[3] = { ...good, valorInicial: "1.234,56" };
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      console.log(`    10a · mensagem da rodada: ${run.message}`);
      const rows = await pncpRows(tx, agencyId);
      check("10a · valor fora do formato em 1 contrato: a rodada falha", run.status === "failed" && (run.message ?? "").includes("fora do formato"));
      check(
        "10a · nada foi gravado: nem licitações, nem atas, nem os contratos certos",
        rows.procurements.length + rows.registries.length + rows.contracts.length === 0,
      );
      check("10a · as respostas brutas ficaram guardadas", (await tx.rawSnapshot.count({ where: { runId: run.runId } })) > 0);
      state.contratos[3] = good;
      const retry = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const after = await pncpRows(tx, agencyId);
      check(
        "10a · com o valor certo, a rodada seguinte grava tudo (2 licitações, 1 ata, 4 contratos)",
        retry.status === "success" && after.procurements.length === 2 && after.registries.length === 1 && after.contracts.length === 4,
      );
    });
  });

  // 10b. O banco falha no meio da gravação do lote das atas.
  await withFakePncp(async (_state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      let insertedBeforeFailure = 0;
      const faulty = faultyRegistryDb(tx, async () => {
        insertedBeforeFailure = await tx.priceRegistry.count({ where: { agencyId } });
      });
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: faulty, http: localHttp(), trigger: TEST_TRIGGER }));
      console.log(`    10b · mensagem da rodada: ${run.message}`);
      const rows = await pncpRows(tx, agencyId);
      const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      check("10b · a rodada falha com o erro do banco", run.status === "failed" && (run.message ?? "").includes("Falha simulada"));
      check("10b · a ata chegou a ser inserida antes da falha", insertedBeforeFailure === 1, `${insertedBeforeFailure} linha`);
      check("10b · o lote das atas foi desfeito inteiro: 0 atas", rows.registries.length === 0);
      check(
        "10b · o lote das licitações, gravado antes, ficou inteiro (2 licitações, 3 registros)",
        rows.procurements.length === 2 && rows.procurements.reduce((n, p) => n + p.records.length, 0) === 3,
      );
      check("10b · os contratos não foram gravados (a carga parou)", rows.contracts.length === 0);
      check("10b · nenhuma parte foi marcada como baixada", Object.keys((source.config as { parts?: object }).parts ?? {}).length === 0);

      const before = JSON.stringify(rows.procurements);
      const retry = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const after = await pncpRows(tx, agencyId);
      check(
        "10b · a rodada seguinte completa a carga sem duplicar nem alterar as licitações",
        retry.status === "success" &&
          JSON.stringify(after.procurements) === before &&
          after.registries.length === 1 &&
          after.contracts.length === 4 &&
          retry.itemsUpserted === 5,
        `${retry.itemsUpserted} linhas gravadas`,
      );
    });
  });
}

async function provaPncpSuspeita(): Promise<void> {
  console.log('\nPROVA 11 · PNCP: "suspicious" de uma parte só e --simular-vazio (transação desfeita)');
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      const first = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const before = await pncpRows(tx, agencyId);
      const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      const partKey = `contratos:${PNCP_CNPJ}:2026`;
      const partsBefore = (sourceBefore.config as { parts: Record<string, number> }).parts;

      // Os contratos voltam vazios; uma licitação volta com o valor corrigido.
      state.empty = (path) => path === "/v1/contratos";
      state.licitacoes[2] = { ...state.licitacoes[2], valorTotalEstimado: 2000 };
      const second = await quiet(() =>
        runCollector(pncp, { force: true, simulateEmpty: false }, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }),
      );
      console.log(`    mensagem da rodada: ${second.message}`);
      const after = await pncpRows(tx, agencyId);
      const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      const logs = await tx.changeLog.findMany({ where: { runId: second.runId } });

      check("a primeira rodada gravou os 4 contratos", first.status === "success" && before.contracts.length === 4);
      check('a segunda rodada ficou "suspicious"', second.status === "suspicious");
      check(
        "a mensagem cita os contratos de 2026 e só eles",
        (second.message ?? "").includes("contratos de 2026") && ((second.message ?? "").match(/ de 20\d{2} /g) ?? []).length === 1,
      );
      check("os 4 contratos ficaram idênticos", JSON.stringify(after.contracts) === JSON.stringify(before.contracts));
      check("nenhum contrato foi dado como sumido da fonte", !logs.some((l) => l.changeType === "removed_from_source"));
      check(
        "o resto da coleta foi gravado: licitação corrigida, com 1 ChangeLog (1000.50 -> 2000.00)",
        second.itemsChanged === 1 &&
          logs.length === 1 &&
          logs[0].entity === "procurement_records" &&
          (logs[0].before as { estimatedValue?: string })?.estimatedValue === "1000.50" &&
          (logs[0].after as { estimatedValue?: string })?.estimatedValue === "2000.00",
      );
      check(
        "a contagem guardada dos contratos de 2026 não mudou (continua 4)",
        partsBefore[partKey] === 4 && (sourceAfter.config as { parts: Record<string, number> }).parts[partKey] === 4,
      );
      check("a data do último sucesso da fonte não mudou", sourceAfter.lastSuccessAt?.getTime() === sourceBefore.lastSuccessAt?.getTime());
    });
  });

  // --simular-vazio sobre os dados reais: nenhuma requisição, nada muda.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (() => {
    networkCalls++;
    throw new Error("Prova 11: tentativa de acessar a rede");
  }) as typeof fetch;
  try {
    await rolledBack(async (tx) => {
      const fingerprint = async () =>
        JSON.stringify([
          await tx.contract.findMany({ select: { id: true, currentValue: true, recordHash: true, collectedAt: true }, orderBy: { id: "asc" } }),
          await tx.procurementRecord.count(),
          await tx.priceRegistry.count(),
          await tx.supplier.count(),
        ]);
      const before = await fingerprint();
      const countsBefore = await counts(tx);
      const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      // Igual ao comando: pnpm collect --source=pncp --simular-vazio
      const run = await quiet(() => runCollector(pncp, { force: false, simulateEmpty: true }, { db: tx }));
      console.log(`    --simular-vazio · mensagem da rodada: ${run.message}`);
      const stored = await tx.collectionRun.findUniqueOrThrow({ where: { id: run.runId } });
      const countsAfter = await counts(tx);
      const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      check("--simular-vazio · havia dados reais do PNCP para proteger", countsBefore.contracts > 0, `${countsBefore.contracts} contratos`);
      check("--simular-vazio · nenhuma requisição saiu do computador", networkCalls === 0);
      check('--simular-vazio · a rodada ficou "suspicious" e marcada como teste', run.status === "suspicious" && stored.trigger === TEST_TRIGGER);
      check("--simular-vazio · nenhuma linha criada, alterada ou apagada", (await fingerprint()) === before && run.itemsUpserted === 0);
      check(
        "--simular-vazio · nenhuma resposta bruta nem ChangeLog novo; a fonte ficou igual",
        countsAfter.snapshots === countsBefore.snapshots &&
          countsAfter.changeLogs === countsBefore.changeLogs &&
          JSON.stringify(sourceAfter.config) === JSON.stringify(sourceBefore.config) &&
          sourceAfter.lastSuccessAt?.getTime() === sourceBefore.lastSuccessAt?.getTime(),
      );
    });
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function provaPncpBoletim(): Promise<void> {
  console.log("\nPROVA 12 · PNCP: contrato que veio do Boletim é completado, não duplicado (servidor falso, transação desfeita)");
  await withFakePncp(async (_state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      // Um contrato "033/2026" que entrou só pelo Boletim: sem pncpId, com documento.
      const document = await tx.sourceDocument.create({
        data: {
          title: "Boletim de teste",
          sourcePageUrl: "https://exemplo.invalid/boletim",
          storagePath: `prova/boletim-${Date.now()}.pdf`,
          mimeType: "application/pdf",
          sizeBytes: 1,
          sha256: "0".repeat(64),
          containsPersonalData: true,
          collectedAt: new Date(),
          obtainedByKind: "person",
          obtainedByName: "prova",
        },
      });
      const supplier = await tx.supplier.create({ data: { supplierKey: "11222333000181", document: "11222333000181", name: "EMPRESA DA PROVA LTDA" } });
      const fromBoletim = await tx.contract.create({
        data: {
          agencyId,
          supplierId: supplier.id,
          number: "033/2026",
          numberKey: numberKeyOf("033/2026", 2026),
          object: "Extrato publicado no Boletim",
          initialValue: "100.00",
          currentValue: "100.00",
          sourceUrl: "https://exemplo.invalid/boletim",
          collectedAt: new Date(),
          recordHash: "boletim",
          confidence: "extracted_from_document",
          documentId: document.id,
        },
      });

      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: localHttp(), trigger: TEST_TRIGGER }));
      const contracts = await tx.contract.findMany({ where: { agencyId } });
      const merged = await tx.contract.findUniqueOrThrow({ where: { id: fromBoletim.id } });
      const logs = await tx.changeLog.findMany({ where: { runId: run.runId, entity: "contracts" } });
      console.log(`    change_logs: ${JSON.stringify(logs.map((l) => ({ before: l.before, after: l.after })))}`);
      check("a rodada terminou com sucesso", run.status === "success", run.message ?? "");
      check("continuam 4 contratos: o do Boletim não foi duplicado", contracts.length === 4, `${contracts.length} contratos`);
      check("o MESMO registro ganhou o identificador do PNCP", merged.pncpId === `${PNCP_CNPJ}-2-000001/2026`);
      check("o documento do Boletim continua ligado a ele", merged.documentId === document.id);
      check("os dados passaram a ser os do PNCP (valor atual 150.00)", merged.currentValue.toFixed(2) === "150.00" && merged.recordHash !== "boletim");
      check(
        "a junção ficou registrada em 1 ChangeLog (sem PNCP -> com PNCP)",
        logs.length === 1 &&
          (logs[0].before as { pncpId?: unknown })?.pncpId === null &&
          (logs[0].after as { pncpId?: unknown })?.pncpId === merged.pncpId,
      );

      // Trava do banco: contrato sem PNCP e sem documento é recusado.
      let refused = false;
      try {
        await tx.$executeRaw`SAVEPOINT trava_contrato`;
        await tx.contract.update({ where: { id: merged.id }, data: { pncpId: null, documentId: null } });
      } catch {
        refused = true;
        await tx.$executeRaw`ROLLBACK TO SAVEPOINT trava_contrato`;
      }
      check("o banco continua recusando contrato sem PNCP e sem documento", refused);
    });
  });
}

// ---------- Prova 13: SICONFI e IBGE, erro de formato não grava nada ----------

async function provaFormatoSiconfiIbge(): Promise<void> {
  console.log("\nPROVA 13 · SICONFI e IBGE: erro de formato no meio da carga não grava nada (transação desfeita)");

  // SICONFI: o RREO do 4º bimestre de 2026 é "reenviado" e o ÚLTIMO anexo
  // (Anexo 03) vem com um valor que não é número. O Anexo 02, lido antes,
  // tem um valor diferente do banco: se ele fosse gravado, a prova veria.
  await rolledBack(async (tx) => {
    const row = await tx.fiscalEntry.findFirstOrThrow({
      where: {
        year: 2026,
        period: 4,
        reportType: "rreo",
        annex: "RREO-Anexo 02",
        accountName: "Desporto e Lazer",
        columnName: { startsWith: "DOTAÇÃO ATUALIZADA" },
        municipality: { slug: "barra-mansa" },
      },
      include: { municipality: true },
    });
    const real = row.amount.toFixed(2);
    await tx.fiscalEntry.update({ where: { id: row.id }, data: { amount: "1.00" } });
    const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "siconfi" } });
    const config = source.config as { deliveries: Record<string, string> };
    const deliveryKey = `${row.municipality.ibgeCode}:rreo:2026:4`;
    const { [deliveryKey]: forgotten, ...deliveries } = config.deliveries;
    await tx.dataSource.update({ where: { id: source.id }, data: { config: { ...config, deliveries } } });

    const snapshot = await tx.rawSnapshot.findFirstOrThrow({
      where: { externalId: `siconfi:${deliveryKey}:RREO-Anexo 03` },
      orderBy: { collectedAt: "desc" },
    });
    const payload = snapshot.payload as { items: { valor: unknown }[] };
    const broken = JSON.stringify({
      ...payload,
      items: payload.items.map((item, i) => (i === 0 ? { ...item, valor: "1.234,56" } : item)),
    });
    const http = replayHttp(tx, (url) => (url === snapshot.url ? broken : null));
    const run = await quiet(() => runCollector(siconfi, OPTIONS, { db: tx, http, trigger: TEST_TRIGGER }));
    console.log(`    SICONFI · mensagem da rodada: ${run.message}`);
    const after = await tx.fiscalEntry.findUniqueOrThrow({ where: { id: row.id } });
    const sourceAfter = await tx.dataSource.findUniqueOrThrow({ where: { slug: "siconfi" } });
    check("SICONFI · valor que não é número no 3º anexo: a rodada falha", run.status === "failed" && (run.message ?? "").includes("fora do formato"));
    check("SICONFI · o Anexo 02, lido antes, NÃO foi gravado (o valor trocado continua 1.00)", after.amount.toFixed(2) === "1.00", after.amount.toFixed(2));
    check(
      "SICONFI · nenhum ChangeLog e a entrega não foi marcada como vista",
      (await tx.changeLog.count({ where: { runId: run.runId } })) === 0 &&
        forgotten !== undefined &&
        (sourceAfter.config as { deliveries: Record<string, string> }).deliveries[deliveryKey] === undefined,
    );
    // A "fonte" volta a responder certo (a resposta original do Anexo 03).
    const fixed = replayHttp(tx, (url) => (url === snapshot.url ? JSON.stringify(payload) : null));
    const retry = await quiet(() => runCollector(siconfi, OPTIONS, { db: tx, http: fixed, trigger: TEST_TRIGGER }));
    const rewritten = (await tx.fiscalEntry.findUniqueOrThrow({ where: { id: row.id } })).amount.toFixed(2);
    check("SICONFI · com a resposta certa, a rodada seguinte grava e o valor volta ao da fonte", retry.status === "success" && rewritten === real, rewritten);
  });

  // IBGE: a última consulta (PIB per capita) vem fora do formato.
  await rolledBack(async (tx) => {
    const row = await tx.indicatorValue.findFirstOrThrow({
      where: { year: 2026, indicator: { slug: "populacao_estimada" }, municipality: { slug: "barra-mansa" } },
    });
    await tx.indicatorValue.update({ where: { id: row.id }, data: { value: "999" } });
    const http = replayHttp(tx, (url) => (url.includes("/pesquisas/38/") ? '{"erro":"fora do formato"}' : null));
    const run = await quiet(() => runCollector(ibge, OPTIONS, { db: tx, http, trigger: TEST_TRIGGER }));
    console.log(`    IBGE · mensagem da rodada: ${run.message}`);
    const after = await tx.indicatorValue.findUniqueOrThrow({ where: { id: row.id } });
    check("IBGE · resposta fora do formato na última consulta: a rodada falha", run.status === "failed" && (run.message ?? "").includes("fora do formato"));
    check("IBGE · a população, lida antes, NÃO foi gravada (o valor trocado continua 999)", after.value.toFixed(4) === "999.0000", after.value.toFixed(4));
    check("IBGE · nenhum ChangeLog", (await tx.changeLog.count({ where: { runId: run.runId } })) === 0);
  });
}

// ---------- Execução ----------

// ---------- Provas 14 a 17: coleta automática ----------

// Como o localHttp, mas se comporta como o cliente de verdade DEPOIS das
// novas tentativas: resposta que não é 2xx vira HttpError com o status.
// (As novas tentativas em si são conferidas na prova 1.)
function strictLocalHttp(): HttpClient {
  const inner = localHttp();
  return {
    get requestCount() {
      return inner.requestCount;
    },
    async get(url, headers = {}) {
      const response = await inner.get(url, headers);
      if (response.status < 200 || response.status >= 300) {
        throw new HttpError(`A fonte respondeu ${response.status} para ${url}`, response.status);
      }
      return response;
    },
  };
}

const removedCount = (tx: Db, runIds: string[]) =>
  tx.changeLog.count({ where: { runId: { in: runIds }, changeType: "removed_from_source" } });

async function provaPartePendente(): Promise<void> {
  console.log("\nPROVA 14 · Parte que a fonte não entrega fica pendente e é retomada (servidores falsos, transação desfeita)");

  // 14a. PNCP: os contratos de 2026 respondem erro 500.
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      const sourceBefore = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      state.status = (url) => (url.pathname === "/v1/contratos" && url.searchParams.get("dataInicial") === "20260101" ? 500 : 200);
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      console.log(`    14a · mensagem da rodada: ${run.message}`);
      const rows = await pncpRows(tx, agencyId);
      const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      const parts = (source.config as { parts?: Record<string, number> }).parts ?? {};
      const pendingKey = `contratos:${PNCP_CNPJ}:2026`;
      check("14a · erro 500 em uma parte: a rodada fica \"partial\" (não \"failed\")", run.status === "partial" && run.failureKind === "transient");
      check("14a · só aquela parte ficou pendente", run.pendingParts.length === 1 && run.pendingParts[0] === pendingKey, run.pendingParts.join(", "));
      check(
        "14a · o que veio foi gravado inteiro (2 licitações com 3 registros, 1 ata); nenhum contrato",
        rows.procurements.length === 2 && rows.procurements.reduce((n, p) => n + p.records.length, 0) === 3 && rows.registries.length === 1 && rows.contracts.length === 0,
      );
      check("14a · a parte pendente não foi marcada como baixada; as outras, sim", parts[pendingKey] === undefined && Object.keys(parts).length > 0);
      check("14a · nenhum \"sumiu da fonte\" foi registrado", (await removedCount(tx, [run.runId])) === 0);
      check("14a · rodada \"partial\" não muda a data do último sucesso", String(source.lastSuccessAt) === String(sourceBefore.lastSuccessAt));
      check("14a · as respostas das partes que vieram ficaram guardadas", (await tx.rawSnapshot.count({ where: { runId: run.runId } })) > 0);

      state.status = () => 200;
      const retry = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      const after = await pncpRows(tx, agencyId);
      const linked = after.contracts.find((c) => c.numberKey === "33/2026");
      check(
        "14a · a rodada seguinte retoma: 4 contratos gravados, sem duplicar licitações nem atas",
        retry.status === "success" && retry.pendingParts.length === 0 && after.contracts.length === 4 && after.procurements.length === 2 && after.registries.length === 1,
      );
      check("14a · o contrato 33/2026 ficou ligado à licitação e à ata", Boolean(linked?.procurementId) && Boolean(linked?.priceRegistryId));
    });
  });

  // 14b. PNCP, ordem inversa: falta a licitação (modalidade 6); ata e contrato vêm sem ela.
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      state.status = (url) =>
        url.pathname === "/v1/contratacoes/publicacao" && url.searchParams.get("codigoModalidadeContratacao") === "6" && url.searchParams.get("dataInicial") === "20260101" ? 500 : 200;
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      const rows = await pncpRows(tx, agencyId);
      const loose = rows.contracts.find((c) => c.numberKey === "33/2026");
      check(
        "14b · falta a licitação: rodada \"partial\"; ata e contrato gravados ainda sem a ligação",
        run.status === "partial" && rows.registries.length === 1 && rows.registries[0].procurementId === null && rows.contracts.length === 4 && loose?.procurementId === null,
      );
      check("14b · nenhum \"sumiu da fonte\" (o ano não veio inteiro)", (await removedCount(tx, [run.runId])) === 0);
      state.status = () => 200;
      const retry = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      const after = await pncpRows(tx, agencyId);
      const linked = after.contracts.find((c) => c.numberKey === "33/2026");
      check(
        "14b · na rodada seguinte a licitação entra e a ata e o contrato são ligados a ela, sem duplicar",
        retry.status === "success" && after.procurements.length === 2 && after.registries.length === 1 && after.contracts.length === 4 &&
          Boolean(after.registries[0].procurementId) && Boolean(linked?.procurementId),
      );
    });
  });

  // 14c. PNCP: a fonte inteira fora do ar. Depois de 5 partes seguidas, para de pedir.
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      state.status = () => 503;
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      const rows = await pncpRows(tx, agencyId);
      check("14c · fonte fora do ar: rodada \"failed\", falha passageira, nada gravado", run.status === "failed" && run.failureKind === "transient" && rows.procurements.length + rows.registries.length + rows.contracts.length === 0);
      check(`14c · depois de ${MAX_CONSECUTIVE_PENDING} partes seguidas sem resposta, nenhuma outra consulta é feita`, state.hits === MAX_CONSECUTIVE_PENDING && run.pendingParts.length > MAX_CONSECUTIVE_PENDING, `${state.hits} consultas, ${run.pendingParts.length} partes pendentes`);
    });
  });

  // 14d. CGU: agosto responde erro 500.
  await withFakeCgu(async (_months, prepare, control) => {
    await rolledBack(async (tx) => {
      await prepare(tx);
      control.status = (url) => (url.pathname === "/despesas/transferencias" && url.searchParams.get("mesAno") === "202608" ? 500 : 200);
      const run = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      const [july, august, september] = await Promise.all(TEST_MONTHS.map((m) => rowsOfMonth(tx, m)));
      const done = await monthsConfig(tx);
      const augustKeys = Object.keys(done).filter((k) => k.startsWith("transferencias:") && k.endsWith(":202608"));
      check("14d · CGU, erro 500 em agosto: rodada \"partial\", só agosto pendente", run.status === "partial" && run.pendingParts.length === 1 && run.pendingParts[0].endsWith(":202608"), run.pendingParts.join(", "));
      check("14d · julho e setembro gravados inteiros (2 + 2 linhas); agosto sem nenhuma", july.length === 2 && september.length === 2 && august.length === 0);
      check("14d · agosto não foi marcado como baixado", augustKeys.length === 0);
      control.status = () => 200;
      const retry = await quiet(() => runCollector(cgu, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      check(
        "14d · a rodada seguinte completa agosto (6 linhas no total) sem alterar julho",
        retry.status === "success" && (await tx.federalTransfer.count()) === 6 && JSON.stringify(await rowsOfMonth(tx, "202607")) === JSON.stringify(july),
      );
    });
  });
}

async function provaBloqueio(): Promise<void> {
  console.log("\nPROVA 15 · Bloqueio (403): a coleta para, a fonte é desligada e ninguém tenta de novo (servidor falso, transação desfeita)");
  await withFakePncp(async (state, prepare) => {
    await rolledBack(async (tx) => {
      const { agencyId } = await prepare(tx);
      // As licitações respondem; a primeira consulta de atas responde 403.
      state.status = (url) => (url.pathname === "/v1/atas" ? 403 : 200);
      const run = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "manual" }));
      console.log(`    15 · mensagem da rodada: ${run.message}`);
      const hitsAtBlock = state.hits;
      const atasHits = state.hitsByPath["/v1/atas"] ?? 0;
      const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "pncp" } });
      const blocked = (source.config as { blocked?: { at?: string; reason?: string; runId?: string } }).blocked;
      const rows = await pncpRows(tx, agencyId);
      check("15 · resposta 403: a rodada falha como BLOQUEIO", run.status === "failed" && run.failureKind === "blocked");
      check("15 · a coleta parou na hora: 1 só consulta ao endereço bloqueado e nenhuma depois", atasHits === 1 && (state.hitsByPath["/v1/contratos"] ?? 0) === 0, `${atasHits} consulta(s) de atas`);
      check("15 · nada foi gravado nas tabelas", rows.procurements.length + rows.registries.length + rows.contracts.length === 0);
      check("15 · a fonte foi desligada (is_active = false), com data, execução e motivo", source.isActive === false && Boolean(blocked?.at) && blocked?.runId === run.runId && (blocked?.reason ?? "").includes("403"));
      check("15 · bloqueio vira aviso na hora", verdictOf(run, 1).alert === true);

      // A agenda roda de novo no dia seguinte: a fonte desligada não é acessada.
      state.status = () => 200;
      const runsBefore = await tx.collectionRun.count();
      const next = await quiet(() => runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: "cron" }));
      check("15 · rodada seguinte: fonte desligada, NENHUMA consulta e nenhuma execução criada", next.status === "skipped" && state.hits === hitsAtBlock && (await tx.collectionRun.count()) === runsBefore);
      check("15 · fonte desligada não gera aviso repetido", verdictOf(next, 0).alert === false);
      const health = await sourcesHealth(tx, ["pncp"]);
      check("15 · o Vigia mostra a fonte como \"desligada por bloqueio\", sem aviso", health[0]?.state === "blocked");
    });
  });
}

async function provaAvisos(): Promise<void> {
  console.log("\nPROVA 16 · Avisos: 3 rodadas seguidas sem sucesso e fonte parada (transação desfeita)");
  const transient = (status: "failed" | "partial"): RunSummary => ({
    runId: "x", status, failureKind: "transient", itemsFetched: 0, itemsUpserted: 0, itemsChanged: 0, snapshotsSaved: 0, requests: 1, pendingParts: ["p"], message: null,
  });
  await rolledBack(async (tx) => {
    const source = await tx.dataSource.findUniqueOrThrow({ where: { slug: "ibge" } });
    check("16 · ponto de partida: a última rodada do IBGE foi um sucesso (0 sem sucesso)", (await runsWithoutSuccess(tx, source.id)) === 0);
    const base = Date.now();
    const add = (status: "failed" | "partial" | "success" | "suspicious", trigger: string, n: number) =>
      tx.collectionRun.create({ data: { sourceId: source.id, status, trigger, startedAt: new Date(base + n * 1000), finishedAt: new Date(base + n * 1000 + 1) } });

    await add("failed", "cron", 1);
    const one = await runsWithoutSuccess(tx, source.id);
    check("16 · 1ª falha passageira: sem aviso (job verde, com alerta amarelo)", one === 1 && verdictOf(transient("failed"), one).alert === false);
    await add("partial", "cron", 2);
    const two = await runsWithoutSuccess(tx, source.id);
    check("16 · 2ª rodada seguida sem sucesso (\"partial\"): ainda sem aviso", two === 2 && verdictOf(transient("partial"), two).alert === false);
    await add("failed", TEST_TRIGGER, 3);
    check("16 · rodada de teste não entra na conta", (await runsWithoutSuccess(tx, source.id)) === 2);
    await add("failed", "cron", 4);
    const three = await runsWithoutSuccess(tx, source.id);
    check("16 · 3ª rodada seguida sem sucesso: AVISO (job vermelho)", three === 3 && verdictOf(transient("failed"), three).alert === true);
    await add("success", "cron", 5);
    check("16 · um sucesso zera a conta", (await runsWithoutSuccess(tx, source.id)) === 0);

    check("16 · \"suspicious\" vira aviso na hora", verdictOf({ ...transient("failed"), status: "suspicious", failureKind: null }, 1).alert === true);
    check("16 · erro de formato ou do banco vira aviso na hora", verdictOf({ ...transient("failed"), failureKind: "error" }, 1).alert === true);

    // Vigia: fonte parada há mais que o dobro do intervalo.
    check(
      "16 · intervalo lido da agenda: diária = 24 h, semanal = 168 h, mensal = 744 h, a cada 6 h = 6 h",
      intervalHours("17 4 * * *") === 24 && intervalHours("23 7 * * 3") === 168 && intervalHours("0 6 5 * *") === 744 && intervalHours("0 */6 * * *") === 6,
    );
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
    await tx.dataSource.update({ where: { slug: "siconfi" }, data: { schedule: "17 4 * * *", isActive: true, lastSuccessAt: hoursAgo(47) } });
    await tx.dataSource.update({ where: { slug: "pncp" }, data: { schedule: "7 5 * * *", isActive: true, lastSuccessAt: hoursAgo(49) } });
    await tx.dataSource.update({ where: { slug: "ibge" }, data: { schedule: "23 7 * * 4", isActive: true, lastSuccessAt: hoursAgo(24 * 13) } });
    await tx.dataSource.update({ where: { slug: "transparencia_federal" }, data: { schedule: "23 7 * * 3", isActive: true, lastSuccessAt: hoursAgo(24 * 15) } });
    const health = Object.fromEntries((await sourcesHealth(tx, ["siconfi", "pncp", "ibge", "transparencia_federal"])).map((h) => [h.slug, h.state]));
    check("16 · diária parada há 47 h: em dia; há 49 h: PARADA", health.siconfi === "ok" && health.pncp === "stale");
    check("16 · semanal parada há 13 dias: em dia; há 15 dias: PARADA", health.ibge === "ok" && health.transparencia_federal === "stale");
    await tx.dataSource.update({ where: { slug: "pncp" }, data: { isActive: false } });
    check("16 · fonte desligada à mão não gera aviso de parada", (await sourcesHealth(tx, ["pncp"]))[0].state === "off");
  });
}

async function provaFiltroDoLog(): Promise<void> {
  console.log("\nPROVA 17 · Log público: o filtro esconde segredo, endereço do banco, CPF e dados de linha (nada é gravado)");
  const formatted = "529.982.247-25";
  check("17 · CPF só com dígitos é escondido", !redact(`fornecedor ${TEST_CPF} recusado`).includes(TEST_CPF));
  check("17 · CPF formatado é escondido", !redact(`CPF ${formatted}, conforme o processo`).includes(formatted));
  check("17 · o CPF já mascarado continua legível", redact(`documento ${TEST_CPF_MASKED}`).includes(TEST_CPF_MASKED));
  check("17 · CNPJ (14 dígitos) e identificador do PNCP não são confundidos com CPF", redact(`${PNCP_CNPJ}-1-000006/2026`) === `${PNCP_CNPJ}-1-000006/2026`);
  const dbUrl = "postgresql://postgres.abcdefghijklmnopqrst:senha-de-teste@aws-0-sa-east-1.pooler.supabase.com:5432/postgres";
  const hidden = redact(`Can't reach database server at aws-0-sa-east-1.pooler.supabase.com:5432 (user postgres.abcdefghijklmnopqrst) ${dbUrl}`);
  check("17 · URL do banco, servidor e usuário do pooler são escondidos", !/supabase|senha-de-teste|abcdefghijklmnopqrst/.test(hidden), hidden);

  // Erro do banco com os dados da linha: só o tipo e a última linha ficam.
  class PrismaClientKnownRequestError extends Error {
    code = "P2002";
  }
  const dbError = new PrismaClientKnownRequestError(
    `\nInvalid \`tx.supplier.createMany()\` invocation:\n{ data: [ { name: "FULANA DE TAL DA PROVA", document: "${TEST_CPF}" } ] }\n\n` +
      `Unique constraint failed. Key (supplier_key)=(cpf:${TEST_CPF_MASKED}:FULANA DE TAL DA PROVA) already exists.`,
  );
  const summary = errorMessage(dbError);
  console.log(`    17 · como o erro do banco aparece no log: ${summary}`);
  check("17 · erro do banco: nome da pessoa e CPF não vão para o log", !summary.includes("FULANA") && !summary.includes(TEST_CPF) && summary.includes("P2002"));
  check("17 · erro comum (formato da resposta) continua legível", errorMessage(new Error("Resposta do PNCP fora do formato esperado")).includes("fora do formato"));

  // Uma rodada inteira do PNCP com o servidor falso: nada sensível no log.
  await withFakePncp(async (_state, prepare) => {
    await rolledBack(async (tx) => {
      await prepare(tx);
      const lines: string[] = [];
      const realLog = console.log;
      console.log = (...args: unknown[]) => void lines.push(args.join(" "));
      try {
        await runCollector(pncp, OPTIONS, { db: tx, http: strictLocalHttp(), trigger: TEST_TRIGGER });
      } finally {
        console.log = realLog;
      }
      const all = lines.join("\n");
      check(
        "17 · log de uma rodada do PNCP: sem CPF, sem nome de pessoa física, sem usuário, sem URL de banco",
        lines.length > 0 && !all.includes(TEST_CPF) && !all.includes(formatted) && !/FULANA|BELTRANO/.test(all) && !all.includes(TEST_USER) && !/postgres(ql)?:\/\//.test(all),
        `${lines.length} linhas`,
      );
    });
  });
}

async function main(): Promise<void> {
  const before = await counts(prisma);
  console.log(`Banco antes das provas: ${JSON.stringify(before)}`);

  await provaNovasTentativas();
  await provaChangeLogIbge();
  await provaChangeLogSiconfi();
  await provaSuspeitaParcial();
  await provaCgu();
  await provaCguFalhaNoMeio();
  await provaCguMesVazio();
  await provaCguSimularVazio();
  await provaPncp();
  await provaPncpFalhaNoMeio();
  await provaPncpSuspeita();
  await provaPncpBoletim();
  await provaFormatoSiconfiIbge();
  await provaPartePendente();
  await provaBloqueio();
  await provaAvisos();
  await provaFiltroDoLog();

  const after = await counts(prisma);
  console.log(`\nBanco depois das provas: ${JSON.stringify(after)}`);
  check("nada ficou gravado: todas as contagens iguais", JSON.stringify(before) === JSON.stringify(after));
  console.log(failures === 0 ? "\nTODAS AS PROVAS PASSARAM." : `\n${failures} VERIFICAÇÃO(ÕES) FALHARAM.`);
}

main()
  .catch((error) => {
    failures++;
    console.log(`Erro nas provas: ${error instanceof Error ? error.message.replace(/postgres(ql)?:\/\/\S+/gi, "[oculto]") : error}`);
  })
  .then(async () => {
    await prisma.$disconnect();
    process.exitCode = failures === 0 ? 0 : 1;
  });
