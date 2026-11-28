import { validateStudioGateRelease, type StudioCheckConfirmationRef, type StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { studioPolicyDefSchemas, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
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
 unitKind: "shot" | "audio" | "cut",
 gate: "still" | "technical" | "review" | "cut_lock" | "assembly",
 authorities: StudioPolicyGateRecord["authorities"],
 humanStage?: "still" | "take" | "cut",
): StudioPolicyGateRecord {
 return studioPolicyDefSchemas.gate.parse({
  station: "produce",
  unitKind,
  gate,
  authorities,
  ...(humanStage === undefined ? {} : { humanStage, minimumHumanApprovals: 1 }),
  instruments: [],
  rubricDigest: studioDigest({ template: "studio-produce-v1", unitKind, gate, part: "rubric" }),
  configDigest: studioDigest({ template: "studio-produce-v1", unitKind, gate, part: "config" }),
 });
}

/** Gate records for a new policy snapshot. An existing production keeps the records it was commissioned with. */
export function studioProducePolicyGates(input: { readonly medium: "picture" | "audio"; readonly release?: StudioGateRelease; readonly confirmed: StudioProduceConfirmations }): readonly StudioPolicyGateRecord[] {
 const route = studioReviewGateRoute(input.release, input.confirmed);
 if (input.medium !== "picture" && input.medium !== "audio") throw new Error("invalid production medium");
 const audio = [produceGate("audio", "technical", ["instrument"]), produceGate("audio", "review", ["agent"])];
 if (input.medium === "audio") return audio;
 return [
  produceGate("shot", "still", ["instrument", "human"], "still"),
  produceGate("shot", "technical", ["instrument"]),
  route === "agent" ? produceGate("shot", "review", ["agent"]) : produceGate("shot", "review", ["human"], "take"),
  ...audio,
  produceGate("cut", "cut_lock", ["instrument", "agent", "human"], "cut"),
  produceGate("cut", "assembly", ["instrument"]),
 ];
}
