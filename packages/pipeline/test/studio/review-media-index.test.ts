import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import {
  admitStudioReviewWork, readStudioReviewWorkIndex, releaseStudioReviewWork, STUDIO_REVIEW_WORK_FORMAT, STUDIO_REVIEW_WORK_MAX,
  StudioReviewWorkFullError, studioReviewWorkIndexPath, writeStudioReviewWorkIndex,
} from "../../src/hosted/studio/review-media-index.ts";
import { ADDRESS } from "./fixtures/change-harness.ts";

const jobId = (n: number) => `rm_${n.toString(16).padStart(40, "0")}`;

describe("review-work index: the cap refuses only a distinct admission", () => {
  test("a full index still admits an indexed job unchanged, and refuses a 257th distinct job", () => {
    const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, index) => jobId(index + 1));
    expect(admitStudioReviewWork(full, full[0]!)).toBe(full);
    expect(() => admitStudioReviewWork(full, jobId(STUDIO_REVIEW_WORK_MAX + 1))).toThrow(StudioReviewWorkFullError);
  });

  test("finishing a job frees one slot for a new admission", () => {
    const full = Array.from({ length: STUDIO_REVIEW_WORK_MAX }, (_, index) => jobId(index + 1));
    const released = releaseStudioReviewWork(full, full[0]!);
    expect(released).toHaveLength(STUDIO_REVIEW_WORK_MAX - 1);
    expect(admitStudioReviewWork(released, jobId(STUDIO_REVIEW_WORK_MAX + 1))).toHaveLength(STUDIO_REVIEW_WORK_MAX);
  });

  test("the refusal carries its own code, so a caller can map it without matching copy", () => {
    expect(new StudioReviewWorkFullError().code).toBe("review_work_full");
  });
});

describe("review-work index: reads and writes are whole and fail closed", () => {
  test("an absent index is empty, and a written index reads back sorted", async () => {
    const db = new MemoryStateDatabase();
    expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
    await db.transaction(async (tx) => { writeStudioReviewWorkIndex(tx, ADDRESS, [jobId(2), jobId(1)]); });
    expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([jobId(1), jobId(2)]);
  });

  test("a malformed, duplicated, foreign or wrong-format document throws and is never read as a partial set", async () => {
    const cases: unknown[] = [
      { format: STUDIO_REVIEW_WORK_FORMAT, ids: [jobId(1), jobId(1)] },
      { format: STUDIO_REVIEW_WORK_FORMAT, ids: ["not-a-job"] },
      { format: "studio-review-work-index-v0", ids: [jobId(1)] },
      { format: STUDIO_REVIEW_WORK_FORMAT },
    ];
    for (const value of cases) {
      const db = new MemoryStateDatabase();
      await db.transaction(async (tx) => { tx.set(studioReviewWorkIndexPath(ADDRESS), value as never); });
      await expect(readStudioReviewWorkIndex(db, ADDRESS)).rejects.toBeInstanceOf(StateValueIntegrityError);
    }
  });

  test("an oversized document throws rather than being truncated", async () => {
    const db = new MemoryStateDatabase();
    const tooMany = Array.from({ length: STUDIO_REVIEW_WORK_MAX + 1 }, (_, index) => jobId(index + 1));
    await db.transaction(async (tx) => { tx.set(studioReviewWorkIndexPath(ADDRESS), { format: STUDIO_REVIEW_WORK_FORMAT, ids: tooMany } as never); });
    await expect(readStudioReviewWorkIndex(db, ADDRESS)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });
});
