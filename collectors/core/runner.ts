// Executa um coletor do começo ao fim (PRD, fluxo 3):
// cria o CollectionRun, baixa, guarda a resposta bruta, confere se veio
// vazio, normaliza e fecha a execução.
import { prisma } from "../../lib/prisma";
import type { Db } from "./db";
import { createEmptyHttpClient, createHttpClient, type HttpClient } from "./http";
import { errorMessage, log } from "./log";
import { saveSnapshot } from "./snapshot";
import type { CollectOptions, Collector, CollectorContext } from "./types";

export type RunSummary = {
  runId: string;
  status: "success" | "failed" | "suspicious";
  itemsFetched: number;
  itemsUpserted: number;
  itemsChanged: number;
  snapshotsSaved: number;
  requests: number;
  message: string | null;
};

// "test" = rodada de teste (--simular-vazio). Fica no histórico, mas não
// conta como "coleta anterior" nem para os alertas de fonte quebrada.
export const TEST_TRIGGER = "test";

// Só para os testes (collectors/testes/provas.ts): trocar o banco por uma
// transação que será desfeita, e a fonte por respostas preparadas.
export type RunOverrides = { db?: Db; http?: HttpClient; trigger?: string };

export async function runCollector(
  collector: Collector,
  options: CollectOptions,
  overrides: RunOverrides = {},
): Promise<RunSummary> {
  const db: Db = overrides.db ?? prisma;
  const source = await db.dataSource.findUnique({ where: { slug: collector.sourceSlug } });
  if (!source) throw new Error(`Fonte "${collector.sourceSlug}" não está cadastrada (rode o seed).`);

  const trigger = overrides.trigger ?? (options.simulateEmpty ? TEST_TRIGGER : "manual");
  const run = await db.collectionRun.create({ data: { sourceId: source.id, trigger } });
  log(`Execução ${run.id} iniciada: fonte "${source.slug}", intervalo mínimo ${source.minIntervalSeconds} s.`);

  const http =
    overrides.http ??
    (options.simulateEmpty
      ? createEmptyHttpClient()
      : createHttpClient(source.minIntervalSeconds, log));
  const ctx: CollectorContext = { source, runId: run.id, db, http, options, log };

  const summary: RunSummary = {
    runId: run.id,
    status: "failed",
    itemsFetched: 0,
    itemsUpserted: 0,
    itemsChanged: 0,
    snapshotsSaved: 0,
    requests: 0,
    message: null,
  };

  try {
    // 1. Baixa.
    const raw = await collector.fetch(ctx);
    summary.requests = http.requestCount;
    summary.itemsFetched = raw.reduce((sum, item) => sum + item.itemCount, 0);
    log(`Baixado: ${raw.length} respostas, ${summary.itemsFetched} itens, ${summary.requests} requisições.`);

    // 2. Guarda a resposta bruta (rodada de teste não guarda: a resposta é falsa).
    if (!options.simulateEmpty) {
      for (const item of raw) {
        const outcome = await saveSnapshot(db, run.id, source.slug, item);
        if (outcome !== "unchanged") summary.snapshotsSaved++;
      }
      log(`Respostas brutas novas guardadas: ${summary.snapshotsSaved} (as idênticas à última não se repetem).`);
    }

    // 3. Veio vazio onde antes vinha dado? Não grava nada.
    const previous = await db.collectionRun.findFirst({
      where: { sourceId: source.id, status: "success", trigger: { not: TEST_TRIGGER } },
      orderBy: { startedAt: "desc" },
      select: { itemsFetched: true },
    });
    if (summary.itemsFetched === 0 && (previous?.itemsFetched ?? 0) > 0) {
      summary.status = "suspicious";
      summary.message =
        `Coleta suspeita: 0 itens agora, ${previous?.itemsFetched} na última coleta boa. ` +
        "Nada foi gravado nas tabelas.";
    } else {
      // 4. Normaliza.
      const result = await collector.normalize(ctx, raw);
      summary.itemsUpserted = result.upserted;
      summary.itemsChanged = result.changed;
      if (result.suspicious.length > 0) {
        summary.status = "suspicious";
        summary.message =
          "Partes que vieram vazias onde já havia dado (não foram tocadas): " +
          result.suspicious.join("; ");
      } else {
        summary.status = "success";
      }
    }
  } catch (error) {
    summary.status = "failed";
    summary.message = errorMessage(error);
    summary.requests = http.requestCount;
  }

  // 5. Fecha a execução.
  const finishedAt = new Date();
  await db.collectionRun.update({
    where: { id: run.id },
    data: {
      status: summary.status,
      finishedAt,
      itemsFetched: summary.itemsFetched,
      itemsUpserted: summary.itemsUpserted,
      itemsChanged: summary.itemsChanged,
      errorMessage: summary.message,
    },
  });
  if (summary.status === "success") {
    await db.dataSource.update({
      where: { id: source.id },
      data: { lastSuccessAt: finishedAt },
    });
  }

  log(
    `Execução ${run.id} terminou: ${summary.status}. ` +
      `Itens: ${summary.itemsFetched} baixados, ${summary.itemsUpserted} gravados, ` +
      `${summary.itemsChanged} com valor alterado.` +
      (summary.message ? ` ${summary.message}` : ""),
  );
  return summary;
}
