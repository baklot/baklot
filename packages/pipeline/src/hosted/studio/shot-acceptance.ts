import { z } from "zod";
import { artifactRefSchema, controlMediumSchema, creativeStationSchema, digestSchema, engineGateSchema, operationClassSchema, unitKindSchema } from "../../../../core/src/studio/common.ts";
import { studioAgentRoleIdSchema } from "../../../../core/src/studio/agent-charter.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioDigest } from "./contract.ts";

export const STUDIO_SHOT_ACCEPTANCE_FORMAT = "studio-shot-acceptance-v1";
const pricedItem = z.object({
 stageId: creativeStationSchema, operationClass: operationClassSchema, subject: z.string().nullable(),
 quantity: z.number().int().positive().safe(), attempts: z.number().int().positive().safe(),
 state: z.enum(["priced", "held", "connected"]), maximumMicros: z.number().int().nonnegative().safe().nullable(),
}).strict();

const studyArtifact = z.string().regex(/^board-study\/[A-Za-z0-9][A-Za-z0-9._~-]*$/);
const maximumMicros = z.number().int().nonnegative().safe();
const readAttempts = z.number().int().positive().max(2);
/** Exact paid work an acceptance may authorize. Amounts bound the entire slot, including its attempts. */
export const studioShotAcceptedWorkSlotSchema = z.discriminatedUnion("kind", [
 z.object({ kind: z.literal("study"), stageId: creativeStationSchema, operationClass: z.literal("board-study"), artifactId: studyArtifact, workDigest: digestSchema, attemptLimit: z.literal(1), maximumMicros }).strict(),
 z.object({ kind: z.literal("revision_read"), stageId: creativeStationSchema, operationClass: z.literal("model-review"), subject: artifactRefSchema, role: studioAgentRoleIdSchema, taskDigest: digestSchema, attemptLimit: readAttempts, maximumMicros }).strict(),
 z.object({ kind: z.literal("gate_check"), stageId: creativeStationSchema, operationClass: z.literal("model-review"), unitId: z.string().min(1), gate: z.string().min(1), role: studioAgentRoleIdSchema, bindingDigest: digestSchema, taskDigest: digestSchema, preCall: z.boolean(), attemptLimit: readAttempts, maximumMicros }).strict(),
 z.object({ kind: z.literal("gate_instrument"), stageId: creativeStationSchema, operationClass: z.literal("gate-instrument"),
  unitId: z.string().min(1), unitKind: unitKindSchema, gate: engineGateSchema, instrument: z.string().min(1), medium: controlMediumSchema,
  operation: z.string().min(1), checks: z.array(z.string().min(1)).nonempty(), bindingDigest: digestSchema, armingDigest: digestSchema,
  identityDigest: digestSchema, requestDigest: digestSchema, preCall: z.literal(true), attemptLimit: z.literal(2),
  maxAdmissionMicros: z.number().int().positive().safe(), maximumMicros }).strict(),
 z.object({ kind: z.literal("study_read"), stageId: creativeStationSchema, operationClass: z.literal("model-review"), artifactId: studyArtifact, workDigest: digestSchema, role: studioAgentRoleIdSchema, taskDigest: digestSchema, attemptLimit: readAttempts, maximumMicros }).strict(),
]).superRefine((slot, ctx) => {
 if (slot.kind !== "gate_instrument") return;
 const doubled = slot.maxAdmissionMicros * slot.attemptLimit;
 if (!Number.isSafeInteger(doubled) || slot.maximumMicros !== doubled) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["maximumMicros"], message: "the slot must cover both admission maxima" });
 if (new Set(slot.checks).size !== slot.checks.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["checks"], message: "check identities must be unique" });
});
export type StudioShotAcceptedWorkSlot = z.infer<typeof studioShotAcceptedWorkSlotSchema>;
export type StudioGateInstrumentSlot = Extract<StudioShotAcceptedWorkSlot, { readonly kind: "gate_instrument" }>;

