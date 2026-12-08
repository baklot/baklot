/**
 * The picture work a stage call starts, for the one enumerator the price line is printed from (`enumerateStudioCallStarts`): the media
 * the stage module's own `starts` hook names (the takes a Sources accept lets begin, the stills a send back asks for, a Takes or Shot
 * review send back's takes), and the first stills the call that completes Sources' inputs lets begin. Each item is priced with the
 * class cap admission enforces, and the decision or call that starts it is the act the work is charged to (`production-price.ts`).
 */
import { OPERATION_CLASSES } from "../../../../core/src/operation-classes.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { productionMedium } from "./commission-store.ts";
import { studioFirstStillStartItems } from "./production-starts.ts";
import { studioBoundShotStarts } from "./shot-starts.ts";
import { readStudioProductionRead, type StudioProductionRead } from "./production-read.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import type { StudioStartsContext, StudioStartsItem } from "./stages/generic.ts";

/** The stages whose module hook names media a call starts. Narration, music, sound and lip sync are priced by `production-audio-stage.ts`. */
const HOOKED: readonly CreativeStation[] = ["sources", "takes", "shot-review"];

/**
 * The media items the called stage's own hook names. Only media is taken: the hook of Takes also names the reads of its round, and the
 * agent pass the enumerator already runs prices every read, so a read here would be counted twice.
 */
export async function studioModuleStartItems(ctx: StudioStartsContext, stageId: CreativeStation, call: "accept" | "send_back"): Promise<readonly StudioStartsItem[]> {
  if (!HOOKED.includes(stageId)) return [];
  const hook = studioStageModuleFor(stageId, await productionMedium(ctx.rt.db, ctx.address)).starts;
  if (hook === undefined) return [];
  return (await hook(ctx, call, null)).filter((item) => OPERATION_CLASSES[item.operationClass].spendClass !== "analysis");
}

/**
 * The stills the call starts when it makes every input of Sources accepted: the screening's approval while references stand accepted, or
 * accepting references while the screening stands. Nothing otherwise, and nothing for a call that changes none of Sources' inputs.
 */
export async function studioFirstStillCallItems(ctx: StudioStartsContext, stageId: CreativeStation, call: "accept" | "send_back"): Promise<readonly StudioStartsItem[]> {
  if (call !== "accept" || (stageId !== "references" && stageId !== "screening")) return [];
  const read = await readStudioProductionRead(ctx.rt, ctx.address, ctx.reads);
  if (read.plan === null || !await sourcesWaitOnlyOn(ctx, read, stageId)) return [];
  const budget = read.view.state.policy.stillAttemptBudget;
  return studioFirstStillStartItems({
    shots: read.shots.map((item) => {
      const attempts = item.attempts?.still;
      const left = (attempts?.budget ?? budget) - (attempts?.used ?? 0);
      const approvedStill = item.approvedStill !== null && "artifactId" in item.approvedStill;
      return { shot: item.shot, approvedStill, stillAttemptsRemaining: Math.max(0, left),
        planned: approvedStill || left <= 0 ? undefined : studioBoundShotStarts(read, item.shot.id, { stillAttemptsRemaining: left }) };
    }),
  });
}

/** Whether every input of Sources but this one is accepted under its current binding, and this one is not: accepting it is what lets the first stills begin. */
async function sourcesWaitOnlyOn(ctx: StudioStartsContext, read: StudioProductionRead, stageId: "references" | "screening"): Promise<boolean> {
  const [{ studioAgentInputAccepted, studioAgentRequiredInputs, studioAgentStageScope }, { loadStageBindingSource, stageBindingFrom, readStageCalls }, { readStudioCommission }, { effectiveStageDefinition, loadStudioStageRegistry }, { INTENT_UNIT }, { unitViewOf }] = await Promise.all([
    import("./agent-context.ts"), import("./stage-calls.ts"), import("./commission-store.ts"), import("./stage-registry.ts"), import("./contract.ts"), import("./controller.ts"),
  ]);
  const intent = read.view.evaluation === null ? undefined : unitViewOf(read.view.evaluation.graph, INTENT_UNIT.id);
  const registry = loadStudioStageRegistry();
  const source = await loadStageBindingSource(ctx.rt.db, ctx.address, ctx.reads.release);
  const [view, commission] = await Promise.all([source.productionView(), readStudioCommission(ctx.rt.db, ctx.address)]);
  const scope = studioAgentStageScope(source, view.state, commission);
  const sources = effectiveStageDefinition(registry, "sources", scope).definition;
  for (const id of studioAgentRequiredInputs(sources)) {
    const input = effectiveStageDefinition(registry, id, scope);
    if (input.notApplicable !== null) continue;
    let accepted: boolean;
    if (input.definition.decision?.gate === "screening") accepted = intent?.gates.find((gate) => gate.id === "screening")?.status === "passed";
    else accepted = studioAgentInputAccepted(input.definition, await stageBindingFrom(ctx.rt.db, ctx.address, source, input.definition, scope), await readStageCalls(ctx.rt.db, ctx.address, id), view);
    if (id === stageId) {
      if (accepted) return false;
      continue;
    }
    if (!accepted) return false;
  }
  return (sources.inputs as readonly string[]).includes(stageId);
}
