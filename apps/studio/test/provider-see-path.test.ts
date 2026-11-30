import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StudioCapabilityMatrix, StudioCoverage } from "../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import type { StudioPriceIndexView } from "../../../packages/pipeline/src/hosted/studio/price-index.ts";
import type { StudioSetupView } from "../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { enrollPasskey, GEMINI_KEY, jsonOf, LISTED, OPENAI_KEY, saveKey, send, signIn, startChangeStack } from "./integration-change-support.ts";

const CELL_STATES = ["not_offered", "listed", "not_capable", "held", "non_commercial_only", "needs_key", "key_failing", "out_of_credit", "ready"];

/** PR 1 "See", through the real application: the owner's routes are mounted, a saved key changes the matrix, and nothing else can read them. */
test("the owner sees the matrix, coverage, setup and prices through the running studio, and a saved key turns cells ready", async () => {
  const stack = await startChangeStack({ db: new MemoryStateDatabase(), accounts: [LISTED] });
  try {
    for (const path of ["/api/studio/account/providers", "/api/studio/account/coverage", "/api/studio/account/setup", "/api/studio/account/prices?kind=shots"]) {
      expect((await send(stack, "GET", path)).status).toBe(401);
    }
    const session = await signIn(stack, LISTED);
    const get = async <T>(path: string): Promise<T> => {
      const response = await send(stack, "GET", path, session);
      expect(response.status).toBe(200);
      return jsonOf(response) as T;
    };
    const before = await get<{ matrix: StudioCapabilityMatrix; coverage: StudioCoverage }>("/api/studio/account/providers");
    expect(before.matrix.rows).toHaveLength(17);
    expect(before.matrix.columns).toHaveLength(12);
    for (const row of before.matrix.rows) for (const cell of row.cells) {
      expect(CELL_STATES).toContain(cell.state);
      expect(cell.text.length).toBeGreaterThan(0);
      expect(cell.state).not.toBe("out_of_credit");
    }
    const openai = (matrix: StudioCapabilityMatrix) => matrix.rows.find((row) => row.provider === "openai")!.cells.find((cell) => cell.kind === "review")!;
    expect(openai(before.matrix).state).toBe("needs_key");

    const auth = await enrollPasskey(stack, session);
    expect((await saveKey(stack, session, auth, "openai", OPENAI_KEY)).status).toBe(200);
    expect((await saveKey(stack, session, auth, "gemini", GEMINI_KEY)).status).toBe(200);
    const after = await get<{ matrix: StudioCapabilityMatrix; coverage: StudioCoverage }>("/api/studio/account/providers");
    expect(openai(after.matrix).state).toBe("ready");
    const reviewKind = (coverage: StudioCoverage) => coverage.kinds.find((kind) => kind.id === "review")!;
    expect(reviewKind(before.coverage)).toMatchObject({ state: "needs_key", fixable: true, path: "/account/setup" });
    expect(reviewKind(after.coverage)).toMatchObject({ state: "ready", ready: false, fixable: true, path: "/account/limits", reason: "Set the making cap" });
    expect((await get<StudioCoverage>("/api/studio/account/coverage")).headline).toBe(after.coverage.headline);

    const setup = await get<StudioSetupView>("/api/studio/account/setup");
    expect(setup.steps.map((step) => step.provider)).not.toContain("openai");
    expect(setup.steps.length).toBeGreaterThan(0);
    const skipped = setup.steps[0]!.provider;
    const skip = await send(stack, "POST", "/api/studio/account/setup/skip", { ...session, json: { provider: skipped, skipped: true } });
    expect(skip.status).toBe(200);
    expect((await get<StudioSetupView>("/api/studio/account/setup")).steps.map((step) => step.provider)).not.toContain(skipped);

    const prices = await get<StudioPriceIndexView>("/api/studio/account/prices?kind=shots&use=commercial");
    expect(prices.kind).toBe("shots");
    expect(prices.pick.length).toBeGreaterThan(0);
    const offers = prices.groups.flatMap((group) => group.offers);
    expect(offers.length).toBeGreaterThan(0);
    for (const offer of offers) expect(offer.reference.basis.length).toBeGreaterThan(0);
    expect((await send(stack, "GET", "/api/studio/account/prices?kind=nothing", session)).status).toBe(400);
    expect((await get<StudioPriceIndexView>("/api/studio/account/prices?kind=shots&use=non_commercial")).use).toBe("non_commercial");
  } finally {
    await stack.close();
  }
}, 120_000);
