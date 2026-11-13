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

export const STUDIO_PROVENANCE_FORMAT = "studio-bundle-provenance-v1";
export const STUDIO_ENTRY = "web/main.ts";
export const STUDIO_PROVENANCE_FILE = "provenance.json";

export interface ProvenanceFile {
  readonly path: string;
  readonly sha256: string;
}

export interface StudioProvenance {
  readonly format: typeof STUDIO_PROVENANCE_FORMAT;
  /** sha256 over the sorted list of every file under web/, each by its relative path and content digest. */
  readonly sourceTreeDigest: string;
  readonly entry: string;
  readonly bunVersion: string;
  /** Every output file except this record, sorted by path. */
  readonly files: readonly ProvenanceFile[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const STUDIO_APP_ROOT = here;
export const STUDIO_DIST_DIR = path.join(here, "dist");

/** The shell every screen path serves. It has no script or style text of its own: only links to bundled files. */
export const SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Baklot</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<header id="topbar" class="topbar"></header>
<main id="main" tabindex="-1"></main>
<script type="module" src="/app.js"></script>
</body>
</html>
`;

export async function buildStudioBundle(options: { readonly outDir?: string } = {}): Promise<StudioProvenance> {
  const outDir = options.outDir ?? STUDIO_DIST_DIR;
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const built = await Bun.build({
    entrypoints: [path.join(here, STUDIO_ENTRY)],
    outdir: outDir,
    target: "browser",
    format: "esm",
    minify: true,
    sourcemap: "none",
    naming: { entry: "app.js" },
  });
  if (!built.success) {
    const messages = built.logs.map((log) => log.message).join("\n");
    throw new Error(`studio client build failed:\n${messages}`);
  }

  await writeFile(path.join(outDir, "app.css"), await readFile(path.join(here, "web/styles/app.css")));
  await mkdir(path.join(outDir, "fonts"), { recursive: true });
  for (const font of await listFiles(path.join(here, "web/fonts"))) {
    if (font.endsWith(".woff2")) await copyFile(path.join(here, "web/fonts", font), path.join(outDir, "fonts", font));
  }
  await writeFile(path.join(outDir, "index.html"), SHELL_HTML);

  const outputs = await listFiles(outDir);
  const files: ProvenanceFile[] = [];
  for (const relative of outputs) {
    files.push({ path: relative, sha256: digest(await readFile(path.join(outDir, relative))) });
  }
  const provenance: StudioProvenance = {
    format: STUDIO_PROVENANCE_FORMAT,
    sourceTreeDigest: await sourceTreeDigest(),
    entry: STUDIO_ENTRY,
    bunVersion: Bun.version,
    files,
  };
  await writeFile(path.join(outDir, STUDIO_PROVENANCE_FILE), `${JSON.stringify(provenance, null, 2)}\n`);
  return provenance;
}

/** The digest of every source file under web/, by relative path and content. It needs no git, so the image builds without one. */
async function sourceTreeDigest(): Promise<string> {
  const lines: string[] = [];
  for (const relative of await listFiles(path.join(here, "web"))) {
    lines.push(`${relative}\t${digest(await readFile(path.join(here, "web", relative)))}`);
  }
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
