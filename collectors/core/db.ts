// Conexão do banco usada pelo motor e pelos coletores.
// "Db" aceita tanto o cliente normal do Prisma quanto uma transação
// aberta. Assim os testes rodam uma coleta inteira dentro de uma
// transação e desfazem tudo no fim (collectors/testes/provas.ts).
import type { Prisma } from "@prisma/client";

export type Db = Prisma.TransactionClient;

// Roda "fn" de forma atômica: ou grava tudo, ou não grava nada.
// Vale também quando "db" já é uma transação (é o caso das provas): o
// Prisma abre uma transação interna e, se "fn" falhar, desfaz só ela.
// Conferido na prova 6 de collectors/testes/provas.ts.
export async function atomic<T>(db: Db, fn: (tx: Db) => Promise<T>): Promise<T> {
  const client = db as Db & {
    $transaction?: (
      run: (tx: Db) => Promise<T>,
      options: { timeout: number; maxWait: number },
    ) => Promise<T>;
  };
  if (typeof client.$transaction === "function") {
    return client.$transaction((tx) => fn(tx), { timeout: 120_000, maxWait: 20_000 });
  }
  return fn(db);
}