/** Slot identity omits the authorized amount and attempt limit, so duplicate subjects cannot acquire two allowances. */
export function studioShotAcceptedWorkIdentity(slot: StudioShotAcceptedWorkSlot): string {
 if (slot.kind === "gate_instrument") {
  const { maximumMicros: _maximum, maxAdmissionMicros: _each, attemptLimit: _attempts, ...identity } = slot;
  return studioDigest(identity);
 }
 if (slot.kind === "gate_check") {
  const { maximumMicros: _maximum, attemptLimit: _attempts, preCall: _preCall, ...identity } = slot;
  return studioDigest(identity);
 }
 const { maximumMicros: _maximum, attemptLimit: _attempts, ...identity } = slot;
 return studioDigest(identity);
}

/** Every planned slot must exactly match one frozen slot; neither side may repeat an identity. */
export function studioShotAcceptedWorkSubset(accepted: readonly StudioShotAcceptedWorkSlot[], planned: readonly StudioShotAcceptedWorkSlot[]): boolean {
 const indexed = new Map<string, string>();
 for (const slot of accepted) {
  const valid = studioShotAcceptedWorkSlotSchema.safeParse(slot);
  if (!valid.success) return false;
  const key = studioShotAcceptedWorkIdentity(valid.data);
  if (indexed.has(key)) return false;
  indexed.set(key, studioDigest(valid.data));
 }
 const seen = new Set<string>();
 for (const slot of planned) {
  const valid = studioShotAcceptedWorkSlotSchema.safeParse(slot);
  if (!valid.success) return false;
  const key = studioShotAcceptedWorkIdentity(valid.data);
  if (seen.has(key) || indexed.get(key) !== studioDigest(valid.data)) return false;
  seen.add(key);
 }
 return true;
}

export function studioShotAcceptedWorkMatches(accepted: StudioShotAcceptedWorkSlot, planned: StudioShotAcceptedWorkSlot): boolean {
 return studioShotAcceptedWorkSubset([accepted], [planned]);
}

/** Work may disappear after another authorized operation finishes, but new or changed work needs a new price. */
export function studioShotAcceptedStudySubset(accepted: readonly { readonly artifactId: string; readonly workDigest: string }[], planned: readonly { readonly artifactId: string; readonly workDigest: string }[]): boolean {
 const frozen = new Map<string, string>();
 for (const study of accepted) {
  if (frozen.has(study.artifactId)) return false;
  frozen.set(study.artifactId, study.workDigest);
 }
 const seen = new Set<string>();
 for (const study of planned) {
  if (seen.has(study.artifactId) || frozen.get(study.artifactId) !== study.workDigest) return false;
  seen.add(study.artifactId);
 }
 return true;
}

