import { createHash } from "node:crypto";
import { posix } from "node:path";

export type PackSourceReader = (path: string) => Uint8Array;
const scanners = {
 ts: new Bun.Transpiler({ loader: "ts" }),
 tsx: new Bun.Transpiler({ loader: "tsx" }),
};

/** Engine worker entry points, command implementations, and runtime-read contracts shared by worker-backed instruments. */
export const ENGINE_SHARED_WORKER_FILES: readonly string[] = [
 "packages/bridge/inspection-worker/measure.ts",
 "packages/bridge/inspection-worker/decode.ts",
 "packages/pipeline/src/hosted/studio/tools.ts",
 "packages/bridge/src/tool-command.ts",
 "contracts/studio/tool-commands/assembly.json",
 "contracts/studio/tool-commands/l-agents.json",
 "contracts/studio/tool-commands/l-assets.json",
 "contracts/studio/tool-commands/l-deliv.json",
 "contracts/studio/tool-commands/l-edit.json",
 "contracts/studio/tool-commands/l-f.json",
 "contracts/studio/tool-commands/l-ij.json",
 "contracts/studio/tool-commands/l-prod.json",
 "contracts/studio/tools/archive.json",
 "contracts/studio/tools/blender.json",
 "contracts/studio/tools/ffmpeg.json",
 "contracts/studio/tools/ffprobe.json",
 "contracts/studio/tools/final-checks.json",
 "contracts/studio/tools/imagemagick.json",
 "contracts/studio/tools/master.json",
 "contracts/studio/tools/opencv.json",
 "contracts/studio/tools/potrace.json",
 "contracts/studio/tools/product-measure.json",
 "contracts/studio/tools/remotion.json",
 "contracts/studio/tools/sha256.json",
 "contracts/studio/tools/source-ledger.json",
 "contracts/studio/tools/studio-records.json",
 "contracts/studio/tools/tesseract.json",
 "contracts/studio/tools/whisper.json",
];

export type InstrumentSource = { readonly module: string; readonly worker?: string; readonly workers?: readonly string[] };
const REGISTRY = "pack:checks/instruments/index.ts";
// The generated link connects the engine to the active pack; it is not part of an instrument's implementation.
// Following it would hash the generated release into the release itself and make paths part of the digest.
const GENERATED_LINK = "engine:packages/pipeline/src/hosted/studio/pack-link.ts";
const GENERATED_RELEASE = "pack:release.json";

/** Hash instrument imports and shared runtime bytes without traversing the registry's unrelated imports. */
export function instrumentClosure(declaration: InstrumentSource, read: PackSourceReader): Record<string, string> {
 const workers = [...(declaration.worker === undefined ? [] : [declaration.worker]), ...(declaration.workers ?? [])];
 const closure = importClosure(`pack:${declaration.module}`, read);
 for (const worker of workers) Object.assign(closure, importClosure(`pack:${worker}`, read));
 for (const file of [
  REGISTRY,
  "engine:packages/pipeline/src/hosted/studio/instruments/index.ts",
  "engine:packages/pipeline/src/hosted/studio/instruments/controls.ts",
  ...(workers.length ? ENGINE_SHARED_WORKER_FILES.map((path) => `engine:${path}`) : []),
 ]) closure[file] = createHash("sha256").update(read(file)).digest("hex");
 return Object.fromEntries(Object.entries(closure).sort(([a], [b]) => a.localeCompare(b)));
}

/** Hash the transitive local imports of a pack or engine entry using stable namespace keys. */
export function importClosure(module: string, read: PackSourceReader): Record<string, string> {
 const hashes: Record<string, string> = {};
 const pending = [module];
 const decoder = new TextDecoder();
 while (pending.length > 0) {
  const file = pending.pop()!;
  if (file === GENERATED_LINK || file === GENERATED_RELEASE) continue;
  if (Object.hasOwn(hashes, file)) continue;
  const bytes = read(file);
  hashes[file] = createHash("sha256").update(bytes).digest("hex");
  if (file === REGISTRY) continue;
  if (!file.endsWith(".ts") && !file.endsWith(".tsx")) continue;
  const scanner = file.endsWith(".tsx") ? scanners.tsx : scanners.ts;
  for (const entry of scanner.scanImports(decoder.decode(bytes))) {
   const specifier = entry.path;
   if (specifier.startsWith(".")) {
    const colon = file.indexOf(":");
    if (colon < 0) throw new Error(`entry lacks a namespace: ${file}`);
    const kind = file.slice(0, colon);
    const target = posix.normalize(posix.join(posix.dirname(file.slice(colon + 1)), specifier));
    if (target === ".." || target.startsWith("../")) throw new Error(`import escapes ${kind} root`);
    pending.push(`${kind}:${target}`);
   } else {
    const alias = /^@baklot\/([^/]+)\/src\/(.+)$/.exec(specifier);
    if (alias) pending.push(`engine:packages/${alias[1]}/src/${alias[2]}`);
   }
  }
 }
 return hashes;
}
