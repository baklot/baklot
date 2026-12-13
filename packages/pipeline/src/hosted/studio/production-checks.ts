import { z } from "zod";
import { controlMediumSchema, digestSchema, modelRefSchema, timestampSchema } from "../../../../core/src/studio/common.ts";
import { hostedActionPath, type Action } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import { studioDigest, type StudioInstrumentCheck, type StudioRuntime } from "./contract.ts";
import type { StudioProductionView } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";

const measuredSchema = z.object({
 command: z.array(z.string()), input: z.array(z.string()), sha256: digestSchema,
 values: z.record(z.string(), z.union([z.string(), z.number().finite()])), ran: timestampSchema,
 tool: z.string().min(1), toolVersion: z.string().min(1),
 read: z.object({ model: modelRefSchema, instructionsDigest: digestSchema }).strict().nullable(),
}).strict();
export const studioInstrumentCheckSchema = z.object({
 instrument: z.string().min(1), check: z.string().min(1), result: z.enum(["pass", "fail", "held"]),
 reasons: z.array(z.string()), decides: z.literal(false).optional(), medium: controlMediumSchema.optional(),
 measured: measuredSchema.optional(),
});

export interface StudioShotCheck {
 readonly gate: string;
 readonly evidenceId: string;
 readonly check: StudioInstrumentCheck;
}

/** Only the latest instrument result for each shot gate and cost group on the current binding is shown. */
export async function readStudioProductionChecks(rt: StudioRuntime, address: StudioAddress, view: StudioProductionView, kinds: readonly string[] = ["shot"]): Promise<ReadonlyMap<string, readonly StudioShotCheck[]>> {
 const result = new Map<string, StudioShotCheck[]>();
 if (view.run === null || view.evaluation === null) return result;
 const units = new Map(view.evaluation.units.filter((entry) => kinds.includes(entry.unit.kind)).map((entry) => [entry.unit.id, entry] as const));
 const same = (left: WorkflowBinding, right: WorkflowBinding) => studioDigest(left) === studioDigest(right);
 const latest = new Map<string, WorkflowEvidence>();
 for (const evidence of view.run.evidence) {
  if (evidence.authority !== "instrument") continue;
  const unit = units.get(evidence.unitId);
  if (unit === undefined) continue;
  const groups = unit.instrumentBindings[evidence.gate];
  const aggregate = unit.bindings[evidence.gate];
  const live = evidence.cost === undefined
   ? groups?.judged === undefined && aggregate !== undefined && same(evidence.binding, aggregate)
    ? aggregate : groups?.judged === undefined ? unit.authorityBindings[evidence.gate]?.instrument : undefined
   : groups?.[evidence.cost];
  if (live === undefined || !same(evidence.binding, live)) continue;
  latest.set(`${evidence.unitId}\u0000${evidence.gate}\u0000${evidence.cost ?? "legacy"}`, evidence);
 }
 const results = await Promise.all([...latest.values()].map(async (evidence) => {
  const action = await rt.db.get<Action>(hostedActionPath(address.accountId, evidence.evidenceId));
  const outcome = action?.result;
  const payload = action?.payload;
  if (action === null || action.id !== evidence.evidenceId || action.productionId !== address.productionId ||
   action.kind !== STUDIO_GATE_ACTION_KIND || action.status !== "succeeded" ||
   payload === null || typeof payload !== "object" || Array.isArray(payload) ||
   payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.unitId !== evidence.unitId ||
   payload.gate !== evidence.gate || payload.authority !== evidence.authority ||
   (payload.cost ?? null) !== (evidence.cost ?? null) ||
   payload.binding === undefined || studioDigest(payload.binding) !== studioDigest(evidence.binding) ||
   outcome === null || typeof outcome !== "object" || Array.isArray(outcome) ||
   outcome.evidenceId !== evidence.evidenceId || outcome.result !== evidence.result) {
   throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} disagrees with its action outcome`);
  }
  if (outcome.checks === undefined) return { unitId: evidence.unitId, checks: [] };
  if (!Array.isArray(outcome.checks)) throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has invalid checks`);
  const checks = outcome.checks.map((raw): StudioShotCheck => {
   const parsed = studioInstrumentCheckSchema.safeParse(raw);
   if (!parsed.success) throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} has an invalid check`);
   const { medium, measured, decides, ...base } = parsed.data;
   const check: StudioInstrumentCheck = {
    ...base, ...(medium === undefined ? {} : { medium }), ...(measured === undefined ? {} : { measured }),
    ...(outcome.decides === false || evidence.decides === false || decides === false ? { decides: false as const } : {}),
   };
   if (check.result === "fail" && check.decides !== false && evidence.result !== "fail") throw new StateValueIntegrityError(`gate evidence ${evidence.evidenceId} contradicts a deciding failure`);
   return { gate: evidence.gate, evidenceId: evidence.evidenceId, check };
  });
  return { unitId: evidence.unitId, checks };
 }));
 for (const item of results) {
  const checks = result.get(item.unitId) ?? [];
  checks.push(...item.checks);
  result.set(item.unitId, checks);
 }
 return result;
}
