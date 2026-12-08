import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { strictAdmissionInner } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioLiveInner } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioServerDeps } from "./deps.ts";

interface ReleaseFrame {
  readonly release: StudioGateRelease | undefined;
}

export interface LocalReleaseScope {
  read(): StudioGateRelease | undefined;
  set(release: StudioGateRelease | null): () => void;
  close(): void;
}

const scopes = new WeakMap<StudioServerDeps, LocalReleaseScope>();
const scopeDatabases = new WeakMap<LocalReleaseScope, StateDatabase>();

/** This scope exists only in a local stack and cannot enable an override against a durable store or in production. */
export function createLocalReleaseScope(db: StateDatabase, initial?: StudioGateRelease): LocalReleaseScope {
  const assertAllowed = () => {
    if (!(db instanceof MemoryStateDatabase) || process.env.NODE_ENV === "production") throw new Error("local release override requires an in-memory non-production stack");
  };
  if (initial !== undefined) assertAllowed();
  let frame: ReleaseFrame = { release: initial };
  let closed = false;
  const scope: LocalReleaseScope = {
    read: () => closed || !(db instanceof MemoryStateDatabase) || process.env.NODE_ENV === "production" ? undefined : frame.release,
    set(release) {
      assertAllowed();
      if (closed) throw new Error("the local release scope is closed");
      const previous = frame;
      const current: ReleaseFrame = { release: release ?? undefined };
      frame = current;
      let restored = false;
      return () => {
        if (restored) return;
        if (frame !== current) throw new Error("local release scopes must be restored in order");
        frame = previous;
        restored = true;
      };
    },
    close() { closed = true; frame = { release: undefined }; },
  };
  scopeDatabases.set(scope, db);
  return scope;
}

/** Associate only the dependency objects built by this local stack with its scope. */
export function attachLocalReleaseScope(deps: StudioServerDeps, scope: LocalReleaseScope): void {
  const inner = strictAdmissionInner(studioLiveInner(deps.db));
  if (!(inner instanceof MemoryStateDatabase) || scopeDatabases.get(scope) !== inner) throw new Error("local release scope belongs to another database");
  scopes.set(deps, scope);
}

export function localReleaseScopeOf(deps: StudioServerDeps): LocalReleaseScope | undefined {
  return scopes.get(deps);
}
