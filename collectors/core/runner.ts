// Executa um coletor do começo ao fim (PRD, fluxo 3):
// cria o CollectionRun, baixa, guarda a resposta bruta, confere se veio
// vazio, normaliza e fecha a execução.
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/prisma";
import type { Db } from "./db";
import { createEmptyHttpClient, createHttpClient, HttpError, type HttpClient } from "./http";
import { errorMessage, log } from "./log";
import { saveSnapshot } from "./snapshot";
import type { CollectOptions, Collector, CollectorContext, RawItem } from "./types";

// Por que a rodada não terminou em "success":
// - transient: a fonte não respondeu (rede, erro 5xx, limite). Costuma passar sozinho.
// - blocked:   a fonte recusou o acesso (403). A fonte é desligada: só volta à mão.
// - error:     resposta fora do formato, erro do banco ou do programa. Pede revisão.
export type FailureKind = "transient" | "blocked" | "error";

export type RunSummary = {
  // Vazio ("") quando a fonte está desligada e nenhuma execução foi criada.
  runId: string;
  status: "success" | "partial" | "failed" | "suspicious" | "skipped";
  failureKind: FailureKind | null;
  itemsFetched: number;
  itemsUpserted: number;
  itemsChanged: number;
  snapshotsSaved: number;
  requests: number;
  // Partes que a fonte não entregou nesta rodada (ficam para a próxima).
  pendingParts: string[];
  message: string | null;
};

// "test" = rodada de teste (--simular-vazio). Fica no histórico, mas não
// conta como "coleta anterior" nem para os alertas de fonte quebrada.
export const TEST_TRIGGER = "test";

// Depois de tantas partes seguidas sem resposta, a fonte é considerada
// fora do ar: as partes que faltam nem são pedidas (ficam pendentes).
export const MAX_CONSECUTIVE_PENDING = 5;

// Só para os testes (collectors/testes/provas.ts): trocar o banco por uma
// transação que será desfeita, e a fonte por respostas preparadas.
export type RunOverrides = { db?: Db; http?: HttpClient; trigger?: string };

