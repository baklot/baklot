import { hostedActionPath, type Action } from "../../production-state.ts";
import { readStageAgentState } from "../agent-records.ts";
import { studioConsentHold, studioConsentStageHeldLine } from "../audio/consent-fence.ts";
import { CUT_UNIT, studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { readStudioProductionView } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "../kind.ts";
import { studioReviewMediaFor, studioViewingDigests } from "../review-media.ts";
import { STUDIO_STAGE_MODULES } from "../stages/index.ts";
import type { StudioStageModule } from "../stages/generic.ts";
import type { StudioReads } from "../views.ts";
import { studioTransitionsRole } from "../joins/applicability.ts";
import { editorialTransitionsAccepted } from "./candidate-check.ts";
import { cutModelOfVersion } from "./cut-model.ts";
import { studioCutJoinFindings, studioCutJoinsOf, studioCutStarts } from "./cut-joins.ts";
import { editorialRenderFor } from "./renders.ts";

export type CutLockValidity = "pass" | "fail" | "held";
/** The order of these conditions is the order the person sees. */
export function cutLockLine(input: {
  readonly version: number | null;
  readonly waiting: "cut" | "sound-edit" | null;
  readonly mediaReady: boolean;
  readonly validity: CutLockValidity;
}): string | null {
  if (input.version === null) return "Nothing is open for your call here yet.";
  if (input.waiting !== null) return `Version ${input.version + 1} is waiting for you at ${input.waiting === "cut" ? "First cut" : "Sound edit"}. Accept it or send it back first.`;
  if (!input.mediaReady) return "The review copy is still being prepared.";
  if (input.validity === "fail") return "A check on this cut did not pass. See Measured by tools.";
  if (input.validity !== "pass") return "The studio's check on this cut has not decided yet. See Measured by tools.";
  return null;
}

/** A pass needs all three named edit-validity checks on the current binding. */
export function editValidityStatus(checks: readonly { readonly check: string; readonly result: string; readonly decides?: boolean }[]): CutLockValidity {
  if (checks.some((check) => check.decides !== false && check.result === "fail")) return "fail";
  const names = ["builds", "handles", "placed"];
  return checks.length === names.length && names.every((name) => checks.filter((check) => check.check === name && check.result === "pass" && check.decides !== false).length === 1)
    ? "pass" : "held";
}

/** A check is usable only if its evidence is current for the cut's instrument binding. */
export async function cutLockReadiness(rt: StudioRuntime, address: StudioAddress, _person: StudioPerson, reads: StudioReads, ports: {
  readonly production?: typeof readStudioProductionView;
  readonly agent?: typeof readStageAgentState;
  readonly render?: typeof editorialRenderFor;
  readonly copy?: typeof studioReviewMediaFor;
  readonly transitions?: typeof editorialTransitionsAccepted;
  readonly model?: typeof cutModelOfVersion;
  readonly source?: NonNullable<StudioStageModule["reviewSource"]>;
} = {}): Promise<{ readonly ready: boolean; readonly why: string | null }> {
  const view = await (ports.production ?? readStudioProductionView)(rt.db, address, reads.release);
  const decision = view.state.artifacts.get("edit-decision");
  if (!decision) return { ready: false, why: cutLockLine({ version: null, waiting: null, mediaReady: false, validity: "held" }) };
  const hold = view.state.medium === "audio" ? await studioConsentHold(rt, address, {
    refs: [{ artifactId: decision.artifactId, revision: decision.revision, digest: decision.digest }], digests: [],
  }) : null;
  if (hold !== null) return { ready: false, why: studioConsentStageHeldLine(hold) };
  const version = decision.revision;
  if (studioTransitionsRole(view.state) === "joins") {
    if (!await (ports.transitions ?? editorialTransitionsAccepted)(rt, address, view.state)) return { ready: false, why: "transitions_not_accepted" };
    if (!view.state.plan.ok) return { ready: false, why: "cut_not_following_joins" };
    const model = await (ports.model ?? cutModelOfVersion)(rt.db, address, version);
    if (model === null) return { ready: false, why: "cut_not_following_joins" };
    const plan = view.state.plan.plan;
    const segmentsOf = new Map<string, readonly string[]>();
    for (const item of model.timeline.items) if (item.kind === "passage") {
      const passage = plan.passages.find((entry) => entry.id === item.passageId);
      if (passage === undefined) return { ready: false, why: "cut_not_following_joins" };
      segmentsOf.set(item.passageId, passage.segments);
    }
    const joins = studioCutJoinsOf(view.state, segmentsOf);
    const starts = studioCutStarts(model.timeline, plan, segmentsOf);
    if (studioCutJoinFindings({ plan, timeline: model.timeline, soundEdit: model.soundEdit, joins, segmentsOf, starts }).length > 0)
      return { ready: false, why: "cut_not_following_joins" };
  }
  const [cut, sound, render, copy] = await Promise.all([
    (ports.agent ?? readStageAgentState)(rt.db, address, "cut"), (ports.agent ?? readStageAgentState)(rt.db, address, "sound-edit"),
    (ports.render ?? editorialRenderFor)(rt.db, address, "cut", version), (ports.copy ?? studioReviewMediaFor)(rt.db, address, "cut-review", version),
  ]);
  const waiting = cut.candidate?.state === "current" ? "cut" : sound.candidate?.state === "current" ? "sound-edit" : null;
  const program = render?.state === "finished" ? render.outcome?.outputs.find((output) => output.name === "program") : undefined;
  let mediaReady = program !== undefined
    && render!.inputs.some((input) => input.artifactId === "edit-decision" && input.revision === version && input.digest === decision.digest)
    && copy !== null && studioViewingDigests(copy).length > 0;
  if (mediaReady && copy) {
    const source = await (ports.source ?? STUDIO_STAGE_MODULES["cut-review"].reviewSource)?.(rt, address, version, "cut-review");
    mediaReady = source !== null && source !== undefined && studioDigest(source) === copy.record.sourceDigest;
  }
  let validity: CutLockValidity = "held";
  const unit = view.evaluation?.units.find((entry) => entry.unit.id === CUT_UNIT.id);
  const candidates = (view.run?.evidence ?? []).filter((evidence) => {
    if (evidence.unitId !== CUT_UNIT.id || evidence.gate !== "cut_lock" || evidence.authority !== "instrument" || evidence.decides === false || !evidence.instrumentAvailable) return false;
    const groups = unit?.instrumentBindings.cut_lock;
    const aggregate = unit?.bindings.cut_lock;
    const binding = evidence.cost === undefined ? groups?.judged === undefined && aggregate && studioDigest(aggregate) === studioDigest(evidence.binding)
      ? aggregate : groups?.judged === undefined ? unit?.authorityBindings.cut_lock?.instrument : undefined : groups?.[evidence.cost];
    return binding !== undefined && studioDigest(binding) === studioDigest(evidence.binding);
  });
  for (const evidence of candidates.reverse()) {
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, evidence.evidenceId));
    const payload = action?.payload, result = action?.result;
    if (!action || action.id !== evidence.evidenceId || action.kind !== STUDIO_GATE_ACTION_KIND || action.status !== "succeeded" || action.productionId !== address.productionId
      || !payload || typeof payload !== "object" || Array.isArray(payload) || payload.format !== STUDIO_GATE_ACTION_FORMAT
      || payload.unitId !== CUT_UNIT.id || payload.gate !== "cut_lock" || payload.authority !== "instrument" || payload.binding === undefined
      || studioDigest(payload.binding) !== studioDigest(evidence.binding) || !result || typeof result !== "object" || Array.isArray(result)
      || result.evidenceId !== evidence.evidenceId || result.result !== evidence.result || !Array.isArray(result.checks)) continue;
    const checks = result.checks.flatMap((check) => {
      if (!check || typeof check !== "object" || Array.isArray(check) || check.instrument !== "edit-validity-buildtimeline"
        || typeof check.check !== "string" || typeof check.result !== "string") return [];
      return [{ check: check.check, result: check.result, ...(check.decides === false ? { decides: false } : {}) }];
    });
    if (checks.length === 0) continue;
    validity = editValidityStatus(checks);
    break;
  }
  const why = cutLockLine({ version, waiting, mediaReady, validity });
  return { ready: why === null, why };
}
