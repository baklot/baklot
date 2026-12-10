import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildStudioBundle, SHELL_HTML, sourceTreeDigest, STUDIO_APP_ROOT, STUDIO_ENTRY, STUDIO_PROVENANCE_FILE, type StudioProvenance } from "../build.ts";

const BUILD_TIMEOUT_MS = 120_000;
const WEB_ROOT = path.join(STUDIO_APP_ROOT, "web");
const IDENTITY_ROOT = path.resolve(STUDIO_APP_ROOT, "../../packages/identity");
const REPO_ROOT = path.resolve(STUDIO_APP_ROOT, "../..");

const SHARED_STYLES = /^l-assets-[a-f0-9]{64}\.css$/;
const BOARD_STYLES = /^l-board-[a-f0-9]{64}\.css$/;
const SHOTS_STYLES = /^l-shots-[a-f0-9]{64}\.css$/;
const CHECKS_STYLES = /^l-g-[a-f0-9]{64}\.css$/;
const EDIT_STYLES = /^l-edit-[a-f0-9]{64}\.css$/;
const DELIV_STYLES = /^l-deliv-[a-f0-9]{64}\.css$/;
const WORKSPACE_STYLES = /^l-workspace-[a-f0-9]{64}\.css$/;
const CAPABILITIES_STYLES = /^l-capabilities-[a-f0-9]{64}\.css$/;
/** A lazy chunk: its module's name (words joined by hyphens, as `check-set`), then Bun's 8-character hash. */
const CHUNK = /^[a-z]+(?:-[a-z]+)*-[0-9a-z]{8}\.js$/;
let work = "";
let first = "";
let second = "";
let firstProvenance: StudioProvenance;
let secondProvenance: StudioProvenance;

