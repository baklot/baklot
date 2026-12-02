import { expect, test } from "bun:test";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import type { GeminiWireFake } from "../../../providers/test/wire-fakes/gemini.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import { productionBudgetPath, stationBudgetPath, type Budget } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, StateConflict, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentFenceMoved, StudioConsentHeld } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { callStudioModel, type StudioModelCallRequest, type StudioModelCallResult, type StudioModelPort } from "../../src/hosted/studio/model-call.ts";
import { AUDIO_CLOCK, AUDIO_HEX, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";

/*
 * A consent change that lands after the dispatch permit is consumed must stop the request before it leaves. The refusal releases the
 * operation as not submitted, nothing is recorded, and the model is never called. A change that moves only the consent fence (an unrelated
 * write) refuses the same way, as binding_moved, so the work is read again rather than held.
 */

const MODEL = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const ROUTE_ID = "routing/class/model-review";
const BUDGET = { limitMicros: 1_000_000, reservedMicros: 0, spentMicros: 0, breached: false, revision: 1 };

interface Race {
  /** after-dispatch: the change lands once the dispatch permit is consumed. before-fetch: it lands after the pre-send check, inside the wire authority. */
  readonly moment: "after-dispatch" | "before-fetch";
  readonly change: "withdrawal" | "unrelated-write";
}

interface Harness {
  readonly w: {
    readonly db: StateDatabase;
    readonly address: StudioAddress;
    withdraw(): Promise<void>;
    close(): Promise<void>;
  };
  readonly call: () => Promise<StudioModelCallResult>;
  readonly fake: GeminiWireFake;
  readonly productionPath: string;
  readonly stationPath: string;
  readonly state: { consumed: string | null; reserved: { production: number; station: number } };
}

function consumedDispatch(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const operation = value as { readonly id?: unknown; readonly state?: unknown; readonly dispatchConsumed?: unknown };
  return operation.state === "dispatching" && operation.dispatchConsumed === true && typeof operation.id === "string" ? operation.id : null;
}

async function fixture(race: Race | null, failAfterFetch = false): Promise<Harness> {
  const w = await audioRecordingFixture();
  try {
    await w.grant();
    const recording = await addStudioRecording(w.rt, w.address, w.input);
    const ref = { artifactId: recording.artifactId, revision: recording.revision, digest: `sha256:${AUDIO_HEX}` };
    const route: Json = { schemaVersion: 1, scope: { kind: "class", operationClass: "model-review" }, rules: { permitted: [MODEL], mode: "cheapest_eligible", fallback: false, estimates: false } };
    const changedRoute: Json = { schemaVersion: 1, scope: { kind: "class", operationClass: "model-review" }, rules: { permitted: [MODEL], mode: "cheapest_eligible", fallback: false, estimates: true } };
    const setRoute = async (content: Json, summary: string): Promise<void> => {
      const current = await readStudioArtifact(w.db, { ...w.address, artifactId: ROUTE_ID });
      if (!current) throw new Error("model route missing");
      await writeStudioArtifact(w.db, {
        ...w.address, artifactId: ROUTE_ID, type: "routing", baseRevision: current.pointer.revision, content, author: { kind: "system", component: "consent-wire-test" },
        origin: "transform", summary, inputs: [], inputDigest: studioDigest(content), lineage: { from: "no_recording_content" },
      }, { clock: AUDIO_CLOCK });
    };
    await setRoute(route, "Test route");

    const lease: Lease = { actionId: "audio-wire-action", productionId: w.address.productionId, owner: "wire-test", claimId: "wire-claim", epoch: 1, expiresAtMs: AUDIO_NOW + 300_000 };
    const action: Action = {
      id: lease.actionId, productionId: w.address.productionId, kind: "studio.agent-work", paid: false, payload: { operationClass: "model-review" },
      fingerprint: "wire-test", status: "running", epoch: lease.epoch, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs,
      createdAtMs: AUDIO_NOW, updatedAtMs: AUDIO_NOW, result: null,
    };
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
    const catalog: ProviderCatalog = {
      revision: "audio-wire-test", entries: [entry],
      entry: (provider, model) => (provider === MODEL.provider && model === MODEL.model ? entry : undefined),
      forClass: (operationClass) => (entry.operationClasses.includes(operationClass) ? [entry] : []),
    };
    const fake = createGeminiWireFake({ answer: () => ({ answer: "covered" }) });
    const request: StudioModelCallRequest = {
      operationClass: "model-review", stationId: "sound-edit", pin: null,
      instructions: "Review the recording.", parts: [{ kind: "text", text: JSON.stringify(ref) }],
      schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"], additionalProperties: false },
      maxOutputTokens: 256,
    };

    const state: { consumed: string | null; reserved: { production: number; station: number } } = { consumed: null, reserved: { production: 0, station: 0 } };
    let applied = false;
    const apply = async (): Promise<void> => {
      if (applied || race === null) return;
      applied = true;
      if (race.change === "withdrawal") { await w.withdraw(); return; }
      await setRoute(changedRoute, "Unrelated routing edit");
    };

    const db: StateDatabase = {
      get: w.db.get.bind(w.db),
      listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const seen: { id: string | null } = { id: null };
        const result = await w.db.transaction((tx) => body({
          get: tx.get.bind(tx), create: tx.create.bind(tx), delete: tx.delete.bind(tx),
          set(path, value) {
            seen.id = consumedDispatch(value) ?? seen.id;
            tx.set(path, value);
          },
        }));
        if (seen.id !== null && state.consumed === null) {
          state.consumed = seen.id;
          const production = await w.db.get<Budget>(productionPath);
          const station = await w.db.get<Budget>(stationPath);
          state.reserved = { production: production?.reservedMicros ?? 0, station: station?.reservedMicros ?? 0 };
          if (race?.moment === "after-dispatch") await apply();
        }
        return result;
      },
    };

    const base = studioModelPortOf(fake.fetch);
    const port: StudioModelPort = {
      ...base,
      async send(call, options) {
        if (race?.moment === "before-fetch") await apply();
        const result = await base.send(call, options);
        if (failAfterFetch) throw new StateConflict("binding_moved");
        return result;
      },
    };
    const call = () => callStudioModel(db, w.address, { lease, expectedRevision: 0 }, request, port, {
      logicalStepId: "audio-wire-attempt", keys: async () => GEMINI_FAKE_API_KEY,
      readInput: async () => { throw new Error("unexpected media"); },
      clock: AUDIO_CLOCK, catalog: () => catalog, consent: fence,
      callerGuard: (tx) => assertStudioConsentFence(tx, w.address, new Date(AUDIO_NOW).toISOString(), fence),
    });
    return { w, call, fake, productionPath, stationPath, state };
  } catch (error) {
    await w.close();
    throw error;
  }
}

