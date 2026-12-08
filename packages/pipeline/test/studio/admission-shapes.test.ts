import { expect, test } from "bun:test";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { SelectionInput, SelectionQuote } from "../../../core/src/provider-selection.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { reservationPath } from "../../src/hosted/budget-state.ts";
import { hostedOperationId, hostedOperationPath } from "../../src/hosted/operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { admitStudioRequest, StudioAdmissionHeld, type StudioAdmissionFacts, type StudioSelectionPlan } from "../../src/hosted/studio/admission.ts";
import type { StudioGenerationRequest, StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { studioRequestShape } from "../../src/hosted/studio/request-shape.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { fundBudget } from "./funding.ts";

const ACCOUNT = "shape-account";
const catalog = loadProviderCatalog();

function entry(provider: string, model: string): CatalogEntry {
 const found = catalog.entry(provider, model);
 if (!found) throw new Error(`catalog missing ${provider}/${model}`);
 const source = { kind: "provider_api" as const, observedAt: "2026-01-01T00:00:00Z", title: "Synthetic test facts" };
 const id = model.includes("suno") || model.includes("chirp") ? (model.includes("mini") ? "synthetic-mini" : "suno-v6") : "kling-3.0";
 const max = model === "kling-3.0/video" ? 15 : 30;
 return { ...found, identity: { value: { id, name: id }, source }, limits: { ...found.limits, durationSeconds: { value: { min: 1, max }, source } } };
}

async function scenario(entries: readonly CatalogEntry[], draft: StudioGenerationRequest | StudioMediaRequest, pin?: ModelRef | { readonly identity: string }) {
 const db = new MemoryStateDatabase();
 const spendBudgetId = await fundBudget(db, { accountId: ACCOUNT, productionId: "film" });
 const action: Action = { id: "action", productionId: "film", kind: "studio.generate", paid: false, payload: {}, fingerprint: "fixture", status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: 1000, createdAtMs: 0, updatedAtMs: 0, result: null, spendBudgetId };
 await db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, action.id), action); });
 const models = entries.map(({ provider, model }) => ({ provider, model }));
 const scoped: ProviderCatalog = { revision: catalog.revision, entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
 const funds = { availableMicroUsd: 1_000_000, breached: false };
 const facts: StudioAdmissionFacts = { accountId: ACCOUNT, productionId: "film", operationClass: draft.operationClass, stationId: "takes", catalog: scoped, nowDate: "2026-11-16", cap: { kind: "set", maxOperationMicroUsd: 1_000_000 }, credentials: new Map(models.map(({ provider }) => [provider, { revision: 1, state: "active" }])), budgets: { production: funds } };
 const rule: SelectionInput["rule"] = { mode: pin === undefined ? "cheapest_eligible" : "pinned", permitted: models, fallback: false, estimates: false, ...(pin === undefined ? {} : { pin }) };
 const plan: StudioSelectionPlan = { status: "ready", draft: { quoteCandidates: models, input: { accountId: ACCOUNT, candidates: models, rule, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false }, catalog: { kind: "consulted", revision: scoped.revision, entries, nowDate: facts.nowDate }, credentials: models.map(({ provider }) => ({ provider, state: "active" })), maxOperationMicroUsd: 1_000_000, budgets: { kind: "not_consulted" } } } };
 const built: (StudioGenerationRequest | StudioMediaRequest)[] = [];
 const prepared: (StudioGenerationRequest | StudioMediaRequest)[] = [];
 const published: string[] = [];
 const quoted: (StudioGenerationRequest | StudioMediaRequest)[] = [];
 const input = {
  db, address: { accountId: ACCOUNT, productionId: "film" }, actionId: "action", operationClass: draft.operationClass, payload: {}, facts, plan,
  fence: { artifacts: "fence", reviewSequence: null }, logicalStepId: "step", expectedOrdinal: 0, clock: () => 100,
  requestShape: studioRequestShape,
  requestFor(model: ModelRef): StudioGenerationRequest | StudioMediaRequest { const value = { ...draft, ...model }; built.push(value); return value; },
  async prepare(request: StudioGenerationRequest | StudioMediaRequest) {
   prepared.push(request); published.push(request.provider);
   const route = studioRouteFor(request.provider, request.operationClass);
   if (!route) throw new Error("missing route");
   return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, method: "POST" as const, url: "https://example.invalid", bodyDigest: "body" }, handle: request };
  },
  async quote({ candidate, request }: { readonly candidate: ModelRef; readonly request: StudioGenerationRequest | StudioMediaRequest }): Promise<SelectionQuote> {
   quoted.push(request);
   return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: candidate.provider === "kie" ? 1 : 100, source: "provider_facts", current: true };
  },
 };
 return { input, built, prepared, published, quoted };
}

