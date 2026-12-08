import { MemoryStateDatabase } from "../../memory-state.ts";
import type { StateDatabase } from "../../production-state.ts";
import { inheritStrictAdmission } from "../admission-reader.ts";
import { studioLiveInner } from "../live-inner.ts";

/**
 * Guest recording is closed on every deployed studio until the audio consent boundary is finished. A deployed process
 * builds a Firestore store, so closed is decided by code, not by configuration: only an in-memory store that a test or the
 * local stack opened is open. Any other store, including one wrapped by something this file does not know, is closed.
 */
const OPEN = new WeakSet<StateDatabase>();
/** A wrapper that reads and writes through another database, and the database it goes through. */
const THROUGH = new WeakMap<StateDatabase, StateDatabase>();

export const STUDIO_RECORDINGS_CLOSED_LINE = "Recording is not open on the studio yet. Recordings already added are kept and held.";
/** The words a held take leaves in place of its transcript, on the Recording page and on Pages. */
export const STUDIO_RECORDINGS_CLOSED_WORDS = "Words withheld until recording opens on the studio.";
/** The Library row of a held take. */
export const STUDIO_RECORDINGS_CLOSED_LIBRARY = "Held until recording opens";

/** The store a database finally reads: the live feed's inner store, then each wrapper's registered target. A wrapper nobody registered is its own root, and is closed. */
function rootOf(db: StateDatabase): StateDatabase {
  let root = studioLiveInner(db);
  for (let depth = 0; depth < 8; depth++) {
    const next = THROUGH.get(root);
    if (next === undefined) return root;
    root = studioLiveInner(next);
  }
  return db;
}

export function studioRecordingsOpen(db: StateDatabase): boolean {
  const root = rootOf(db);
  return root instanceof MemoryStateDatabase && OPEN.has(root);
}

/**
 * A wrapper that forwards every read and write to `over` answers for recording as `over` does. Only an in-memory store a test or the
 * local stack opened is ever open, so a wrapper over a Firestore store stays closed.
 */
export function studioRecordingsThrough<T extends StateDatabase>(wrapper: T, over: StateDatabase): T {
  THROUGH.set(wrapper, over);
  return inheritStrictAdmission(over, wrapper);
}

export function openStudioRecordingsForTest(db: StateDatabase): void {
  const root = rootOf(db);
  if (!(root instanceof MemoryStateDatabase)) throw new Error("recording opens only on an in-memory store");
  OPEN.add(root);
}

/** A second runtime over a shared in-memory store starts closed unless it opens recording itself, as a deployed one does. */
export function closeStudioRecordingsForTest(db: StateDatabase): void {
  const root = rootOf(db);
  if (root instanceof MemoryStateDatabase) OPEN.delete(root);
}
