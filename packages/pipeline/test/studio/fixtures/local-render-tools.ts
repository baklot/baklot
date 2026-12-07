import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { executeRenderJob } from "../../../../bridge/render-worker/execute.ts";
import { renderFixtureRegistry } from "../../../../bridge/test/render-fixture-registry.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../../src/hosted/artifact-grants.ts";
import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioRenderJob, StudioToolGrantGuard, StudioToolPort } from "../../../src/hosted/studio/agent-ports.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import type { StudioStoredMedia } from "../../../src/hosted/studio/media-ports.ts";
import { clock, type MemoryArtifacts } from "./produce-flow.ts";

/**
 * The render worker and the media store, with the worker's own code: a job runs through `executeRenderJob` (the worker's executor, in
 * this process, with the declared command and real ffmpeg), its inputs read from the bytes the generation runtime stored, its outputs
 * stored and registered as the worker's store does (owned, and granted to the production). Nothing here is stood in but the transport.
 */
export interface LocalRenderTools {
  readonly tools: StudioToolPort;
  readonly media: NonNullable<StudioRuntime["media"]>;
  readonly jobs: StudioRenderJob[];
}

const digestOf = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** One input in the worker's frame: the digest's length, the digest, the byte count, the bytes. */
function framed(bytes: Uint8Array): Buffer {
  const digest = Buffer.from(digestOf(bytes)), header = Buffer.alloc(4 + digest.length + 8);
  header.writeUInt32BE(digest.length);
  digest.copy(header, 4);
  header.writeBigUInt64BE(BigInt(bytes.byteLength), 4 + digest.length);
  return Buffer.concat([header, bytes]);
}

export function localRenderTools(db: StateDatabase, artifacts: MemoryArtifacts): LocalRenderTools {
  const jobs: StudioRenderJob[] = [];
  const made = new Map<string, { readonly bytes: Uint8Array; readonly mediaType: string }>();
  const bytesOf = (digest: string): { readonly bytes: Uint8Array; readonly mediaType: string } => {
    const worked = made.get(digest);
    if (worked !== undefined) return worked;
    return artifacts.bytesOf(digest);
  };
  const own = async (address: StudioAddress, digest: string, mediaType: string, bytes: number, guard?: StudioToolGrantGuard): Promise<void> => {
    await db.transaction(async (tx) => {
      // The deployed store runs the caller's guard in the grant's own transaction (apps/studio/server/app.ts): a refusal grants nothing.
      if (guard !== undefined) await guard(tx);
      const owned = hostedArtifactPath(address.accountId, digest);
      const grant = hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId);
      const [existingOwned, existingGrant] = await Promise.all([tx.get(owned), tx.get(grant)]);
      if (existingOwned === null) tx.create(owned, { digest, mediaType, bytes, verifiedAtMs: clock() });
      if (existingGrant === null) tx.create(grant, { digest, productionId: address.productionId });
    });
  };
  const tools: StudioToolPort = {
    async run(address, job, _owner, _epoch, guard) {
      jobs.push(job);
      const frames = job.inputs.map((input) => {
        const stored = bytesOf(input.digest);
        if (stored.bytes.byteLength !== input.bytes || stored.mediaType !== input.mediaType) throw new Error(`the worker was given ${input.name} with other bytes than its descriptor`);
        return framed(stored.bytes);
      });
      const execution = await executeRenderJob(job, Readable.from(frames), renderFixtureRegistry());
      try {
        for (const file of execution.files) {
          const output = execution.outcome.outputs.find((item) => item.digest === file.digest);
          if (output === undefined) throw new Error("the worker kept a file its outcome does not name");
          const bytes = new Uint8Array(await readFile(file.path));
          made.set(file.digest, { bytes, mediaType: output.mediaType });
          await artifacts.put(bytes, output.mediaType);
          await own(address, file.digest, output.mediaType, bytes.byteLength, guard);
        }
        return { ...execution.outcome, values: JSON.parse(JSON.stringify(execution.outcome.values)) };
      } finally {
        await execution.dispose();
      }
    },
  };
  const stat = async (_address: StudioAddress, digest: string): Promise<StudioStoredMedia | null> => {
    try {
      const stored = bytesOf(digest);
      return { digest, bytes: stored.bytes.byteLength, mediaType: stored.mediaType, durationSeconds: null };
    } catch {
      const owned = await db.get<{ digest: string; bytes: number; mediaType: string }>(hostedArtifactPath(_address.accountId, digest));
      return owned === null ? null : { digest: owned.digest, bytes: owned.bytes, mediaType: owned.mediaType, durationSeconds: null };
    }
  };
  const media = {
    store: {
      stat,
      async checkIntegrity(address: StudioAddress, digest: string) {
        const stored = await stat(address, digest);
        return stored === null ? { kind: "unavailable" as const, reason: "missing" } : { kind: "matched" as const, bytes: stored.bytes, mediaType: stored.mediaType };
      },
    },
    jobs: { async start() { return true; } },
    async notify() { },
  } as unknown as NonNullable<StudioRuntime["media"]>;
  return { tools, media, jobs };
}
