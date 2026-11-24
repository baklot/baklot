import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateConflict } from "../../src/hosted/production-state.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaOwner } from "../../src/hosted/studio/media-ports.ts";
import { armStudioSendPermit, studioBoardPermitsPath, studioSendPermitsBlockArchive, studioSendPermitsPath, type StudioSendKind } from "../../src/hosted/studio/send-permit.ts";

const ADDRESS = { accountId: "acct_capacity", productionId: "studio-capacity" };
const OWNER: StudioMediaOwner = { ...ADDRESS, unitId: "board", operation: "board-write" };
const SKEW = 1000;
const START = Date.UTC(2026, 10, 24, 12);
const BOARD_TTL = 900_000 + 2 * SKEW;

type GuardedUploadArguments = Parameters<MemoryGcsStorageDriver["guardedUpload"]>;
/** A store whose uploads fail after their permit was armed: a lost fence race, a 412 or a dropped connection. */
class FailingUploads extends MemoryGcsStorageDriver {
  fail = true;
  attempts = 0;
  override async guardedUpload(...input: GuardedUploadArguments) {
    this.attempts++;
    if (this.fail) throw new Error("upload failed");
    return super.guardedUpload(...input);
  }
}

describe("send permit capacity (#291)", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

  async function world() {
    const dir = await mkdtemp(join(tmpdir(), "studio-capacity-"));
    dirs.push(dir);
    const db = new MemoryStateDatabase();
    let now = START;
    const driver = new FailingUploads();
    const store = createStudioMediaStore({
      db, bucket: "capacity-test", driver, cacheDir: dir, clock: () => now, maxClockSkewMs: SKEW,
      probe: async () => ({ durationSeconds: 1 }),
    });
    const rt = { db, clock: () => now, maxClockSkewMs: SKEW };
    const arm = (kind: StudioSendKind, subject: unknown = { n: Math.random() }, capacity?: "send" | "board") =>
      armStudioSendPermit(rt, ADDRESS, { kind, subject, expectedEpoch: null, ttlMs: BOARD_TTL, ...(capacity === undefined ? {} : { capacity }) });
    return {
      db, driver, store, rt, arm,
      setTime(value: number) { now = value; },
      time: () => now,
      count: async (path: string) => Object.keys((await db.get<{ entries: object }>(path))?.entries ?? {}).length,
    };
  }

  async function failedBoardWrites(w: Awaited<ReturnType<typeof world>>, writes: number): Promise<string[]> {
    const errors: string[] = [];
    for (let i = 0; i < writes; i++) {
      try {
        await w.store.put(OWNER, Buffer.from(`board object ${i}`), "image/png", async () => undefined, undefined, null);
        errors.push("written");
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return errors;
  }

  test("forty failed board writes in sequence cannot make a model call, an interpretation or a review media send refuse", async () => {
    const w = await world();
    const errors = await failedBoardWrites(w, 40);
    // The board capacity filled and refused its own later writes.
    expect(errors.slice(0, 32).every((message) => message === "upload failed")).toBe(true);
    expect(errors.slice(32).every((message) => message === "send permits full")).toBe(true);
    expect(w.driver.attempts).toBe(32);
    expect(await w.count(studioBoardPermitsPath(ADDRESS))).toBe(32);
    expect(await w.db.get(studioSendPermitsPath(ADDRESS))).toBeNull();
    // Every other permit-armed send still arms: a paid model call, an interpretation, a review media send and review staging.
    for (const kind of ["count", "files", "decoder", "gcs"] as const) await expect(w.arm(kind)).resolves.toBeDefined();
    expect(await w.count(studioSendPermitsPath(ADDRESS))).toBe(4);
    expect(await w.count(studioBoardPermitsPath(ADDRESS))).toBe(32);
  });

  test("the same run in one shared index refuses every send, which is what the board capacity prevents", async () => {
    const w = await world();
    for (let i = 0; i < 32; i++) await w.arm("gcs", { i });
    await expect(w.arm("count")).rejects.toThrow("send permits full");
    await expect(w.arm("gcs", { next: true }, "send")).rejects.toThrow("send permits full");
    // The board capacity is a separate index with its own cap.
    await expect(w.arm("gcs", { board: true }, "board")).resolves.toBeDefined();
  });

  test("a board permit completes in its own index and the send index is untouched", async () => {
    const w = await world();
    const sent = await w.arm("count");
    const board = await w.arm("gcs", { object: 1 }, "board");
    expect(await w.count(studioBoardPermitsPath(ADDRESS))).toBe(1);
    await board.authorize();
    board.signal();
    await board.complete();
    expect(await w.db.get(studioBoardPermitsPath(ADDRESS))).toBeNull();
    expect(await w.count(studioSendPermitsPath(ADDRESS))).toBe(1);
    // The send permit still authorizes against the send index it was armed in.
    await sent.authorize();
  });

  test("Pause and Archive wait on a live permit in either index, and for no longer than its expiry plus skew", async () => {
    const w = await world();
    await w.arm("gcs", { object: 1 }, "board");
    expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, w.time(), SKEW))).toBe(true);
    w.setTime(START + BOARD_TTL + SKEW - 1);
    expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, w.time(), SKEW))).toBe(true);
    w.setTime(START + BOARD_TTL + SKEW);
    expect(await w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, w.time(), SKEW))).toBe(false);
    const send = await world();
    await send.arm("decoder");
    expect(await send.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, send.time(), SKEW))).toBe(true);
  });

  test("a board capacity holds only object writes, in its own format", async () => {
    const w = await world();
    for (const kind of ["count", "files", "decoder"] as const) await expect(w.arm(kind, {}, "board")).rejects.toThrow("invalid send permit duration");
    await w.db.transaction(async (tx) => { tx.create(studioBoardPermitsPath(ADDRESS), { format: "studio-send-permits-v1", entries: {} }); });
    await expect(w.arm("gcs", {}, "board")).rejects.toBeInstanceOf(StateConflict);
    await expect(w.db.transaction((tx) => studioSendPermitsBlockArchive(tx, ADDRESS, w.time(), SKEW))).rejects.toBeInstanceOf(StateConflict);
    // A send index carries no board format, and its earlier gcs records stay valid.
    const other = await world();
    await other.db.transaction(async (tx) => { tx.create(studioSendPermitsPath(ADDRESS), { format: "studio-board-permits-v1", entries: {} }); });
    await expect(other.arm("count")).rejects.toBeInstanceOf(StateConflict);
  });

  test("a permit whose work epoch moved is refused in either capacity", async () => {
    const w = await world();
    await expect(armStudioSendPermit(w.rt, ADDRESS, { kind: "gcs", subject: {}, expectedEpoch: "11111111-1111-4111-8111-111111111111", ttlMs: BOARD_TTL, capacity: "board" })).rejects.toBeInstanceOf(StateConflict);
    expect(await w.db.get(studioBoardPermitsPath(ADDRESS))).toBeNull();
  });
});