beforeAll(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), "studio-build-"));
  first = path.join(work, "a");
  second = path.join(work, "b");
  firstProvenance = await buildStudioBundle({ outDir: first });
  secondProvenance = await buildStudioBundle({ outDir: second });
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function outputsOf(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

async function identityInputs(): Promise<string[]> {
  const files = ["identity.css", "identity.js", "assets/gate.svg", "assets/wordmark.svg"];
  const groups: readonly [string, (name: string) => boolean][] = [
    ["assets/fonts", (name) => name.endsWith(".woff2") || (name.startsWith("OFL-") && name.endsWith(".txt"))],
    ["assets/images", (name) => name.endsWith(".webp")],
    ["assets/marks", (name) => name.endsWith(".svg")],
  ];
  for (const [directory, include] of groups) {
    const entries = await readdir(path.join(IDENTITY_ROOT, directory), { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && include(entry.name)) files.push(`${directory}/${entry.name}`);
    }
  }
  return files.sort();
}

function sha256(bytes: Uint8Array | string): string {
  return `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
}

describe("studio client build", () => {
  test("two builds of the same sources are byte-identical, with the same provenance", async () => {
    const names = await outputsOf(first);
    expect(await outputsOf(second)).toEqual(names);
    for (const name of names) {
      const a = await readFile(path.join(first, name));
      const b = await readFile(path.join(second, name));
      expect({ name, same: Buffer.compare(a, b) === 0 }).toEqual({ name, same: true });
    }
    expect(secondProvenance).toEqual(firstProvenance);
  }, BUILD_TIMEOUT_MS);

  test("provenance names every output file's sha256, the source tree digest, the Bun version and the entry", async () => {
    const recorded = JSON.parse(await readFile(path.join(first, STUDIO_PROVENANCE_FILE), "utf8")) as StudioProvenance;
    expect(recorded.format).toBe("studio-bundle-provenance-v2");
    expect(recorded.entry).toBe(STUDIO_ENTRY);
    expect(recorded.bunVersion).toBe(Bun.version);
    expect(recorded.sourceTreeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const outputs = (await outputsOf(first)).filter((name) => name !== STUDIO_PROVENANCE_FILE);
    expect(recorded.files.map((file) => file.path)).toEqual(outputs);
    for (const file of recorded.files) {
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(await readFile(path.join(first, file.path))).digest("hex")}`;
      expect({ path: file.path, sha256: file.sha256 }).toEqual({ path: file.path, sha256: digest });
    }
  }, BUILD_TIMEOUT_MS);

  test("the identity bundle contains exactly the selected unchanged files", async () => {
    const identity = await identityInputs();
    expect(identity).toContain("assets/fonts/atkinson-hyperlegible-next-latin-wght-normal.woff2");
    expect(identity.some((name) => name.startsWith("assets/marks/"))).toBe(true);
    expect(identity.some((name) => name.startsWith("assets/images/"))).toBe(true);
    const outputs = await outputsOf(first);
    const chunks = outputs.filter((name) => CHUNK.test(name));
    const sheets = outputs.filter((name) => SHARED_STYLES.test(name) || SHOTS_STYLES.test(name) || BOARD_STYLES.test(name) || CHECKS_STYLES.test(name) || WORKSPACE_STYLES.test(name) || EDIT_STYLES.test(name) || CAPABILITIES_STYLES.test(name) || DELIV_STYLES.test(name));
    expect(sheets).toHaveLength(8);
    expect(outputs.filter((name) => !chunks.includes(name) && !sheets.includes(name))).toEqual([...identity, "app.css", "app.js", "boot.js", "index.html", STUDIO_PROVENANCE_FILE].sort());
    expect(chunks.some((name) => name.startsWith("archived-"))).toBe(true);
    expect(chunks.some((name) => name.startsWith("shared-"))).toBe(true);
    for (const name of identity) {
      const source = await readFile(path.join(IDENTITY_ROOT, name));
      const output = await readFile(path.join(first, name));
      expect({ name, same: source.equals(output) }).toEqual({ name, same: true });
    }
  }, BUILD_TIMEOUT_MS);

  test("the archived screens load from their own file, and no eager file carries them", async () => {
    const outputs = await outputsOf(first);
    const lazy = outputs.filter((name) => name.startsWith("archived-"));
    expect(lazy).toHaveLength(1);
    const marker = "Nothing is archived.";
    expect(await readFile(path.join(first, lazy[0]!), "utf8")).toContain(marker);
    const eager = outputs.filter((name) => name.endsWith(".js") && name !== lazy[0] && name !== "identity.js");
    for (const name of eager) expect({ name, carriesArchivedScreens: (await readFile(path.join(first, name), "utf8")).includes(marker) }).toEqual({ name, carriesArchivedScreens: false });
    const loader = (await Promise.all(eager.map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
    expect(loader).toContain(`import("./${lazy[0]}")`);
  }, BUILD_TIMEOUT_MS);

  test("shared screens load their own provenanced stylesheet and script on demand", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => SHARED_STYLES.test(name));
    const chunks = outputs.filter((name) => /^shared-[a-z0-9]{8}\.js$/.test(name));
    expect(sheets).toHaveLength(1);
    expect(chunks).toHaveLength(1);
    const sheet = sheets[0]!, chunk = chunks[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-assets-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".asset-card");
    expect(await readFile(path.join(first, "app.css"), "utf8")).not.toContain(".asset-card");
    expect(SHELL_HTML).not.toContain(sheet);
    const marker = "Everything this production has made, by kind.";
    expect(await readFile(path.join(first, chunk), "utf8")).toContain(marker);
    const scripts = (await Promise.all(outputs.filter((name) => name.endsWith(".js") && name !== chunk).map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
    expect(scripts).not.toContain(marker);
    expect(scripts).toContain(`import("./${chunk}")`);
    expect(scripts).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("Shots and Shot list use a provenanced stylesheet without adding the strip to app.css", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => SHOTS_STYLES.test(name));
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-shots-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".shot-strip");
    expect(await readFile(path.join(first, "app.css"), "utf8")).not.toContain(".shot-strip");
    expect(SHELL_HTML).not.toContain(sheet);
    const scripts = (await Promise.all(outputs.filter((name) => name.endsWith(".js")).map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
    expect(scripts).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("the storyboard viewer loads its own provenanced stylesheet on demand, and app.css carries none of it", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => BOARD_STYLES.test(name));
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-board-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".no-sketch");
    expect(css.toString()).toContain(".board-exclusions");
    const app = await readFile(path.join(first, "app.css"), "utf8");
    expect(app).not.toContain(".no-sketch");
    expect(app).not.toContain(".board-exclusions");
    expect(SHELL_HTML).not.toContain(sheet);
    const scripts = (await Promise.all(outputs.filter((name) => name.endsWith(".js")).map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
    expect(scripts).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("Team, Production settings and the Checkpoints load their own provenanced stylesheet on demand, and app.css carries none of it", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => WORKSPACE_STYLES.test(name));
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-workspace-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".workspace-page .rule");
    expect(css.toString()).toContain(".team-confirm");
    const app = await readFile(path.join(first, "app.css"), "utf8");
    expect(app).not.toContain(".workspace-page");
    expect(app).not.toContain(".team-confirm");
    expect(SHELL_HTML).not.toContain(sheet);
    const scripts = (await Promise.all(outputs.filter((name) => name.endsWith(".js")).map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
    expect(scripts).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("the Checks screens load their own provenanced stylesheet and scripts on demand, and app.css carries none of it", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => CHECKS_STYLES.test(name));
    const list = outputs.filter((name) => /^checks-[0-9a-z]{8}\.js$/.test(name));
    const set = outputs.filter((name) => /^check-set-[0-9a-z]{8}\.js$/.test(name));
    expect([sheets.length, list.length, set.length]).toEqual([1, 1, 1]);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-g-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".checks-page");
    expect(css.toString()).toContain(".check-board");
    const app = await readFile(path.join(first, "app.css"), "utf8");
    expect(app).not.toContain(".checks-page");
    expect(app).not.toContain(".check-board");
    expect(SHELL_HTML).not.toContain(sheet);
    // Each Checks screen is only in its own chunk, which the eager scripts import; they name the sheet by its exact path.
    for (const [chunk, marker] of [[list[0]!, "checks-refused"], [set[0]!, "check-promotion"]] as const) {
      expect(await readFile(path.join(first, chunk), "utf8")).toContain(marker);
      const others = (await Promise.all(outputs.filter((name) => name.endsWith(".js") && name !== chunk).map((name) => readFile(path.join(first, name), "utf8")))).join("\n");
      expect({ chunk, elsewhere: others.includes(marker) }).toEqual({ chunk, elsewhere: false });
      expect(others).toContain(`import("./${chunk}")`);
    }
    const eager = await readFile(path.join(first, "app.js"), "utf8");
    expect(eager).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("the capability pages load their own provenanced stylesheet and scripts on demand, and no eager file carries them", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => CAPABILITIES_STYLES.test(name));
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-capabilities-${sha256(css).slice(7)}.css`);
    const app = await readFile(path.join(first, "app.css"), "utf8");
    for (const rule of [".cap-table", ".price-table", ".setup-step", ".cell-mark"]) {
      expect(css.toString()).toContain(rule);
      expect({ rule, inAppCss: app.includes(rule) }).toEqual({ rule, inAppCss: false });
    }
    expect(SHELL_HTML).not.toContain(sheet);
    const eager = await readFile(path.join(first, "app.js"), "utf8");
    expect(eager).toContain(`/${sheet}`);
    // The eager files are app.js and every chunk it imports statically, followed through; each page's chunk is imported on demand.
    const read = async (name: string) => readFile(path.join(first, name), "utf8");
    const loaded = new Set(["app.js"]);
    for (const name of loaded) for (const [, chunk] of (await read(name)).matchAll(/(?:from|import)"\.\/([a-z0-9-]+\.js)"/g)) loaded.add(chunk!);
    for (const page of ["capabilities", "prices", "setup"]) {
      const chunks = outputs.filter((name) => new RegExp(`^${page}-[0-9a-z]{8}\\.js$`).test(name));
      expect({ page, chunks: chunks.length }).toEqual({ page, chunks: 1 });
      expect(eager).toContain(`import("./${chunks[0]}")`);
      expect(loaded.has(chunks[0]!)).toBe(false);
    }
    // The matrix's heading and the glyphs' paths are only in the lazy files.
    for (const marker of ["What each provider can make", "Font Awesome Free"]) {
      expect((await Promise.all(outputs.filter((name) => name.endsWith(".js") && !loaded.has(name)).map(read))).some((text) => text.includes(marker))).toBe(true);
      for (const name of loaded) expect({ name, marker, carried: (await read(name)).includes(marker) }).toEqual({ name, marker, carried: false });
    }
  }, BUILD_TIMEOUT_MS);

  test("the editorial stages load their own provenanced stylesheet before they are drawn, and app.css carries none of it", async () => {
    const outputs = await outputsOf(first);
    const sheets = outputs.filter((name) => EDIT_STYLES.test(name));
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    const css = await readFile(path.join(first, sheet));
    expect(sheet).toBe(`l-edit-${sha256(css).slice(7)}.css`);
    expect(css.toString()).toContain(".loudness-choice");
    expect(css.toString()).toContain(".loudness-option");
    const app = await readFile(path.join(first, "app.css"), "utf8");
    expect(app).not.toContain(".loudness-choice");
    expect(app).not.toContain(".loudness-option");
    expect(SHELL_HTML).not.toContain(sheet);
    expect(await readFile(path.join(first, "app.js"), "utf8")).toContain(`/${sheet}`);
  }, BUILD_TIMEOUT_MS);

  test("the boot fallback is a self-contained classic script", async () => {
    const boot = await readFile(path.join(first, "boot.js"), "utf8");
    expect(boot).toContain("The studio was updated. Reload to continue.");
    expect(/\b(?:import|export)\b/.test(boot)).toBe(false);
  }, BUILD_TIMEOUT_MS);

  test("the source digest includes the bundler inputs, copied identity files, styles and shell", async () => {
    const built = await Bun.build({ entrypoints: [path.join(STUDIO_APP_ROOT, STUDIO_ENTRY)], target: "browser", format: "esm", minify: true, sourcemap: "none", metafile: true });
    expect(built.success).toBe(true);
    expect(built.metafile).toBeDefined();
    const inputs = Object.keys(built.metafile!.inputs).map((file) => path.resolve(file));
    expect(inputs).toContain(path.join(REPO_ROOT, "packages/core/src/studio/change-refusals-data.ts"));
    const boot = await Bun.build({ entrypoints: [path.join(WEB_ROOT, "boot.ts")], target: "browser", format: "iife", minify: true, sourcemap: "none", metafile: true });
    expect(boot.success).toBe(true);
    expect(boot.metafile).toBeDefined();
    const bootInputs = Object.keys(boot.metafile!.inputs).map((file) => path.resolve(file));
    expect(bootInputs).toContain(path.join(WEB_ROOT, "boot.ts"));
    expect(bootInputs).toContain(path.join(WEB_ROOT, "update-notice.ts"));
    const files = new Set([
      ...inputs,
      ...bootInputs,
      path.join(STUDIO_APP_ROOT, "build.ts"),
      ...(await identityInputs()).map((name) => path.join(IDENTITY_ROOT, name)),
      ...(await outputsOf(WEB_ROOT)).filter((name) => /^styles\/[^/]+\.css$/.test(name)).map((name) => path.join(WEB_ROOT, name)),
    ]);
    const sources = [...files].map((file) => ({ name: path.relative(REPO_ROOT, file).split(path.sep).join("/"), file }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const lines: string[] = [];
    for (const source of sources) lines.push(`${source.name}\t${sha256(await readFile(source.file))}`);
    expect(firstProvenance.sourceTreeDigest).toBe(sha256(`${lines.join("\n")}\n`));
  }, BUILD_TIMEOUT_MS);

  test("the digest follows imported external files but ignores files outside the bundle", async () => {
    const fixture = path.join(work, "digest-fixture");
    const web = path.join(fixture, "web");
    const external = path.join(fixture, "packages");
    await mkdir(web, { recursive: true });
    await mkdir(external, { recursive: true });
    const entry = path.join(web, "main.ts");
    const imported = path.join(external, "refusals.ts");
    const unused = path.join(external, "unused.ts");
    const unusedWeb = path.join(web, "unused.ts");
    await writeFile(entry, 'import { message } from "../packages/refusals.ts"; console.log(message);\n');
    await writeFile(imported, 'export const message = "original";\n');
    await writeFile(unused, 'export const ignored = "original";\n');
    await writeFile(unusedWeb, 'export const ignored = "original";\n');
    const readDigest = async (): Promise<string> => {
      const built = await Bun.build({ entrypoints: [entry], target: "browser", metafile: true });
      expect(built.success).toBe(true);
      expect(built.metafile).toBeDefined();
      return sourceTreeDigest(Object.keys(built.metafile!.inputs).map((file) => path.resolve(file)), fixture);
    };
    const original = await readDigest();
    await writeFile(imported, 'export const message = "changed";\n');
    const changed = await readDigest();
    expect(changed).not.toBe(original);
    await writeFile(unused, 'export const ignored = "changed";\n');
    await writeFile(unusedWeb, 'export const ignored = "changed";\n');
    expect(await readDigest()).toBe(changed);
  }, BUILD_TIMEOUT_MS);

  test("every CSS URL resolves to a file in the bundle", async () => {
    const outputs = new Set(await outputsOf(first));
    for (const stylesheet of [...outputs].filter((name) => name.endsWith(".css"))) {
      const css = await readFile(path.join(first, stylesheet), "utf8");
      const references = [...css.matchAll(/\burl\(\s*(?:(["'])(.*?)\1|([^)]*?))\s*\)/gi)];
      if (stylesheet === "identity.css") expect(references.length).toBeGreaterThan(0);
      for (const reference of references) {
        const value = (reference[2] ?? reference[3] ?? "").trim();
        expect(value).not.toBe("");
        const url = new URL(value, `http://127.0.0.1/${stylesheet}`);
        expect(url.origin).toBe("http://127.0.0.1");
        const exists = outputs.has(decodeURIComponent(url.pathname.slice(1)));
        expect({ stylesheet, value, exists }).toEqual({ stylesheet, value, exists: true });
      }
    }
  }, BUILD_TIMEOUT_MS);

  test("the fresh bundle stays within the byte budgets", async () => {
    let total = 0;
    for (const name of await outputsOf(first)) {
      const size = (await stat(path.join(first, name))).size;
      expect({ name, withinBudget: size <= 200_000 }).toEqual({ name, withinBudget: true });
      total += size;
    }
    for (const stylesheet of (await outputsOf(first)).filter((name) => name === "app.css" || SHARED_STYLES.test(name) || SHOTS_STYLES.test(name) || BOARD_STYLES.test(name) || CHECKS_STYLES.test(name) || WORKSPACE_STYLES.test(name) || EDIT_STYLES.test(name) || CAPABILITIES_STYLES.test(name) || DELIV_STYLES.test(name))) {
      const size = (await stat(path.join(first, stylesheet))).size;
      expect({ stylesheet, withinBudget: size <= 80_000 }).toEqual({ stylesheet, withinBudget: true });
    }
    // The whole client: fonts, room images, script and styles. About half of it is fonts and images, which do
    // not grow with the product, so this total leaves room for the screens still to come. What a person waits
    // for on any one request is bounded above: no file over 200,000 B and no stylesheet over 80,000 B.
    expect(total).toBeLessThanOrEqual(1_250_000);
  }, BUILD_TIMEOUT_MS);

  test("the shell has the identity and no inline code or remote resource URLs", async () => {
    const shell = await readFile(path.join(first, "index.html"), "utf8");
    expect(shell).toBe(SHELL_HTML);
    expect(shell).toContain('<link rel="icon" href="/assets/gate.svg" type="image/svg+xml">');
    expect(shell).toContain('<link rel="stylesheet" href="/identity.css">');
    expect(shell).toContain('<script src="/identity.js" defer></script>');
    expect(shell).toContain('<script src="/boot.js" defer></script>');
    expect(shell).toContain('<header id="topbar" class="topbar glass-rail is-bar"></header>');
    expect(shell).toContain('<dialog id="dialog" aria-labelledby="dialog-title"></dialog>');
    expect(/<script(?![^>]*\bsrc=)[^>]*>/i.test(shell)).toBe(false);
    expect(/<style[\s>]/i.test(shell)).toBe(false);
    expect(/\sstyle\s*=/i.test(shell)).toBe(false);
    for (const name of await outputsOf(first)) {
      if (!/\.(?:html|css|js|svg)$/.test(name)) continue;
      const text = await readFile(path.join(first, name), "utf8");
      // Neither the SVG namespace nor the maker seal's outbound anchor loads a resource.
      // Exempt only the anchor assignment, not other uses of the same URL.
      const resources = text.replaceAll("http://www.w3.org/2000/svg", "");
      const loads = name === "identity.js" ? resources.replace('seal.href = "https://withbushido.ai/";', "") : resources;
      expect({ name, remote: /https?:\/\//.test(loads) }).toEqual({ name, remote: false });
      expect({ name, bundlesEngine: text.includes("hostedAccounts") || text.includes("studioProductions") }).toEqual({ name, bundlesEngine: false });
    }
  }, BUILD_TIMEOUT_MS);
});
