import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { STUDIO_PROVENANCE_FILE, STUDIO_PROVENANCE_FORMAT, type StudioProvenance } from "../build.ts";
import { STUDIO_CLIENT_PATHS } from "../web/paths.ts";
import type { StudioContext, StudioRoute, StudioRouteModule } from "./http.ts";

/** A file the server serves: its bytes, its content type and its verified digest. */
export interface StudioBundleFile {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly contentType: string;
}

export interface StudioBundle {
  readonly provenance: StudioProvenance;
  /** Every served file by its path under the bundle, `app.js` for example. */
  readonly files: ReadonlyMap<string, StudioBundleFile>;
  /** The shell every screen path answers with. */
  readonly shell: StudioBundleFile;
}

/** A shell route also supplies the identical document for an unmatched browser navigation. */
export interface StudioShellRoute extends StudioRoute {
  readonly notFound: (ctx: StudioContext) => void;
}

/** Raised when the bundle on disk is not the bundle its provenance names. The server does not start. */
export class StudioBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StudioBundleError";
  }
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".txt": "text/plain; charset=utf-8",
};

const SAFE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/**
 * Loads the bundle and checks every file against its provenance. A missing file or a digest that differs throws, so a
 * deployment cannot serve bytes that were not built from the reviewed sources.
 */
export async function loadStudioBundle(directory: string): Promise<StudioBundle> {
  const provenance = await readProvenance(directory);
  const files = new Map<string, StudioBundleFile>();
  for (const entry of provenance.files) {
    if (!SAFE_PATH.test(entry.path) || entry.path.split("/").includes("..")) throw new StudioBundleError(`provenance names an unsafe path: ${entry.path}`);
    const bytes = await readOrThrow(path.join(directory, entry.path), entry.path);
    const sha256 = digest(bytes);
    if (sha256 !== entry.sha256) throw new StudioBundleError(`served file ${entry.path} differs from its provenance digest`);
    files.set(entry.path, { path: entry.path, bytes, sha256, contentType: contentTypeOf(entry.path) });
  }
  const shell = files.get("index.html");
  if (shell === undefined) throw new StudioBundleError("the provenance does not name index.html");
  return { provenance, files, shell };
}

/** The bundled files at their paths. Any request may read them. */
export function studioAssetRoutes(bundle: StudioBundle): StudioRouteModule {
  return [...bundle.files.values()]
    .filter((file) => file.path !== "index.html")
    .map((file) => ({
      method: "GET",
      path: `/${file.path}`,
      handle: (ctx: StudioContext) => ctx.send(200, cacheHeaders(file.contentType), file.bytes),
    }));
}

/**
 * The shell at every screen path. A screen path is also an API path for some routes (keys, limits), so the shell is served
 * only to a page load (text/html); an API read of the same path gets the JSON route.
 */
export function studioShellRoutes(bundle: StudioBundle): readonly StudioShellRoute[] {
  const notFound = (ctx: StudioContext) => ctx.send(404, cacheHeaders(bundle.shell.contentType), bundle.shell.bytes);
  return STUDIO_CLIENT_PATHS.map((screen) => ({
    method: "GET",
    path: screen,
    handle: (ctx: StudioContext) => ctx.send(200, cacheHeaders(bundle.shell.contentType), bundle.shell.bytes),
    notFound,
  }));
}

/** The routes of the client: each bundled file at its path, and the shell at every screen path. */
export function studioStaticRoutes(bundle: StudioBundle): StudioRouteModule {
  return [...studioAssetRoutes(bundle), ...studioShellRoutes(bundle)];
}

function cacheHeaders(contentType: string): Record<string, string> {
  return { "content-type": contentType, "cache-control": "no-cache" };
}

async function readProvenance(directory: string): Promise<StudioProvenance> {
  const raw = await readOrThrow(path.join(directory, STUDIO_PROVENANCE_FILE), STUDIO_PROVENANCE_FILE);
  const parsed: unknown = JSON.parse(Buffer.from(raw).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || !("format" in parsed) || parsed.format !== STUDIO_PROVENANCE_FORMAT) {
    throw new StudioBundleError("the provenance record has an unknown format");
  }
  return parsed as StudioProvenance;
}

async function readOrThrow(file: string, relative: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await readFile(file));
  } catch {
    throw new StudioBundleError(`the bundle is missing ${relative}`);
  }
}

function contentTypeOf(file: string): string {
  const type = CONTENT_TYPES[path.extname(file)];
  if (type === undefined) throw new StudioBundleError(`no content type for ${file}`);
  return type;
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
