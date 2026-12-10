import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Builds the studio client into apps/studio/dist (L73). The same sources give the same bytes: the bundle is minified
 * by Bun.build, the shell and provenance carry no time or path, and the provenance record names every output file's
 * digest, the digest of the source tree, the Bun version and the entry. The server refuses to start when a served file
 * differs from that record (server/static.ts).
 */

export const STUDIO_PROVENANCE_FORMAT = "studio-bundle-provenance-v2";
export const STUDIO_ENTRY = "web/main.ts";
export const STUDIO_PROVENANCE_FILE = "provenance.json";

export interface ProvenanceFile {
  readonly path: string;
  readonly sha256: string;
}

export interface StudioProvenance {
  readonly format: typeof STUDIO_PROVENANCE_FORMAT;
  /** sha256 over the sorted paths and content digests of the bundled, copied and generated-shell inputs. */
  readonly sourceTreeDigest: string;
  readonly entry: string;
  readonly bunVersion: string;
  /** Every output file except this record, sorted by path. */
  readonly files: readonly ProvenanceFile[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(here, "../..");
const identityRoot = path.resolve(here, "../../packages/identity");
export const STUDIO_APP_ROOT = here;
export const STUDIO_DIST_DIR = path.join(here, "dist");

/** The shell every screen path serves. It has no script or style text of its own: only links to bundled files. */
export const SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>Baklot</title>
<link rel="icon" href="/assets/gate.svg" type="image/svg+xml">
<link rel="stylesheet" href="/identity.css">
<link rel="stylesheet" href="/app.css">
<script src="/identity.js" defer></script>
<script src="/boot.js" defer></script>
</head>
<body>
<header id="topbar" class="topbar glass-rail is-bar"></header>
<main id="main" tabindex="-1"></main>
<dialog id="dialog" aria-labelledby="dialog-title"></dialog>
<script type="module" src="/app.js"></script>
</body>
</html>
`;

export async function buildStudioBundle(options: { readonly outDir?: string } = {}): Promise<StudioProvenance> {
  const outDir = options.outDir ?? STUDIO_DIST_DIR;
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // Bun can put CSS imported by a lazy module in the entry's CSS. Build the shared pages' sheet, the Checks pages' sheet, the workspace pages' sheet, the editorial stages' sheet
  // and the capabilities pages' sheet separately and give this revision's JavaScript their exact URLs, so stale JS cannot pair with a different sheet after a
  // deploy. Each loads with its lazy screens, so neither weighs on the eager app.css.
  const stylesDir = path.join(here, "web/styles");
  const styleFiles = (await listFiles(stylesDir)).filter((file) => !file.includes("/") && file.endsWith(".css"));
  const sharedStyleFiles = styleFiles.filter((file) => file.startsWith("65-l-assets"));
  const boardStyleFiles = styleFiles.filter((file) => file.startsWith("80-l-board"));
  const shotsStyleFiles = styleFiles.filter((file) => file.startsWith("82-l-shots"));
  const checksStyleFiles = styleFiles.filter((file) => file.startsWith("90-l-g"));
  const editStyleFiles = styleFiles.filter((file) => file.startsWith("80-l-edit"));
  const workspaceStyleFiles = styleFiles.filter((file) => file.startsWith("85-l-workspace"));
  const capabilitiesStyleFiles = styleFiles.filter((file) => file.startsWith("86-l-capabilities"));
  const delivStyleFiles = styleFiles.filter((file) => file.startsWith("85-l-deliv"));
  const lazyStyleFiles = [...sharedStyleFiles, ...boardStyleFiles, ...shotsStyleFiles, ...checksStyleFiles, ...workspaceStyleFiles, ...editStyleFiles, ...capabilitiesStyleFiles, ...delivStyleFiles];
  const appStyleFiles = styleFiles.filter((file) => !lazyStyleFiles.includes(file));
  const sharedStyles = new Uint8Array(await (await bundleStyles(stylesDir, sharedStyleFiles)).arrayBuffer());
  const sharedStyleName = `l-assets-${digest(sharedStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, sharedStyleName), sharedStyles);
  const boardStyles = new Uint8Array(await (await bundleStyles(stylesDir, boardStyleFiles)).arrayBuffer());
  const boardStyleName = `l-board-${digest(boardStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, boardStyleName), boardStyles);
  const shotsStyles = new Uint8Array(await (await bundleStyles(stylesDir, shotsStyleFiles)).arrayBuffer());
  const shotsStyleName = `l-shots-${digest(shotsStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, shotsStyleName), shotsStyles);
  const checksStyles = new Uint8Array(await (await bundleStyles(stylesDir, checksStyleFiles)).arrayBuffer());
  const checksStyleName = `l-g-${digest(checksStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, checksStyleName), checksStyles);
  const editStyles = new Uint8Array(await (await bundleStyles(stylesDir, editStyleFiles)).arrayBuffer());
  const editStyleName = `l-edit-${digest(editStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, editStyleName), editStyles);
  const workspaceStyles = new Uint8Array(await (await bundleStyles(stylesDir, workspaceStyleFiles)).arrayBuffer());
  const workspaceStyleName = `l-workspace-${digest(workspaceStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, workspaceStyleName), workspaceStyles);
  const capabilitiesStyles = new Uint8Array(await (await bundleStyles(stylesDir, capabilitiesStyleFiles)).arrayBuffer());
  const capabilitiesStyleName = `l-capabilities-${digest(capabilitiesStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, capabilitiesStyleName), capabilitiesStyles);
  const delivStyles = new Uint8Array(await (await bundleStyles(stylesDir, delivStyleFiles)).arrayBuffer());
  const delivStyleName = `l-deliv-${digest(delivStyles).slice(7)}.css`;
  await Bun.write(path.join(outDir, delivStyleName), delivStyles);
  await Bun.write(path.join(outDir, "app.css"), await bundleStyles(stylesDir, appStyleFiles));

  const built = await Bun.build({
    entrypoints: [path.join(here, STUDIO_ENTRY)],
    outdir: outDir,
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "none",
    metafile: true,
    splitting: true,
    define: {
      STUDIO_SHARED_STYLESHEET_URL: JSON.stringify(`/${sharedStyleName}`), STUDIO_BOARD_STYLESHEET_URL: JSON.stringify(`/${boardStyleName}`),
      STUDIO_CHECKS_STYLESHEET_URL: JSON.stringify(`/${checksStyleName}`), STUDIO_WORKSPACE_STYLESHEET_URL: JSON.stringify(`/${workspaceStyleName}`),
      STUDIO_EDIT_STYLESHEET_URL: JSON.stringify(`/${editStyleName}`), STUDIO_CAPABILITIES_STYLESHEET_URL: JSON.stringify(`/${capabilitiesStyleName}`),
      STUDIO_DELIV_STYLESHEET_URL: JSON.stringify(`/${delivStyleName}`),
      STUDIO_SHOTS_STYLESHEET_URL: JSON.stringify(`/${shotsStyleName}`),
    },
    naming: { entry: "app.js", chunk: "[name]-[hash].js" },
  });
  if (!built.success) {
    const messages = built.logs.map((log) => log.message).join("\n");
    throw new Error(`studio client build failed:\n${messages}`);
  }
  if (built.metafile === undefined || Object.keys(built.metafile.inputs).length === 0) {
    throw new Error("studio client build did not report its inputs");
  }

  const boot = await Bun.build({
    entrypoints: [path.join(here, "web/boot.ts")],
    outdir: outDir,
    target: "browser",
    format: "iife",
    minify: true,
    sourcemap: "none",
    metafile: true,
    naming: "boot.js",
  });
  if (!boot.success) throw new Error(`studio boot build failed:\n${boot.logs.map((log) => log.message).join("\n")}`);
  if (boot.metafile === undefined || Object.keys(boot.metafile.inputs).length === 0) {
    throw new Error("studio boot build did not report its inputs");
  }

  const identityFiles = (await listFiles(identityRoot)).filter(isStudioIdentityFile);
  for (const relative of identityFiles) {
    const destination = path.join(outDir, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(identityRoot, relative), destination);
  }
  await writeFile(path.join(outDir, "index.html"), SHELL_HTML);

  const outputs = await listFiles(outDir);
  const files: ProvenanceFile[] = [];
  for (const relative of outputs) {
    files.push({ path: relative, sha256: digest(await readFile(path.join(outDir, relative))) });
  }
  const provenance: StudioProvenance = {
    format: STUDIO_PROVENANCE_FORMAT,
    sourceTreeDigest: await sourceTreeDigest([
      fileURLToPath(import.meta.url),
      ...Object.keys(built.metafile.inputs).map((input) => path.resolve(input)),
      ...Object.keys(boot.metafile.inputs).map((input) => path.resolve(input)),
      ...styleFiles.map((file) => path.join(stylesDir, file)),
      ...identityFiles.map((relative) => path.join(identityRoot, relative)),
    ]),
    entry: STUDIO_ENTRY,
    bunVersion: Bun.version,
    files,
  };
  await writeFile(path.join(outDir, STUDIO_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}

async function bundleStyles(stylesDir: string, files: readonly string[]): Promise<Blob> {
  const styles = await Bun.build({
    entrypoints: ["studio:styles.css"],
    minify: { whitespace: true, syntax: false, identifiers: false },
    external: ["assets/*", "./assets/*"],
    plugins: [{
      name: "ordered-studio-styles",
      setup(build) {
        build.onResolve({ filter: /^studio:styles\.css$/ }, () => ({ path: "styles.css", namespace: "studio" }));
        build.onLoad({ filter: /^styles\.css$/, namespace: "studio" }, async () => ({
          contents: (await Promise.all(files.map((file) => readFile(path.join(stylesDir, file), "utf8")))).join("\n"),
          loader: "css",
          resolveDir: stylesDir,
        }));
      },
    }],
  });
  if (!styles.success || styles.outputs.length !== 1) throw new Error(`studio styles failed: ${styles.logs.join("\n")}`);
  return styles.outputs[0]!;
}

function isStudioIdentityFile(relative: string): boolean {
  return relative === "identity.css"
    || relative === "identity.js"
    || relative === "assets/gate.svg"
    || relative === "assets/wordmark.svg"
    || /^assets\/fonts\/[^/]+\.woff2$/.test(relative)
    || /^assets\/fonts\/OFL-[^/]+\.txt$/.test(relative)
    || /^assets\/images\/[^/]+\.webp$/.test(relative)
    || /^assets\/marks\/[^/]+\.svg$/.test(relative);
}

/** The digest needs no git, so the image builds without one. Paths are relative to the repository, not the checkout. */
export async function sourceTreeDigest(inputs: readonly string[], root = repositoryRoot): Promise<string> {
  const files = [...new Set(inputs.map((input) => path.resolve(input)))];
  const lines: string[] = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join("/");
    lines.push(`${relative}\t${digest(await readFile(file))}`);
  }
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return digest(Buffer.from(lines.join("\n") + "\n"));
}

/** Every regular file under a directory, relative to it with forward slashes, sorted by path. */
async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    files.push(path.relative(directory, full).split(path.sep).join("/"));
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function digest(bytes: Uint8Array | Buffer): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const provenance = await buildStudioBundle();
  process.stdout.write(`studio client built: ${provenance.files.length} files into ${STUDIO_DIST_DIR}\n`);
}
