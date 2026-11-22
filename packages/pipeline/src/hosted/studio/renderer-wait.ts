import { z } from "zod";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { StudioControllerRefused, type StudioAddress } from "./controller-core.ts";
import { readStudioWorkFence } from "./resume-hold.ts";

/** A queued transform waits for a renderer-capable worker to resume it. */
export class StudioRendererWaiting extends StudioControllerRefused {
 readonly kind = "renderer_wait";
 constructor(readonly logicalStepId: string) {
  super("the renderer wait resumes this step", ["renderer_wait", logicalStepId]);
  this.name = "StudioRendererWaiting";
 }
}
export const STUDIO_RENDERER_WAIT_FORMAT = "studio-renderer-wait-v1";

export interface StudioRendererWaitEntry {
 readonly logicalStepId: string;
 readonly unitId: string;
 readonly shotId: string;
 readonly artifact: "shot-still" | "take";
 readonly attempt: number;
 readonly inputDigest: string;
 readonly actionId: string;
 readonly heldAtMs: number;
 readonly nextAtMs: number;
}
export type StudioRendererResume = "resumed" | "busy" | "deferred" | "stale" | "stopped";
export interface StudioRendererWaitDocument {
 readonly format: typeof STUDIO_RENDERER_WAIT_FORMAT;
 readonly steps: Readonly<Record<string, StudioRendererWaitEntry>>;
}

const text = z.string().min(1).max(500).refine((value) => /\S/.test(value));
const time = z.number().int().nonnegative().safe();
const entrySchema = z.object({
 logicalStepId: text, unitId: text, shotId: text, artifact: z.enum(["shot-still", "take"]),
 attempt: z.number().int().positive().safe(), inputDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
 actionId: text, heldAtMs: time, nextAtMs: time,
}).strict().refine((entry) => entry.unitId === `shot/${entry.shotId}` && entry.logicalStepId === `shot/${entry.shotId}/${entry.artifact === "shot-still" ? "still" : "take"}/${entry.attempt}`);
const documentSchema = z.object({ format: z.literal(STUDIO_RENDERER_WAIT_FORMAT), steps: z.record(z.string(), entrySchema) }).strict();

export function studioRendererWaitPath(address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/rendererWait`;
}

export async function readStudioRendererWaitDocument(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioRendererWaitDocument | null> {
 const value = await reader.get<unknown>(studioRendererWaitPath(address));
 if (value === null) return null;
 const parsed = documentSchema.safeParse(value);
 if (!parsed.success || Object.entries(parsed.data.steps).some(([key, entry]) => key !== entry.logicalStepId)) throw new StateConflict("invalid renderer wait document");
 return parsed.data;
}

export async function readStudioRendererWait(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly StudioRendererWaitEntry[]> {
 const document = await readStudioRendererWaitDocument(reader, address);
 return Object.values(document?.steps ?? {}).sort((a, b) => a.heldAtMs - b.heldAtMs || (a.logicalStepId < b.logicalStepId ? -1 : a.logicalStepId > b.logicalStepId ? 1 : 0));
}

export function sameStudioRendererWaitEntry(a: StudioRendererWaitEntry | undefined, b: StudioRendererWaitEntry): boolean {
 return a !== undefined && a.logicalStepId === b.logicalStepId && a.unitId === b.unitId && a.shotId === b.shotId && a.artifact === b.artifact && a.attempt === b.attempt && a.inputDigest === b.inputDigest && a.actionId === b.actionId && a.heldAtMs === b.heldAtMs && a.nextAtMs === b.nextAtMs;
}

export function withStudioRendererWait(document: StudioRendererWaitDocument | null, entry: StudioRendererWaitEntry): StudioRendererWaitDocument {
 if (!entrySchema.safeParse(entry).success) throw new StateConflict("invalid renderer wait entry");
 return { format: STUDIO_RENDERER_WAIT_FORMAT, steps: { ...document?.steps, [entry.logicalStepId]: entry } };
}

export function withoutStudioRendererWait(document: StudioRendererWaitDocument | null, logicalStepId: string): StudioRendererWaitDocument | null {
 if (document === null || !Object.hasOwn(document.steps, logicalStepId)) return document;
 const steps = { ...document.steps };
 delete steps[logicalStepId];
 return Object.keys(steps).length === 0 ? null : { format: STUDIO_RENDERER_WAIT_FORMAT, steps };
}

export function writeStudioRendererWait(tx: StateTransaction, address: StudioAddress, before: StudioRendererWaitDocument | null, next: StudioRendererWaitDocument | null): void {
 if (before === next) return;
 const path = studioRendererWaitPath(address);
 if (next === null) { if (before !== null) { assertStateMutationBudget([]); tx.delete(path); } return; }
 const parsed = documentSchema.safeParse(next);
 if (!parsed.success || Object.entries(parsed.data.steps).some(([key, entry]) => key !== entry.logicalStepId)) throw new StateConflict("invalid renderer wait document");
 assertStateMutationBudget([next]);
 if (before === null) tx.create(path, next); else tx.set(path, next);
}

export async function dropStudioRendererWait(db: StateDatabase, address: StudioAddress, entry: StudioRendererWaitEntry, expectedEpoch: string | null): Promise<boolean> {
 return db.transaction(async (tx) => {
  const [before, fence] = await Promise.all([readStudioRendererWaitDocument(tx, address), readStudioWorkFence(tx, address)]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch || !sameStudioRendererWaitEntry(before?.steps[entry.logicalStepId], entry)) return false;
  writeStudioRendererWait(tx, address, before, withoutStudioRendererWait(before, entry.logicalStepId));
  return true;
 });
}

export async function deferStudioRendererWait(db: StateDatabase, address: StudioAddress, entry: StudioRendererWaitEntry, nextAtMs: number, expectedEpoch: string | null): Promise<boolean> {
 if (!Number.isSafeInteger(nextAtMs) || nextAtMs < 0) throw new StateConflict("invalid renderer wait time");
 return db.transaction(async (tx) => {
  const [before, fence] = await Promise.all([readStudioRendererWaitDocument(tx, address), readStudioWorkFence(tx, address)]);
  if (fence.state !== "active" || fence.epoch !== expectedEpoch || !sameStudioRendererWaitEntry(before?.steps[entry.logicalStepId], entry)) return false;
  writeStudioRendererWait(tx, address, before, withStudioRendererWait(before, { ...entry, nextAtMs }));
  return true;
 });
}
