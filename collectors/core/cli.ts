// Comando: pnpm collect --source=<slug> [--forcar] [--simular-vazio]
//   --forcar          baixa tudo de novo, mesmo sem novidade na fonte
//   --simular-vazio   SÓ PARA TESTE: usa respostas vazias, sem acessar a fonte
// Códigos de saída: 0 = success, 1 = failed, 2 = suspicious.
import { prisma } from "../../lib/prisma";
import { cgu } from "../cgu";
import { ibge } from "../ibge";
import { pncp } from "../pncp";
import { siconfi } from "../siconfi";
import { errorMessage, log } from "./log";
import { runCollector } from "./runner";
import type { Collector } from "./types";

const collectors: Record<string, Collector> = {
  [cgu.sourceSlug]: cgu,
  [ibge.sourceSlug]: ibge,
  [pncp.sourceSlug]: pncp,
  [siconfi.sourceSlug]: siconfi,
};

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const sourceArg = args.find((a) => a.startsWith("--source="))?.split("=")[1];
  const known = Object.keys(collectors).join(", ");
  const unknown = args.filter(
    (a) => !a.startsWith("--source=") && a !== "--forcar" && a !== "--simular-vazio",
  );
  if (!sourceArg || unknown.length > 0) {
    console.log(`Uso: pnpm collect --source=<fonte> [--forcar] [--simular-vazio]\nFontes: ${known}`);
    return 1;
  }
  const collector = collectors[sourceArg];
  if (!collector) {
    console.log(`Fonte "${sourceArg}" ainda não tem coletor. Fontes: ${known}`);
    return 1;
  }
  const summary = await runCollector(collector, {
    force: args.includes("--forcar"),
    simulateEmpty: args.includes("--simular-vazio"),
  });
  return summary.status === "success" ? 0 : summary.status === "suspicious" ? 2 : 1;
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
