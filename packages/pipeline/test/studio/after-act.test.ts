import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { STUDIO_AFTER_ACT_ORDER, STUDIO_AFTER_ACT_STEPS, afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { outstandingStudioActions, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";

const address = { accountId: "acct_after_act", productionId: "studio-after-act" };
const person = { kind: "person" as const, accountId: address.accountId };
const clock = () => Date.UTC(2026, 10, 12, 9);
const options = { isProven: createIsProvenFromRegistry(loadControlsRegistry()), clock, leaseMs: 60_000, maxClockSkewMs: 1_000 };

describe("afterStudioAct", () => {
  test("installed advancers follow the fixed production turn order", () => {
    expect(STUDIO_AFTER_ACT_ORDER).toEqual(["intent", "agent", "production", "editorial", "delivery"]);
    const names = STUDIO_AFTER_ACT_STEPS.map((step) => step.name);
    expect(names).toContain("intent");
    const positions = names.map((name) => STUDIO_AFTER_ACT_ORDER.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...new Set(positions)].sort((a, b) => a - b));
  });

  test("commission advances the same starter intent as the original loop", async () => {
    const direct = new MemoryStateDatabase();
    const throughAct = new MemoryStateDatabase();
    await seedStudioStarter(direct, address, person, { clock });
    await seedStudioStarter(throughAct, address, person, { clock });
    await advanceStudio(direct, address, options);
    await afterStudioAct({ db: throughAct, interpreter: null, ...options }, address, { kind: "commission" });
    const directHead = await readStudioHead(direct, address);
    const actHead = await readStudioHead(throughAct, address);
    expect(actHead?.planRevision).toBe(directHead?.planRevision);
    expect(actHead?.planDigest).toBe(directHead?.planDigest);
    expect(actHead?.planRevision).toBe(1);
    const summary = async (db: MemoryStateDatabase) => (await outstandingStudioActions(db, address)).map((action) => ({ kind: action.kind, status: action.status, payload: action.payload }));
    expect(await summary(throughAct)).toEqual(await summary(direct));
    expect((await summary(throughAct)).length).toBeGreaterThan(0);
  });
});