const isBlocked = (error: unknown) => error instanceof HttpError && error.status === 403;
// Sem resposta (status null), erro do servidor (5xx) ou limite (429),
// depois de esgotadas as novas tentativas do http.ts.
const isTransient = (error: unknown) =>
  error instanceof HttpError && (error.status === null || error.status >= 500 || error.status === 429);

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export async function runCollector(
  collector: Collector,
  options: CollectOptions,
  overrides: RunOverrides = {},
): Promise<RunSummary> {
  const db: Db = overrides.db ?? prisma;
  const source = await db.dataSource.findUnique({ where: { slug: collector.sourceSlug } });
  if (!source) throw new Error(`Fonte "${collector.sourceSlug}" não está cadastrada (rode o seed).`);

  const summary: RunSummary = {
    runId: "",
    status: "failed",
    failureKind: null,
    itemsFetched: 0,
    itemsUpserted: 0,
    itemsChanged: 0,
    snapshotsSaved: 0,
    requests: 0,
    pendingParts: [],
    message: null,
  };

  // Fonte desligada não é acessada. É o que garante a regra "ao primeiro
  // bloqueio, pare naquela fonte": depois de um 403 a fonte fica desligada
  // e a agenda não tenta de novo até alguém religar.
  if (!source.isActive && !options.includeInactive && !options.simulateEmpty) {
    const blocked = asObject(asObject(source.config).blocked);
    summary.status = "skipped";
    summary.message =
      `A fonte "${source.slug}" está desligada (is_active = false): nada foi acessado.` +
      (blocked.at ? ` Desligada por bloqueio em ${String(blocked.at)}.` : "");
    log(summary.message);
    return summary;
  }

  const trigger = overrides.trigger ?? (options.simulateEmpty ? TEST_TRIGGER : "manual");
  const run = await db.collectionRun.create({ data: { sourceId: source.id, trigger } });
  summary.runId = run.id;
  log(`Execução ${run.id} iniciada: fonte "${source.slug}", intervalo mínimo ${source.minIntervalSeconds} s.`);

  const http =
    overrides.http ??
    (options.simulateEmpty
      ? createEmptyHttpClient()
      : createHttpClient(source.minIntervalSeconds, log));

  // Respostas brutas já guardadas nesta rodada (as de cada parte são
  // guardadas assim que chegam: o que foi baixado não se perde).
  const saved = new Set<RawItem>();
  const keep = async (items: RawItem[]) => {
    if (options.simulateEmpty) return;
    for (const item of items) {
      if (saved.has(item)) continue;
      const outcome = await saveSnapshot(db, run.id, source.slug, item);
      saved.add(item);
      if (outcome !== "unchanged") summary.snapshotsSaved++;
    }
  };

  let consecutivePending = 0;
  const part: CollectorContext["part"] = async (key, download) => {
    if (consecutivePending >= MAX_CONSECUTIVE_PENDING) {
      summary.pendingParts.push(key);
      return [];
    }
    try {
      const items = await download();
      await keep(items);
      consecutivePending = 0;
      return items;
    } catch (error) {
      if (!isTransient(error)) throw error;
      summary.pendingParts.push(key);
      consecutivePending++;
      log(`  PENDENTE: a parte "${key}" não veio (${errorMessage(error)}). Fica para a próxima rodada.`);
      if (consecutivePending === MAX_CONSECUTIVE_PENDING) {
        log(`  ${MAX_CONSECUTIVE_PENDING} partes seguidas sem resposta: a fonte parece fora do ar. O resto fica pendente, sem novas consultas.`);
      }
      return [];
    }
  };

  const ctx: CollectorContext = { source, runId: run.id, db, http, options, log, part };

  try {
    // 1. Baixa.
    const raw = await collector.fetch(ctx);
    summary.requests = http.requestCount;
    summary.itemsFetched = raw.reduce((sum, item) => sum + item.itemCount, 0);
    log(
      `Baixado: ${raw.length} respostas, ${summary.itemsFetched} itens, ${summary.requests} requisições` +
        (summary.pendingParts.length > 0 ? `, ${summary.pendingParts.length} parte(s) pendente(s).` : "."),
    );

    // 2. Guarda a resposta bruta que ainda não foi guardada
    //    (rodada de teste não guarda: a resposta é falsa).
    await keep(raw);
    if (!options.simulateEmpty) {
      log(`Respostas brutas novas guardadas: ${summary.snapshotsSaved} (as idênticas à última não se repetem).`);
    }

    const previous = await db.collectionRun.findFirst({
      where: { sourceId: source.id, status: "success", trigger: { not: TEST_TRIGGER } },
      orderBy: { startedAt: "desc" },
      select: { itemsFetched: true },
    });
    const pendingNote =
      summary.pendingParts.length > 0
        ? `Partes que a fonte não entregou (ficam para a próxima rodada): ${summary.pendingParts.join("; ")}.`
        : null;

    if (raw.length === 0 && summary.pendingParts.length > 0) {
      // Nenhuma parte veio: a fonte não respondeu. Nada a gravar.
      summary.status = "failed";
      summary.failureKind = "transient";
      summary.message = `A fonte não entregou nenhuma parte. ${pendingNote}`;
    } else if (summary.itemsFetched === 0 && summary.pendingParts.length === 0 && (previous?.itemsFetched ?? 0) > 0) {
      // 3. Veio vazio onde antes vinha dado? Não grava nada.
      summary.status = "suspicious";
      summary.message =
        `Coleta suspeita: 0 itens agora, ${previous?.itemsFetched} na última coleta boa. ` +
        "Nada foi gravado nas tabelas.";
    } else {
      // 4. Normaliza (só as partes que vieram inteiras).
      const result = await collector.normalize(ctx, raw);
      summary.itemsUpserted = result.upserted;
      summary.itemsChanged = result.changed;
      if (result.suspicious.length > 0) {
        summary.status = "suspicious";
        summary.message =
          "Partes que vieram vazias onde já havia dado (não foram tocadas): " +
          result.suspicious.join("; ") +
          (pendingNote ? `. ${pendingNote}` : "");
      } else if (pendingNote) {
        summary.status = "partial";
        summary.failureKind = "transient";
        summary.message = pendingNote;
      } else {
        summary.status = "success";
      }
    }
  } catch (error) {
    summary.status = "failed";
    summary.failureKind = isBlocked(error) ? "blocked" : isTransient(error) ? "transient" : "error";
    summary.message = errorMessage(error);
    summary.requests = http.requestCount;
  }

  // 5. Bloqueio: desliga a fonte, com o motivo. Ninguém tenta de novo.
  if (summary.failureKind === "blocked") {
    const fresh = await db.dataSource.findUniqueOrThrow({ where: { id: source.id } });
    const reason = (summary.message ?? "").slice(0, 300);
    await db.dataSource.update({
      where: { id: source.id },
      data: {
        isActive: false,
        config: {
          ...asObject(fresh.config),
          blocked: { at: new Date().toISOString(), runId: run.id, reason },
        } as Prisma.InputJsonObject,
      },
    });
    summary.message =
      `BLOQUEIO: a fonte recusou o acesso e foi DESLIGADA (is_active = false). ` +
      `Não tente de novo nem contorne: avise a responsável. Motivo: ${reason}`;
  }

  // 6. Fecha a execução.
  const finishedAt = new Date();
  await db.collectionRun.update({
    where: { id: run.id },
    data: {
      status: summary.status as "success" | "partial" | "failed" | "suspicious",
      finishedAt,
      itemsFetched: summary.itemsFetched,
      itemsUpserted: summary.itemsUpserted,
      itemsChanged: summary.itemsChanged,
      errorMessage: summary.message?.slice(0, 2000) ?? null,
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
