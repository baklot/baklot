import { validateStudioGateRelease, type StudioCheckConfirmationRef, type StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { studioPolicyDefSchemas, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StateDatabase } from "../production-state.ts";
import { StateConflict } from "../production-state.ts";
import { readStudioCommission } from "./commission-store.ts";
import type { StudioAddress } from "./controller-core.ts";
import { amendStudioPolicy, readStudioPolicy } from "./production.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { studioDigest } from "./contract.ts";

/** The initial still budget for a new production; existing policy snapshots keep their own budget. */
export const STUDIO_PRODUCE_STILL_ATTEMPT_BUDGET = 6;

export type StudioPolicyGateRecord = StudioPolicySnapshot["gates"][number];

/** Confirmations already verified against the stored accepted calls for produce-assessment. */
export type StudioProduceConfirmations = Readonly<Partial<Record<"cel_animation" | "photoreal", StudioCheckConfirmationRef>>>;

/**
 * Picture productions need a verified judge for both media before the agent is the authority. With no release a production has
 * no confirmed call, so a person is the check; a confirmation is only read against the release it names.
 */
export function studioReviewGateRoute(release: StudioGateRelease | undefined, confirmed: StudioProduceConfirmations): "agent" | "person" {
 if (release === undefined) {
  if (Object.keys(confirmed).length > 0) throw new Error("a confirmed judge is read against the gate release");
  return "person";
 }
 const checked = validateStudioGateRelease(release);
 if (!checked.valid) throw new Error(`invalid gate release: ${JSON.stringify(checked.failures)}`);
 const armed = checked.value.instruments["produce-assessment"]?.armed;
 const bothConfirmed = (["cel_animation", "photoreal"] as const).every((medium) => {
  const entry = armed?.[medium];
  const call = confirmed[medium];
  return entry?.judge != null && call !== undefined
   && entry.confirmation.callId === call.callId && entry.confirmation.recordDigest === call.recordDigest;
 });
 return bothConfirmed ? "agent" : "person";
}

function produceGate(
 unitKind: "shot" | "audio" | "passage" | "bridge" | "cut" | "deliver",
 gate: "still" | "technical" | "review" | "bridge_continuity" | "cut_lock" | "assembly" | "package",
 authorities: StudioPolicyGateRecord["authorities"],
 humanStage?: "still" | "take" | "cut" | "package",
): StudioPolicyGateRecord {
 return studioPolicyDefSchemas.gate.parse({
  station: unitKind === "deliver" ? "deliver" : "produce",
  unitKind,
  gate,
  authorities,
  ...(humanStage === undefined ? {} : { humanStage, minimumHumanApprovals: 1 }),
  instruments: [],
  rubricDigest: studioDigest({ template: "studio-produce-v1", unitKind, gate, part: "rubric" }),
  configDigest: studioDigest({ template: "studio-produce-v1", unitKind, gate, part: "config" }),
 });
}

/** The package check and the person's Release: the deliver unit's one gate, which both mediums carry (the Release decision binds to its record). */
function packageGate(): StudioPolicyGateRecord { return produceGate("deliver", "package", ["instrument", "human"], "package"); }

/** Gate records for a new policy snapshot (the package gate of the deliver station included); later upgrades preserve every existing record. */
export function studioProducePolicyGates(input: { readonly medium: "picture" | "audio"; readonly release?: StudioGateRelease; readonly confirmed: StudioProduceConfirmations }): readonly StudioPolicyGateRecord[] {
 const route = studioReviewGateRoute(input.release, input.confirmed);
 if (input.medium !== "picture" && input.medium !== "audio") throw new Error("invalid production medium");
 const audio = [produceGate("audio", "technical", ["instrument"]), produceGate("audio", "review", ["agent"])];
 // A sound-only production has no shots, but its edit still locks and its finishing still assembles: the cut unit has both gates, with no agent read (the agent evidence is picture-only).
 if (input.medium === "audio") return [...audio, produceGate("cut", "cut_lock", ["instrument", "human"], "cut"), produceGate("cut", "assembly", ["instrument"]), packageGate()];
 return [
  produceGate("shot", "still", ["instrument", "human"], "still"),
  produceGate("shot", "technical", ["instrument"]),
  route === "agent" ? produceGate("shot", "review", ["agent"]) : produceGate("shot", "review", ["human"], "take"),
  ...audio,
  ...studioJoinPolicyGates(),
  produceGate("cut", "cut_lock", ["instrument", "agent", "human"], "cut"),
  produceGate("cut", "assembly", ["instrument"]),
  packageGate(),
 ];
}

/** A confirmed join reviewer decides; otherwise a person reviews the current work. */
export function studioJoinPolicyGates(): readonly StudioPolicyGateRecord[] {
 return [
  produceGate("passage", "technical", ["instrument"]),
  produceGate("passage", "review", ["agent", "human"], "take"),
  produceGate("bridge", "bridge_continuity", ["instrument"]),
  produceGate("bridge", "review", ["agent", "human"], "take"),
 ];
}

/** Upgrade old picture snapshots at an existing policy step boundary, preserving unrelated gates. */
export async function upgradeStudioCutPolicy(db: StateDatabase, address: StudioAddress, expectedEpoch: string | null, clock?: () => number): Promise<void> {
 const commission = await readStudioCommission(db, address);
 // Productions predating commission records are picture, as in productionMedium().
 const policy = await readStudioPolicy(db, address);
 const gates = policy.gates.map((gate) => gate.station === "produce" && gate.gate === "review"
  && (gate.unitKind === "passage" || gate.unitKind === "bridge") && !gate.authorities.includes("human")
  ? { ...gate, authorities: [...gate.authorities, "human" as const], humanStage: "take" as const, minimumHumanApprovals: 1 } : gate);
 const missing = studioProducePolicyGates({ medium: commission?.medium ?? "picture", confirmed: {} })
  .filter((gate) => (gate.unitKind === "cut" || gate.unitKind === "passage" || gate.unitKind === "bridge" || gate.unitKind === "deliver") && !gates.some((existing) => existing.unitKind === gate.unitKind && existing.gate === gate.gate));
 if (missing.length === 0 && gates.every((gate, index) => gate === policy.gates[index])) return;
 const next = { ...policy, version: policy.version + 1, gates: [...gates, ...missing] };
 const guarded: StateDatabase = {
  get: db.get.bind(db), listActions: db.listActions.bind(db),
  transaction: (body) => db.transaction(async (tx) => {
   await assertStudioWorkActive(tx, address, expectedEpoch);
   if (studioDigest(await readStudioCommission(tx, address)) !== studioDigest(commission)) throw new StateConflict("production commission changed");
   return body(tx);
  }),
 };
 await amendStudioPolicy(guarded, { ...address, expectedVersion: policy.version, policy: next }, clock === undefined ? {} : { clock });
}
