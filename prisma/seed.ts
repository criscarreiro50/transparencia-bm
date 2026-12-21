// Dados iniciais do portal: municípios e fontes (MVP e Fase 2).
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
    schedule: "0 6 * * *",
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "siconfi",
    name: "SICONFI / Tesouro Nacional",
    baseUrl: "https://apidatalake.tesouro.gov.br/ords/siconfi/tt/",
    schedule: "0 6 * * *",
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "pncp",
    name: "Portal Nacional de Contratações Públicas (PNCP)",
    baseUrl: "https://pncp.gov.br/api/consulta",
    schedule: "0 */6 * * *",
    accessType: "api",
    minIntervalSeconds: 1,
  },
  {
    slug: "transparencia_federal",
    name: "Portal da Transparência do Governo Federal (CGU)",
    baseUrl: "https://api.portaldatransparencia.gov.br/api-de-dados/",
    schedule: "0 6 * * *",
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

  const [cities, sources] = await Promise.all([
    prisma.municipality.count(),
    prisma.dataSource.count(),
  ]);
  console.log(`Seed concluído: ${cities} municípios e ${sources} fontes no banco.`);
}

main()
  .catch((error) => {
    console.error("Erro no seed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
