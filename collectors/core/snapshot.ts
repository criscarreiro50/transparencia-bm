// Resposta bruta de cada coleta (RawSnapshot): imutável, nunca apagada.
// - Até 1 MB: o conteúdo fica no banco (e entra no backup).
// - Acima de 1 MB: o arquivo vai para o bucket privado e o banco guarda
//   só o caminho e o SHA-256. ATENÇÃO: o Storage não entra no backup.
// - Resposta idêntica à última do mesmo pedido (mesmo SHA-256) não é
//   guardada de novo.
import { createHash } from "node:crypto";
import { prisma } from "../../lib/prisma";
import { uploadObject } from "./storage";
import type { RawItem } from "./types";

export const MAX_INLINE_BYTES = 1_000_000;

const MIME: Record<RawItem["contentType"], string> = {
  json: "application/json",
  csv: "text/csv",
  pdf: "application/pdf",
  html: "text/html",
};

export function sha256(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

export type SnapshotOutcome = "saved" | "saved_in_storage" | "unchanged";

export async function saveSnapshot(
  runId: string,
  sourceSlug: string,
  item: RawItem,
): Promise<SnapshotOutcome> {
  const hash = sha256(item.body);

  const last = await prisma.rawSnapshot.findFirst({
    where: { externalId: item.externalId },
    orderBy: { collectedAt: "desc" },
    select: { sha256: true },
  });
  if (last?.sha256 === hash) return "unchanged";

  const base = {
    runId,
    externalId: item.externalId,
    url: item.url,
    contentType: item.contentType,
    sha256: hash,
    collectedAt: item.fetchedAt,
  };

  if (item.body.length <= MAX_INLINE_BYTES && item.contentType === "json") {
    await prisma.rawSnapshot.create({
      data: { ...base, payload: JSON.parse(item.body.toString("utf8")) },
    });
    return "saved";
  }
  if (item.body.length <= MAX_INLINE_BYTES && item.contentType !== "pdf") {
    await prisma.rawSnapshot.create({
      data: { ...base, payload: { text: item.body.toString("utf8") } },
    });
    return "saved";
  }

  // Grande (ou binário): vai para o bucket privado.
  const day = item.fetchedAt.toISOString().slice(0, 10);
  const storagePath = `snapshots/${sourceSlug}/${day}/${hash}.${item.contentType}`;
  await uploadObject("documentos-restritos", storagePath, item.body, MIME[item.contentType]);
  await prisma.rawSnapshot.create({ data: { ...base, storagePath } });
  return "saved_in_storage";
}
