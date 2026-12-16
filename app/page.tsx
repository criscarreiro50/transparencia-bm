import { siteConfig } from "@/config/site";

export default function Home() {
  return (
    <main className="flex flex-1 flex-col items-center justify-center px-6 py-24 text-center">
      <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
        {siteConfig.name}
      </h1>
      <p className="mt-4 max-w-md text-lg text-muted">{siteConfig.tagline}</p>
      <p className="mt-10 rounded-full border border-border px-4 py-1.5 text-sm text-muted">
        Site em construção
      </p>
    </main>
  );
}