async function expectNotSubmitted(h: Harness): Promise<void> {
  const id = h.state.consumed;
  if (id === null) throw new Error("the dispatch permit was not consumed");
  expect(h.state.reserved.production).toBeGreaterThan(0);
  expect(h.state.reserved.station).toBeGreaterThan(0);
  expect(h.fake.requests.filter((request) => request.url.includes(":generateContent"))).toHaveLength(0);
  expect(h.fake.generations).toHaveLength(0);
  expect(await h.w.db.get<ProviderOperation>(hostedOperationPath(h.w.address.accountId, id))).toMatchObject({
    state: "not_submitted", dispatchConsumed: true, actualMicros: 0, costEvidenceDigest: "hosted:refused-before-wire",
    resultDigest: null, providerJobId: null, acknowledgementDigest: null,
  });
  expect(await h.w.db.get<Budget>(h.productionPath)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
  expect(await h.w.db.get<Budget>(h.stationPath)).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
}

test("a withdrawal after the dispatch permit is consumed refuses the send and releases its reservation", async () => {
  const h = await fixture({ moment: "after-dispatch", change: "withdrawal" });
  try {
    await expect(h.call()).rejects.toBeInstanceOf(StudioConsentHeld);
    await expectNotSubmitted(h);
  } finally { await h.w.close(); }
}, 120_000);

test("a withdrawal between the consent check and the fetch refuses the send before any request leaves", async () => {
  const h = await fixture({ moment: "before-fetch", change: "withdrawal" });
  try {
    await expect(h.call()).rejects.toBeInstanceOf(StudioConsentHeld);
    await expectNotSubmitted(h);
  } finally { await h.w.close(); }
}, 120_000);

test("an unrelated write that moves the consent fence refuses the send as binding_moved and releases its reservation", async () => {
  const h = await fixture({ moment: "after-dispatch", change: "unrelated-write" });
  try {
    await expect(h.call()).rejects.toBeInstanceOf(StudioConsentFenceMoved);
    await expectNotSubmitted(h);
  } finally { await h.w.close(); }
}, 120_000);

test("a binding-moved error after fetch keeps the operation and reservation unresolved", async () => {
  const h = await fixture(null, true);
  try {
    await expect(h.call()).rejects.toMatchObject({ code: "submission_unknown" });
    expect(h.fake.generations).toHaveLength(1);
    if (h.state.consumed === null) throw new Error("the dispatch permit was not consumed");
    expect(await h.w.db.get<ProviderOperation>(hostedOperationPath(h.w.address.accountId, h.state.consumed))).toMatchObject({ state: "unknown" });
    expect((await h.w.db.get<Budget>(h.productionPath))?.reservedMicros).toBeGreaterThan(0);
    expect((await h.w.db.get<Budget>(h.stationPath))?.reservedMicros).toBeGreaterThan(0);
  } finally { await h.w.close(); }
}, 120_000);

test("the same dispatch sends and settles while consent stands", async () => {
  const h = await fixture(null);
  try {
    const result = await h.call();
    expect(h.state.consumed).not.toBeNull();
    expect(result.answer).toEqual({ answer: "covered" });
    expect(h.fake.generations).toHaveLength(1);
    expect(await h.w.db.get<ProviderOperation>(hostedOperationPath(h.w.address.accountId, result.operationId))).toMatchObject({ state: "settled" });
  } finally { await h.w.close(); }
}, 120_000);