const take: StudioGenerationRequest = { schemaVersion: 1, operationClass: "shot-video", shotId: "shot", provider: "kie", model: "kling-3.0/video", prompt: "A moving light", steering: [], width: 1280, height: 720, aspect: "16:9", fps: 24, frames: 480, durationSeconds: 20, audioMode: "none", startFrame: { artifactId: "still", digest: `sha256:${"a".repeat(64)}` }, seed: null };
const music: StudioMediaRequest = { schemaVersion: 1, operationClass: "score", provider: "kie", model: "suno/v6", kind: "music", brief: "Strings", title: "Scene", durationSeconds: 10.5, instrumental: true };

test("shot admission skips a cheaper take outside its synthetic duration limit", async () => {
 const s = await scenario([entry("kie", "kling-3.0/video"), entry("oxen", "wan-v3-0-video")], take);
 const chosen = await admitStudioRequest(s.input);
 expect({ provider: chosen.chosen.provider, model: chosen.chosen.model }).toEqual({ provider: "oxen", model: "wan-v3-0-video" });
 expect(s.prepared.map((request) => request.provider)).toEqual(["oxen"]);
 expect(s.published).toEqual(["oxen"]);
 expect(s.quoted.map((request) => request.provider)).toEqual(["oxen"]);
 expect(s.prepared[0]).toBe(s.quoted[0]);
 expect(s.built.filter((request) => request.provider === "oxen")).toEqual([s.prepared[0]!]);
});

test("an identity pin chooses a compatible offer of that identity and no other model", async () => {
 const s = await scenario([entry("atlasCloud", "suno/chirp-v6"), entry("kie", "suno/v6"), entry("kie", "suno/v6_mini")], music, { identity: "suno-v6" });
 const chosen = await admitStudioRequest(s.input);
 expect({ provider: chosen.chosen.provider, model: chosen.chosen.model }).toEqual({ provider: "kie", model: "suno/v6" });
 expect(s.prepared.map(({ provider, model }) => [provider, model])).toEqual([["kie", "suno/v6"]]);
 expect(s.quoted).toEqual(s.prepared);
 expect(s.published).toEqual(["kie"]);
});

test("same-model video admission compares both fitting offers and follows their quotes", async () => {
 const offers = [entry("kie", "kling-3.0/video"), entry("atlasCloud", "kwaivgi/kling-v3.0-pro/image-to-video")];
 const request = { ...take, frames: 120, durationSeconds: 5 };
 // These are request-bound test quotes, not an inferred unit for Atlas's listed price.
 for (const example of [
  { kie: 377_500, atlas: 560_000, provider: "kie", model: "kling-3.0/video", maximum: 377_500 },
  { kie: 600_000, atlas: 560_000, provider: "atlasCloud", model: "kwaivgi/kling-v3.0-pro/image-to-video", maximum: 560_000 },
 ]) {
  const s = await scenario(offers, request, { identity: "kling-3.0" });
  const quoted: string[] = [];
  const prepared = await admitStudioRequest({
   ...s.input,
   quote: async ({ candidate }) => {
    quoted.push(candidate.provider);
    return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: candidate.provider === "kie" ? example.kie : example.atlas, source: "provider_facts", current: true };
   },
  });
  expect(quoted.sort()).toEqual(["atlasCloud", "kie"]);
  expect(s.prepared.map((value) => value.provider).sort()).toEqual(quoted);
  expect(prepared.chosen).toMatchObject({ provider: example.provider, model: example.model });
  expect(prepared.request).toMatchObject({ provider: example.provider, model: example.model, frames: 120, durationSeconds: 5, startFrame: take.startFrame });
  expect(prepared.quote.maximumMicros).toBe(example.maximum);
 }
});

