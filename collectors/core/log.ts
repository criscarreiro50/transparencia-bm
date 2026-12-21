// Log dos coletores. Toda mensagem passa por um filtro que esconde
// segredos antes de ir para a tela ou para o banco.

const SECRET_ENV_NAMES = [
  "DATABASE_URL",
  "DIRECT_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "PORTAL_TRANSPARENCIA_KEY",
];

export function redact(text: string): string {
  let out = text;
  // Valores reais das variáveis secretas, se aparecerem por inteiro.
  for (const name of SECRET_ENV_NAMES) {
    const value = process.env[name];
    if (value && value.length >= 8) out = out.split(value).join("[oculto]");
  }
  return out
    .replace(/postgres(ql)?:\/\/\S+/gi, "[oculto]")
    .replace(/sb_(secret|publishable)_[A-Za-z0-9_-]+/g, "[oculto]")
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[oculto]")
    .replace(/(chave-api-dados|authorization|apikey)(["':=\s]+)\S+/gi, "$1$2[oculto]")
    // O log das coletas automáticas é público (GitHub Actions):
    // endereço do servidor do banco e usuário do pooler;
    .replace(/[A-Za-z0-9.-]+\.supabase\.(com|co|net)(:\d+)?/gi, "[oculto]")
    .replace(/\bpostgres\.[a-z0-9]{12,}\b/gi, "[oculto]")
    // CPF, formatado ou só com os 11 dígitos (o mascarado ***.123.456-** não casa);
    .replace(/\d{3}\.\d{3}\.\d{3}-\d{2}/g, "[cpf oculto]")
    .replace(/(?<![\d/.-])\d{11}(?![\d/.-])/g, "[cpf oculto]")
    // valores de uma linha que o banco cita no erro: "Key (campo)=(valor)".
    .replace(/(Key \([^)]*\))=\(.*?\)(?=\s|\.|$)/g, "$1=([oculto])");
}

// Erro do banco (Prisma ou driver): a mensagem inteira pode trazer os dados
// da linha que estava sendo gravada. Fica só o tipo, o código e a última
// linha, que diz o que aconteceu.
function databaseErrorSummary(error: Error): string | null {
  const name = error.constructor?.name ?? error.name;
  const code = (error as { code?: unknown }).code;
  const isDatabase = /^PrismaClient|DriverAdapter|DatabaseError/.test(name) || /^P\d{4}$/.test(String(code ?? ""));
  if (!isDatabase) return null;
  const lines = error.message.split("\n").map((l) => l.trim()).filter(Boolean);
  const last = (lines[lines.length - 1] ?? "").slice(0, 300);
  return `Erro do banco (${name}${code ? ` ${String(code)}` : ""}): ${last}`;
}

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? (databaseErrorSummary(error) ?? error.message) : String(error);
  return redact(raw).slice(0, 1000);
}

export function log(message: string): void {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`[${time}] ${redact(message)}`);
}
