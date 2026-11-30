import { expect, test } from "bun:test";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import { productionBudgetPath, stationBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { assertStudioConsentFence, prepareStudioConsentFence } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { callStudioModel, type StudioModelCallRequest } from "../../src/hosted/studio/model-call.ts";
import { AUDIO_CLOCK, AUDIO_HEX, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";

const MODEL = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const BUDGET = { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 };

async function fixture(withdraw: boolean) {
 const w = await audioRecordingFixture();
 try {
  await w.grant();
  const recording = await addStudioRecording(w.rt, w.address, w.input);
  const ref = { artifactId: recording.artifactId, revision: recording.revision, digest: `sha256:${AUDIO_HEX}` };
  const route: Json = { schemaVersion: 1, scope: { kind: "class", operationClass: "model-review" }, rules: { permitted: [MODEL], mode: "cheapest_eligible", fallback: false, estimates: false } };
  const previousRoute = await readStudioArtifact(w.db, { ...w.address, artifactId: "routing/class/model-review" });
  if (!previousRoute) throw new Error("model route missing");
  await writeStudioArtifact(w.db, {
   ...w.address, artifactId: previousRoute.pointer.artifactId, type: "routing", baseRevision: previousRoute.pointer.revision,
   content: route, author: { kind: "system", component: "consent-wire-test" }, origin: "transform", summary: "Test route",
   inputs: [], inputDigest: studioDigest(route), lineage: { from: "no_recording_content" },
  }, { clock: AUDIO_CLOCK });
  const lease: Lease = { actionId: "audio-wire-action", productionId: w.address.productionId, owner: "wire-test", claimId: "wire-claim", epoch: 1, expiresAtMs: AUDIO_NOW + 300_000 };
  const action: Action = { id: lease.actionId, productionId: w.address.productionId, kind: "studio.agent-work", paid: false, payload: { operationClass: "model-review" }, fingerprint: "wire-test", status: "running", epoch: lease.epoch, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: AUDIO_NOW, updatedAtMs: AUDIO_NOW, result: null };
  const productionPath = productionBudgetPath(w.address.accountId, w.address.productionId);
  const stationPath = stationBudgetPath(w.address.accountId, w.address.productionId, "sound-edit");
  await w.db.transaction(async (tx) => {
   tx.create(hostedActionPath(w.address.accountId, action.id), action);
   tx.create(hostedActionOperationIndexPath(w.address.accountId, action.id), emptyActionOperationIndex(w.address.productionId, action.id));
   tx.set(productionPath, BUDGET);
   tx.set(stationPath, BUDGET);
   tx.set(operationClassSettingsPath(w.address.accountId), { schemaVersion: 1, revision: 1, classes: { "model-review": { maxOperationMicroUsd: BUDGET.limitMicros } } });
   tx.set(`providerCredentials/${hostedCredentialDocumentId(w.address.accountId, MODEL.provider)}`, { schema: 1, state: "active", revision: 1 });
  });
  const fence = await prepareStudioConsentFence({ db: w.db }, w.address, { refs: [ref], digests: [] });
  const entry = loadProviderCatalog().entry(MODEL.provider, MODEL.model);
  if (!entry) throw new Error("Gemini model missing");
  const catalog: ProviderCatalog = { revision: "audio-wire-test", entries: [entry], entry: (provider, model) => provider === MODEL.provider && model === MODEL.model ? entry : undefined, forClass: (kind) => entry.operationClasses.includes(kind) ? [entry] : [] };
  const fake = createGeminiWireFake({ answer: () => ({ answer: "covered" }) });
  const request: StudioModelCallRequest = { operationClass: "model-review", stationId: "sound-edit", pin: null, instructions: "Review the recording.", parts: [{ kind: "text", text: JSON.stringify(ref) }], schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false }, maxOutputTokens: 256 };
  let consumedId: string | null = null;
  let reservedAtDispatch = 0;
  const db: StateDatabase = {
   get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let justConsumed: string | null = null;
    const result = await w.db.transaction((tx) => body({
     get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
     set(path, value) {
      if (typeof value === "object" && value !== null && "state" in value && value.state === "dispatching" && "dispatchConsumed" in value && value.dispatchConsumed === true && "id" in value && typeof value.id === "string") justConsumed = value.id;
      tx.set(path, value);
     },
    }));
    if (justConsumed !== null && consumedId === null) {
     consumedId = justConsumed;
     reservedAtDispatch = (await w.db.get<Budget>(productionPath))?.reservedMicros ?? 0;
     if (withdraw) await w.withdraw();
    }
    return result;
   },
  };
  const call = () => callStudioModel(db, w.address, { lease, expectedRevision: 0 }, request, studioModelPortOf(fake.fetch), {
   logicalStepId: "audio-wire-attempt", keys: async () => GEMINI_FAKE_API_KEY, readInput: async () => { throw new Error("unexpected media"); },
   clock: AUDIO_CLOCK, catalog: () => catalog, consent: fence,
   callerGuard: (tx) => assertStudioConsentFence(tx, w.address, new Date(AUDIO_NOW).toISOString(), fence),
  });
  return { w, call, fake, productionPath, stationPath, consumed: () => consumedId, reservedAtDispatch: () => reservedAtDispatch };
 } catch (error) { await w.close(); throw error; }
}

test("withdrawal after consuming dispatch refuses the model and releases its reservation", async () => {
 const h = await fixture(true);
 try {
  await expect(h.call()).rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_withdrawn" });
  const id = h.consumed();
  if (id === null) throw new Error("dispatch was not consumed");
  expect(h.reservedAtDispatch()).toBeGreaterThan(0);
  expect(h.fake.generations).toHaveLength(0);
  expect(await h.w.db.get<ProviderOperation>(hostedOperationPath(h.w.address.accountId, id))).toMatchObject({ state: "not_submitted", dispatchConsumed: true, actualMicros: 0 });
  expect(await h.w.db.get<Budget>(h.productionPath)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
  expect(await h.w.db.get<Budget>(h.stationPath)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
 } finally { await h.w.close(); }
}, 120_000);

test("the same dispatch sends and settles while consent remains", async () => {
 const h = await fixture(false);
 try {
  const result = await h.call();
  expect(h.consumed()).not.toBeNull();
  expect(h.fake.generations).toHaveLength(1);
  expect(result.answer).toEqual({ answer: "covered" });
  expect(await h.w.db.get<ProviderOperation>(hostedOperationPath(h.w.address.accountId, result.operationId))).toMatchObject({ state: "settled" });
 } finally { await h.w.close(); }
}, 120_000);
