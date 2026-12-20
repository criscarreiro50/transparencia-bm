// Envio de arquivos ao Storage do Supabase.
// SOMENTE SERVIDOR: usa a SUPABASE_SERVICE_ROLE_KEY. Nunca importe este
// arquivo em código que roda no navegador.
import { redact } from "./log";

export type Bucket = "documentos" | "documentos-restritos";

function storageBase(): { base: string; key: string } {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!rawUrl || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY não estão definidas no .env.",
    );
  }
  // Usa só o endereço do projeto, mesmo que a variável traga um caminho a mais.
  return { base: `${new URL(rawUrl).origin}/storage/v1`, key };
}

function objectUrl(base: string, bucket: Bucket, path: string): string {
  return `${base}/object/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function failure(action: string, response: Response): Promise<Error> {
  const text = redact((await response.text()).slice(0, 300));
  return new Error(`Storage: falha ao ${action} (HTTP ${response.status}): ${text}`);
}

export async function uploadObject(
  bucket: Bucket,
  path: string,
  body: Buffer,
  mimeType: string,
): Promise<void> {
  const { base, key } = storageBase();
  const response = await fetch(objectUrl(base, bucket, path), {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": mimeType,
      "x-upsert": "false", // nunca sobrescreve um arquivo existente
    },
    body: new Uint8Array(body),
  });
  if (!response.ok) throw await failure("enviar", response);
}

export async function downloadObject(bucket: Bucket, path: string): Promise<Buffer> {
  const { base, key } = storageBase();
  const response = await fetch(objectUrl(base, bucket, path), {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!response.ok) throw await failure("baixar", response);
  return Buffer.from(await response.arrayBuffer());
}

export async function deleteObject(bucket: Bucket, path: string): Promise<void> {
  const { base, key } = storageBase();
  const response = await fetch(objectUrl(base, bucket, path), {
    method: "DELETE",
    headers: { apikey: key, Authorization: `Bearer ${key}` },
  });
  if (!response.ok) throw await failure("apagar", response);
}
