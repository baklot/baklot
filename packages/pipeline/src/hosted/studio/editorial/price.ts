import { StateConflict } from "../../production-state.ts";
import { readStageAgentState } from "../agent-records.ts";
import { deliverStudioJournalAct } from "../act-journal.ts";
import { prepareStudioActJournal } from "../act-journal-store.ts";
import { newStudioCallBudget, readStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId } from "../call-budget.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { assertStudioPriceFence, studioPriceFence } from "../price-fence.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageSourceFence, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { studioEditorialCandidateStartsDetailed, studioStartsDigest } from "../starts.ts";

type EditorialStage = "cut" | "sound-edit" | "picture" | "mix" | "titles-captions";
export interface EditorialPriceWait { readonly stageId: EditorialStage; readonly callId: string; readonly candidateId: string; readonly budgetId: string }
export const EDITORIAL_PRICE_LINE = STUDIO_EDITORIAL_PRICE_LINE;

/** The current accepted candidate's read may not inherit an unconfirmed or unlimited budget. */
export async function studioEditorialPriceAwaiting(rt: StudioRuntime, address: StudioAddress, stageId: string): Promise<EditorialPriceWait | null> {
  const sources: readonly EditorialStage[] = stageId === "continuity" ? ["cut", "sound-edit"]
    : stageId === "picture" || stageId === "mix" || stageId === "titles-captions" ? [stageId] : [];
  if (sources.length === 0) return null;
  const registry = loadStudioStageRegistry();
  let waiting: EditorialPriceWait | null = null;
  for (const source of sources) {
    const candidate = (await readStageAgentState(rt.db, address, source)).candidate;
    if (!candidate || candidate.state !== "accepted") continue;
    const binding = (await readStageBinding(rt.db, address, registry.byId[source], rt.release ?? undefined)).binding;
    const call = stageCallState(await readStageCalls(rt.db, address, source), binding.digest);
    const id = `call_${studioDigest({ stageId: source, candidateId: candidate.candidateId }).slice(7, 39)}`;
    const subject = source === "cut" || source === "sound-edit" ? "edit-decision" : candidate.documents[0]?.artifactId;
    const artifact = binding.artifacts.find((item) => item.artifactId === subject);
    if (!call || call.id !== id || call.call !== "accept" || !artifact || call.version !== artifact.revision) continue;
    const budgetId = studioCallBudgetId("stage_call", id);
    const budget = await readStudioCallBudget(rt.db, address, budgetId);
    if (budget !== null && budget.ceilingMicros !== null) return null;
    waiting ??= { stageId: source, callId: id, candidateId: candidate.candidateId, budgetId };
  }
  return waiting;
}

/** Confirm the amount actually shown on the held row, and durably replay the accepted call. */
export async function confirmStudioEditorialPrice(rt: StudioRuntime, address: StudioAddress, input: {
  readonly person: StudioPerson; readonly stageId: string; readonly startsDigest: string | undefined; readonly expectedEpoch: string | null;
}): Promise<boolean> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StateConflict("not_found");
  const waiting = await studioEditorialPriceAwaiting(rt, address, input.stageId);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const detail = await studioEditorialCandidateStartsDetailed(rt, address, waiting.stageId);
  const ceiling = detail?.ceilings.accept;
  if (typeof ceiling !== "number" || !Number.isSafeInteger(ceiling) || ceiling < 0 || input.startsDigest !== studioStartsDigest(detail!)) throw new StateConflict("view_changed");
  const binding = await readStageBinding(rt.db, address, loadStudioStageRegistry().byId[waiting.stageId], rt.release ?? undefined);
  const head = await readStageCallsHead(rt.db, address, waiting.stageId);
  const token = await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, input.expectedEpoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (studioDigest(await readStageSourceFence(tx, address, binding.source.series?.id ?? null)) !== studioDigest(binding.source)
      || studioDigest(await readStageCallsHead(tx, address, waiting.stageId)) !== studioDigest(head)) throw new StateConflict("view_changed");
    const current = stageCallState(await readStageCalls(tx, address, waiting.stageId, head), binding.binding.digest);
    if (!current || current.id !== waiting.callId || current.call !== "accept") throw new StateConflict("view_changed");
    const candidate = (await readStageAgentState(tx, address, waiting.stageId)).candidate;
    if (!candidate || candidate.state !== "accepted" || candidate.candidateId !== waiting.candidateId) throw new StateConflict("view_changed");
    const prior = await readStudioCallBudget(tx, address, waiting.budgetId);
    if (prior !== null && prior.ceilingMicros !== null) return null;
    const total = ceiling + (prior?.committedMicros ?? 0);
    if (!Number.isSafeInteger(total)) throw new StateConflict("invalid call budget ceiling");
    const budget = newStudioCallBudget(address, waiting.budgetId, total, detail?.pricedWork?.accept.items ?? []);
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), input.expectedEpoch);
    const next = journal.append({ kind: "stage_call", stageId: waiting.stageId, callId: waiting.callId });
    if (prior === null) tx.create(budget.path, budget.value);
    else tx.set(budget.path, { ...budget.value, committedMicros: prior.committedMicros });
    journal.write();
    return next;
  });
  if (token !== null) await deliverStudioJournalAct(rt, address, token, input.expectedEpoch);
  return true;
}
