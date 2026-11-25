import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { readStudioCurrentGreenlight } from "./change.ts";
import { INTENT_UNIT, type StudioBindingState } from "./contract.ts";
import { studioCommitFence, type StudioAddress, type StudioCommitFence } from "./controller-core.ts";
import { studioGateBinding } from "./graph.ts";
import { HUMAN_CURRENCY_KEYS, loadStudioReviewState, studioCurrentVersion } from "./review.ts";

/** A greenlight that stands, with the review sequence it was read at. A review decision committed after it moves that sequence. */
export interface StudioStandingGreenlight {
  readonly reviewSequence: StudioCommitFence["reviewSequence"];
}

/**
 * The board's greenlight as it stands now: the latest decision on the board's current review version is an approval (a board
 * sent back since an approval does not stand), bound to the live binding. The review sequence is read first, so a decision
 * committed after the read is seen as a moved sequence by `assertStudioGreenlightUnmoved`. Null when it does not stand.
 */
export async function readStudioStandingGreenlight(db: StateDatabase, address: StudioAddress, state: StudioBindingState): Promise<StudioStandingGreenlight | null> {
  const { reviewSequence } = await studioCommitFence(db, address);
  const live = studioGateBinding(state, INTENT_UNIT, "greenlight");
  if (!live.ok) return null;
  if (await readStudioCurrentGreenlight(db, address) === null) return null;
  const board = studioCurrentVersion(await loadStudioReviewState(db, address), "board", { kind: "production" });
  if (board === null || !HUMAN_CURRENCY_KEYS.every((key) => board.version.binding[key] === live.binding[key])) return null;
  return { reviewSequence };
}

/**
 * Runs inside the transaction that queues a paid source: refused when a review decision was committed since the greenlight
 * was read, or when the board's latest decision is no longer an approval. A rejection that lands between the read and the
 * queueing therefore queues nothing, and nothing is reserved for it.
 */
export async function assertStudioGreenlightUnmoved(tx: StateTransaction, address: StudioAddress, standing: StudioStandingGreenlight): Promise<void> {
  if ((await studioCommitFence(tx, address)).reviewSequence !== standing.reviewSequence) throw new StateConflict("the review moved before the source was queued");
  const reader: StateDatabase = { get: tx.get.bind(tx), transaction: (body) => body(tx), listActions: async () => { throw new Error("actions are not read by a greenlight check"); } };
  if (await readStudioCurrentGreenlight(reader, address) === null) throw new StateConflict("the greenlight no longer stands");
}
