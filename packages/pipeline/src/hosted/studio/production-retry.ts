/**
 * A person's Try again on one held step (L-PROD). A still or a take that ended held or unsent, because a key was missing or a cap was
 * reached, charged no attempt and made no picture; restoring the key or the cap starts nothing, and no round can name a shot that has
 * no still or no take to judge. So the person says so, naming the shot: the page shows the held step with a Try again, and this
 * records that call and delivers it as an act (`retry`) the driver and admission read as covering that one step, once
 * (production-authority.ts).
 *
 * The id of a retry is derived from the hold the person saw (the held attempt's time and the tries the run held), so it is the
 * consent as well as the record's key: a hold that moved is another id and the call is refused, and a repeated press records and
 * delivers the same retry once. Only the owner may make it: it starts paid work, inside the budgets and caps already set.
 *
 * Imported by the server routes only. It reads the run and writes the retry and its journal entry in one transaction; the driver that
 * acts on it stays behind `rt.production`, off the front door's import closure.
 */
import { StateValueIntegrityError, assertStateMutationBudget } from "../state-values.ts";
import { hostedProductionPath, type Production } from "../production-state.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { prepareStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { loadStudioRun, readStudioHead, type StudioAddress } from "./controller-core.ts";
import {
  STUDIO_RETRY_FORMAT, STUDIO_RETRY_STAGES, studioActPaths, studioAttemptHeld, studioLastAttempt, studioRetryId, studioRetryRecordOf, type StudioRetryRecord, type StudioRetryStage,
} from "./production-authority.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "./resume-hold.ts";
import { StudioStageCallRefused, type StageId } from "./stage-calls.ts";

const NOT_FOUND = "studio production not found";

export interface StudioRetryInput {
  readonly person: StudioPerson;
  readonly stageId: StageId;
  readonly shotId: string;
  /** The retry the page showed: the id of the hold the person saw. */
  readonly retryId: string;
  readonly expectedEpoch?: string | null;
}

/** Records the owner's Try again on one shot's held still (on Sources) or take (on Takes) and delivers it. Refuses with a stage-call refusal. */
export async function studioRetryHeldStep(rt: StudioRuntime, address: StudioAddress, input: StudioRetryInput): Promise<{ readonly retryId: string }> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", NOT_FOUND);
  if (!Object.hasOwn(STUDIO_RETRY_STAGES, input.stageId)) throw new StudioStageCallRefused("invalid_body", "a Try again is made on Sources or on Takes");
  const stageId = input.stageId as StudioRetryStage;
  const kind = STUDIO_RETRY_STAGES[stageId];
  const workFence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch).catch((error: unknown) => {
    if (error instanceof StudioWorkStopped && error.fence.state === "archived") throw new StudioStageCallRefused("not_found", NOT_FOUND);
    throw error;
  });
  // The run the controller head names is read outside the transaction, which re-reads the head and refuses a moved one.
  const headBefore = await readStudioHead(rt.db, address);
  if (headBefore === null) throw new StudioStageCallRefused("not_open", "Nothing is held here.");
  const held = studioLastAttempt(await loadStudioRun(rt.db, address, headBefore), input.shotId, kind);
  if (held === null || !studioAttemptHeld(held.attempt)) throw new StudioStageCallRefused("not_open", "That step is not held.");
  const retryId = studioRetryId({ stageId, shotId: input.shotId, kind, heldAt: held.attempt.at, tries: held.tries });
  if (retryId !== input.retryId) throw new StudioStageCallRefused("view_changed", "The step changed while you were looking at it.");
  // Work an earlier Resume left held is outstanding, and nothing will run it before a later Resume. A press recorded now would be heard by
  // no one and dropped by that Resume, so the person is told what to do instead, and nothing is recorded. The fence below refuses the press
  // if a hold began since: only an earlier hold's leftovers can block, and none can appear within one.
  const blocker = await rt.production?.blocker?.(rt, address);
  if (blocker !== undefined && blocker !== null) throw new StudioStageCallRefused("not_ready", blocker.message, blocker.line);
  const now = (rt.clock ?? Date.now)();
  const token = await rt.db.transaction(async function retryHeldStepMutation(tx): Promise<StudioActToken> {
    if (await isStudioProductionArchived(tx, address)) throw new StudioStageCallRefused("not_found", NOT_FOUND);
    await assertStudioWorkActive(tx, address, workFence.epoch);
    const path = studioActPaths.retry(address, retryId);
    const [production, head, existing] = await Promise.all([tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)), readStudioHead(tx, address), tx.get<unknown>(path)]);
    if (production === null || production.status === "completed" || production.status === "cancelled") throw new StudioStageCallRefused("not_open", "The production is finished.");
    if (studioDigest(head) !== studioDigest(headBefore)) throw new StudioStageCallRefused("view_changed", "The step changed while you were looking at it.");
    if (existing !== null && studioRetryRecordOf(existing, address, retryId) === null) throw new StateValueIntegrityError("the retry record does not match its schema");
    const journal = await prepareStudioActJournal(tx, address, now, workFence.epoch);
    const continuation = journal.append({ kind: "retry", stageId: stageId as StageId, retryId });
    const record: StudioRetryRecord | null = existing !== null ? null : {
      format: STUDIO_RETRY_FORMAT, id: retryId, productionId: address.productionId, stageId, shotId: input.shotId, kind,
      heldAt: held.attempt.at, tries: held.tries, actor: { kind: "person", accountId: input.person.accountId }, createdAt: new Date(now).toISOString(),
    };
    assertStateMutationBudget([...(record === null ? [] : [record]), ...journal.mutationDocuments()]);
    if (record !== null) tx.create(path, record);
    journal.write();
    return continuation;
  });
  try { await deliverStudioJournalAct(rt, address, token, workFence.epoch); }
  catch (error) { console.error("Studio continuation delivery failed", error instanceof Error ? error.name : typeof error); }
  return { retryId };
}
