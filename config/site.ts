// Configuração de marca do portal.
// Todo texto de marca do site (nome, frase, domínio, cores) lê deste arquivo.
// Para trocar a marca, mude só aqui.
// Regra: marca neutra. Nada de nome, foto ou cores de pessoa ou partido.

export const siteConfig = {
  name: "O Dinheiro é Nosso",
  // Frase provisória
  tagline: "Transparência pública ao alcance de todos",
  description:
    "Portal cidadão de transparência pública: dados oficiais reunidos em um só lugar, em linguagem simples.",
  domain: "odinheiroenosso.com.br",
  url: "https://odinheiroenosso.com.br",
  locale: "pt-BR",
  // Cores provisórias e neutras (grafite e branco)
  colors: {
    background: "#ffffff",
    foreground: "#2b2f33", // grafite
    muted: "#5f666d", // grafite claro, para textos secundários
    border: "#d9dcdf",
  },
} as const;

export type SiteConfig = typeof siteConfig;
