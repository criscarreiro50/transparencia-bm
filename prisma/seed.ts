// Dados iniciais do portal: municípios, órgãos e fontes (MVP e Fase 2).
// Pode rodar quantas vezes quiser: usa upsert e não duplica nada.
// Como rodar: pnpm db:seed
import { prisma } from "../lib/prisma";

// Códigos conferidos na API do IBGE em 16/12/2026:
// https://servicodados.ibge.gov.br/api/v1/localidades/municipios/<codigo>
const municipalities = [
  { ibgeCode: "3300407", ibgeCode6: "330040", slug: "barra-mansa", name: "Barra Mansa", isActive: true },
  // Cidades de comparação (sem portal próprio)
  { ibgeCode: "3306305", ibgeCode6: "330630", slug: "volta-redonda", name: "Volta Redonda", isActive: false },
  { ibgeCode: "3304201", ibgeCode6: "330420", slug: "resende", name: "Resende", isActive: false },
  { ibgeCode: "3300308", ibgeCode6: "330030", slug: "barra-do-pirai", name: "Barra do Piraí", isActive: false },
];

// Fontes. Entram desligadas: cada uma é ligada quando o coletor dela existir.
// As agendas estão em UTC: 06:00 UTC = 03:00 no horário de Brasília.
// minIntervalSeconds = tempo mínimo entre dois acessos à fonte (padrão 1 s).
// municipalitySlug vazio = fonte nacional, usada por todas as cidades.
type SeedSource = {
  slug: string;
  name: string;
  baseUrl: string;
  schedule: string;
  accessType: "api" | "scraping" | "file_download";
  minIntervalSeconds: number;
  municipalitySlug?: string;
};

const dataSources: SeedSource[] = [
  // ---- MVP ----
  {
    slug: "ibge",
    name: "IBGE",
    baseUrl: "https://servicodados.ibge.gov.br/api/",
    schedule: "23 7 * * 4", // quinta, 04:23 de Brasília (a agenda do GitHub é em UTC)
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "siconfi",
    name: "SICONFI / Tesouro Nacional",
    baseUrl: "https://apidatalake.tesouro.gov.br/ords/siconfi/tt/",
    schedule: "17 4 * * *", // todo dia, 01:17 de Brasília
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "pncp",
    name: "Portal Nacional de Contratações Públicas (PNCP)",
    baseUrl: "https://pncp.gov.br/api/consulta",
    schedule: "7 5 * * *", // todo dia, 02:07 de Brasília
    accessType: "api",
    // O PNCP respondeu 429 (limite) na 8ª consulta com 1,2 s de intervalo
    // (medição de 21/12/2026). Com 5 s, nenhum bloqueio.
    minIntervalSeconds: 5,
  },
  {
    slug: "transparencia_federal",
    name: "Portal da Transparência do Governo Federal (CGU)",
    baseUrl: "https://api.portaldatransparencia.gov.br/api-de-dados/",
    schedule: "23 7 * * 3", // quarta, 04:23 de Brasília
    accessType: "api",
    // A CGU limita as requisições por minuto e o número oficial não foi
    // localizado: 2 s (30 por minuto) fica bem abaixo de qualquer limite citado.
    minIntervalSeconds: 2,
  },
  // ---- Fase 2 (testadas na Fase 0, em 18/12/2026) ----
  {
    slug: "siope",
    name: "SIOPE / FNDE (educação)",
    baseUrl: "https://www.fnde.gov.br/olinda-ide/servico/DADOS_ABERTOS_SIOPE/versao/v1/odata/",
    schedule: "0 6 * * 1", // semanal, segunda
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "siops",
    name: "SIOPS / Ministério da Saúde",
    baseUrl: "https://siops-consulta-publica-api.saude.gov.br/v1/",
    schedule: "0 6 * * 1", // semanal, segunda
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "bm_camara_sapl",
    name: "Câmara Municipal de Barra Mansa (SAPL)",
    baseUrl: "https://sapl.barramansa.rj.leg.br/api/",
    schedule: "0 6 * * *",
    accessType: "api",
    minIntervalSeconds: 60, // exigido pelo robots.txt do SAPL
    municipalitySlug: "barra-mansa",
  },
  {
    slug: "anp",
    name: "ANP (royalties do petróleo)",
    baseUrl: "https://www.gov.br/anp/pt-br/assuntos/royalties-e-outras-participacoes/royalties",
    schedule: "0 6 5 * *", // mensal, dia 5
    accessType: "file_download",
    minIntervalSeconds: 1,
  },
];

