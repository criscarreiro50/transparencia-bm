// Dados iniciais do portal: municípios e fontes do MVP.
// Pode rodar quantas vezes quiser: usa upsert e não duplica nada.
// Como rodar: pnpm db:seed
import { prisma } from "../lib/prisma";

// Códigos conferidos na API do IBGE em 16/12/2026:
// https://servicodados.ibge.gov.br/api/v1/localidades/municipios/<codigo>
const municipalities = [
  { ibgeCode: "3300407", slug: "barra-mansa", name: "Barra Mansa", isActive: true },
  // Cidades de comparação (sem portal próprio)
  { ibgeCode: "3306305", slug: "volta-redonda", name: "Volta Redonda", isActive: false },
  { ibgeCode: "3304201", slug: "resende", name: "Resende", isActive: false },
  { ibgeCode: "3300308", slug: "barra-do-pirai", name: "Barra do Piraí", isActive: false },
];

// Fontes nacionais do MVP (sem município). Entram desligadas: cada uma é
// ligada quando o coletor dela existir.
// As agendas estão em UTC: 06:00 UTC = 03:00 no horário de Brasília.
const dataSources = [
  {
    slug: "ibge",
    name: "IBGE",
    baseUrl: "https://servicodados.ibge.gov.br/api/",
    schedule: "0 6 * * *",
  },
  {
    slug: "siconfi",
    name: "SICONFI / Tesouro Nacional",
    baseUrl: "https://apidatalake.tesouro.gov.br/ords/siconfi/tt/",
    schedule: "0 6 * * *",
  },
  {
    slug: "pncp",
    name: "Portal Nacional de Contratações Públicas (PNCP)",
    baseUrl: "https://pncp.gov.br/api/consulta",
    schedule: "0 */6 * * *",
  },
  {
    slug: "transparencia_federal",
    name: "Portal da Transparência do Governo Federal (CGU)",
    baseUrl: "https://api.portaldatransparencia.gov.br/api-de-dados/",
    schedule: "0 6 * * *",
  },
];

async function main() {
  for (const m of municipalities) {
    await prisma.municipality.upsert({
      where: { ibgeCode: m.ibgeCode },
      update: { slug: m.slug, name: m.name, state: "RJ", isActive: m.isActive },
      create: { ...m, state: "RJ" },
    });
  }

  for (const s of dataSources) {
    await prisma.dataSource.upsert({
      where: { slug: s.slug },
      // Não mexe em isActive nem em lastSuccessAt de uma fonte que já existe,
      // para o seed não desligar um coletor que já esteja funcionando.
      update: { name: s.name, baseUrl: s.baseUrl, schedule: s.schedule },
      create: { ...s, accessType: "api", isActive: false },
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
