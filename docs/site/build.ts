/**
 * Builds the GitHub Pages site into the dist folder beside this file. Run it with bun from the repository root; the
 * Pages workflow runs the same command before it uploads dist.
 *
 * The guide pages are rendered from docs/guide/*.md, which stay the only source of the documentation. Fonts and brand
 * marks are copied from packages/identity, the source of truth for the identity, so the site never carries its own copy.
 */
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = dirname(fileURLToPath(import.meta.url));
const repo = resolve(site, "../..");
const guide = resolve(repo, "docs/guide");
const identity = resolve(repo, "packages/identity/assets");
const out = resolve(site, "dist");
const source = "https://github.com/baklot/baklot";

/** Guide order, and the plate shown at the top of each page. */
const pages = [
  { slug: "getting-started", plate: "images/backlot-door.webp", alt: "A soundstage door half open on a studio lot at night." },
  { slug: "stations-and-gates", plate: "images/light-box.webp", alt: "Film negative on a lit light box under a brass loupe." },
  { slug: "packs", plate: "images/road-case.webp", alt: "An open road case packed with film cans, a cable, a drive and a lens." },
  { slug: "catalog", plate: "brand/lens-coating-1024.webp", alt: "A camera lens seen face on, its coating catching amber, magenta and cyan." },
] as const;

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const strip = (html: string): string => html.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"');
const slugify = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

interface RenderedPage {
  readonly title: string;
  readonly body: string;
  readonly headings: readonly { readonly id: string; readonly text: string }[];
}

function render(markdown: string): RenderedPage {
  let html = Bun.markdown.html(markdown);
  const headings: { id: string; text: string }[] = [];
  const used = new Set<string>();
  html = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_, level: string, inner: string) => {
    let id = slugify(strip(inner));
    for (let n = 2; used.has(id); n++) id = `${slugify(strip(inner))}-${n}`;
    used.add(id);
    if (level === "2") headings.push({ id, text: strip(inner) });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  // Links between guide pages point at their rendered page; links into the repository point at GitHub.
  html = html.replace(/href="([^":#]+)\.md(#[^"]*)?"/g, (_, page: string, hash = "") => `href="${page}.html${hash}"`);
  html = html.replace(/<table>/g, '<div class="table"><table>').replace(/<\/table>/g, "</table></div>");
  const title = /<h1>([\s\S]*?)<\/h1>/.exec(html);
  if (!title) throw new Error("a guide page must open with a level-one heading");
  return { title: strip(title[1]!), body: html, headings };
}

function page(slug: string, plate: string, alt: string, rendered: RenderedPage, titles: Map<string, string>): string {
  const index = pages.findIndex((p) => p.slug === slug);
  const previous = pages[index - 1];
  const next = pages[index + 1];
  const nav = pages.map((p) => `<li><a href="${p.slug}.html"${p.slug === slug ? ' aria-current="page"' : ""}>${escape(titles.get(p.slug)!)}</a></li>`).join("");
  const toc = rendered.headings.map((h) => `<li><a href="#${h.id}">${escape(h.text)}</a></li>`).join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(rendered.title)} · Baklot guide</title>
<meta name="theme-color" content="#0b0d11">
<link rel="icon" href="../brand/gate.svg" type="image/svg+xml">
<link rel="stylesheet" href="../site.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="rail">
  <a class="home" href="../"><img src="../brand/wordmark.svg" alt="Baklot home" width="120" height="30"></a>
  <nav aria-label="Site">
    <ul>
      <li><a href="getting-started.html">Get started</a></li>
      <li><a href="stations-and-gates.html">Stations and gates</a></li>
      <li><a href="packs.html">Packs</a></li>
      <li><a href="catalog.html">Catalog</a></li>
      <li><a href="${source}">Source</a></li>
    </ul>
  </nav>
</header>
<div class="guide">
  <figure class="plate"><img src="../${plate}" alt="${escape(alt)}"></figure>
  <aside class="side">
    <nav aria-label="Guide">
      <p class="side-head">Guide</p>
      <ol>${nav}</ol>
      ${toc ? `<div class="toc"><p class="side-head">On this page</p><ul>${toc}</ul></div>` : ""}
    </nav>
  </aside>
  <main id="main" class="prose">
${rendered.body}
    <p><a href="${source}/blob/main/docs/guide/${slug}.md">Edit this page on GitHub</a></p>
    <nav class="next" aria-label="Previous and next">
      ${previous ? `<a href="${previous.slug}.html">Previous: ${escape(titles.get(previous.slug)!)}</a>` : "<span></span>"}
      ${next ? `<a href="${next.slug}.html">Next: ${escape(titles.get(next.slug)!)}</a>` : ""}
    </nav>
  </main>
</div>
<footer class="foot">
  <p>Baklot is licensed under FSL-1.1-ALv2. See <a href="${source}/blob/main/LICENSE">LICENSE</a> and <a href="${source}/blob/main/NOTICE">NOTICE</a>.</p>
  <p><a href="${source}">Source on GitHub</a></p>
</footer>
</body>
</html>
`;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "guide"), { recursive: true });
mkdirSync(join(out, "fonts"));
mkdirSync(join(out, "brand"));
for (const file of ["index.html", "site.css"]) copyFileSync(join(site, file), join(out, file));
cpSync(join(site, "images"), join(out, "images"), { recursive: true });
for (const file of ["atkinson-hyperlegible-next-latin-wght-normal.woff2", "atkinson-hyperlegible-mono-latin-wght-normal.woff2",
  "OFL-atkinson-hyperlegible-next.txt", "OFL-atkinson-hyperlegible-mono.txt"]) copyFileSync(join(identity, "fonts", file), join(out, "fonts", file));
for (const file of ["wordmark.svg", "gate.svg"]) copyFileSync(join(identity, file), join(out, "brand", file));
copyFileSync(join(identity, "images/lens-coating-1024.webp"), join(out, "brand/lens-coating-1024.webp"));

const rendered = new Map(pages.map((p) => [p.slug, render(readFileSync(join(guide, `${p.slug}.md`), "utf8"))]));
const titles = new Map([...rendered].map(([slug, r]) => [slug, r.title]));
for (const p of pages) writeFileSync(join(out, "guide", `${p.slug}.html`), page(p.slug, p.plate, p.alt, rendered.get(p.slug)!, titles));
console.log(`site built: ${pages.length} guide pages into ${out}`);
