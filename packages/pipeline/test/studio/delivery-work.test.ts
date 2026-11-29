import { describe, expect, mock, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"1".repeat(64)}`;
let start = true;
let run: (lease: StudioDeliveryLease) => Promise<unknown> = async () => ({ kind: "masters", masters: [] });
mock.module("../../src/hosted/studio/delivery/masters.ts", () => ({
  studioMastersStart: async () => start ? { inputDigest: digest } : null,
  runStudioMastersWork: async (_rt: unknown, _address: unknown, _record: unknown, lease: StudioDeliveryLease) => run(lease),
}));
mock.module("../../src/hosted/studio/delivery/package.ts", () => ({ studioPackageStart: async () => null, runStudioPackageWork: async () => { throw new Error("unexpected package"); } }));
// The runner modules must be mocked before the work module is loaded.
const { advanceStudioDeliveryWork, runStudioDeliveryWork, readLatestStudioDeliveryWork, StudioDeliveryClaimLost, StudioDeliverySuperseded } = await import("../../src/hosted/studio/delivery/work.ts");

async function setup() {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  let now = Date.UTC(2026, 0, 1);
  const calls: string[] = [];
  const rt = { db, clock: () => now, delivery: { jobs: { start: async ({ workId }: { workId: string }) => { calls.push(workId); return false; } }, signer: null, tool: null } } as unknown as StudioRuntime;
  start = true; run = async () => ({ kind: "masters", masters: [] });
  return { db, rt, calls, advance: (ms: number) => { now += ms; } };
}
const act = { kind: "state", cause: "test" } as const;
describe("delivery work", () => {
  test("replayed acts queue once and restart old queued work", async () => {
    const { rt, calls, advance } = await setup();
    const first = await advanceStudioDeliveryWork(rt, address, act);
    expect(first).toHaveLength(1);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
    expect(calls).toEqual([...first]);
    advance(60_001);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual(first);
    expect(calls).toEqual([first[0], first[0]]);
    const finished = await runStudioDeliveryWork(rt, address, first[0]!, { runner: "runner" });
    expect(finished.state).toBe("finished");
  });
  test("superseded execution is recorded without output", async () => {
    const { rt } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliverySuperseded(); };
    const result = await runStudioDeliveryWork(rt, address, id!, { runner: "runner" });
    expect(result.state).toBe("superseded"); expect(result.outputs).toBeNull();
  });
  test("expired claim cannot publish or settle", async () => {
    const { rt, db, advance } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async (lease) => { advance(15 * 60 * 1000 + 1); await lease.assertHeld(); return { kind: "masters", masters: [] }; };
    await expect(runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect((await readLatestStudioDeliveryWork(db, address, "masters"))?.state).toBe("running");
    run = async () => ({ kind: "masters", masters: [] });
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "replacement" })).state).toBe("finished");
  });
  test("export is refused explicitly", async () => {
    const { rt } = await setup();
    await expect(advanceStudioDeliveryWork(rt, address, { kind: "request", exportOf: "archive" })).rejects.toThrow("not built here");
  });
});
