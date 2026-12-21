// Saúde das coletas automáticas: quando uma rodada deve virar AVISO
// (job vermelho no GitHub Actions = e-mail para a dona do repositório).
import type { Db } from "./db";
import { TEST_TRIGGER, type RunSummary } from "./runner";

// Falha passageira só vira aviso na 3ª rodada seguida sem sucesso.
export const MAX_RUNS_WITHOUT_SUCCESS = 3;

// Quantas rodadas seguidas, contando da mais recente para trás, não
// terminaram em "success". Rodadas de teste não contam.
export async function runsWithoutSuccess(db: Db, sourceId: string): Promise<number> {
  const runs = await db.collectionRun.findMany({
    where: { sourceId, trigger: { not: TEST_TRIGGER }, status: { not: "running" } },
    orderBy: { startedAt: "desc" },
    take: 20,
    select: { status: true },
  });
  const firstSuccess = runs.findIndex((r) => r.status === "success");
  return firstSuccess === -1 ? runs.length : firstSuccess;
}

export type Verdict = { alert: boolean; text: string };

// Decide se a rodada vira aviso.
// - sucesso: não;
// - fonte desligada: não (quem desligou já foi avisado);
// - suspeita, bloqueio, erro de formato ou do banco: na hora;
// - a fonte não respondeu (falha passageira ou rodada "partial"): só na
//   3ª rodada seguida sem sucesso.
export function verdictOf(summary: RunSummary, withoutSuccess: number): Verdict {
  if (summary.status === "success") return { alert: false, text: "Coleta concluída com sucesso." };
  if (summary.status === "skipped") return { alert: false, text: "Fonte desligada: nada foi acessado." };
  if (summary.status === "suspicious") {
    return { alert: true, text: "Coleta suspeita: a fonte voltou vazia onde já havia dado. Nada foi sobrescrito." };
  }
  if (summary.failureKind === "blocked") {
    return { alert: true, text: "BLOQUEIO: a fonte recusou o acesso e foi desligada. Não tente de novo nem contorne." };
  }
  if (summary.failureKind !== "transient") {
    return { alert: true, text: "Erro que não passa sozinho (formato da resposta, banco ou programa). Precisa de revisão." };
  }
  const what =
    summary.status === "partial"
      ? `A fonte não entregou ${summary.pendingParts.length} parte(s); o resto foi gravado.`
      : "A fonte não respondeu; nada foi gravado.";
  if (withoutSuccess >= MAX_RUNS_WITHOUT_SUCCESS) {
    return { alert: true, text: `${what} Já são ${withoutSuccess} rodadas seguidas sem sucesso.` };
  }
  return {
    alert: false,
    text: `${what} Rodada ${withoutSuccess} sem sucesso (o aviso sai na ${MAX_RUNS_WITHOUT_SUCCESS}ª seguida). A próxima rodada tenta de novo.`,
  };
}

// Intervalo esperado entre duas coletas, em horas, a partir da agenda
// (expressão cron de 5 campos: minuto, hora, dia do mês, mês, dia da semana).
export function intervalHours(cron: string): number {
  const [, hour = "*", dayOfMonth = "*", , dayOfWeek = "*"] = cron.trim().split(/\s+/);
  if (dayOfWeek !== "*") return 24 * 7;
  if (dayOfMonth !== "*") return 24 * 31;
  const step = /^\*\/(\d+)$/.exec(hour);
  if (step) return Number(step[1]);
  if (hour === "*") return 1;
  return 24 / hour.split(",").length;
}

export type SourceHealth = {
  slug: string;
  state: "ok" | "stale" | "never" | "off" | "blocked";
  intervalHours: number;
  hoursSinceSuccess: number | null;
};

// Vigia: fonte ligada sem coleta bem-sucedida há mais que o DOBRO do
// intervalo da agenda dela. Existe porque um coletor que nem rodou (agenda
// desligada pelo GitHub, por exemplo) não consegue avisar sobre si mesmo.
export async function sourcesHealth(db: Db, slugs: string[], now = new Date()): Promise<SourceHealth[]> {
  const sources = await db.dataSource.findMany({ where: { slug: { in: slugs } }, orderBy: { slug: "asc" } });
  return sources.map((s) => {
    const hours = intervalHours(s.schedule);
    const since = s.lastSuccessAt ? (now.getTime() - s.lastSuccessAt.getTime()) / 3_600_000 : null;
    const config = s.config && typeof s.config === "object" && !Array.isArray(s.config) ? (s.config as Record<string, unknown>) : {};
    let state: SourceHealth["state"];
    if (!s.isActive) state = config.blocked ? "blocked" : "off";
    else if (since === null) state = "never";
    else state = since > 2 * hours ? "stale" : "ok";
    return { slug: s.slug, state, intervalHours: hours, hoursSinceSuccess: since === null ? null : Math.round(since) };
  });
}
