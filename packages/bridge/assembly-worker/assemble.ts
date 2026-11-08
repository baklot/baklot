import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { RemotionAssembler } from "../../assembly/src/assemble.ts";
import { readFramedMediaStream, writeFramedMediaStream, writeFramedOutcome, type ConstituentFile } from "../src/media-framing.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, AssemblyRequest, StoredArtifact } from "../../core/src/ports.ts";

let phase = "init";

export interface AssemblyConstituent { readonly digest: string; readonly size: number; readonly mediaType: string }
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const MEDIA = /^(?:video\/mp4|audio\/(?:mpeg|mp3|wav|x-wav|wave|flac|mp4|aac)|application\/json|image\/(?:png|jpeg))$/;

async function hashFile(path: string): Promise<string> {
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk);
 return `sha256:${hash.digest("hex")}`;
}

/** Maps the exact received paths to their declared, authorized media types. */
export class EphemeralScopedStore implements ArtifactStore {
 private readonly items = new Map<string, StoredArtifact>();
 constructor(private readonly outputDir: string) { }

 async addInputs(descriptors: readonly AssemblyConstituent[], paths: ReadonlyMap<string, string>): Promise<void> {
  if (descriptors.length !== paths.size) throw new Error("Constituent count mismatch");
  for (const descriptor of descriptors) {
   if (!DIGEST.test(descriptor.digest) || !MEDIA.test(descriptor.mediaType) || !Number.isSafeInteger(descriptor.size) || descriptor.size < 1 || this.items.has(descriptor.digest)) throw new Error("Invalid or duplicate constituent descriptor");
   const path = paths.get(descriptor.digest);
   if (!path) throw new Error("Missing framed constituent");
   const info = await stat(path);
   if (!info.isFile() || info.size !== descriptor.size || await hashFile(path) !== descriptor.digest) throw new Error("Constituent integrity mismatch");
   this.items.set(descriptor.digest, { digest: descriptor.digest as ArtifactDigest, path, bytes: info.size, mediaType: descriptor.mediaType });
  }
 }

 async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
  await mkdir(this.outputDir, { recursive: true });
  const scratch = join(this.outputDir, `tmp-${crypto.randomUUID()}`);
  try {
   if (typeof source === "string" && existsSync(source)) await copyFile(source, scratch);
   else await writeFile(scratch, source);
   const digest = await hashFile(scratch) as ArtifactDigest;
   const info = await stat(scratch);
   const existing = this.items.get(digest);
   if (existing) return existing;
   const path = join(this.outputDir, digest.slice(7));
   await copyFile(scratch, path);
   const stored = { digest, path, bytes: info.size, mediaType };
   this.items.set(digest, stored);
   return stored;
  } finally { await rm(scratch, { force: true }); }
 }
 async get(digest: ArtifactDigest): Promise<StoredArtifact | null> { return this.items.get(digest) ?? null; }
 async verify(digest: ArtifactDigest): Promise<boolean> {
  const item = this.items.get(digest);
  if (!item) return false;
  try { const info = await stat(item.path); return info.isFile() && info.size === item.bytes && await hashFile(item.path) === digest; } catch { return false; }
 }
}

function expectedDigests(request: AssemblyRequest): Set<string> {
 return new Set([
  ...request.shots.flatMap(shot => shot.renderKind === "composed" ? [] : [shot.digest]),
  ...request.narration.map(narration => narration.digest),
  ...(request.music ? [request.music] : []),
  ...(request.captionsDigest ? [request.captionsDigest] : []),
  ...(request.ambientBeds ?? []).map(bed => bed.digest),
  ...(request.soundEffects ?? []).map(effect => effect.digest),
 ]);
}

async function main() {
 phase = "init";
 const metaHeader = process.argv[2];
 if (!metaHeader || metaHeader.length > 16_384 || !/^[A-Za-z0-9_-]+$/.test(metaHeader)) throw new Error("Invalid assembly metadata");
 const parsed = JSON.parse(Buffer.from(metaHeader, "base64url").toString("utf8")) as { request: AssemblyRequest; constituentCount: number; constituents: AssemblyConstituent[] };
 if (!parsed.request || !Array.isArray(parsed.constituents) || parsed.constituents.length !== parsed.constituentCount || parsed.constituents.length > 256) throw new Error("Invalid assembly constituents");
 const expected = expectedDigests(parsed.request);
 if (expected.size !== parsed.constituents.length || parsed.constituents.some(item => !expected.has(item.digest))) throw new Error("Assembly request and constituent descriptors differ");
 const workDir = await mkdtemp(join(tmpdir(), "sandbox-assembly-"));
 const inputDir = join(workDir, "inputs"), outputDir = join(workDir, "outputs");
 await mkdir(inputDir); await mkdir(outputDir);
 try {
  phase = "read_inputs";
  const stdinSource = typeof Bun !== "undefined" && Bun.stdin
   ? Readable.fromWeb(Bun.stdin.stream() as unknown as Parameters<typeof Readable.fromWeb>[0])
   : process.stdin;
  const paths = await readFramedMediaStream(stdinSource, inputDir, parsed.constituentCount);

  phase = "store_inputs";
  const store = new EphemeralScopedStore(join(outputDir, "objects"));
  await store.addInputs(parsed.constituents, paths);

  phase = "render";
  const assembler = new RemotionAssembler(store, { workDir: join(outputDir, "render"), bundleRoot: join(outputDir, "bundles") });
  const outcome = await assembler.assemble(parsed.request);

  phase = "verify_outputs";
  const outputFiles: ConstituentFile[] = [];
  if (outcome.kind === "rendered") {
   for (const digest of [outcome.digest, ...(outcome.timelineBundle?.archiveDigest ? [outcome.timelineBundle.archiveDigest] : [])]) {
    const item = await store.get(digest);
    if (!item || !await store.verify(digest)) throw new Error(`Declared assembly output unavailable: ${digest}`);
    outputFiles.push({ digest, path: item.path, size: item.bytes });
   }
  }

  phase = "write_outputs";
  writeFramedOutcome(outcome, process.stdout);
  await writeFramedMediaStream(outputFiles, process.stdout);
 } finally { await rm(workDir, { recursive: true, force: true }); }
}

if (import.meta.main) {
 main().catch(() => {
  console.error(`Isolated assembly worker failed: phase=${phase}`);
  process.exitCode = 1;
 });
}
