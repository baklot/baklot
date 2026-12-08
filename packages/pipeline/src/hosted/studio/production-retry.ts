/**
 * A person's Try again on one held step (L-PROD). A still or a take that ended held or unsent, because a key was missing or a cap was
 * reached, charged no attempt and made no picture; restoring the key or the cap starts nothing, and no round can name a shot that has
 * no still or no take to judge. So the person says so, naming the shot: the page shows the held step with a Try again, and this
 * records that call and delivers it as an act (`retry`) the driver and admission read as covering that one step, once
 * (production-authority.ts).
 *
 * The id of a retry is derived from the hold the person saw (the held attempt's time and the tries the run held) and from the inputs the
 * step would run under (the digest of its input context), so it is the consent as well as the record's key: a hold that moved, or a
 * replan that moved the shot's inputs, is another id and the call is refused, and a repeated press records and delivers the same retry
 * once. Only the owner may make it: it starts paid work, inside the budgets and caps already set. A press is never answered with
 * success when nothing started: work that blocks the production refuses it before anything is recorded, and a delivery that spent no
 * try refuses it with the reason.
 *
 * Imported by the server routes only. It reads the production and writes the retry and its journal entry in one transaction; the driver
 * that acts on it stays behind `rt.production`, off the front door's import closure.
 */
import { StateValueIntegrityError, assertStateMutationBudget } from "../state-values.ts";
import { hostedProductionPath, type Production } from "../production-state.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { prepareStudioActJournal, type StudioActToken } from "./act-journal-store.ts";
import { newStudioCallBudget, studioCallBudgetId } from "./call-budget.ts";
import { studioRetryHeldPrice } from "./production-price.ts";
import { assertStudioPriceFence } from "./price-fence.ts";
import { assertStudioPriceCeiling } from "./starts.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { readStudioHead, sameStudioCommitFence, studioCommitFence, type StudioAddress } from "./controller-core.ts";
import {
  STUDIO_RETRY_FORMAT, STUDIO_RETRY_STAGES, studioActPaths, studioAttemptHeld, studioLastAttempt, studioRetryId, studioRetryRecordOf, type StudioRetryRecord, type StudioRetryStage,
} from "./production-authority.ts";
import { studioRetryBlock } from "./retry-prerequisites.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { readStudioProductionRead } from "./production-read.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "./resume-hold.ts";
import { StudioStageCallRefused, type StageId } from "./stage-calls.ts";

const NOT_FOUND = "studio production not found";

/** What the person reads when a press was heard and started nothing: the production was busy or the step moved. */
const NOT_STARTED_LINE = "Nothing started. The production was busy or the step changed. Reload to see where it stands, then press Try again if the step is still held.";

