// Comando: pnpm collect --source=<slug> [opções]   |   pnpm collect --vigia
//   --forcar             baixa tudo de novo, mesmo sem novidade na fonte
//   --simular-vazio      SÓ PARA TESTE: usa respostas vazias, sem acessar a fonte
//   --incluir-desligada  roda mesmo com a fonte desligada (testar coletor novo, à mão)
//   --agendada           marca a rodada como disparada pela agenda ("cron")
//   --ci                 coleta automática (GitHub Actions): o código de saída é
//                        1 só quando a rodada deve virar AVISO (ver core/saude.ts)
//   --vigia              não coleta: confere se alguma fonte ligada está sem
//                        coleta bem-sucedida há mais que o dobro do intervalo dela
// Códigos de saída sem --ci: 0 = success, 1 = failed, 2 = suspicious,
// 3 = partial (a fonte não entregou alguma parte), 5 = fonte desligada.
import { appendFileSync } from "node:fs";
import { prisma } from "../../lib/prisma";
import { cgu } from "../cgu";
import { ibge } from "../ibge";
import { pncp } from "../pncp";
import { siconfi } from "../siconfi";
import { errorMessage, log, redact } from "./log";
import { runCollector } from "./runner";
import { runsWithoutSuccess, sourcesHealth, verdictOf } from "./saude";
import type { Collector } from "./types";

const collectors: Record<string, Collector> = {
  [cgu.sourceSlug]: cgu,
  [ibge.sourceSlug]: ibge,
  [pncp.sourceSlug]: pncp,
  [siconfi.sourceSlug]: siconfi,
};

const FLAGS = ["--forcar", "--simular-vazio", "--incluir-desligada", "--agendada", "--ci", "--vigia"];

// Resumo da execução na página do GitHub Actions (pública): só contagens.
function stepSummary(lines: string[]): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, redact(lines.join("\n")) + "\n");
}

// Anotação do GitHub Actions (aparece na página da execução).
const annotate = (level: "warning" | "error", text: string) =>
  console.log(`::${level}::${redact(text).replace(/\r?\n/g, " ")}`);

async function vigia(): Promise<number> {
  const health = await sourcesHealth(prisma, Object.keys(collectors));
  const label: Record<string, string> = {
    ok: "em dia",
    stale: "PARADA: sem sucesso há mais que o dobro do intervalo",
    never: "PARADA: ligada, mas nunca teve coleta bem-sucedida",
    off: "desligada",
    blocked: "desligada por bloqueio",
  };
  const lines = health.map(
    (h) =>
      `- ${h.slug}: ${label[h.state]} (intervalo de ${h.intervalHours} h; ` +
      `último sucesso ${h.hoursSinceSuccess === null ? "nunca" : `há ${h.hoursSinceSuccess} h`})`,
  );
  for (const line of lines) log(line);
  stepSummary(["### Vigia das coletas", ...lines]);
  const stopped = health.filter((h) => h.state === "stale" || h.state === "never");
  for (const h of stopped) annotate("error", `Fonte "${h.slug}" sem coleta bem-sucedida há mais que o dobro do intervalo.`);
  return stopped.length > 0 ? 1 : 0;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const sourceArg = args.find((a) => a.startsWith("--source="))?.split("=")[1];
  const known = Object.keys(collectors).join(", ");
  const unknown = args.filter((a) => !a.startsWith("--source=") && !FLAGS.includes(a));
  if (args.includes("--vigia") && !sourceArg && unknown.length === 0) return vigia();
  if (!sourceArg || unknown.length > 0) {
    console.log(`Uso: pnpm collect --source=<fonte> [${FLAGS.slice(0, 5).join("] [")}]\n     pnpm collect --vigia\nFontes: ${known}`);
    return 1;
  }
  const collector = collectors[sourceArg];
  if (!collector) {
    console.log(`Fonte "${sourceArg}" ainda não tem coletor. Fontes: ${known}`);
    return 1;
  }
  const simulateEmpty = args.includes("--simular-vazio");
  const summary = await runCollector(
    collector,
    { force: args.includes("--forcar"), simulateEmpty, includeInactive: args.includes("--incluir-desligada") },
    args.includes("--agendada") && !simulateEmpty ? { trigger: "cron" } : {},
  );

  if (!args.includes("--ci")) {
    return { success: 0, failed: 1, suspicious: 2, partial: 3, skipped: 5 }[summary.status];
  }

  // Coleta automática: decide se a rodada vira aviso (job vermelho).
  const source = await prisma.dataSource.findUniqueOrThrow({ where: { slug: sourceArg } });
  const withoutSuccess = summary.status === "skipped" ? 0 : await runsWithoutSuccess(prisma, source.id);
  const verdict = verdictOf(summary, withoutSuccess);
  stepSummary([
    `### Coleta: ${sourceArg}`,
    `- Situação: ${summary.status}`,
    `- Requisições: ${summary.requests}`,
    `- Itens baixados: ${summary.itemsFetched}; linhas gravadas: ${summary.itemsUpserted}; valores alterados: ${summary.itemsChanged}`,
    `- Partes pendentes: ${summary.pendingParts.length}`,
    `- ${verdict.text}`,
  ]);
  if (verdict.alert) annotate("error", `${sourceArg}: ${verdict.text}`);
  else if (summary.status !== "success") annotate("warning", `${sourceArg}: ${verdict.text}`);
  else log(verdict.text);
  return verdict.alert ? 1 : 0;
}

main()
  .catch((error) => {
    log(`Erro: ${errorMessage(error)}`);
    return 1;
  })
  .then(async (code) => {
    await prisma.$disconnect();
    process.exitCode = code;
  });
