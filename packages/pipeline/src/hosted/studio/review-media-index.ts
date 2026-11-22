import { hostedProductionPath, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import type { StudioAddress } from "./controller-core.ts";

/**
 * The per-production set of review-media jobs that are queued or running. A job is added in the transaction that queues or
 * claims it, and removed in the transaction that finishes or fails it, so archive reads every outstanding job from one
 * snapshot. Absence means no indexed work. Whether that absence is trustworthy is decided by the verified readiness receipt,
 * never by this leaf.
 */
export const STUDIO_REVIEW_WORK_FORMAT = "studio-review-work-index-v1";
/** At this many distinct active jobs, a new admission is refused. Jobs already indexed keep renewing, recovering and completing. */
export const STUDIO_REVIEW_WORK_MAX = 256;
const REVIEW_MEDIA_ID = /^rm_[a-f0-9]{40}$/;

/** A distinct admission above the cap. Nothing is queued or launched when it is thrown. */
export class StudioReviewWorkFullError extends Error {
  readonly code = "review_work_full" as const;
  constructor() {
    super("the production already has the maximum number of review jobs in progress");
    this.name = "StudioReviewWorkFullError";
  }
}

export function studioReviewWorkIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMediaWork/active`;
}

/** Must equal the job state path that review-media.ts writes (`reviewMedia/<id>/state/current`). */
export function studioReviewWorkStatePath(address: StudioAddress, id: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${checkedId(id)}/state/current`;
}

function checkedId(id: unknown): string {
  if (typeof id !== "string" || !REVIEW_MEDIA_ID.test(id)) throw new StateValueIntegrityError("invalid review media id");
  return id;
}

function checkedIds(ids: unknown): readonly string[] {
  if (!Array.isArray(ids) || ids.length > STUDIO_REVIEW_WORK_MAX) throw new StateValueIntegrityError("invalid review work index");
  const checked = ids.map(checkedId);
  if (new Set(checked).size !== checked.length) throw new StateValueIntegrityError("invalid review work index");
  return checked;
}

/** Reads the whole set. A malformed, oversized or duplicated index throws; it is never read as a partial set. */
export async function readStudioReviewWorkIndex(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly string[]> {
  const raw = await reader.get<unknown>(studioReviewWorkIndexPath(address));
  if (raw === null) return [];
  if (typeof raw !== "object" || Array.isArray(raw) || !("format" in raw) || raw.format !== STUDIO_REVIEW_WORK_FORMAT || !("ids" in raw)) {
    throw new StateValueIntegrityError("invalid review work index");
  }
  return checkedIds(raw.ids);
}

/** Writes the whole set, sorted. Call it in the same transaction as the job's state write, after every read it needs. */
export function writeStudioReviewWorkIndex(tx: Pick<StateTransaction, "set">, address: StudioAddress, ids: readonly string[]): void {
  const value = { format: STUDIO_REVIEW_WORK_FORMAT, ids: [...checkedIds(ids)].sort() };
  assertStateMutationBudget([value]);
  tx.set(studioReviewWorkIndexPath(address), value);
}

/**
 * Adds a job that is not yet indexed. A job already indexed returns the set unchanged, so renewal, recovery and completion
 * never count against the cap. Only a distinct job above the cap throws, and the caller must throw before queuing or launching.
 */
export function admitStudioReviewWork(ids: readonly string[], id: string): readonly string[] {
  checkedId(id);
  if (ids.includes(id)) return ids;
  if (ids.length >= STUDIO_REVIEW_WORK_MAX) throw new StudioReviewWorkFullError();
  return [...ids, id];
}

/** Removes a finished or failed job. Call it in the same transaction as the terminal state write. */
export function releaseStudioReviewWork(ids: readonly string[], id: string): readonly string[] {
  checkedId(id);
  return ids.filter((item) => item !== id);
}

/** Returns a changed index, or null when membership already matches the requested state. */
export function syncStudioReviewWork(ids: readonly string[], id: string, active: boolean): readonly string[] | null {
  if (active) {
    const next = admitStudioReviewWork(ids, id);
    return next === ids ? null : next;
  }
  const next = releaseStudioReviewWork(ids, id);
  return next.length === ids.length ? null : next;
}