test("a pinned incompatible offer holds even if another route can serve the shot", async () => {
 const s = await scenario([entry("kie", "kling-3.0/video"), entry("oxen", "wan-v3-0-video")], take, { provider: "kie", model: "kling-3.0/video" });
 try { await admitStudioRequest(s.input); throw new Error("pin unexpectedly selected"); }
 catch (error) {
  expect(error).toBeInstanceOf(StudioAdmissionHeld);
  expect(error).toMatchObject({ reason: "route_unavailable", detail: expect.stringContaining("durationSeconds") });
 }
 expect(s.prepared).toEqual([]);
 expect(s.quoted).toEqual([]);
 expect(s.published).toEqual([]);
});

const policyStill: StudioGenerationRequest = {
 ...take, operationClass: "shot-still", fps: null, frames: null, durationSeconds: null, audioMode: null, startFrame: null,
};
const policyDetail = "The provider's result route is not yet verified. Nothing was sent or reserved.";

/** Synthetic models share the real fal route, so these tests isolate selection from vendor request schemas. */
function policyEntries(models: readonly string[], identities: readonly string[] = models): CatalogEntry[] {
 const template = entry("fal", "fal-ai/flux/dev");
 return models.map((model, index): CatalogEntry => ({
  ...template, model, operationClasses: ["shot-still"], deprecation: { unknown: true },
  identity: { value: { id: identities[index]!, name: identities[index]! }, source: { kind: "provider_api", observedAt: "2026-11-16T00:00:00Z" } },
 }));
}

test("an unavailable cheaper result route is skipped before quote and the cheapest remaining eligible model wins", async () => {
 const models = ["a-cheap", "b-dearer", "c-eligible"];
 const s = await scenario(policyEntries(models), policyStill);
 if (s.input.plan.status !== "ready") throw new Error("missing selection plan");
 const plan = {
  ...s.input.plan, draft: {
   ...s.input.plan.draft, input: {
    ...s.input.plan.draft.input,
    budgets: { kind: "consulted" as const, production: { availableMicroUsd: 15, breached: false } },
   }
  },
 };
 const prices: Record<string, number> = { "a-cheap": 1, "b-dearer": 50, "c-eligible": 10 };
 const attempted: string[] = [];
 const priced: string[] = [];
 const prepared = await admitStudioRequest({
  ...s.input, plan, requestShape: null,
  prepare: async (request) => {
   attempted.push(request.model);
   if (request.model === "a-cheap") throw new StudioAdmissionHeld("route_unavailable", policyDetail);
   return s.input.prepare(request);
  },
  quote: async ({ candidate }) => {
   priced.push(candidate.model);
   return { ...candidate, accountId: ACCOUNT, ref: candidate.model, maximumMicroUsd: prices[candidate.model]!, source: "provider_facts", current: true };
  },
 });
 expect(attempted).toEqual(models);
 expect(priced).toEqual(["b-dearer", "c-eligible"]);
 expect(prepared.chosen).toMatchObject({ provider: "fal", model: "c-eligible" });
 expect(prepared.quote.maximumMicros).toBe(10);
 expect(prepared.request.model).toBe("c-eligible");
 expect(s.published).toEqual(["fal", "fal"]);
 const id = hostedOperationId("film", "step", 0);
 expect(await s.input.db.get(hostedOperationPath(ACCOUNT, id))).toBeNull();
 expect(await s.input.db.get(reservationPath(ACCOUNT, id))).toBeNull();
});

