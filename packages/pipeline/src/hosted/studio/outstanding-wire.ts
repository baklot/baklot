import type { StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { readStudioChangeSendIndex } from "./change-send-index.ts";
import type { StudioAddress } from "./controller-core.ts";
import { inspectStudioReviewArchive } from "./review-media.ts";

/**
 * The change sends and review launches a hold would have to wait for. A hold the protocol made has none, since Pause and Archive refuse
 * while one exists. A compatibility hold made at Restore from a legacy archive could have both, and then nothing could settle them: held
 * work does not recover (every recovery path needs the active fence), and a plan that does not compile cannot be edited while it is held,
 * so Resume could never run. Restore therefore asks first, the way Archive does, and Resume's deferral is offered only when this is clear.
 * `unconfirmedLaunches` names the reviews whose launch the platform has not shown to have ended, which an operator reconciles. A record
 * that cannot be read counts as outstanding.
 */
export type StudioOutstandingWire =
  | { readonly state: "clear" }
  | { readonly state: "outstanding"; readonly unconfirmedLaunches: readonly string[] };

export async function studioOutstandingWire(tx: Pick<StateTransaction, "get">, address: StudioAddress, now: number, skew: number): Promise<StudioOutstandingWire> {
  try {
    if ((await readStudioChangeSendIndex(tx, address)).length > 0) return { state: "outstanding", unconfirmedLaunches: [] };
  } catch (error) {
    if (error instanceof StateValueIntegrityError) return { state: "outstanding", unconfirmedLaunches: [] };
    throw error;
  }
  const reviews = await inspectStudioReviewArchive(tx, address, now, skew);
  return reviews.state === "clear" ? { state: "clear" } : { state: "outstanding", unconfirmedLaunches: reviews.unresolvedLaunches ?? [] };
}
