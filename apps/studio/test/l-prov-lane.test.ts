import { studioGateControlsDir } from '../../../packages/pipeline/src/hosted/studio/pack/load.ts';
import { readdir } from "node:fs/promises";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../packages/core/src/measurability.ts";
import { OPERATION_CLASSES } from "../../../packages/core/src/operation-classes.ts";
import { selectProvider, type SelectionInput } from "../../../packages/core/src/provider-selection.ts";
import { quoteFromRate } from "../../../packages/cli/src/studio/quote-source.ts";
import { BudgetRepository, legacyAccountBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { hostedActionPath, type Action } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioMediaRequest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { outstandingStudioActions } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { parseStudioIndex, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { studioModelPageView, studioProviderPageView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import { studioRequestShape } from "../../../packages/pipeline/src/hosted/studio/request-shape.ts";
import { studioFetchPolicy } from "../server/runtime.ts";
import { commissionProviderProof, compareKlingQuotes } from "../proof/lanes/l-prov.ts";
import { HEAVY_LANES, LANE_OVERRIDES, inCi, laneMessages, refuseOverridesInCi, requireCompleteInCi, selectLaneFiles } from "../proof/lanes.ts";

const ACCOUNT = "provider-lane-test";

async function saveCredential(db: MemoryStateDatabase, provider: string): Promise<void> {
  await db.transaction(async (tx) => {
    tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
  });
}

describe("lane runner selection", () => {
  const files = ["l-prov.ts", "frame.ts", "l-f.ts", "ignored.txt"];
  test("the default runs the proven lanes in order, and an exact selector runs only that lane", () => {
    expect(selectLaneFiles(files, [])).toEqual(["frame.ts", "l-f.ts", "l-prov.ts"]);
    expect(selectLaneFiles(files, ["--lane", "l-prov"])).toEqual(["l-prov.ts"]);
    expect(selectLaneFiles(files, ["--", "--lane", "l-prov"])).toEqual(["l-prov.ts"]);
  });
  test("unknown, malformed and path-like selectors fail without selecting a lane", () => {
    expect(() => selectLaneFiles(files, ["--lane", "absent"])).toThrow("unknown lane");
    expect(() => selectLaneFiles(files, ["--lane", "../l-prov"])).toThrow("usage:");
    expect(() => selectLaneFiles(files, ["--lane"])).toThrow("usage:");
    expect(() => selectLaneFiles([], [])).toThrow("no lane proofs found");
  });
  test("an explicitly partial lane never prints OK", () => {
    expect(laneMessages("l-edit", ["all checks ran"])).toEqual(["STUDIO LANE l-edit: all checks ran", "STUDIO LANE l-edit OK"]);
    expect(laneMessages("l-edit", { partial: true, lines: ["titles unavailable"] })).toEqual(["STUDIO LANE l-edit: titles unavailable", "STUDIO LANE l-edit PARTIAL (not proof)"]);
  });
  test("over the real lanes directory, the default skips study-hold and the heavy lanes, and --lane or --all still select them", async () => {
    const names = await readdir(new URL("../proof/lanes/", import.meta.url));
    expect(names).toContain("study-hold.ts");
    for (const heavy of HEAVY_LANES) expect(names).toContain(heavy);
    expect([...HEAVY_LANES].sort()).toEqual(["l-agents.ts", "l-edit.ts"]);
    const defaults = selectLaneFiles(names, []);
    expect(defaults).toEqual(["archive-resume.ts", "frame.ts", "l-assets-2.ts", "l-assets.ts", "l-auth.ts", "l-deliv-audio.ts", "l-deliv.ts", "l-edit-render.ts", "l-f.ts", "l-front.ts", "l-g.ts", "l-ij-audio.ts", "l-ij-passages.ts", "l-k.ts", "l-prod-audio.ts", "l-prod.ts", "l-prov.ts"]);
    for (const heavy of HEAVY_LANES) expect(defaults).not.toContain(heavy);
    for (const heavy of HEAVY_LANES) expect(selectLaneFiles(names, ["--lane", heavy.slice(0, -3)])).toEqual([heavy]);
    expect(selectLaneFiles(names, ["--", "--lane", "l-edit"])).toEqual(["l-edit.ts"]);
    expect(selectLaneFiles(names, ["--all"])).toEqual(["archive-resume.ts", "frame.ts", "l-agents.ts", "l-assets-2.ts", "l-assets.ts", "l-auth.ts", "l-deliv-audio.ts", "l-deliv.ts", "l-edit-render.ts", "l-edit.ts", "l-f.ts", "l-front.ts", "l-g.ts", "l-ij-audio.ts", "l-ij-passages.ts", "l-k.ts", "l-prod-audio.ts", "l-prod.ts", "l-prov.ts"]);
    expect(selectLaneFiles(names, ["--lane", "study-hold"])).toEqual(["study-hold.ts"]);
    // Together the default and the heavy lanes are every proven lane: nothing falls between the CI jobs.
    expect([...defaults, ...HEAVY_LANES].sort()).toEqual(selectLaneFiles(names, ["--all"]));
  });
  test("the default and the heavy lanes are a partition of the proven lanes", () => {
    const files = ["a.ts", "l-agents.ts", "l-edit.ts", "study-hold.ts", "z.ts"];
    expect(selectLaneFiles(files, [])).toEqual(["a.ts", "z.ts"]);
    expect(selectLaneFiles(files, ["--all"])).toEqual(["a.ts", "l-agents.ts", "l-edit.ts", "z.ts"]);
    expect(() => selectLaneFiles(files, ["--all", "--lane", "a"])).toThrow("usage:");
  });
});

describe("a partial lane is not proof in CI", () => {
  const partial = { partial: true as const, lines: ["titles unavailable"] };
  test("CI is what GitHub sets, and only then does a partial lane fail", () => {
    expect(inCi({ CI: "true" })).toBe(true);
    expect(inCi({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(inCi({})).toBe(false);
    expect(inCi({ CI: "false", GITHUB_ACTIONS: "" })).toBe(false);
    expect(() => requireCompleteInCi("l-edit", partial, { CI: "true" })).toThrow("partial result in CI");
    expect(() => requireCompleteInCi("l-edit", partial, { GITHUB_ACTIONS: "true" })).toThrow("partial result in CI");
    // A complete lane passes in CI, and a person at a desk may still run a partial lane (it prints PARTIAL and exits 0).
    expect(() => requireCompleteInCi("l-edit", ["all checks ran"], { CI: "true" })).not.toThrow();
    expect(() => requireCompleteInCi("l-edit", partial, {})).not.toThrow();
  });
  test("a lane override set in CI is refused before any lane starts, and is a person's choice elsewhere", () => {
    expect(LANE_OVERRIDES).toContain("STUDIO_LANE_ALLOW_NO_DRAWTEXT");
    for (const name of LANE_OVERRIDES) {
      expect(() => refuseOverridesInCi({ CI: "true", [name]: "1" })).toThrow(`${name} must not be set in CI`);
      expect(() => refuseOverridesInCi({ GITHUB_ACTIONS: "true", [name]: "anything" })).toThrow("must not be set in CI");
      expect(() => refuseOverridesInCi({ CI: "true", [name]: "" })).not.toThrow();
      expect(() => refuseOverridesInCi({ [name]: "1" })).not.toThrow();
    }
    expect(() => refuseOverridesInCi({ CI: "true" })).not.toThrow();
  });
  test("the runner applies both checks: the override before any lane starts, the partial result after each lane that ran", async () => {
    const source = await Bun.file(new URL("../proof/lanes.ts", import.meta.url)).text();
    const main = source.slice(source.indexOf("async function main()"));
    expect(main.indexOf("refuseOverridesInCi(process.env);")).toBeGreaterThan(0);
    expect(main.indexOf("refuseOverridesInCi(process.env);")).toBeLessThan(main.indexOf("createProviderLaneFakes()"));
    expect(main.indexOf("const result = await lane.run(stack);")).toBeLessThan(main.indexOf("requireCompleteInCi(lane.name, result, process.env);"));
  });
});

test("the local proof commissions its own idle production without modifying the starter's pending agent work", async () => {
  const db = new MemoryStateDatabase();
  const now = Date.UTC(2026, 10, 12, 9);
  const clock = () => now;
  const starter = { accountId: ACCOUNT, productionId: "starter-existing" };
  const runtime = { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, agentReadiness: fixedAgentReadiness(), interpreter: null, isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())) };
  await seedStudioStarter(db, starter, { kind: "person", accountId: ACCOUNT }, { clock });
  await afterStudioAct(runtime, starter, { kind: "commission" });
  const pending = await outstandingStudioActions(db, starter);
  expect(pending.length).toBeGreaterThan(0);
  const proof = await commissionProviderProof(db, ACCOUNT, "provider-proof-test", now);
  expect(await outstandingStudioActions(db, starter)).toEqual(pending);
  expect(await outstandingStudioActions(db, proof)).toEqual([]);
  expect((await new BudgetRepository(db, ACCOUNT).getProductionBudget(proof.productionId))?.limitMicros).toBe(0);
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect(parseStudioIndex(await db.get(studioIndexPath(ACCOUNT))).map((entry) => entry.productionId)).toContain(proof.productionId);
  for (const operationClass of ["shot-still", "still-edit", "model-3d", "scratch-narration", "temp-score", "model-review"]) {
    expect(await readStudioArtifact(db, { ...proof, artifactId: `routing/class/${operationClass}` })).not.toBeNull();
  }
  const completed: Action = {
    id: "provider-proof-held", productionId: proof.productionId, kind: "studio.media", paid: false,
    payload: null, fingerprint: "provider-proof-held", status: "succeeded", epoch: 1, owner: null,
    claimId: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, result: { outcome: "held", reason: "spend_refused" },
  };
  await db.transaction(async (tx) => { tx.create(hostedActionPath(ACCOUNT, completed.id), completed); });
  await afterStudioAct(runtime, proof, { kind: "action_finished", actionId: completed.id });
  expect(await outstandingStudioActions(db, proof)).toEqual([]);
  expect(await outstandingStudioActions(db, starter)).toEqual(pending);
});

test("a configured, priced fal still edit reaches distinct production-budget and request-cap holds", () => {
  const catalog = loadProviderCatalog();
  const entry = catalog.entry("fal", "fal-ai/flux-pro/kontext");
  if (!entry) throw new Error("missing fal edit catalog entry");
  const model = { provider: entry.provider, model: entry.model };
  const request: StudioMediaRequest = {
    schemaVersion: 1, operationClass: "still-edit", ...model, kind: "image_edit",
    base: { artifactId: "shot-still/input/1", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null },
    instruction: "Change the light", area: null,
  };
  const amount = quoteFromRate(entry, request);
  if (amount === null || amount <= 1) throw new Error("fal edit has no usable sourced quote");
  expect(studioRequestShape(entry, request).usable).toBe(true);
  expect(studioFetchPolicy({ ...model, operationClass: "still-edit" }, "fal.queue")).not.toBeNull();
  const input: SelectionInput = {
    accountId: ACCOUNT, candidates: [model],
    rule: { mode: "pinned", pin: model, permitted: [model], fallback: false, estimates: false },
    requirements: { generatorProhibited: false, capabilities: OPERATION_CLASSES["still-edit"].requiredCapabilities, limits: {}, commercialUse: true },
    catalog: { kind: "consulted", revision: catalog.revision, entries: [entry], nowDate: "2026-11-18" },
    credentials: [{ provider: "fal", state: "active" }],
    quotes: [{ ...model, accountId: ACCOUNT, ref: "fixture-quote", maximumMicroUsd: amount, source: "provider_facts", current: true }],
    maxOperationMicroUsd: amount, budgets: { kind: "consulted", production: { availableMicroUsd: 1, breached: false } },
  };
  const budget = selectProvider(input);
  expect(budget.status).toBe("held");
  if (budget.status !== "held") throw new Error("fal budget control was not held");
  expect(budget.reason).toBe("spend_refused");
  expect(budget.considered[0]?.excluded?.code).toBe("budget_exceeded");
  const cap = selectProvider({ ...input, maxOperationMicroUsd: 1, budgets: { kind: "consulted", production: { availableMicroUsd: amount, breached: false } } });
  expect(cap.status).toBe("held");
  if (cap.status !== "held") throw new Error("fal cap control was not held");
  expect(cap.reason).toBe("spend_refused");
  expect(cap.considered[0]?.excluded?.code).toBe("over_operation_cap");
});

test("the priced KIE music request has no configured hosted result route", () => {
  const catalog = loadProviderCatalog();
  const entry = catalog.entry("kie", "suno/v6");
  if (!entry) throw new Error("missing KIE music catalog entry");
  const request: StudioMediaRequest = {
    schemaVersion: 1, operationClass: "temp-score", provider: "kie", model: "suno/v6", kind: "music",
    brief: "Slow strings", title: "Scene", durationSeconds: 10, instrumental: true,
  };
  expect(studioRequestShape(entry, request).usable).toBe(true);
  expect(quoteFromRate(entry, request)).not.toBeNull();
  expect(studioFetchPolicy(request, "kie.music")).toBeNull();
});

describe("provider lane comparison", () => {
  test("the real admission selector prepares and quotes both compatible Kling offers and follows a price flip", async () => {
    const kie = await compareKlingQuotes(377_500, 560_000);
    const atlas = await compareKlingQuotes(600_000, 560_000);
    expect(kie).toMatchObject({ provider: "kie", model: "kling-3.0/video", maximum: 377_500 });
    expect(atlas).toMatchObject({ provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video", maximum: 560_000 });
    for (const result of [kie, atlas]) {
      expect([...result.prepared].sort()).toEqual(["atlasCloud", "kie"]);
      expect([...result.quoted].sort()).toEqual(["atlasCloud", "kie"]);
    }
  });

  test("invalid quotes are excluded, and two invalid quotes hold the request", async () => {
    const invalidKie = await compareKlingQuotes(-1, 560_000);
    expect(invalidKie.provider).toBe("atlasCloud");
    expect(invalidKie.excluded).toContainEqual({ provider: "kie", code: "invalid_quote" });
    const invalidAtlas = await compareKlingQuotes(377_500, -1);
    expect(invalidAtlas.provider).toBe("kie");
    expect(invalidAtlas.excluded).toContainEqual({ provider: "atlasCloud", code: "invalid_quote" });
    await expect(compareKlingQuotes(-1, -1)).rejects.toMatchObject({
      reason: "quote_unavailable",
      detail: expect.stringContaining("invalid_quote"),
    });
  });

  test("the model page has no winner while Atlas has no comparable listed unit", async () => {
    const db = new MemoryStateDatabase();
    await saveCredential(db, "kie");
    await saveCredential(db, "atlasCloud");
    const page = await studioModelPageView(db, ACCOUNT, "kie", "kling-3.0/video");
    expect(page?.offeredBy?.rows.map((row) => row.provider).sort()).toEqual(["atlasCloud", "kie", "runway"]);
    expect(page?.offeredBy?.rows.filter((row) => row.current).map((row) => row.provider)).toEqual(["kie"]);
    const atlas = page?.offeredBy?.rows.find((row) => row.provider === "atlasCloud");
    expect(atlas?.referenceMicros).toBeNull();
    expect(atlas?.studio).toBe("Its listed price cannot be compared.");
    expect(page?.offeredBy?.rows.some((row) => /^(Uses this one:|Not used:|Picked first)/.test(row.studio))).toBe(false);
  });
});

test("disclosure is scoped to an enrolled routed provider without a saved key", async () => {
  const db = new MemoryStateDatabase();
  const affiliates = {
    kie: { link: "https://example.invalid/affiliate", program: "fixture", enrolledOn: "2026-11-18" },
    twelveLabs: { link: "https://example.invalid/unrouted", program: "fixture", enrolledOn: "2026-11-18" },
  };
  const enrolled = await studioProviderPageView(db, ACCOUNT, "kie", { affiliates });
  expect(enrolled?.signUp).toMatchObject({ href: affiliates.kie.link, referral: true });
  expect(enrolled?.signUp?.disclosure).toContain("referral fee");
  expect((await studioProviderPageView(db, ACCOUNT, "fal", { affiliates }))?.signUp?.disclosure).toBeNull();
  expect((await studioProviderPageView(db, ACCOUNT, "twelveLabs", { affiliates }))?.signUp).toBeNull();
  await saveCredential(db, "kie");
  expect((await studioProviderPageView(db, ACCOUNT, "kie", { affiliates }))?.signUp).toBeNull();
});