test("all unavailable result routes hold with each candidate's refusal and no quote or reservation", async () => {
 const models = ["a", "b", "c", "d"];
 const s = await scenario(policyEntries(models), policyStill);
 const attempted: string[] = [];
 const quote = async () => { throw new Error("unavailable routes must not be quoted"); };
 let held: unknown;
 try {
  await admitStudioRequest({
   ...s.input, requestShape: null, quote, prepare: async (request) => {
    attempted.push(request.model);
    throw new StudioAdmissionHeld("route_unavailable", `${policyDetail} ${request.model}`);
   }
  });
 } catch (error) { held = error; }
 expect(held).toBeInstanceOf(StudioAdmissionHeld);
 if (!(held instanceof StudioAdmissionHeld)) throw new Error("expected a hold");
 expect(held.reason).toBe("route_unavailable");
 for (const model of models) expect(held.detail).toContain(`fal/${model}: route_unavailable: ${policyDetail} ${model}`);
 expect(held.detail).not.toContain("not_permitted");
 expect(attempted).toEqual(models);
 expect(s.prepared).toEqual([]);
 expect(s.published).toEqual([]);
 expect(s.quoted).toEqual([]);
 const id = hostedOperationId("film", "step", 0);
 expect(await s.input.db.get(hostedOperationPath(ACCOUNT, id))).toBeNull();
 expect(await s.input.db.get(reservationPath(ACCOUNT, id))).toBeNull();
});

test("an unavailable exact pin holds instead of falling back to a permitted model", async () => {
 const models = ["a-pinned", "b-other"];
 const s = await scenario(policyEntries(models), policyStill, { provider: "fal", model: models[0]! });
 const attempted: string[] = [];
 let held: unknown;
 try {
  await admitStudioRequest({
   ...s.input, requestShape: null, prepare: async (request) => {
    attempted.push(request.model);
    throw new StudioAdmissionHeld("route_unavailable", policyDetail);
   }
  });
 } catch (error) { held = error; }
 expect(held).toBeInstanceOf(StudioAdmissionHeld);
 expect(held).toMatchObject({ reason: "route_unavailable", detail: expect.stringContaining(`fal/a-pinned cannot take this request (route_unavailable: ${policyDetail})`) });
 expect(attempted).toEqual(["a-pinned"]);
 expect(s.quoted).toEqual([]);
 expect(s.published).toEqual([]);
});

test("an identity pin skips its unavailable offer but never falls through to a different identity", async () => {
 const models = ["a-unavailable", "b-available", "c-other"];
 const s = await scenario(policyEntries(models, ["same", "same", "other"]), policyStill, { identity: "same" });
 const attempted: string[] = [];
 const prepared = await admitStudioRequest({
  ...s.input, requestShape: null, prepare: async (request) => {
   attempted.push(request.model);
   if (request.model === "a-unavailable") throw new StudioAdmissionHeld("route_unavailable", policyDetail);
   return s.input.prepare(request);
  }
 });
 expect(attempted).toEqual(["a-unavailable", "b-available"]);
 expect(prepared.chosen).toMatchObject({ provider: "fal", model: "b-available" });
 expect(s.quoted.map((item) => item.model)).toEqual(["b-available"]);

 const heldCase = await scenario(policyEntries(models, ["same", "same", "other"]), policyStill, { identity: "same" });
 const heldAttempts: string[] = [];
 let held: unknown;
 try {
  await admitStudioRequest({
   ...heldCase.input, requestShape: null, prepare: async (request) => {
    heldAttempts.push(request.model);
    throw new StudioAdmissionHeld("route_unavailable", `${policyDetail} ${request.model}`);
   }
  });
 } catch (error) { held = error; }
 expect(held).toBeInstanceOf(StudioAdmissionHeld);
 expect((held as StudioAdmissionHeld).reason).toBe("route_unavailable");
 expect((held as StudioAdmissionHeld).detail).toContain("fal/a-unavailable: route_unavailable:");
 expect((held as StudioAdmissionHeld).detail).toContain("fal/b-available: route_unavailable:");
 expect(heldAttempts).toEqual(["a-unavailable", "b-available"]);
 expect(heldCase.quoted).toEqual([]);
});

