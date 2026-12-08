/**
 * Shared setup for the change pipeline tests (Phase D, slice B7). A production is commissioned from the starter (B1), its
 * plan is compiled to revision 1, and a runtime is built over the in-memory store. Test-only: no network, no spend.
 */
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../../../src/hosted/production-state.ts";
import { studioRecordingsThrough } from "../../../src/hosted/studio/audio/recording-gate.ts";
import { recompileStudioPlan } from "../../../src/hosted/studio/controller.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256 } from "../../../src/hosted/studio/dependency-graph.ts";
import { readStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import type { StudioChangeInterpreter, StudioPerson, StudioRuntime } from "../../../src/hosted/studio/contract.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../../src/hosted/studio/starter.ts";
import { runtimeWithFixedReadiness } from "./readiness-port.ts";

export const ACCOUNT = "change-account";
export const PRODUCTION = "change-production";
export const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
export const OTHER_PRODUCTION = "change-other-production";
export const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
export const STRANGER: StudioPerson = { kind: "person", accountId: "change-stranger" };
export const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
export const clock = (): number => CLOCK_MS;

/** The starter's script as the document stands at revision 1. */
export const STARTER_SCRIPT: Json = STUDIO_STARTER.documents.find((doc) => doc.artifactId === "script")!.content;

/** A starter production with its plan compiled to revision 1 (the first recompile of the contract documents). */
export async function startedProduction(): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, ADDRESS, OWNER, { clock });
 await recompileStudioPlan(db, ADDRESS, { clock });
 return db;
}

export function runtimeOver(db: StateDatabase, interpreter: StudioChangeInterpreter | null, clockFn: () => number = clock): StudioRuntime {
 return runtimeWithFixedReadiness({ db, clock: clockFn, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter });
}

/**
 * A gate release that names every non-human instrument of the graph with no implementation digest and no controls. The
 * bindings read these slots; nothing here arms an instrument.
 */
export function releaseForTests(): StudioGateRelease {
 const instruments: Record<string, { implementationDigest: string | null; controls: Record<string, string> }> = {};
 for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) {
  if (node.authority !== "human") instruments[node.instrument] = { implementationDigest: null, controls: {} };
 }
 return { schemaVersion: 1, graphSha256: STUDIO_DEPENDENCY_GRAPH_SHA256(), instruments };
}

/** A database that counts every create and set, so a test can prove a call wrote nothing. */
export function countingWrites(db: StateDatabase): { readonly db: StateDatabase; readonly writes: () => number } {
 let count = 0;
 const counted: StateDatabase = {
  get<T>(path: string): Promise<T | null> {
   return db.get<T>(path);
  },
  listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
  transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   return db.transaction<T>((tx) =>
    body({
     get<V>(path: string): Promise<V | null> {
      return tx.get<V>(path);
     },
     create<V>(path: string, value: V): void {
      count += 1;
      tx.create<V>(path, value);
     },
     set<V>(path: string, value: V): void {
      count += 1;
      tx.set<V>(path, value);
     },
     delete(path: string): void {
      count += 1;
      tx.delete(path);
     },
    }),
   );
  },
 };
 return { db: studioRecordingsThrough(counted, db), writes: () => count };
}

/** The current revision number of an artifact in the production, or null. */
export async function revisionOf(db: StateDatabase, artifactId: string): Promise<number | null> {
 return (await readStudioArtifact(db, { ...ADDRESS, artifactId }))?.pointer.revision ?? null;
}
