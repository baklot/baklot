import { randomUUID } from "node:crypto";
import { studioRecordingsOpen } from "./recording-gate.ts";
import { z } from "zod";
import { TRANSCRIBE_TIMEOUT_MS } from "../../../../../bridge/src/sandbox-launch.ts";
import { artifactRefSchema, localIdSchema, type ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { assertStateMutationBudget } from "../../state-values.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "../resume-hold.ts";
import { transcribeStudioRecording } from "./transcripts.ts";

const jobSchema = z.object({
 recordingId: localIdSchema, file: artifactRefSchema, epoch: z.string().uuid().nullable(),
 state: z.enum(["pending", "running", "held", "done"]),
 reason: z.enum(["speech_unavailable", "speech_failed", "work_epoch_changed"]).nullable(),
 claimId: z.string().uuid().nullable(), leaseUntilMs: z.number().int().nonnegative().nullable(),
}).strict().superRefine((job, ctx) => {
 const prefix = `recording/${job.recordingId}/`;
 if (!job.file.artifactId.startsWith(prefix) || !/^[1-9][0-9]*$/.test(job.file.artifactId.slice(prefix.length))) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "transcription file does not match recording" });
 if ((job.state === "running") !== (job.claimId !== null && job.leaseUntilMs !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid transcription claim" });
 if ((job.state === "held") !== (job.reason !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid transcription hold" });
});
const indexSchema = z.object({ format: z.literal("studio-transcriptions-v1"), jobs: z.record(localIdSchema, jobSchema) }).strict().superRefine((index, ctx) => {
 for (const [id, job] of Object.entries(index.jobs)) if (id !== job.recordingId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "transcription index identity differs" });
});
export type StudioTranscriptionJob = z.infer<typeof jobSchema>;
export type StudioTranscriptionIndex = z.infer<typeof indexSchema>;

export function studioTranscriptionJobsPath(address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/transcriptions`;
}
export async function readStudioTranscriptionJobs(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioTranscriptionIndex | null> {
 const raw = await reader.get<unknown>(studioTranscriptionJobsPath(address));
 if (raw === null) return null;
 const parsed = indexSchema.safeParse(raw);
 if (!parsed.success) throw new StateConflict("invalid transcription work index");
 return parsed.data;
}

/** Prepare the durable ticket inside the recording's own transaction, before its first write. */
export async function prepareStudioTranscription(tx: StateTransaction, address: StudioAddress, recordingId: string, file: ArtifactRef, epoch: string | null, activeIds: readonly string[], speechAvailable: boolean): Promise<(() => void) & { readonly documents: readonly unknown[] }> {
 const path = studioTranscriptionJobsPath(address), before = await readStudioTranscriptionJobs(tx, address);
 const jobs = Object.fromEntries(Object.entries(before?.jobs ?? {}).filter(([id]) => activeIds.includes(id)));
 jobs[recordingId] = { recordingId, file, epoch, state: speechAvailable ? "pending" : "held", reason: speechAvailable ? null : "speech_unavailable", claimId: null, leaseUntilMs: null };
 const next = indexSchema.parse({ format: "studio-transcriptions-v1", jobs });
 assertStateMutationBudget([next]);
 return Object.assign(() => { if (before === null) tx.create(path, next); else tx.set(path, next); }, { documents: [next] as readonly unknown[] });
}

/** Sweep durable work; a missing decoder is an explicit held state rather than a lost task. */
export async function resumeStudioTranscriptions(rt: StudioRuntime, address: StudioAddress, epoch: string | null, untilMs: number): Promise<void> {
 const now = rt.clock ?? Date.now;
 // While recording is closed a take is held, so a claim would only fail and park its ticket as speech_failed for good. The ticket stays queued until recording opens.
 if (!studioRecordingsOpen(rt.db)) return;
 const initial = await readStudioTranscriptionJobs(rt.db, address);
 for (const id of Object.keys(initial?.jobs ?? {}).sort()) {
  if (now() >= untilMs) return;
  const claimId = randomUUID();
  const claimed = await rt.db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, epoch);
   const index = await readStudioTranscriptionJobs(tx, address), job = index?.jobs[id];
   if (!index || !job || job.state === "done") return null;
   if (job.state === "running" && job.leaseUntilMs! + rt.maxClockSkewMs > now()) return null;
   if (job.state === "held" && job.reason !== "speech_unavailable") return null;
   const reason = job.epoch !== epoch ? "work_epoch_changed" as const : !rt.media?.tool ? "speech_unavailable" as const : null;
   const next: StudioTranscriptionJob = reason === null
    ? { ...job, state: "running", reason: null, claimId, leaseUntilMs: now() + TRANSCRIBE_TIMEOUT_MS + 120_000 + 2 * rt.maxClockSkewMs }
    : { ...job, state: "held", reason, claimId: null, leaseUntilMs: null };
   if (JSON.stringify(next) !== JSON.stringify(job)) tx.set(studioTranscriptionJobsPath(address), { ...index, jobs: { ...index.jobs, [id]: next } });
   return reason === null ? next : null;
  });
  if (claimed === null) continue;
  let failed = false;
  try {
   const result = await transcribeStudioRecording(rt, address, id, { expectedFile: claimed.file, expectedEpoch: epoch });
   if (result === null) failed = true;
  } catch (error) {
   if (error instanceof StudioWorkStopped) return;
   failed = true;
  }
  await rt.db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, epoch);
   const index = await readStudioTranscriptionJobs(tx, address), current = index?.jobs[id];
   if (!index || !current || current.state !== "running" || current.claimId !== claimId || current.epoch !== epoch) return;
   const next: StudioTranscriptionJob = { ...current, state: failed ? "held" : "done", reason: failed ? "speech_failed" : null, claimId: null, leaseUntilMs: null };
   tx.set(studioTranscriptionJobsPath(address), { ...index, jobs: { ...index.jobs, [id]: next } });
  });
 }
}
