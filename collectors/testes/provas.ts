// Provas do motor de coleta. Rodar com: pnpm collect:provas
//
// NADA fica gravado e NENHUMA fonte real é acessada:
// - cada prova que mexe no banco roda dentro de uma transação que é
//   desfeita no fim;
// - as respostas das fontes são as que já estão guardadas em
//   raw_snapshots (ou um servidor falso neste computador).
//
// Precisa de uma carga já feita do IBGE, do SICONFI e da CGU.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "../../lib/prisma";
import { cgu, parseBrl, recipientOf } from "../cgu";
import type { Db } from "../core/db";
import { createHttpClient, HttpError, type HttpClient } from "../core/http";
import { redact } from "../core/log";
import { runCollector, TEST_TRIGGER, type RunSummary } from "../core/runner";
import { ibge } from "../ibge";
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
  const [transfers, fiscal, indicators, values, snapshots, changeLogs, runs] = await Promise.all([
    db.federalTransfer.count(),
    db.fiscalEntry.count(),
    db.indicator.count(),
    db.indicatorValue.count(),
    db.rawSnapshot.count(),
    db.changeLog.count(),
    db.collectionRun.count(),
  ]);
  return { transfers, fiscal, indicators, values, snapshots, changeLogs, runs };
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
  fn: (months: Record<TestMonth, unknown[]>, prepare: (tx: Db) => Promise<void>) => Promise<void>,
): Promise<void> {
  const months = Object.fromEntries(TEST_MONTHS.map((m) => [m, goodMonth(m)])) as Record<TestMonth, unknown[]>;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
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
    await fn(months, prepare);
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

// ---------- Execução ----------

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
