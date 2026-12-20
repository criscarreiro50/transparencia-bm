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
    .replace(/(chave-api-dados|authorization|apikey)(["':=\s]+)\S+/gi, "$1$2[oculto]");
}

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redact(raw).slice(0, 1000);
}

export function log(message: string): void {
  const time = new Date().toISOString().slice(11, 19);
  console.log(`[${time}] ${redact(message)}`);
}