test("another hold or any unexpected preparation or quote exception propagates unchanged", async () => {
 for (const failure of [new Error("preparation failed"), new StudioAdmissionHeld("spend_refused", "budget moved")]) {
  const s = await scenario(policyEntries(["a", "b"]), policyStill);
  const attempted: string[] = [];
  await expect(admitStudioRequest({
   ...s.input, requestShape: null, prepare: async (request) => {
    attempted.push(request.model);
    throw failure;
   }
  })).rejects.toBe(failure);
  expect(attempted).toEqual(["a"]);
  expect(s.quoted).toEqual([]);
 }
 const s = await scenario(policyEntries(["a", "b"]), policyStill);
 const failure = new StudioAdmissionHeld("route_unavailable", "quote source failure");
 await expect(admitStudioRequest({ ...s.input, requestShape: null, quote: async () => { throw failure; } })).rejects.toBe(failure);
 expect(s.prepared.map((item) => item.model)).toEqual(["a"]);
});

test("a remaining quote failure keeps its hold reason and also names the unavailable route", async () => {
 const s = await scenario(policyEntries(["a-unavailable", "b-unquoted"]), policyStill);
 let held: unknown;
 try {
  await admitStudioRequest({
   ...s.input, requestShape: null,
   prepare: async (request) => {
    if (request.model === "a-unavailable") throw new StudioAdmissionHeld("route_unavailable", policyDetail);
    return s.input.prepare(request);
   },
   quote: async () => null,
  });
 } catch (error) { held = error; }
 expect(held).toBeInstanceOf(StudioAdmissionHeld);
 expect((held as StudioAdmissionHeld).reason).toBe("quote_unavailable");
 expect((held as StudioAdmissionHeld).detail).toContain("fal/b-unquoted no_quote");
 expect((held as StudioAdmissionHeld).detail).toContain(`fal/a-unavailable: route_unavailable: ${policyDetail}`);
});

test("3D candidates remain held before preparation and quote until a safe mesh consumer is available", async () => {
 const template = policyEntries(["mesh"])[0]!;
 const mesh: CatalogEntry = {
  ...template, operationClasses: ["model-3d"], capabilities: {
   ...template.capabilities, imageTo3d: { value: true, source: { kind: "measurement", observedAt: "2026-11-16T00:00:00Z" } },
  }
 };
 const draft: StudioMediaRequest = { schemaVersion: 1, operationClass: "model-3d", provider: "fal", model: "mesh", kind: "mesh", images: [{ artifactId: "still", revision: 1, digest: `sha256:${"a".repeat(64)}`, mediaType: "image/png", durationSeconds: null }], textured: true };
 const s = await scenario([mesh], draft);
 let held: unknown;
 try { await admitStudioRequest({ ...s.input, requestShape: null }); } catch (error) { held = error; }
 expect(held).toBeInstanceOf(StudioAdmissionHeld);
 expect(held).toMatchObject({ reason: "route_unavailable", detail: expect.stringContaining("mesh_delivery") });
 expect(s.built).toEqual([]);
 expect(s.prepared).toEqual([]);
 expect(s.quoted).toEqual([]);
 const id = hostedOperationId("film", "step", 0);
 expect(await s.input.db.get(hostedOperationPath(ACCOUNT, id))).toBeNull();
 expect(await s.input.db.get(reservationPath(ACCOUNT, id))).toBeNull();
});
