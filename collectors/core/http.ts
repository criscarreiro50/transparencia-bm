// Acesso às fontes: intervalo mínimo entre requisições, identificação do
// projeto e novas tentativas com espera crescente.
// Regras do PRD (2.3, item 5): coleta respeitosa, sem burlar login,
// CAPTCHA ou bloqueio. Resposta 4xx não é tentada de novo.

export const USER_AGENT = "odinheiroenosso-coletor (portal de transparencia; dados publicos)";

const TIMEOUT_MS = 60_000;
// Espera antes de cada nova tentativa: 2 s, 4 s e 8 s (até 3 tentativas extras).
const RETRY_WAITS_MS = [2_000, 4_000, 8_000];

export type HttpResponse = {
  url: string;
  status: number;
  contentType: string;
  body: Buffer;
  fetchedAt: Date;
};

export interface HttpClient {
  get(url: string, headers?: Record<string, string>): Promise<HttpResponse>;
  readonly requestCount: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

export function createHttpClient(minIntervalSeconds: number, log: (m: string) => void): HttpClient {
  const minIntervalMs = Math.max(1, minIntervalSeconds) * 1000;
  let lastRequestAt = 0;
  let requestCount = 0;

  async function once(url: string, headers: Record<string, string>): Promise<HttpResponse> {
    const wait = lastRequestAt + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
    requestCount++;
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json, */*", ...headers },
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = Buffer.from(await response.arrayBuffer());
    return {
      url,
      status: response.status,
      contentType: (response.headers.get("content-type") ?? "").split(";")[0].trim(),
      body,
      fetchedAt: new Date(),
    };
  }

  return {
    get requestCount() {
      return requestCount;
    },
    async get(url, headers = {}) {
      let lastError = "";
      for (let attempt = 0; attempt <= RETRY_WAITS_MS.length; attempt++) {
        if (attempt > 0) {
          const waitMs = RETRY_WAITS_MS[attempt - 1];
          log(`  nova tentativa ${attempt}/${RETRY_WAITS_MS.length} em ${waitMs / 1000} s (${lastError})`);
          await sleep(waitMs);
        }
        try {
          const response = await once(url, headers);
          if (response.status >= 200 && response.status < 300) return response;
          lastError = `HTTP ${response.status}`;
          // Erro do nosso lado (4xx): tentar de novo não resolve. 429 é exceção.
          if (response.status < 500 && response.status !== 429) {
            throw new HttpError(`A fonte respondeu ${response.status} para ${url}`, response.status);
          }
        } catch (error) {
          if (error instanceof HttpError) throw error;
          const cause = (error as { cause?: { code?: string } }).cause?.code;
          lastError = cause ?? (error instanceof Error ? error.name : "erro de rede");
        }
      }
      throw new HttpError(`A fonte não respondeu depois de 4 tentativas (${lastError}): ${url}`, null);
    },
  };
}

// Só para teste (--simular-vazio): devolve uma resposta vazia sem acessar a fonte.
export function createEmptyHttpClient(): HttpClient {
  let requestCount = 0;
  return {
    get requestCount() {
      return requestCount;
    },
    async get(url) {
      requestCount++;
      return {
        url,
        status: 200,
        contentType: "application/json",
        body: Buffer.from('{"items":[],"hasMore":false}'),
        fetchedAt: new Date(),
      };
    },
  };
}
