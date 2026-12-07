import { StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { reviewTargetsOf, type StudioReviewState, type StudioReviewVersionRecord } from "./review.ts";
import { studioDigest, studioSubjectKey, studioUnitOf } from "./contract.ts";
import type { StudioProductionView } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioDecisionBinding, studioGateBinding } from "./graph.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { loadStageBindingSource, readStageSourceFence, type StudioStageSourceFence } from "./stage-calls.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";

/**
 * The stage's own decision currency, shared by the stage that offers a round and by the mail that tells a person about it: a
 * version is one a person can act on only while its bindings are the production's bindings now. Kept apart from `rounds.ts` so
 * the mail's deliverer can ask the same question without importing the stage that imports it.
 */

/** A read-only database over a transaction: a round reads its snapshot through it, and never lists actions. */
export function snapshotDatabase(tx: StateTransaction): StateDatabase {
  return { get: tx.get.bind(tx), transaction: (body) => body(tx), listActions: async () => { throw new Error("actions are not read by a round"); } };
}

/** The shots of a round's version that are still current for it: no later opening or decision has replaced the version on them. */
export function currentItems(review: StudioReviewState, record: StudioReviewVersionRecord): readonly string[] {
  return record.version.round?.items.filter((item) => review.head?.current[studioSubjectKey(record.version.stage, { kind: "shot", shotId: item.shotId })] === record.version.version).map((item) => item.shotId) ?? [];
}

/** Whether the version's bindings are the production's live bindings: what the stage reads as `versionCurrent` before it offers the call. */
export function currentBinding(production: StudioProductionView, record: StudioReviewVersionRecord, review: StudioReviewState): boolean {
  const version = record.version;
  if (version.round !== undefined) {
    const current = new Set(currentItems(review, record));
    if (current.size === 0) return false;
    return version.round.items.filter((item) => current.has(item.shotId)).every((item) => {
      const unit = studioUnitOf(`shot/${item.shotId}`);
      if (unit === null) return false;
      const live = studioGateBinding(production.state, unit, version.stage === "take" ? "review" : "still");
      return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === item.binding[key]);
    });
  }
  const target = reviewTargetsOf(version)[0];
  if (target === undefined || version.stage === "cut" || version.stage === "package") {
    const live = studioDecisionBinding(production.state, version.stage, version.subject);
    return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === version.binding[key]);
  }
  const unit = studioUnitOf(target.unitId);
  if (unit === null) return false;
  const live = studioGateBinding(production.state, unit, target.gate as Parameters<typeof studioGateBinding>[2]);
  return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === target.binding[key]);
}

/**
 * What one read of the production says about a version: whether it is current, and the source pointers that read was made
 * under. The write transaction that acts on it compares those pointers (`assertStudioVersionOffer`), the way a round's call does.
 */
export interface StudioVersionOffer {
  readonly current: boolean;
  readonly source: StudioStageSourceFence;
}

/** Reads the production once and says whether the version is current for it. A competing write between the loader's two source reads throws the stage's `view_changed`. */
export async function readStudioVersionOffer(db: StateDatabase, address: StudioAddress, number: number, release: StudioGateRelease = STUDIO_GATE_RELEASE()): Promise<StudioVersionOffer> {
  const loaded = await loadStageBindingSource(db, address, release);
  const production = await loaded.productionView();
  const record = production.review.versions.find((item) => item.version.version === number);
  return { current: record !== undefined && currentBinding(production, record, production.review), source: loaded.source };
}

/** A write transaction's check that nothing the offer was read under has moved: artifacts, production, controller and review sequence. */
export async function assertStudioVersionOffer(tx: StateTransaction, address: StudioAddress, offer: StudioVersionOffer): Promise<void> {
  const now = await readStageSourceFence(tx, address, offer.source.series?.id ?? null);
  if (studioDigest(now) !== studioDigest(offer.source)) throw new StateConflict("review version source moved");
}
