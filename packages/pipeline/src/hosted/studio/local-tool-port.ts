import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runToolCommand } from "../../../../bridge/src/tool-command.ts";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import type { StudioRenderOutcome, StudioToolPort } from "./agent-ports.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { loadStudioToolRegistry, studioRepeatedInput, studioRepeatedInputName } from "./tools.ts";

const EXTENSIONS: Readonly<Record<string, string>> = {
  "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "video/mp4": ".mp4", "audio/wav": ".wav", "audio/x-wav": ".wav", "audio/mpeg": ".mp3", "audio/mp4": ".m4a",
};
const TYPES: Readonly<Record<string, string>> = { ".mp4": "video/mp4", ".m4a": "audio/mp4", ".png": "image/png", ".wav": "audio/wav", ".json": "application/json" };
/** What a job may take beyond its own deadline to move its files: the store of a running studio holds cached bytes for a scope that ends. */
const STORE_SLACK_MS = 60_000;

/**
 * The tool port on this machine: every job goes through the declared-command path (`runToolCommand`) in a private
 * directory, its inputs read from the store and its outputs put back under the job's owner. A lane, a test or a local
 * job uses it where the deployed render worker (`renderUrl`) is not reachable: it opens no connection and reads no
 * credential. Each job runs in its own artifact scope, the way a claim does, so a store that keeps a cache serves it.
 */
export function localStudioToolPort(store: StudioMediaStore): StudioToolPort {
  const registry = loadStudioToolRegistry();
  const runJob = async (address: Parameters<StudioToolPort["run"]>[0], job: Parameters<StudioToolPort["run"]>[1], owner: Parameters<StudioToolPort["run"]>[2], expectedEpoch: string | null): Promise<StudioRenderOutcome> => {
    const directory = mkdtempSync(join(tmpdir(), "studio-local-tool-"));
    const started = Date.now();
    const [tool, command] = job.command.split("/") as [string, string];
    try {
      const definition = registry.commandsById[job.command];
      if (!definition) throw new Error(`unknown tool command ${job.command}`);
      const repeated = studioRepeatedInput(definition);
      const inputs = new Map<string, { path: string; digest: string; mediaType: string }>();
      for (const input of job.inputs) {
        const bytes = await store.readRange(address, input.digest, { start: 0, end: input.bytes - 1 });
        if (bytes === null) throw new Error("a tool input is not in the store");
        const path = join(directory, repeated ? input.name : `${input.name}${EXTENSIONS[input.mediaType] ?? ""}`);
        writeFileSync(path, bytes);
        inputs.set(input.name, { path, digest: input.digest, mediaType: input.mediaType });
      }
      const result = await runToolCommand(registry, tool, command, job.params as Readonly<Record<string, string | number>>, {
        directory, deadlineMs: job.deadlineMs, resolveInput: async (name) => {
          if (repeated && name === repeated.name) {
            const sequence = job.inputs.map((_, index) => inputs.get(studioRepeatedInputName(name, index)));
            return sequence.every((item) => item !== undefined) ? { sequence } : null;
          }
          return inputs.get(name) ?? null;
        },
      });
      const outcome = { schemaVersion: 1 as const, jobId: job.jobId, tool: { id: tool, version: result.tool.version }, argv: result.argv, wallMs: Date.now() - started };
      if (result.exitCode !== 0) return { ...outcome, status: "failed", reason: "render_failed", outputs: [], values: {} };
      const outputs = [];
      for (const path of Object.values(result.outputs)) {
        const mediaType = TYPES[path.slice(path.lastIndexOf("."))] ?? "application/octet-stream";
        // Each output grant is written only while the production stays active under the epoch the caller fenced with, as the deployed adapter's output store does.
        const media = await store.put({ ...address, unitId: owner.unitId, operation: owner.operation }, readFileSync(path), mediaType, async (tx) => { await assertStudioWorkActive(tx, address, expectedEpoch); });
        outputs.push({ name: basename(path), digest: media.digest, bytes: media.bytes, mediaType: media.mediaType });
      }
      return { ...outcome, status: "ok", reason: null, outputs, values: {} };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  return { run: (address, job, owner, expectedEpoch) => withArtifactScope({ untilMs: Date.now() + job.deadlineMs + STORE_SLACK_MS }, () => runJob(address, job, owner, expectedEpoch)) };
}
