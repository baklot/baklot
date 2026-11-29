import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import type { MastersOutputs } from "../../../core/src/studio/delivery-work.ts";
import { advanceStudioDeliveryWork as advanceWork, runStudioDeliveryWork as runWork, readLatestStudioDeliveryWork, readStudioMasterWork, StudioDeliveryClaimLost, StudioDeliverySuperseded } from "../../src/hosted/studio/delivery/work.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"1".repeat(64)}`;
let start = true;
let run: (lease: StudioDeliveryLease) => Promise<MastersOutputs> = async () => ({ kind: "masters", masters: [] });
const starts = { masters: async () => start ? { inputDigest: digest } : null, package: async () => null };
const execute = {
  masters: async (_rt: StudioRuntime, _address: typeof address, _record: unknown, lease: StudioDeliveryLease) => run(lease),
  package: async (): Promise<never> => { throw new Error("unexpected package"); },
};
const advanceStudioDeliveryWork = (rt: StudioRuntime, target: typeof address, act: Parameters<typeof advanceWork>[2]) =>
  advanceWork(rt, target, act, { starts });
const runStudioDeliveryWork = (rt: StudioRuntime, target: typeof address, id: string, options: { readonly runner: string }) =>
  runWork(rt, target, id, { ...options, execute });

async function setup(launch: boolean | null = false) {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  let now = Date.UTC(2026, 0, 1);
  const calls: string[] = [];
  const rt = { db, clock: () => now, delivery: launch === null ? undefined : { jobs: { start: async ({ workId }: { workId: string }) => { calls.push(workId); return launch; } }, signer: null, tool: null } } as unknown as StudioRuntime;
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
    const actionId = first[0]; if (!actionId) throw new Error("Expected a queued action");
    expect(calls).toEqual([actionId, actionId]);
    const finished = await runStudioDeliveryWork(rt, address, actionId, { runner: "runner" });
    expect(finished.state).toBe("finished");
  });
  test("launch outcome, not queue age, determines the queued status line", async () => {
    for (const launch of [true, false, null] as const) {
      const { rt, db, advance } = await setup(launch);
      await advanceStudioDeliveryWork(rt, address, act);
      advance(120_000);
      const view = await readStudioMasterWork(db, address, "UTC");
      expect(view.state).toBe("queued");
      expect(view.line).toBe(launch === false || launch === null
        ? "The studio could not start making the master. Make again starts it."
        : "The master is being made.");
    }
  });
  test("finished date is displayed in the reader's time zone", async () => {
    const { rt, db } = await setup(true);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    await runStudioDeliveryWork(rt, address, id!, { runner: "runner" });
    expect((await readStudioMasterWork(db, address, "America/Los_Angeles")).line).toContain("31 December");
    expect((await readStudioMasterWork(db, address, "UTC")).line).toContain("1 January");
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
