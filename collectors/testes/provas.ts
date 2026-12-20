// Provas do motor de coleta. Rodar com: pnpm collect:provas
//
// NADA fica gravado e NENHUMA fonte real é acessada:
// - cada prova que mexe no banco roda dentro de uma transação que é
//   desfeita no fim;
// - as respostas das fontes são as que já estão guardadas em
//   raw_snapshots (ou um servidor falso neste computador).
//
// Precisa de uma carga já feita do IBGE e do SICONFI.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { prisma } from "../../lib/prisma";
import type { Db } from "../core/db";
import { createHttpClient, HttpError, type HttpClient } from "../core/http";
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
  const [fiscal, indicators, values, snapshots, changeLogs, runs] = await Promise.all([
    db.fiscalEntry.count(),
    db.indicator.count(),
    db.indicatorValue.count(),
    db.rawSnapshot.count(),
    db.changeLog.count(),
    db.collectionRun.count(),
  ]);
  return { fiscal, indicators, values, snapshots, changeLogs, runs };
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

// ---------- Execução ----------

async function main(): Promise<void> {
  const before = await counts(prisma);
  console.log(`Banco antes das provas: ${JSON.stringify(before)}`);

  await provaNovasTentativas();
  await provaChangeLogIbge();
  await provaChangeLogSiconfi();
  await provaSuspeitaParcial();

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
