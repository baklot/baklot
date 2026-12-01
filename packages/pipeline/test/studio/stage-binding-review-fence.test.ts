import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { studioReviewHeadPath } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { STUDIO_REVIEW_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioStageBindingForView } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { F3_ACCOUNT_ID, F3_PRODUCTION_ID, seedF3 } from "./fixtures/produce-production.ts";

const ADDRESS = { accountId: F3_ACCOUNT_ID, productionId: F3_PRODUCTION_ID };
const NOW = Date.UTC(2026, 10, 12, 9);
const clock = () => NOW;
const REVIEW_HEAD = studioReviewHeadPath(ADDRESS.accountId, ADDRESS.productionId);
const bridges = loadStudioStageRegistry().byId.bridges;

interface ReviewFixture {
  readonly db: MemoryStateDatabase;
  readonly release: StudioGateRelease;
}

async function fixtureWithReviewHead(): Promise<ReviewFixture> {
  const db = new MemoryStateDatabase();
  const { release } = await seedF3(db, { clock });
  await db.transaction(async (tx) => {
    tx.set(REVIEW_HEAD, { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: ADDRESS.productionId, sequence: 1, nextVersion: 1, current: {} });
  });
  return { db, release };
}

/** A take decision's review write, at the shape review.ts commits: the head's sequence moves and no production, controller or artifact does. */
async function publishReviewDecision(db: StateDatabase): Promise<void> {
  await db.transaction(async (tx) => {
    const head = await tx.get<{ sequence: number }>(REVIEW_HEAD);
    if (head === null) throw new Error("the review head is missing");
    tx.set(REVIEW_HEAD, { ...head, sequence: head.sequence + 1 });
  });
}

/** The store one read path sees: its first read of the review head publishes a decision first, so that read and the rest of the path see it. */
function publishAtFirstReviewHeadRead(db: MemoryStateDatabase): { readonly store: StateDatabase; readonly fired: () => boolean } {
  let fired = false;
  const store: StateDatabase = {
    transaction: db.transaction.bind(db),
    listActions: db.listActions.bind(db),
    async get<T>(path: string): Promise<T | null> {
      if (path === REVIEW_HEAD && !fired) {
        fired = true;
        await publishReviewDecision(db);
      }
      return db.get<T>(path);
    },
  };
  return { store, fired: () => fired };
}

describe("the binding projection's review fence", () => {
  test("a review decision that lands after the view loaded and before the source fence refuses the projection", async () => {
    const { db, release } = await fixtureWithReviewHead();
    const view = await readStudioProductionView(db, ADDRESS, release);
    expect(view.review.head?.sequence).toBe(1);
    const barrier = publishAtFirstReviewHeadRead(db);
    const binding = await studioStageBindingForView(barrier.store, ADDRESS, view, bridges);
    expect(barrier.fired()).toBe(true);
    expect(binding).toBeNull();
  });

  test("a review head the view already holds still projects", async () => {
    const { db, release } = await fixtureWithReviewHead();
    const view = await readStudioProductionView(db, ADDRESS, release);
    expect(await studioStageBindingForView(db, ADDRESS, view, bridges)).not.toBeNull();
  });

  test("a review decision made before the view loaded is the view's own and still projects", async () => {
    const { db, release } = await fixtureWithReviewHead();
    await publishReviewDecision(db);
    const view = await readStudioProductionView(db, ADDRESS, release);
    expect(view.review.head?.sequence).toBe(2);
    expect(await studioStageBindingForView(db, ADDRESS, view, bridges)).not.toBeNull();
  });
});
