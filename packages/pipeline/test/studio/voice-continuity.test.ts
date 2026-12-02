import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ProductionPlanV3 } from "../../../core/src/production-plan-v3.ts";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import { validateStudioMediaControls } from "../../../core/src/studio/media-controls.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-registry-v2.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest, type StudioArtifactSnapshot, type StudioBindingState } from "../../src/hosted/studio/contract.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { documentControlsSchema, runDocumentControls } from "../../src/hosted/studio/instruments/controls.ts";
import { STUDIO_ADMISSION, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";

const MANIFESTS = new URL("../../../../manifests/studio-controls/", import.meta.url);
const ADDRESS = { accountId: "voice-continuity-account", productionId: "voice-continuity-film" };
const DEPS = { isProven: () => true };
const VOICE = { provider: "elevenLabs", voiceId: "narrator-voice", settings: { stability: 0.6, style: { warm: true } } };
const OTHER_VOICE = { provider: "atlasCloud", voiceId: "character-voice", settings: { stability: 0.3 } };
const CAST: Json = {
 schemaVersion: 1, members: [
  { role: "narrator", id: "narrator", name: "Narrator", ...VOICE },
  { role: "character", id: "character", name: "Character", visualIdentity: "A person", voice: OTHER_VOICE },
 ]
};
const PLAN = {
 fps: 24,
 shots: [
  {
   id: "shot", sceneId: "scene", targetFrames: 120, performance: {
    audio: {
     mode: "dialogue", dialogue: [
      { id: "dialogue", speakerId: "character", text: "Hello.", language: "en" },
      { id: "not-taken", speakerId: "character", text: "Later.", language: "en" },
     ]
    }
   }
  },
 ],
 narration: [{ id: "line", speakerId: "narrator", text: "Narration.", placement: { shotId: "shot", offsetFrames: 0 } }],
} as unknown as ProductionPlanV3;

type Voice = { provider: string; voiceId: string; settings: Json };
function take(line: string, number: number | string, voice?: Voice): StudioArtifactSnapshot {
 const artifactId = `voice-take/${line}/${number}`;
 return { artifactId, type: "voice-take", revision: 1, digest: studioDigest(artifactId), content: null, inputDigest: null, ...(voice === undefined ? {} : { voice }) };
}
function state(takes: readonly StudioArtifactSnapshot[], cast: Json | undefined = CAST): StudioBindingState {
 const artifacts = new Map<string, StudioArtifactSnapshot>(takes.map((item) => [item.artifactId, item]));
 if (cast !== undefined) artifacts.set("cast", { artifactId: "cast", type: "cast", revision: 1, digest: studioDigest(cast), content: cast, inputDigest: null });
 return { productionId: ADDRESS.productionId, artifacts, plan: { ok: true, digest: studioDigest("plan"), plan: PLAN }, shotContracts: new Map(), policy: {} as StudioBindingState["policy"], release: null };
}
function run(value: StudioBindingState) {
 const entry = STUDIO_INSTRUMENTS["voice-continuity"];
 if (entry === undefined || entry.kind === "media") throw new Error("voice-continuity is not registered as a document instrument");
 return entry.run(value, DEPS);
}
function held(value: StudioBindingState, reason: string) {
 const result = run(value);
 expect(result.result).toBe("held");
 expect(result.checks[0]?.reasons.join(" ")).toContain(`binding_unavailable: ${reason}`);
}

describe("voice continuity over the binding state", () => {
 test("passes for each taken line and ignores lines without a take", () => {
  expect(run(state([take("line", 1, VOICE), take("dialogue", 1, OTHER_VOICE)]))).toMatchObject({ instrument: "voice-continuity", result: "pass", checks: [{ check: "voice", result: "pass" }] });
 });
 for (const [part, voice] of [
  ["provider", { ...VOICE, provider: "atlasCloud" }],
  ["voiceId", { ...VOICE, voiceId: "another-voice" }],
  ["settings", { ...VOICE, settings: { stability: 0.4 } }],
 ] as const) {
  test(`fails and names the line when ${part} differs`, () => {
   const result = run(state([take("line", 1, voice)]));
   expect(result.result).toBe("fail");
   expect(result.checks[0]?.reasons.join(" ")).toContain("line line");
  });
 }
 test("holds with no takes, an absent latest voice, a missing or invalid cast, and an uncompiled plan", () => {
  held(state([]), "voice");
  held(state([take("line", 1)]), "voice");
  held(state([take("line", 1, VOICE), take("dialogue", 1)]), "voice");
  const withoutCast = state([take("line", 1, VOICE)]);
  held({ ...withoutCast, artifacts: new Map([...withoutCast.artifacts].filter(([id]) => id !== "cast")) }, "cast");
  held(state([take("line", 1, VOICE)], { schemaVersion: 1, members: "invalid" }), "cast");
  held({ ...withoutCast, plan: { ok: false, failures: [] } }, "plan");
 });
 test("uses the numerically latest take, including when its voice is unavailable", () => {
  expect(run(state([take("line", 1, { ...VOICE, voiceId: "old" }), take("line", 10, VOICE), take("line", 2, { ...VOICE, voiceId: "older" })])).result).toBe("pass");
  held(state([take("line", 1, VOICE), take("line", 2)]), "voice");
  expect(run(state([take("line", 1, VOICE), take("line", "9007199254740993", { ...VOICE, voiceId: "new" })])).result).toBe("fail");
  expect(run(state([take("line", 1, VOICE), take("line", 2, { ...VOICE, voiceId: "new" })])).result).toBe("fail");
 });
});


describe("document and candidate controls", () => {
 test("the real registry runs each good, bad and unavailable document control", () => {
  const file = "manifests/studio-controls/voice-continuity.json";
  const json = JSON.parse(readFileSync(new URL("voice-continuity.json", MANIFESTS), "utf8"));
  const manifest = documentControlsSchema.parse(json);
  const entry = STUDIO_INSTRUMENTS["voice-continuity"];
  if (entry === undefined || entry.kind === "media") throw new Error("missing document instrument");
  const outcome = runDocumentControls([{ file, json }], DEPS, { "voice-continuity": entry });
  expect(outcome.met).toBe(true);
  expect(manifest.controls.map((item) => entry.runControl(item.input, DEPS).result)).toEqual(["pass", "fail", "fail", "fail", "held"]);
  expect(() => entry.runControl({ cast: CAST, operations: [{ lineId: "line", provider: "elevenLabs", voiceId: "v" }], lines: [] }, DEPS)).toThrow();
  expect(entry.runControl({ cast: {}, operations: [], lines: [] }, DEPS).result).toBe("held");
 });
 test("the unarmed candidate references the exact synthetic controls and preserves both outcomes", () => {
  const bytes = readFileSync(new URL("voice-continuity.json", MANIFESTS));
  const sourceDigest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const candidate = validateStudioMediaControls(JSON.parse(readFileSync(new URL("candidates/voice-continuity.document.json", MANIFESTS), "utf8")));
  expect(candidate.valid).toBe(true);
  if (!candidate.valid) throw new Error(JSON.stringify(candidate.failures));
  const source = documentControlsSchema.parse(JSON.parse(bytes.toString("utf8")));
  const entry = STUDIO_INSTRUMENTS["voice-continuity"];
  if (entry === undefined || entry.kind === "media") throw new Error("missing document instrument");
  expect(candidate.value.controls.map((item) => item.expect)).toEqual(["pass", "not_pass", "not_pass", "not_pass"]);
  for (const item of candidate.value.controls) {
   expect(item.provenance.source.sha256).toBe(sourceDigest);
   const control = source.controls.find((candidateControl) => candidateControl.id === item.id);
   if (control === undefined) throw new Error(`no control ${item.id}`);
   expect<unknown>(item.input).toEqual(control.input);
   expect(entry.runControl(item.input, DEPS).result).toBe(item.expect === "pass" ? "pass" : "fail");
  }
 });
});
const NOW = Date.UTC(2026, 10, 16);
const clock = () => NOW;
const digest = studioDigest("voice bytes");
const operationId = (name: string) => `operation-${studioDigest(name).slice(7)}`;
const author = { kind: "system", component: "voice-fixture" } as const;
async function fixture(): Promise<MemoryStateDatabase> {
 const db = new MemoryStateDatabase();
 const production: Production = { id: ADDRESS.productionId, revision: 1, status: "active", state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT }, updatedAtMs: NOW };
 await db.transaction(async (tx) => {
  tx.create(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId), production);
  tx.create(hostedArtifactPath(ADDRESS.accountId, digest), { digest, mediaType: "audio/wav", bytes: 128, verifiedAtMs: NOW });
  tx.create(hostedArtifactProductionGrantPath(ADDRESS.accountId, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
 });
 return db;
}
async function generation(db: MemoryStateDatabase, artifactId: string, type: "voice-take" | "scratch-narration", name: string): Promise<void> {
 const id = operationId(name), actionId = `action-${name}`;
 const operation: ProviderOperation = {
  id, productionId: ADDRESS.productionId, parentActionId: actionId, logicalStepId: name, inputBindingDigest: digest,
  provider: VOICE.provider, model: "test-model", credentialRevision: 1, requestDigest: digest, quoteDigest: digest, maximumMicros: 1,
  state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: digest, costEvidenceDigest: null, actualMicros: 1,
 };
 const action: Action = {
  id: actionId, productionId: ADDRESS.productionId, kind: STUDIO_MEDIA_ACTION_KIND, paid: true,
  payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "speech", text: "Narration.", voice: { provider: VOICE.provider, id: VOICE.voiceId }, settings: VOICE.settings, languageCode: null } },
  fingerprint: digest, status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: NOW, updatedAtMs: NOW, result: null,
 };
 await db.transaction(async (tx) => {
  tx.create(hostedOperationPath(ADDRESS.accountId, id), operation);
  tx.create(hostedActionPath(ADDRESS.accountId, actionId), action);
 });
 await writeStudioArtifact(db, { lineage: { from: "no_recording_content" },
  ...ADDRESS, artifactId, type, baseRevision: null, content: null, digest, author, origin: "generation", summary: "Recorded narration", inputDigest: digest, operationId: id,
  generator: { provider: VOICE.provider, model: "test-model", parametersDigest: digest, promptDigest: digest, catalogRevision: digest },
 }, { clock });
}
async function transform(db: MemoryStateDatabase, id: string, sourceId: string, sourceDigest = digest): Promise<void> {
 await writeStudioArtifact(db, { lineage: { from: "sources", refs: [{ artifactId: sourceId, revision: 1, digest: sourceDigest }] }, ...ADDRESS, artifactId: id, type: "voice-take", baseRevision: null, content: null, digest, author, origin: "transform", summary: "Kept narration", inputDigest: digest, inputs: [{ artifactId: sourceId, revision: 1, digest: sourceDigest }] }, { clock });
}
async function snapshots(db: MemoryStateDatabase, types: readonly ArtifactType[] = ["voice-take"]) {
 return loadStudioArtifacts(db, ADDRESS, types);
}

