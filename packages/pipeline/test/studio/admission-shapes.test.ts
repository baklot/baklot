import { expect, test } from "bun:test";
import type { CatalogEntry } from "../../../core/src/provider-catalog-entry.ts";
import type { SelectionInput, SelectionQuote } from "../../../core/src/provider-selection.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { admitStudioRequest, StudioAdmissionHeld, type StudioAdmissionFacts, type StudioSelectionPlan } from "../../src/hosted/studio/admission.ts";
import type { StudioGenerationRequest, StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { studioRequestShape } from "../../src/hosted/studio/request-shape.ts";

const ACCOUNT = "shape-account";
const catalog = loadProviderCatalog();

function entry(provider: string, model: string): CatalogEntry {
 const found = catalog.entry(provider, model);
 if (!found) throw new Error(`catalog missing ${provider}/${model}`);
 return found;
}

function scenario(entries: readonly CatalogEntry[], draft: StudioGenerationRequest | StudioMediaRequest, pin?: ModelRef | { readonly identity: string }) {
 const db = new MemoryStateDatabase();
 const models = entries.map(({ provider, model }) => ({ provider, model }));
 const scoped: ProviderCatalog = { revision: catalog.revision, entries, entry: (provider, model) => entries.find((item) => item.provider === provider && item.model === model), forClass: (operationClass) => entries.filter((item) => item.operationClasses.includes(operationClass)) };
 const funds = { availableMicroUsd: 1_000_000, breached: false };
 const facts: StudioAdmissionFacts = { accountId: ACCOUNT, productionId: "film", operationClass: draft.operationClass, stationId: "takes", catalog: scoped, nowDate: "2026-11-16", cap: { kind: "set", maxOperationMicroUsd: 1_000_000 }, credentials: new Map(models.map(({ provider }) => [provider, { revision: 1, state: "active" }])), budgets: { account: funds, production: funds } };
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

test("shot admission skips a cheaper KIE take outside its documented duration", async () => {
 const s = scenario([entry("kie", "kling-3.0/video"), entry("oxen", "wan-v3-0-video")], take);
 const chosen = await admitStudioRequest(s.input);
 expect({ provider: chosen.chosen.provider, model: chosen.chosen.model }).toEqual({ provider: "oxen", model: "wan-v3-0-video" });
 expect(s.prepared.map((request) => request.provider)).toEqual(["oxen"]);
 expect(s.published).toEqual(["oxen"]);
 expect(s.quoted.map((request) => request.provider)).toEqual(["oxen"]);
 expect(s.prepared[0]).toBe(s.quoted[0]);
 expect(s.built.filter((request) => request.provider === "oxen")).toEqual([s.prepared[0]!]);
});

test("an identity pin chooses a compatible offer of that identity and no other model", async () => {
 const s = scenario([entry("atlasCloud", "suno/chirp-v6"), entry("kie", "suno/v6"), entry("kie", "suno/v6_mini")], music, { identity: "suno-v6" });
 const chosen = await admitStudioRequest(s.input);
 expect({ provider: chosen.chosen.provider, model: chosen.chosen.model }).toEqual({ provider: "kie", model: "suno/v6" });
 expect(s.prepared.map(({ provider, model }) => [provider, model])).toEqual([["kie", "suno/v6"]]);
 expect(s.quoted).toEqual(s.prepared);
 expect(s.published).toEqual(["kie"]);
});

test("a pinned incompatible offer holds even if another route can serve the shot", async () => {
 const s = scenario([entry("kie", "kling-3.0/video"), entry("oxen", "wan-v3-0-video")], take, { provider: "kie", model: "kling-3.0/video" });
 try { await admitStudioRequest(s.input); throw new Error("pin unexpectedly selected"); }
 catch (error) {
  expect(error).toBeInstanceOf(StudioAdmissionHeld);
  expect(error).toMatchObject({ reason: "route_unavailable", detail: expect.stringContaining("durationSeconds") });
 }
 expect(s.prepared).toEqual([]);
 expect(s.quoted).toEqual([]);
 expect(s.published).toEqual([]);
});
