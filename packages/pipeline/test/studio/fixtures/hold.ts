import { randomUUID } from "node:crypto";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../src/hosted/production-state.ts";
import { studioResumeHoldPath } from "../../../src/hosted/studio/resume-hold.ts";

/** The production a hold belongs to. */
export interface HoldAddress {
  readonly accountId: string;
  readonly productionId: string;
}

const CLOCK = new Date(Date.UTC(2026, 10, 21)).toISOString();
const PAUSE_EVENT = "1795176000000-pause-0123456789abcdef0123456789abcdef";
const PREVIEW = `sha256:${"0".repeat(64)}`;

/** Writes the hold a Pause act writes. The production is held, and its epoch is the hold's id. */
export async function pauseProduction(db: MemoryStateDatabase, address: HoldAddress): Promise<void> {
  await db.transaction(async (tx) => {
    tx.create(studioResumeHoldPath(address), {
      format: "studio-resume-hold-v1", holdId: randomUUID(), archivedAt: CLOCK,
      archivedBy: { kind: "person", accountId: address.accountId }, source: { kind: "pause_act", id: PAUSE_EVENT }, state: "held",
    });
  });
}

/**
 * The record a Pause followed by a Resume leaves: the production is active again, under the hold's new epoch. Work that
 * still carries the epoch it started under must be refused by the fence that checks it, though nothing is held.
 */
export async function resumedHold(db: MemoryStateDatabase, address: HoldAddress, holdId: string = randomUUID()): Promise<string> {
  await db.transaction(async (tx) => {
    tx.create(studioResumeHoldPath(address), {
      format: "studio-resume-hold-v1", holdId, archivedAt: CLOCK,
      archivedBy: { kind: "person", accountId: address.accountId }, source: { kind: "pause_act", id: PAUSE_EVENT }, state: "released",
      release: { previewDigest: PREVIEW, at: CLOCK, by: { kind: "person", accountId: address.accountId } }, wake: "done",
    });
  });
  return holdId;
}

/**
 * A database a pause lands in between two fence checks: the hold is written as the first read of this production's hold
 * returns, so the entry check passes and every later check sees the pause.
 */
export function pauseAfterFirstHoldRead(inner: MemoryStateDatabase, address: HoldAddress, onPause: () => void): StateDatabase {
  const hold = studioResumeHoldPath(address);
  let reads = 0;
  const database = {
    get: async <T>(path: string): Promise<T | null> => {
      const value = await inner.get<T>(path);
      if (path === hold && reads++ === 0) {
        await pauseProduction(inner, address);
        onPause();
      }
      return value;
    },
    listActions: (accountKey: string, productionId?: string) => inner.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => inner.transaction(body),
  };
  return database as unknown as StateDatabase;
}