export interface StudioRetryInput {
  readonly person: StudioPerson;
  readonly stageId: StageId;
  readonly shotId: string;
  /** The retry the page showed: the id of the hold the person saw, with the inputs the step would run under. */
  readonly retryId: string;
  /** The digest of the price the card showed beside Try again: the press records that price as the budget the retry draws on, and a price that moved is refused. */
  readonly priceDigest?: string | undefined;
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
  // The production the controller head names is read outside the transaction, which re-reads the head and refuses a moved one.
  const readFence = await studioCommitFence(rt.db, address);
  const read = await readStudioProductionRead(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] });
  const headBefore = read.view.head;
  if (headBefore === null || read.view.run === null) throw new StudioStageCallRefused("not_open", "Nothing is held here.");
  const held = studioLastAttempt(read.view.run, input.shotId, kind);
  if (held === null || !studioAttemptHeld(held.attempt)) throw new StudioStageCallRefused("not_open", "That step is not held.");
  // What a retry would run under now: the digest of the step's input context. A replan that moved it makes the press the person made
  // before it a press for a step the person did not see.
  const inputDigest = read.shots.find((item) => item.shot.id === input.shotId)?.attempts?.[kind].inputDigest ?? null;
  if (inputDigest === null) throw new StudioStageCallRefused("not_open", "That step's inputs cannot be read now.");
  const retryId = studioRetryId({ stageId, shotId: input.shotId, kind, heldAt: held.attempt.at, tries: held.tries, inputDigest });
  if (retryId !== input.retryId) throw new StudioStageCallRefused("view_changed", "The step changed while you were looking at it.");
  const prerequisite = studioRetryBlock(read.view, input.shotId, kind);
  if (prerequisite !== null) throw new StudioStageCallRefused("not_ready", "The retry's approval is no longer current.", prerequisite === "storyboard" ? "Approve the current sketch on Storyboard before retrying." : "Approve the current still on Sources before retrying.");
  // Paid retries bind the displayed price. Local transforms have no provider price or budget.
  const price = await studioRetryHeldPrice(rt, address, read, input.shotId, kind, retryId);
  if (price.kind === "held") throw new StudioStageCallRefused("not_eligible", price.line);
  if (price.kind === "priced" && input.priceDigest !== price.digest) throw new StudioStageCallRefused("price_changed", "The price changed since this page showed it.");
  // Work that blocks the production is outstanding: work an earlier Resume left held, which nothing will run before a later Resume, or an
  // action of another owner (an agent's read, a check of the intent). The driver stops at it and keeps nothing, so a press recorded now
  // would be heard by no one: the person is told why and what to do, and nothing is recorded. Held work cannot appear within one hold, and
  // the fence below refuses the press if a hold began since.
  const blocker = await rt.production?.blocker?.(rt, address);
  if (blocker !== undefined && blocker !== null) throw new StudioStageCallRefused("not_ready", blocker.message, blocker.line);
  const now = (rt.clock ?? Date.now)();
  const token = await rt.db.transaction(async function retryHeldStepMutation(tx): Promise<StudioActToken> {
    if (await isStudioProductionArchived(tx, address)) throw new StudioStageCallRefused("not_found", NOT_FOUND);
    await assertStudioWorkActive(tx, address, workFence.epoch);
    if (!sameStudioCommitFence(await studioCommitFence(tx, address), readFence)) throw new StudioStageCallRefused("view_changed", "The step changed while you were looking at it.");
    if (price.kind === "priced") {
      await assertStudioPriceFence(tx, address, price.fence);
      await assertStudioPriceCeiling(tx, rt, address, price.items, price.ceilingMicros);
    }
    const path = studioActPaths.retry(address, retryId);
    const [production, head, existing] = await Promise.all([tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)), readStudioHead(tx, address), tx.get<unknown>(path)]);
    if (production === null || production.status === "completed" || production.status === "cancelled") throw new StudioStageCallRefused("not_open", "The production is finished.");
    if (studioDigest(head) !== studioDigest(headBefore)) throw new StudioStageCallRefused("view_changed", "The step changed while you were looking at it.");
    if (existing !== null && studioRetryRecordOf(existing, address, retryId) === null) throw new StateValueIntegrityError("the retry record does not match its schema");
    const journal = await prepareStudioActJournal(tx, address, now, workFence.epoch);
    const continuation = journal.append({ kind: "retry", stageId: stageId as StageId, retryId });
    const record: StudioRetryRecord | null = existing !== null ? null : {
      format: STUDIO_RETRY_FORMAT, id: retryId, productionId: address.productionId, stageId, shotId: input.shotId, kind,
      heldAt: held.attempt.at, tries: held.tries, inputDigest, actor: { kind: "person", accountId: input.person.accountId }, createdAt: new Date(now).toISOString(),
    };
    const budget = record === null || price.kind !== "priced" ? null : newStudioCallBudget(address, studioCallBudgetId("retry", retryId), price.ceilingMicros, price.items);
    assertStateMutationBudget([...(record === null ? [] : [record]), ...(budget === null ? [] : [budget.value]), ...journal.mutationDocuments()]);
    if (record !== null) tx.create(path, record);
    if (budget !== null) tx.create(budget.path, budget.value);
    journal.write();
    return continuation;
  });
  let delivered: Awaited<ReturnType<typeof deliverStudioJournalAct>> | null = null;
  try { delivered = await deliverStudioJournalAct(rt, address, token, workFence.epoch); }
  catch (error) { console.error("Studio continuation delivery failed", error instanceof Error ? error.name : typeof error); }
  // A delivery that was heard and spent no try started nothing: something stopped the driver after the check above (an action of another
  // owner that appeared since, a hold that began, a step that moved). The person is told, never answered with success. A press kept behind
  // the production's own work in flight is waiting, and a delivery that failed stays in the journal for the sweep: both are still heard.
  if (rt.production !== undefined && delivered !== null && delivered !== "waiting") {
    const spent = await rt.db.get<unknown>(studioActPaths.use(address, { kind: "retry", stageId, retryId }, input.shotId, kind));
    if (spent === null) throw new StudioStageCallRefused("not_ready", "the Try again was delivered and started nothing", NOT_STARTED_LINE);
  }
  return { retryId };
}