// Órgãos de Barra Mansa (Fase 0, docs/FASE0_RELATORIO.md, seções 2 e 12).
// CNPJ só com dígitos. "confirmed" = o CNPJ foi visto em DUAS fontes
// oficiais diferentes. Com uma fonte só, o órgão entra como "confirmação
// pendente" (cnpjConfirmed = false) e é coletado mesmo assim.
// Os dois últimos apareceram no PNCP em 21/12/2026, fora da lista da Fase 0.
type SeedAgency = {
  cnpj: string;
  name: string;
  kind: "prefeitura" | "camara" | "autarquia" | "fundacao" | "fundo";
  confirmed: boolean;
  sources: string;
};

const barraMansaAgencies: SeedAgency[] = [
  { cnpj: "28695658000184", name: "Município de Barra Mansa (Prefeitura)", kind: "prefeitura", confirmed: true, sources: "PNCP; SICONFI (cadastro de entes); CGU" },
  { cnpj: "29053402000136", name: "Serviço Autônomo de Água e Esgoto de Barra Mansa (SAAE)", kind: "autarquia", confirmed: true, sources: "PNCP; CGU" },
  { cnpj: "36507127000149", name: "Fundo Municipal de Saúde de Barra Mansa", kind: "fundo", confirmed: true, sources: "PNCP; CGU" },
  { cnpj: "10268003000164", name: "Fundo Municipal de Assistência Social de Barra Mansa", kind: "fundo", confirmed: true, sources: "PNCP; CGU" },
  { cnpj: "29052875000119", name: "Câmara Municipal de Barra Mansa", kind: "camara", confirmed: true, sources: "PNCP; site oficial da Câmara (rodapé)" },
  { cnpj: "30658272000144", name: "Fundação de Cultura de Barra Mansa", kind: "fundacao", confirmed: false, sources: "PNCP" },
  { cnpj: "45268662000185", name: "FME-Barra Mansa", kind: "fundo", confirmed: false, sources: "PNCP" },
  { cnpj: "22824553000100", name: "Fundo Municipal de Conservação Ambiental (FUNCAM)", kind: "fundo", confirmed: false, sources: "PNCP" },
  { cnpj: "39763685000163", name: "Fundo de Assistência Médica Permanente dos Servidores", kind: "fundo", confirmed: false, sources: "PNCP" },
  { cnpj: "13206697000101", name: "Fundo de Previdência Social de Barra Mansa", kind: "fundo", confirmed: false, sources: "PNCP" },
  { cnpj: "45198860000110", name: "Fundo Especial de Iluminação Pública", kind: "fundo", confirmed: false, sources: "PNCP" },
];

async function main() {
  for (const m of municipalities) {
    await prisma.municipality.upsert({
      where: { ibgeCode: m.ibgeCode },
      update: {
        slug: m.slug,
        name: m.name,
        ibgeCode6: m.ibgeCode6,
        state: "RJ",
        isActive: m.isActive,
      },
      create: { ...m, state: "RJ" },
    });
  }

  for (const { municipalitySlug, ...s } of dataSources) {
    const municipalityId = municipalitySlug
      ? (await prisma.municipality.findUniqueOrThrow({ where: { slug: municipalitySlug } })).id
      : null;
    await prisma.dataSource.upsert({
      where: { slug: s.slug },
      // Não mexe em isActive nem em lastSuccessAt de uma fonte que já existe,
      // para o seed não desligar um coletor que já esteja funcionando.
      update: {
        name: s.name,
        baseUrl: s.baseUrl,
        schedule: s.schedule,
        accessType: s.accessType,
        minIntervalSeconds: s.minIntervalSeconds,
        municipalityId,
      },
      create: { ...s, municipalityId, isActive: false },
    });
  }

  const barraMansa = await prisma.municipality.findUniqueOrThrow({ where: { slug: "barra-mansa" } });
  for (const a of barraMansaAgencies) {
    const data = {
      municipalityId: barraMansa.id,
      name: a.name,
      kind: a.kind,
      cnpjConfirmed: a.confirmed,
      cnpjSources: a.sources,
    };
    await prisma.agency.upsert({ where: { cnpj: a.cnpj }, update: data, create: { cnpj: a.cnpj, ...data } });
  }

  const [cities, sources, agencies, pending] = await Promise.all([
    prisma.municipality.count(),
    prisma.dataSource.count(),
    prisma.agency.count(),
    prisma.agency.count({ where: { cnpjConfirmed: false } }),
  ]);
  console.log(
    `Seed concluído: ${cities} municípios, ${sources} fontes e ${agencies} órgãos (${pending} com confirmação pendente) no banco.`,
  );
}

main()
  .catch((error) => {
    console.error("Erro no seed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
