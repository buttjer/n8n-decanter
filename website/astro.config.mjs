import { satteri } from "@astrojs/markdown-satteri";
import mdx from "@astrojs/mdx";
import sitemap from "@astrojs/sitemap";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "astro/config";

const site = process.env.SITE_URL ?? "https://buttjer.github.io";
const base = process.env.SITE_BASE ?? "/n8n-decanter";

/**
 * A Sätteri hast plugin rather than a rehype one: Astro 7.3 made Sätteri the
 * default processor and stopped installing the unified pipeline, so
 * `markdown.rehypePlugins` now aborts config validation.
 */
function baseLinks() {
  const prefix = base.replace(/\/$/, "");
  return {
    name: "base-links",
    element: {
      filter: ["a"],
      visit(node, ctx) {
        const href = node.properties?.href;
        if (typeof href === "string" && href.startsWith("/") && !href.startsWith(`${prefix}/`)) {
          ctx.setProperty(node, "href", prefix + href);
        }
      },
    },
  };
}

export default defineConfig({
  site,
  base,
  integrations: [mdx(), sitemap()],
  vite: { plugins: [tailwindcss()] },
  markdown: {
    processor: satteri({ hastPlugins: [baseLinks()] }),
    shikiConfig: {
      themes: { light: "github-light", dark: "github-dark" },
    },
  },
});
