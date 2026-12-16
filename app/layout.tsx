import type { CSSProperties } from "react";
import type { Metadata } from "next";
import { siteConfig } from "@/config/site";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(siteConfig.url),
  title: {
    default: siteConfig.name,
    template: `%s · ${siteConfig.name}`,
  },
  description: siteConfig.description,
  // Site fechado para buscadores até o beta.
  robots: {
    index: false,
    follow: false,
  },
};

// As cores vêm de config/site.ts e viram variáveis CSS usadas em globals.css.
const brandColors = {
  "--background": siteConfig.colors.background,
  "--foreground": siteConfig.colors.foreground,
  "--muted": siteConfig.colors.muted,
  "--border": siteConfig.colors.border,
} as CSSProperties;

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang={siteConfig.locale} className="h-full antialiased" style={brandColors}>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
