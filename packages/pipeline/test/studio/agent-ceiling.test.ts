import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { productionBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { studioAgentWorkCeiling, studioHostedWorkCeiling } from "../../src/hosted/studio/agent-ceiling.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const STAGE = "brief" as const;
const PROVIDER = "openai";
const PRODUCTION_LIMIT_MICROS = 10_000_000;
const AUTHORING_CAP = 300_000;
const REVIEW_CAP = 200_000;

/**
 * A started production with a production budget, the per-class caps given, and an active key for the provider both
 * agent classes route to. Classes left out of `caps` stay unset, as a person who has not set them would leave them.
 */
async function seed(caps: { readonly authoring?: number; readonly review?: number }) {
  const db = await startedProduction();
  const classes: Record<string, { maxOperationMicroUsd: number }> = {};
  if (caps.authoring !== undefined) classes["agent-authoring"] = { maxOperationMicroUsd: caps.authoring };
  if (caps.review !== undefined) classes["model-review"] = { maxOperationMicroUsd: caps.review };
  const budget: Budget = { limitMicros: PRODUCTION_LIMIT_MICROS, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 };
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), budget);
    tx.set(operationClassSettingsPath(ADDRESS.accountId), { schemaVersion: 1, revision: 1, classes });
    tx.set(`providerCredentials/${hostedCredentialDocumentId(ADDRESS.accountId, PROVIDER)}`, { schema: 1, state: "active", revision: 1 });
  });
  return runtimeOver(db, null, clock);
}

/** Choose the studio as the executor, the way a person does: one write at the account's first revision. */
async function chooseStudio(rt: StudioRuntime): Promise<void> {
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
}

test("with no recorded executor choice, a make is connected and carries no studio ceiling", async () => {
  const rt = await seed({ authoring: AUTHORING_CAP, review: REVIEW_CAP });
  expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual({ kind: "connected" });
});

test("the studio's own bound on work it runs does not read the executor choice, so a switch to the assistant after the claim cannot drop it", async () => {
  const rt = await seed({ authoring: AUTHORING_CAP, review: REVIEW_CAP });
  const priced = { kind: "priced", maximumMicros: AUTHORING_CAP * 2, withinLimits: true } as const;
  // With no choice recorded the ceiling a person is shown is connected, and the bound on work the studio runs is still priced.
  expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual({ kind: "connected" });
  expect(await studioHostedWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual(priced);
  await chooseStudio(rt);
  expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual(priced);
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "assistant", expectedRevision: 1 });
  expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual({ kind: "connected" });
  expect(await studioHostedWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual(priced);
});

test("with the studio executor, a make is priced as one agent-authoring operation at two attempts", async () => {
  const rt = await seed({ authoring: AUTHORING_CAP, review: REVIEW_CAP });
  await chooseStudio(rt);
  const ceiling = await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" });
  const direct = await studioClassCeiling(rt, ADDRESS, [{ stageId: STAGE, operationClass: "agent-authoring", quantity: 1, attempts: 2 }]);
  if (direct.kind !== "priced") throw new Error(`expected a priced ceiling, got ${direct.kind}`);
  expect(ceiling).toEqual({ kind: "priced", maximumMicros: direct.maximumMicros, withinLimits: true });
  expect(direct.maximumMicros).toBe(AUTHORING_CAP * 2);
});

test("with the studio executor and no making cap set, a make is held as spend refused", async () => {
  const rt = await seed({ review: REVIEW_CAP });
  await chooseStudio(rt);
  expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" })).toEqual({ kind: "held", reason: "spend_refused" });
});

test("with the studio executor, a read is priced with the model-review cap and not the making cap", async () => {
  const rt = await seed({ authoring: AUTHORING_CAP, review: REVIEW_CAP });
  await chooseStudio(rt);
  const read = await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "read" });
  const make = await studioAgentWorkCeiling(rt, ADDRESS, { stageId: STAGE, kind: "make" });
  expect(read).toEqual({ kind: "priced", maximumMicros: REVIEW_CAP * 2, withinLimits: true });
  expect(make).toEqual({ kind: "priced", maximumMicros: AUTHORING_CAP * 2, withinLimits: true });
  expect(read).not.toEqual(make);
});

test("the number a person is shown is the number production enforces: one function computes both, for every stage, kind and cap state", async () => {
  for (const caps of [{ authoring: AUTHORING_CAP, review: REVIEW_CAP }, { review: REVIEW_CAP }, { authoring: 1 }, {}]) {
    const rt = await seed(caps);
    await chooseStudio(rt);
    for (const stageId of ["brief", "pages"] as const) {
      for (const kind of ["make", "revise", "read"] as const) {
        expect(await studioAgentWorkCeiling(rt, ADDRESS, { stageId, kind })).toEqual(await studioHostedWorkCeiling(rt, ADDRESS, { stageId, kind }));
      }
    }
  }
  // Production takes the bound from studioHostedWorkCeiling and prices nothing itself, so the two cannot drift.
  const source = readFileSync(new URL("../../src/hosted/studio/agent-hosted.ts", import.meta.url), "utf8");
  expect(source).toContain("await studioHostedWorkCeiling(rt, address, { stageId: work.stageId, kind: work.kind })");
  expect(source).not.toContain("studioClassCeiling");
  expect(source).toMatch(/ceilingMicros: approved\.maximumMicros/);
});
