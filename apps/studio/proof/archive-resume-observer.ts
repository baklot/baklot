import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { isStudioLiveRecord } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";

export interface ObservedWrite {
  readonly kind: "create" | "set" | "delete";
  readonly path: string;
  readonly value?: unknown;
}

export interface Barrier {
  readonly reached: Promise<void>;
  release(): void;
}

type ArmedBarrier<T> = { readonly matches: (value: T) => boolean; readonly signal: () => void; readonly wait: Promise<void> };

/**
 * A real local memory adapter with observation outside each successfully committed transaction. What it observes is the engine's
 * writes: the live feed's own records (a production's change log and its presence) are written by the server after and apart from
 * them, for the pages open on the production, and are left out of the commits it lists, of what a barrier matches, and of its snapshot.
 */
export class ArchiveResumeObserver extends MemoryStateDatabase {
  private readonly commits: ObservedWrite[][] = [];
  private readBarrier: ArmedBarrier<string> | undefined;
  private commitBarrier: ArmedBarrier<readonly ObservedWrite[]> | undefined;

  mark(): number { return this.commits.length; }
  writesSince(mark: number): readonly ObservedWrite[] { return this.commits.slice(mark).flat(); }

  snapshot(): string {
    const documents: unknown = Reflect.get(this, "documents");
    if (!(documents instanceof Map)) throw new Error("local memory document snapshot unavailable");
    return JSON.stringify([...documents.entries()].filter(([path]) => !isStudioLiveRecord(String(path))).sort(([a], [b]) => String(a).localeCompare(String(b))));
  }

  pauseAfterRead(matches: (path: string) => boolean): Barrier {
    if (this.readBarrier !== undefined) throw new Error("a preflight barrier is already armed");
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.readBarrier = { matches, signal: reached.resolve, wait: released.promise };
    return { reached: reached.promise, release: released.resolve };
  }

  pauseAfterCommit(matches: (writes: readonly ObservedWrite[]) => boolean): Barrier {
    if (this.commitBarrier !== undefined) throw new Error("a commit barrier is already armed");
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.commitBarrier = { matches, signal: reached.resolve, wait: released.promise };
    return { reached: reached.promise, release: released.resolve };
  }

  override async get<T>(path: string): Promise<T | null> {
    const value = await super.get<T>(path);
    const barrier = this.readBarrier;
    if (barrier !== undefined && barrier.matches(path)) {
      this.readBarrier = undefined;
      barrier.signal();
      await barrier.wait;
    }
    return value;
  }

  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const writes: ObservedWrite[] = [];
    const result = await super.transaction((tx) => body({
      get: <V>(path: string) => tx.get<V>(path),
      create: <V>(path: string, value: V) => { writes.push({ kind: "create", path, value: structuredClone(value) }); tx.create(path, value); },
      set: <V>(path: string, value: V) => { writes.push({ kind: "set", path, value: structuredClone(value) }); tx.set(path, value); },
      delete: (path: string) => { writes.push({ kind: "delete", path }); tx.delete(path); },
    }));
    const engine = writes.filter((write) => !isStudioLiveRecord(write.path));
    if (engine.length > 0) this.commits.push(engine);
    const barrier = this.commitBarrier;
    if (barrier !== undefined && barrier.matches(engine)) {
      this.commitBarrier = undefined;
      barrier.signal();
      await barrier.wait;
    }
    return result;
  }
}
