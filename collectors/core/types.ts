// Tipos comuns a todos os coletores.
// Fluxo (PRD, fluxo 3): fetch (baixa) -> guarda a resposta bruta ->
// confere se veio vazio -> normalize (grava nas tabelas).
import type { DataSource } from "@prisma/client";
import type { Db } from "./db";
import type { HttpClient } from "./http";

// Uma resposta bruta da fonte (uma requisição = um item).
export type RawItem = {
  // Identificador estável do que foi pedido (ex.: "siconfi:3300407:rreo:2026:4:RREO-Anexo 02").
  externalId: string;
  url: string;
  contentType: "json" | "csv" | "pdf" | "html";
  body: Buffer;
  // Quantos registros a resposta traz (linhas, contratos...).
  itemCount: number;
  fetchedAt: Date;
  // Dados que o próprio coletor quer levar do fetch para o normalize.
  meta?: Record<string, unknown>;
};

export type NormalizedResult = {
  // Linhas criadas ou alteradas nas tabelas.
  upserted: number;
  // Linhas cujo valor mudou em relação à coleta anterior (geram ChangeLog).
  changed: number;
  // Partes que vieram vazias onde já havia dado: não foram tocadas.
  suspicious: string[];
};

export type CollectOptions = {
  // Baixa tudo de novo, mesmo que a fonte não indique novidade.
  force: boolean;
  // Só para teste: troca toda resposta por uma vazia, sem acessar a fonte.
  simulateEmpty: boolean;
  // Roda mesmo com a fonte desligada (is_active = false). Só à mão, para
  // testar um coletor novo antes de ligar a fonte.
  includeInactive?: boolean;
};

export type CollectorContext = {
  source: DataSource;
  runId: string;
  // Conexão do banco. Coletor nenhum usa o cliente global: sempre ctx.db.
  db: Db;
  http: HttpClient;
  options: CollectOptions;
  log: (message: string) => void;
  // Baixa UMA parte da coleta (um mês, um órgão e ano). Se a fonte não
  // responder (rede, erro 5xx, limite), a parte fica "pendente", a coleta
  // segue com as outras e esta função devolve uma lista vazia. O que foi
  // baixado é guardado na hora (resposta bruta). Bloqueio (403) e erro de
  // formato não são tolerados: interrompem a coleta.
  part: (key: string, download: () => Promise<RawItem[]>) => Promise<RawItem[]>;
};

export interface Collector {
  sourceSlug: string;
  // Baixa os dados brutos. Não grava nada nas tabelas.
  fetch(ctx: CollectorContext): Promise<RawItem[]>;
  // Grava nas tabelas de destino. Só é chamado se a coleta não for suspeita.
  normalize(ctx: CollectorContext, raw: RawItem[]): Promise<NormalizedResult>;
}
