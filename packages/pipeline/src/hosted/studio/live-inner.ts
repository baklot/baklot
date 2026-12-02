import type { StateDatabase } from "../production-state.ts";

/**
 * The databases a live feed was put around. It is a module of its own so a check on the kind of store (audio/recording-gate.ts) can read
 * through a feed without importing the feed, whose imports reach the stage registry and the instrument registry.
 */
export const STUDIO_LIVE_WRAPPED = new WeakSet<object>();

/** The database under a live feed, or `db` itself when it has none. A check on the kind of store reads it through this. */
export function studioLiveInner(db: StateDatabase): StateDatabase {
  return STUDIO_LIVE_WRAPPED.has(db) ? (db as StateDatabase & { readonly inner: StateDatabase }).inner : db;
}
