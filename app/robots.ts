import type { MetadataRoute } from "next";

// Site fechado para buscadores até o beta: bloqueia tudo.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      disallow: "/",
    },
  };
}