export const studioShotAcceptanceSchema = z.object({
 format: z.literal(STUDIO_SHOT_ACCEPTANCE_FORMAT), state: z.enum(["pending", "recorded", "obsolete"]),
 productionId: z.string().min(1), candidateId: z.string().regex(/^cand_[a-f0-9]{32}$/), callId: z.string().regex(/^call_[a-f0-9]{32}$/),
 owner: z.object({ kind: z.literal("person"), accountId: z.string().min(1) }).strict(),
 authorizedEpoch: z.string().uuid().nullable(), acceptedAt: z.string().datetime(),
 shotRefs: z.array(artifactRefSchema),
 studies: z.array(z.object({ artifactId: z.string().regex(/^board-study\/[A-Za-z0-9][A-Za-z0-9._~-]*$/), workDigest: digestSchema }).strict()),
 studiesReady: z.boolean(), offerDigest: digestSchema, forecastDigest: digestSchema, quoteDigest: digestSchema,
 startsDigest: digestSchema.nullable(), ceilingMicros: z.number().int().nonnegative().safe().nullable(), items: z.array(pricedItem),
 /** Missing only on records made before item-specific work authorization existed. */
 slots: z.array(studioShotAcceptedWorkSlotSchema).optional(),
 executor: z.object({ choice: z.enum(["assistant", "studio"]), revision: z.number().int().nonnegative().safe() }).strict().optional(),
 readSlotsComplete: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
 for (const [label, ids] of [["shotRefs", value.shotRefs.map((ref) => ref.artifactId)], ["studies", value.studies.map((study) => study.artifactId)]] as const) {
  if (new Set(ids).size !== ids.length || ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [label], message: "identifiers must be unique and sorted" });
 }
 if (value.owner.accountId.length === 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["owner"], message: "owner is required" });
 if (value.ceilingMicros !== null && value.startsDigest === null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["startsDigest"], message: "a priced acceptance requires its confirmed quote" });
 if (value.slots !== undefined && value.executor === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["executor"], message: "item-specific work requires its quoted executor" });
 if (value.readSlotsComplete === true && value.slots === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slots"], message: "a complete work quote requires its slots" });
 if (value.slots !== undefined) {
  if (!studioShotAcceptedWorkSubset(value.slots, value.slots)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slots"], message: "work slot identities must be unique" });
  const total = value.slots.reduce((sum, slot) => sum + slot.maximumMicros, 0);
  if (!Number.isSafeInteger(total) || (value.slots.length > 0 && (value.ceilingMicros === null || total > value.ceilingMicros))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slots"], message: "slot maxima must fit the confirmed finite ceiling" });
  const studies = new Map(value.studies.map((study) => [study.artifactId, study.workDigest]));
  if (value.slots.some((slot) => (slot.kind === "study" || slot.kind === "study_read") && studies.get(slot.artifactId) !== slot.workDigest)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["slots"], message: "a study slot must name frozen study work" });
 }
});
export type StudioShotAcceptance = z.infer<typeof studioShotAcceptanceSchema>;

/**
 * The reviewed Resume names immutable acceptance content. Lifecycle state and the read-completion marker are progress, so both
 * are excluded. The exact slots, bindings and read identities stay in the digest, so changing any of them still changes it.
 */
export function studioShotAcceptanceDigest(acceptance: StudioShotAcceptance): string {
 const { state: _state, readSlotsComplete: _readSlotsComplete, ...immutable } = acceptance;
 return studioDigest(immutable);
}
export function studioShotAcceptancePath(address: StudioAddress, candidateId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/shotAcceptances/${candidateId}`;
}

/** The active accepted list whose agent reads cannot use standing limits. */
export function studioShotAcceptanceReadFencePath(address: StudioAddress): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/shotAcceptanceState/readFence`;
}

export async function readStudioShotAcceptanceReadFence(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioShotAcceptance | null> {
 const raw = await reader.get<unknown>(studioShotAcceptanceReadFencePath(address));
 if (raw === null) return null;
 if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "candidateId,format"
  || !("format" in raw) || raw.format !== "studio-shot-acceptance-read-fence-v1" || !("candidateId" in raw) || typeof raw.candidateId !== "string") throw new StateConflict("invalid shot acceptance read fence");
 const accepted = await readStudioShotAcceptance(reader, address, raw.candidateId);
 if (accepted === null) throw new StateConflict("shot acceptance read fence lost its record");
 return accepted;
}
export async function readStudioShotAcceptance(reader: Pick<StateTransaction, "get">, address: StudioAddress, candidateId: string): Promise<StudioShotAcceptance | null> {
 const raw = await reader.get<unknown>(studioShotAcceptancePath(address, candidateId));
 if (raw === null) return null;
 const parsed = studioShotAcceptanceSchema.safeParse(raw);
 if (!parsed.success || parsed.data.productionId !== address.productionId || parsed.data.candidateId !== candidateId || parsed.data.owner.accountId !== address.accountId) throw new StateConflict("invalid shot acceptance");
 return parsed.data;
}
