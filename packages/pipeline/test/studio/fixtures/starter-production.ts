import { randomBytes } from "node:crypto";
import type { StudioMedium } from "../../../../core/src/studio/common.ts";
import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../../src/hosted/state-values.ts";
import { afterStudioAct } from "../../../src/hosted/studio/after-act.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle, studioProductionIdOf } from "../../../src/hosted/studio/commission.ts";
import { loadStudioRun, readStudioHead, type StudioAddress } from "../../../src/hosted/studio/controller-core.ts";
import { studioHeadPath, studioProductionScope } from "../../../src/hosted/studio/contract.ts";
import { recompileStudioPlan } from "../../../src/hosted/studio/controller.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/front-door.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../../src/hosted/studio/starter.ts";

/**
 * The synthetic starter production written into a runtime's in-memory store for one account: the
 * fixture for the tests and local proofs that need those records. It refuses any store that is not a MemoryStateDatabase
 * before it writes, and it runs the server's own starter steps in the order creation ran them, in this process, so
 * nothing reaches it over a route. Ordinary creation is a commission from the New production form, never this. The
 * starter places its one episode under its series, so an account holds one starter: a test that needs a second uses a
 * fresh account or store.
 */
export async function seedStarterFixture(rt: StudioRuntime, accountId: string, title: string, createToken: string = randomBytes(16).toString("hex")): Promise<string> {
  if (!(rt.db instanceof MemoryStateDatabase)) throw new Error("the starter fixture writes only to an in-memory MemoryStateDatabase");
  const productionId = studioProductionIdOf(accountId, createToken);
  const address: StudioAddress = { accountId, productionId };
  const clock = rt.clock ?? Date.now;
  await seedStudioStarter(rt.db, address, { kind: "person", accountId }, { clock });
  const compiled = await recompileStudioPlan(rt.db, address, { clock });
  if (compiled.failures.length > 0) throw new Error(`the starter does not compile: ${JSON.stringify(compiled.failures)}`);
  await ensureStudioTitle(rt.db, address, title);
  await ensureStudioIndexEntry(rt.db, accountId, productionId, new Date(clock()).toISOString());
  await afterStudioAct(rt, address, { kind: "commission" });
  return productionId;
}

/** A starter with two adjacent shots, for tests whose stage requires an actual hand-off. */
export async function seedTwoShotStarterFixture(rt: StudioRuntime, accountId: string, title: string, token: string): Promise<string> {
  if (!(rt.db instanceof MemoryStateDatabase)) throw new Error("the starter fixture writes only to an in-memory MemoryStateDatabase");
  const productionId = studioProductionIdOf(accountId, token), address = { accountId, productionId };
  const clock = rt.clock ?? Date.now, actor = { kind: "person" as const, accountId };
  await seedStudioStarter(rt.db, address, actor, { clock });
  await addSecondStarterShot(rt.db, address, clock);
  await ensureStudioTitle(rt.db, address, title);
  await ensureStudioIndexEntry(rt.db, accountId, productionId, new Date(clock()).toISOString());
  await afterStudioAct(rt, address, { kind: "commission" });
  return productionId;
}

/** Add the same adjacent shot to an already seeded starter at a caller-supplied address. */
export async function addSecondStarterShot(db: MemoryStateDatabase, address: StudioAddress, clock: () => number): Promise<void> {
  const actor = { kind: "person" as const, accountId: address.accountId };
  const constraints = await readStudioArtifact(db, { ...address, artifactId: "constraints" });
  const raw = constraints?.content;
  if (!constraints || !raw || typeof raw !== "object" || Array.isArray(raw) || !raw.timebase
    || typeof raw.timebase !== "object" || Array.isArray(raw.timebase)) throw new Error("starter constraints are missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...address, artifactId: "constraints", type: "constraints", baseRevision: constraints.revision.revision,
    content: { ...raw, timebase: { ...raw.timebase, envelope: { minFrames: 762, maxFrames: 762 } } },
    author: actor, origin: "human_edit", summary: "Two-shot duration"
  }, { clock });
  const first = await readStudioArtifact(db, { ...address, artifactId: `shot-contract/${STUDIO_STARTER.shotId}` });
  if (!first || !first.content || typeof first.content !== "object" || Array.isArray(first.content)) throw new Error("starter shot is missing");
  const { narration: _narration, ...content } = first.content;
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...address, artifactId: "shot-contract/SAMPLE-SH02", type: "shot-contract", baseRevision: null,
    content: { ...content, id: "SAMPLE-SH02", ordinal: Number(first.content.ordinal) + 1 }, author: actor, origin: "human_edit", summary: "Second starter shot"
  }, { clock });
  const compiled = await recompileStudioPlan(db, address, { clock });
  if (compiled.failures.length > 0) throw new Error(`the two-shot starter does not compile: ${JSON.stringify(compiled.failures)}`);
}

/** Keep the synthetic run consistent when a test changes the production's medium. */
export async function setFixtureRunMedium(db: MemoryStateDatabase, address: StudioAddress, medium: StudioMedium): Promise<void> {
  const head = await readStudioHead(db, address);
  if (head === null) throw new Error("fixture has no run");
  const value = await loadStudioRun(db, address, head);
  const updated = { ...value, run: { ...value.run, pipelineId: medium === "audio" ? "audio" : "film" } } as unknown as Json;
  const runRef = await publishJsonValue(db, studioProductionScope(address.accountId, address.productionId), "studio-run", updated);
  await db.transaction(async (tx) => tx.set(studioHeadPath(address.accountId, address.productionId), { ...head, runRef }));
}
