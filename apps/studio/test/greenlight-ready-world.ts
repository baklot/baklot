import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { ProductionRepository } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { INTENT_UNIT } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { gateReleaseFor } from "../../../packages/pipeline/test/studio/fixtures/synthetic-production.ts";
import { acceptStage } from "../../../packages/pipeline/test/studio/fixtures/l-prod-world.ts";
import { person } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { addGeneratedRevision } from "./ledger-support.ts";

export const GREENLIGHT_ADDRESS = { accountId: "greenlight-owner", productionId: "greenlight-film" };
export const GREENLIGHT_NOW = Date.UTC(2026, 10, 23, 12);
export const greenlightClock = () => GREENLIGHT_NOW;

/** A picture production with passed gates and no greenlight version. */
export async function greenlightReadyWorld(options: { readonly ready?: boolean; readonly gates?: boolean } = {}) {
  const address = GREENLIGHT_ADDRESS;
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.set(`studioAccounts/${address.accountId}`, { format: "studio-account-v1", email: "owner@example.test" }));
  await seedStudioStarter(db, address, person(address.accountId), { clock: greenlightClock });
  await ensureStudioTitle(db, address, "Greenlight film");
  await ensureStudioIndexEntry(db, address.accountId, address.productionId, new Date(GREENLIGHT_NOW).toISOString());
  const compiled = await recompileStudioPlan(db, address, { clock: greenlightClock });
  if (compiled.failures.length || compiled.pointer === null) throw new Error(JSON.stringify(compiled.failures));
  if (options.ready !== false) await addGeneratedRevision(db, { ...address, now: GREENLIGHT_NOW });
  const release = gateReleaseFor(address.productionId);
  await startStudioIntent(db, address, { clock: greenlightClock });
  for (const [gate, authority] of options.gates === false ? [] : [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"]] as const) {
    const queued = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate, authority }, { clock: greenlightClock, maxClockSkewMs: 1000, release });
    const lease = await new ProductionRepository(db, address.accountId, { maxClockSkewMs: 1000, clock: greenlightClock }).claim(address.productionId, queued.action.id, queued.production.revision, "runner", `claim-${queued.action.id}`, 60000);
    if (lease === null) throw new Error("gate fixture could not claim action");
    await finishStudioGateAction(db, address, { lease, expectedRevision: queued.production.revision, outcome: { result: "pass", evidenceId: queued.action.id, instrumentAvailable: true, detail: "fixture" } }, { clock: greenlightClock, maxClockSkewMs: 1000 });
  }
  if (options.ready !== false) {
    await acceptStage(db, "references", release, address, person(address.accountId));
    await acceptStage(db, "shot-plan", release, address, person(address.accountId));
  }
  return { db, release, address };
}