describe("voice facts loaded from revision lineage", () => {
 test("loads the speech draft for both a generated take and a kept scratch take", async () => {
  const db = await fixture();
  await generation(db, "voice-take/line/1", "voice-take", "direct");
  await generation(db, "scratch-narration/dialogue", "scratch-narration", "scratch");
  await transform(db, "voice-take/dialogue/1", "scratch-narration/dialogue");
  const loaded = await snapshots(db, ["voice-take", "scratch-narration"]);
  expect(loaded.find((item) => item.artifactId === "voice-take/line/1")).toHaveProperty("voice", VOICE);
  expect(loaded.find((item) => item.artifactId === "voice-take/dialogue/1")).toHaveProperty("voice", VOICE);
  expect(loaded.find((item) => item.artifactId === "scratch-narration/dialogue")).not.toHaveProperty("voice");
  expect(studioDigest(loaded.find((item) => item.artifactId === "scratch-narration/dialogue")!)).toBe(studioDigest({
   artifactId: "scratch-narration/dialogue", type: "scratch-narration", revision: 1, digest, content: null, inputDigest: digest,
  }));
  expect(run(state([loaded.find((item) => item.artifactId === "voice-take/line/1")!])).result).toBe("pass");
  const readPaths: string[] = [];
  const observed: StateDatabase = {
   get: <T>(path: string) => { readPaths.push(path); return db.get<T>(path); },
   transaction: db.transaction.bind(db),
   listActions: db.listActions.bind(db),
  };
  await loadStudioArtifacts(observed, ADDRESS, ["voice-take", "scratch-narration"]);
  for (const path of [
   hostedOperationPath(ADDRESS.accountId, operationId("direct")),
   hostedOperationPath(ADDRESS.accountId, operationId("scratch")),
   hostedActionPath(ADDRESS.accountId, "action-direct"),
   hostedActionPath(ADDRESS.accountId, "action-scratch"),
  ]) expect(readPaths.filter((value) => value === path)).toHaveLength(1);
 });
 test("missing, wrong-production, non-speech and mismatched scratch lineage leave voice absent", async () => {
  const db = await fixture();
  await generation(db, "voice-take/line/1", "voice-take", "direct");
  await generation(db, "scratch-narration/dialogue", "scratch-narration", "scratch");
  await transform(db, "voice-take/dialogue/1", "scratch-narration/dialogue", studioDigest("wrong source"));
  await transform(db, "voice-take/dialogue/2", "scratch-narration/dialogue");
  await transform(db, "voice-take/line/2", "scratch-narration/dialogue");
  const changedBytes = studioDigest("different voice bytes");
  await db.transaction(async (tx) => {
   tx.create(hostedArtifactPath(ADDRESS.accountId, changedBytes), { digest: changedBytes, mediaType: "audio/wav", bytes: 128, verifiedAtMs: NOW });
   tx.create(hostedArtifactProductionGrantPath(ADDRESS.accountId, changedBytes, ADDRESS.productionId), { digest: changedBytes, productionId: ADDRESS.productionId });
  });
  await writeStudioArtifact(db, { lineage: { from: "sources", refs: [{ artifactId: "scratch-narration/dialogue", revision: 1, digest }] },
   ...ADDRESS, artifactId: "voice-take/dialogue/3", type: "voice-take", baseRevision: null, content: null, digest: changedBytes, author, origin: "transform",
   summary: "Changed narration bytes", inputDigest: digest, inputs: [{ artifactId: "scratch-narration/dialogue", revision: 1, digest }],
  }, { clock });
  let loaded = await snapshots(db);
  expect(loaded.find((item) => item.artifactId === "voice-take/dialogue/1")).not.toHaveProperty("voice");
  expect(loaded.find((item) => item.artifactId === "voice-take/line/2")).not.toHaveProperty("voice");
  expect(loaded.find((item) => item.artifactId === "voice-take/dialogue/3")).not.toHaveProperty("voice");
  const actionPath = hostedActionPath(ADDRESS.accountId, "action-direct");
  const action = (await db.get<Action>(actionPath))!;
  for (const changed of [
   null,
   { ...action, id: "different-action" },
   { ...action, productionId: "another-production" },
   { ...action, kind: "studio.other" },
   { ...action, payload: { format: "wrong-format", draft: { kind: "speech", voice: { provider: VOICE.provider, id: VOICE.voiceId }, settings: VOICE.settings } } },
   { ...action, payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "music", voice: { provider: VOICE.provider, id: VOICE.voiceId }, settings: VOICE.settings } } },
   { ...action, payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "speech", voice: { provider: VOICE.provider, id: VOICE.voiceId } } } },
   { ...action, payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "speech", voice: { provider: "", id: VOICE.voiceId }, settings: VOICE.settings } } },
   { ...action, payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "speech", voice: { provider: VOICE.provider, id: "" }, settings: VOICE.settings } } },
  ]) {
   await db.transaction(async (tx) => changed === null ? tx.delete(actionPath) : tx.set(actionPath, changed));
   loaded = await snapshots(db);
   expect(loaded.find((item) => item.artifactId === "voice-take/line/1")).not.toHaveProperty("voice");
  }
  await db.transaction(async (tx) => {
   tx.set(actionPath, action);
   const path = studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, "scratch-narration/dialogue", 1);
   tx.delete(path);
  });
  loaded = await snapshots(db);
  expect(loaded.find((item) => item.artifactId === "voice-take/dialogue/2")).not.toHaveProperty("voice");
 });
 test("missing or foreign operation records never supply voice facts", async () => {
  const db = await fixture();
  await generation(db, "voice-take/line/1", "voice-take", "direct");
  const path = hostedOperationPath(ADDRESS.accountId, operationId("direct"));
  const operation = (await db.get<ProviderOperation>(path))!;
  for (const changed of [
   null,
   { ...operation, id: operationId("other") },
   { ...operation, resultDigest: studioDigest("other result") },
   { ...operation, resultDigest: null },
   { ...operation, productionId: "another-production" },
   { ...operation, parentActionId: "" },
   { ...operation, parentActionId: "missing-action" },
  ]) {
   await db.transaction(async (tx) => changed === null ? tx.delete(path) : tx.set(path, changed));
   expect((await snapshots(db))[0]).not.toHaveProperty("voice");
  }
 });
 test("an explicitly null speech setting is retained rather than treated as absent", async () => {
  const db = await fixture();
  await generation(db, "voice-take/line/1", "voice-take", "direct");
  const path = hostedActionPath(ADDRESS.accountId, "action-direct");
  const action = (await db.get<Action>(path))!;
  await db.transaction(async (tx) => {
   tx.set(path, { ...action, payload: { format: STUDIO_MEDIA_ACTION_FORMAT, draft: { kind: "speech", voice: { provider: VOICE.provider, id: VOICE.voiceId }, settings: null } } });
  });
  expect((await snapshots(db))[0]).toHaveProperty("voice", { ...VOICE, settings: null });
 });
 test("the referenced scratch revision must exist and match the input identity and digest", async () => {
  const db = await fixture();
  await generation(db, "scratch-narration/line", "scratch-narration", "scratch");
  await transform(db, "voice-take/line/1", "scratch-narration/line");
  const path = studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, "scratch-narration/line", 1);
  const source = (await db.get<Record<string, unknown>>(path))!;
  for (const changed of [
   null,
   { ...source, artifactId: "scratch-narration/other" },
   { ...source, digest: studioDigest("different bytes") },
   { ...source, origin: "transform", inputs: [] },
  ]) {
   await db.transaction(async (tx) => changed === null ? tx.delete(path) : tx.set(path, changed));
   expect((await snapshots(db))[0]).not.toHaveProperty("voice");
  }
 });
});
