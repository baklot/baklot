import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemotionAssembler } from "../../assembly/src/assemble.ts";
import {
  readFramedMediaStream,
  writeFramedMediaStream,
  writeFramedOutcome,
  type ConstituentFile,
} from "../src/media-framing.ts";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type {
  ArtifactStore,
  AssemblyOutcome,
  AssemblyRequest,
  StoredArtifact,
} from "../../core/src/ports.ts";

export interface IsolatedAssemblyInput {
  readonly request: AssemblyRequest;
  readonly inputDir: string;
  readonly outputDir: string;
}

class EphemeralScopedStore implements ArtifactStore {
  constructor(private readonly dir: string) { }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const bytes = typeof source === "string" ? await readFile(source) : Buffer.from(source);
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
    const dest = join(this.dir, digest.replace("sha256:", ""));
    await writeFile(dest, bytes);
    return {
      digest,
      path: dest,
      bytes: bytes.length,
      mediaType,
    };
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const dest = join(this.dir, digest.replace("sha256:", ""));
    const info = await stat(dest).catch(() => null);
    if (!info?.isFile()) return null;
    return {
      digest,
      path: dest,
      bytes: info.size,
      mediaType: "application/octet-stream",
    };
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const dest = join(this.dir, digest.replace("sha256:", ""));
    try {
      const bytes = await readFile(dest);
      const computed = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      return computed === digest;
    } catch {
      return false;
    }
  }
}

export async function runIsolatedAssembly(input: IsolatedAssemblyInput): Promise<AssemblyOutcome> {
  const { request, inputDir, outputDir } = input;
  await mkdir(outputDir, { recursive: true });

  const store = new EphemeralScopedStore(inputDir);
  const assembler = new RemotionAssembler(store, {
    workDir: join(outputDir, "render"),
    bundleRoot: join(outputDir, "bundles"),
  });

  const outcome = await assembler.assemble(request);
  return outcome;
}

async function main() {
  const metaHeader = process.argv[2];
  if (!metaHeader) throw new Error("Missing metadata header parameter");

  const { request, constituentCount } = JSON.parse(
    Buffer.from(metaHeader, "base64url").toString("utf8")
  ) as { request: AssemblyRequest; constituentCount: number };

  if (!request || !Number.isSafeInteger(constituentCount) || constituentCount < 0) {
    throw new Error("Invalid assembly metadata");
  }

  // Materialize inside ephemeral scratch strictly private to this gVisor sandbox instance
  const workDir = await mkdtemp(join(tmpdir(), "sandbox-assembly-"));
  const inputDir = join(workDir, "inputs");
  const outputDir = join(workDir, "outputs");
  await mkdir(inputDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });

  try {
    // 1. Read framed media constituents directly from process.stdin into sandbox scratch
    await readFramedMediaStream(process.stdin, inputDir, constituentCount);

    // 2. Execute Remotion assembly with zero credentials and blocked network
    const outcome = await runIsolatedAssembly({
      request,
      inputDir,
      outputDir,
    });

    // 3. Write outcome header/JSON to process.stdout
    writeFramedOutcome(outcome, process.stdout);

    // 4. If rendered, stream back the output files to process.stdout
    if (outcome.kind === "rendered") {
      const outputFiles: ConstituentFile[] = [];

      const cutPath = join(outputDir, `${outcome.digest.replace("sha256:", "")}.mp4`);
      const cutStat = await stat(cutPath).catch(() => null);
      if (!cutStat?.isFile()) {
        throw new Error(`Rendered cut file not found at ${cutPath}`);
      }
      outputFiles.push({
        digest: outcome.digest,
        path: cutPath,
        size: cutStat.size,
      });

      if (outcome.timelineBundle?.archiveDigest) {
        const archPath = join(outputDir, `${outcome.timelineBundle.archiveDigest.replace("sha256:", "")}.zip`);
        const archStat = await stat(archPath).catch(() => null);
        if (archStat?.isFile()) {
          outputFiles.push({
            digest: outcome.timelineBundle.archiveDigest,
            path: archPath,
            size: archStat.size,
          });
        }
      }

      await writeFramedMediaStream(outputFiles, process.stdout);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    console.error("Isolated assembly worker failed:", err);
    process.exitCode = 1;
  });
}
