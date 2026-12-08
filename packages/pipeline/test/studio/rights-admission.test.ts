import { expect, test } from "bun:test";
import type { RightsRecord } from "../../../core/src/studio/rights.ts";
import { OPERATION_CLASS_IDS } from "../../../core/src/operation-classes.ts";
import { BudgetRepository, reservationPath } from "../../src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, OperationRepository } from "../../src/hosted/operation-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Lease } from "../../src/hosted/production-state.ts";
import { TariffRepository } from "../../src/hosted/tariff-state.ts";
import { admitStudioRequest, createStudioOperationAuthority, loadStudioAdmissionFacts, selectionDraftOver, StudioAdmissionHeld } from "../../src/hosted/studio/admission.ts";
import { studioArtifactFence } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioAssertionVerifier, StudioMediaRequest } from "../../src/hosted/studio/contract.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { studioClassExercisesRights } from "../../src/hosted/studio/production-rights.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { studioRequestShape } from "../../src/hosted/studio/request-shape.ts";
import { recordStudioRights, STUDIO_RIGHTS_HELD_SENTENCE, studioLiveRightsUses } from "../../src/hosted/studio/rights-ledger.ts";
import { studioClassCeiling } from "../../src/hosted/studio/spend.ts";
import { createStudioElevenLabsTransport } from "../../../cli/src/studio/elevenlabs-transport.ts";
import { createStudioQuoteSource } from "../../../cli/src/studio/quote-source.ts";
import { f1Policy, F1_PRODUCTION_ID } from "./fixtures/synthetic-production.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { fundBudget } from "./funding.ts";

const accountId = "rights-admission";
const productionId = F1_PRODUCTION_ID;
const address = { accountId, productionId };
const person = { kind: "person", accountId } as const;
const at = "2026-11-15T10:00:00.000Z";
const now = Date.UTC(2026, 10, 16, 12);
const clock = () => now;
const model = "eleven_v4";
const own = { kind: "project", projectId: "own" } as const;
const production = { kind: "production", productionId } as const;
const verifier: StudioAssertionVerifier = {
 async verify({ response }) {
  if (response !== "passkey-ok") throw new Error("rejected");
  return { credentialId: "passkey-1" };
 },
};

function grant(useId: string): RightsRecord {
 return {
  schemaVersion: 1, useId, kind: "voice", subject: "Narrator", scope: "project", scopeId: "own", evidenceDigest: `sha256:${"a".repeat(64)}`,
  terms: { commercialUse: "allowed", territory: "worldwide", expires: "2028-01-01" }, recordedBy: person, recordedAt: at, status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
 };
}
/** A use of the narrator's voice for one line, recorded under a grant. It replaces an earlier use only when it names it. */
function use(useId: string, cites: string, recordedAt = at, extra: Partial<RightsRecord> = {}): RightsRecord {
 return { ...grant(useId), scope: "cue", scopeId: "l1", cites, recordedAt, ...extra };
}

async function withdraw(db: MemoryStateDatabase, recordId: string): Promise<void> {
 const options = { authority: personAccountAuthority, clock };
 const prepared = await prepareOwnerAct(db, accountId, { actor: person, act: { kind: "withdraw_rights_grant", layer: own, recordId } }, options);
 await recordOwnerAct(db, accountId, { challengeId: prepared.challengeId, actor: person, response: "passkey-ok" }, { ...options, verifier });
}

/** A commissioned production with a voice key, a cap and a narrator's grant and use on record, ready for a speech admission. */
async function stack() {
 const db = new MemoryStateDatabase();
 const budget = new BudgetRepository(db, accountId);
 await commissionStudioProduction(db, { accountId, productionId, budgetLimitMicros: 1_000_000, policy: f1Policy() }, { clock });
 await budget.createStationBudget(productionId, "voice", 1_000_000);
 const placed = { schemaVersion: 1, projects: [{ projectId: "series-a", kind: "series", parentId: "own", label: null, title: "Series", plannedEpisodes: null, createdAt: at, createdBy: person }], placements: [{ productionId, projectId: "series-a", placedAt: at, placedBy: person }] };
 await db.transaction(async (tx) => {
  tx.create(studioProjectsPath(accountId), placed);
  tx.set(operationClassSettingsPath(accountId), { schemaVersion: 1, revision: 1, classes: { "final-voice": { maxOperationMicroUsd: 300_000 } } });
  tx.set(`providerCredentials/${hostedCredentialDocumentId(accountId, "elevenLabs")}`, { schema: 1, revision: 1, state: "active" });
 });
 await recordStudioRights(db, accountId, own, grant("grant_a"));
 await recordStudioRights(db, accountId, production, use("use_a", "grant_a"));
 const catalog = loadProviderCatalog();
 const entry = catalog.entry("elevenLabs", model);
 if (!entry) throw new Error("the ElevenLabs entry is unavailable");
 const spendBudgetId = await fundBudget(db, address);
 const leases: Lease[] = [];
 await db.transaction(async (tx) => {
  for (let n = 0; n < 4; n++) {
   const actionId = `voice-action-${n}`;
   const lease: Lease = { actionId, productionId, owner: "worker", claimId: `claim-${n}`, epoch: 1, expiresAtMs: now + 60_000 };
   const action: Action = { id: actionId, productionId, kind: "studio.media", paid: false, payload: { operationClass: "final-voice" }, fingerprint: actionId, status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: now, updatedAtMs: now, result: null, spendBudgetId };
   tx.create(hostedActionPath(accountId, actionId), action);
   tx.create(hostedActionOperationIndexPath(accountId, actionId), emptyActionOperationIndex(productionId, actionId));
   leases.push(lease);
  }
 });
 const transport = createStudioElevenLabsTransport({ fetch: Object.assign(async () => { throw new Error("network forbidden"); }, { preconnect: () => { throw new Error("network forbidden"); } }) as unknown as typeof fetch });
 const quotes = createStudioQuoteSource({ db, accountId, store: new MemoryArtifacts(), tariffs: new TariffRepository(db, accountId, {}, clock), credentials: { forOperation: async () => null, forRead: async () => null }, clock, catalog: () => catalog });
 const candidate = { provider: "elevenLabs", model };
 async function admit(n: number) {
  const lease = leases[n]!;
  const logicalStepId = `voice-step-${n}`;
  const facts = await loadStudioAdmissionFacts(db, address, "final-voice", clock, catalog, "voice");
  const record = { schemaVersion: 1 as const, scope: { kind: "class" as const, operationClass: "final-voice" as const }, rules: { permitted: [candidate], mode: "cheapest_eligible" as const, fallback: false, estimates: false } };
  const plan = selectionDraftOver({ accountId, operationClass: "final-voice", facts, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: true }, routing: () => ({ classRecord: { record, revision: 1, digest: "routing" }, shotRecord: null }) });
  const request: StudioMediaRequest = { schemaVersion: 1, operationClass: "final-voice", provider: candidate.provider, model: candidate.model, kind: "speech", text: "a".repeat(100), voice: { provider: "elevenLabs", id: "JBFqnCBsd6RMkjVDRZzb" }, languageCode: null, settings: null };
  const fence = { artifacts: await studioArtifactFence(db, address), reviewSequence: null };
  return admitStudioRequest({
   db, address, actionId: lease.actionId, operationClass: "final-voice", payload: { logicalStepId }, facts, plan, fence, logicalStepId, expectedOrdinal: 0, clock, lease,
   requestShape: studioRequestShape, requestFor: () => request, prepare: (input, operationId) => transport.prepare(input, { operationId, publishInput: async () => { throw new Error("speech publishes no input"); } }),
   quote: ({ candidate: offer, request: input, prepared, authorize }) => quotes.quote({ accountId, productionId, actionId: lease.actionId, candidate: offer, operationClass: "final-voice", request: input, prepared, authorize }),
  });
 }
 return { db, admit, leases, transport, quotes, catalog, entry };
}

async function heldBy(promise: Promise<unknown>): Promise<StudioAdmissionHeld> {
 try { await promise; } catch (error) {
  if (error instanceof StudioAdmissionHeld) return error;
  throw error;
 }
 throw new Error("expected the admission to hold");
}

test("a covered use admits; a withdrawn grant holds paid media admission with addendum 79's sentence and reserves nothing", async () => {
 const { db, admit } = await stack();
 expect((await admit(0)).quote.maximumMicros).toBeGreaterThan(0);
 await withdraw(db, "grant_a");
 const held = await heldBy(admit(1));
 expect(held.reason).toBe("rights_withdrawn");
 expect(held.detail).toBe(`The voice grant for Narrator was withdrawn on 16 November. ${STUDIO_RIGHTS_HELD_SENTENCE}`);
 expect(STUDIO_RIGHTS_HELD_SENTENCE).toBe("Productions that relied on it are held until each use is recorded under a new grant.");
 expect(await db.get(hostedOperationPath(accountId, hostedOperationId(productionId, "voice-step-1", 0)))).toBeNull();
});

test("a new grant covers nothing until the use is recorded under it by naming the use it replaces", async () => {
 const { db, admit } = await stack();
 await withdraw(db, "grant_a");
 await recordStudioRights(db, accountId, own, grant("grant_b"));
 expect((await heldBy(admit(1))).reason).toBe("rights_withdrawn");
 await recordStudioRights(db, accountId, production, use("use_b", "grant_b", "2026-11-16T09:00:00.000Z", { replaces: "use_a" }));
 expect((await admit(2)).quote.maximumMicros).toBeGreaterThan(0);
 expect(studioLiveRightsUses([use("use_a", "grant_a"), use("use_b", "grant_b", "2026-11-16T09:00:00.000Z", { replaces: "use_a" })]).map((entry) => entry.useId)).toEqual(["use_b"]);
});

test("a distinct use of the same line, under another grant, never erases the hold on a use of a withdrawn grant", async () => {
 const { db, admit } = await stack();
 await recordStudioRights(db, accountId, own, grant("grant_b"));
 await recordStudioRights(db, accountId, production, use("use_b", "grant_b", "2026-11-16T09:00:00.000Z"));
 await withdraw(db, "grant_a");
 const held = await heldBy(admit(0));
 expect(held.reason).toBe("rights_withdrawn");
 expect(studioLiveRightsUses([use("use_a", "grant_a"), use("use_b", "grant_b", "2026-11-16T09:00:00.000Z")]).map((entry) => entry.useId)).toEqual(["use_a", "use_b"]);
});

test("a replacement names an earlier use of the same kind, subject and scope, and a use is replaced once", async () => {
 const { db } = await stack();
 const later = "2026-11-16T09:00:00.000Z";
 await expect(recordStudioRights(db, accountId, production, use("use_c", "grant_a", later, { replaces: "use_missing" }))).rejects.toThrow("a use replaces an earlier use of the same kind, subject and scope");
 await expect(recordStudioRights(db, accountId, production, use("use_c", "grant_a", later, { replaces: "use_a", scopeId: "l2" }))).rejects.toThrow("a use replaces an earlier use of the same kind, subject and scope");
 await expect(recordStudioRights(db, accountId, production, use("use_c", "grant_a", later, { replaces: "grant_a" }))).rejects.toThrow("a use replaces an earlier use of the same kind, subject and scope");
 await recordStudioRights(db, accountId, production, use("use_c", "grant_a", later, { replaces: "use_a" }));
 await expect(recordStudioRights(db, accountId, production, use("use_d", "grant_a", later, { replaces: "use_a" }))).rejects.toThrow("that use is already replaced");
});

test("a withdrawal that lands after the preparation stops the reservation inside the transaction", async () => {
 const { db, admit, leases, transport, quotes, catalog } = await stack();
 const prepared = await admit(0);
 await withdraw(db, "grant_a");
 const authority = createStudioOperationAuthority({ db, accountId, transport, quotes, clock, catalog: () => catalog, context: async () => { throw new Error("unexpected shot preparation"); } });
 const operations = new OperationRepository(db, accountId, { clock, maxClockSkewMs: 0, authority: { ...authority, prepare: async () => prepared } });
 await expect(operations.beginOperation({ productionId, expectedRevision: 0, lease: leases[0]!, logicalStepId: "voice-step-0", inputBindingDigest: prepared.requestDigest })).rejects.toThrow("rights_withdrawn");
 expect(await db.get(reservationPath(accountId, hostedOperationId(productionId, "voice-step-0", 0)))).toBeNull();
});

test("a withdrawal that lands after the reservation stops the dispatch inside the transaction", async () => {
 const { db, admit, leases, transport, quotes, catalog } = await stack();
 const prepared = await admit(0);
 const authority = createStudioOperationAuthority({ db, accountId, transport, quotes, clock, catalog: () => catalog, context: async () => { throw new Error("unexpected shot preparation"); } });
 const operations = new OperationRepository(db, accountId, { clock, maxClockSkewMs: 0, authority: { ...authority, prepare: async () => prepared } });
 const begun = await operations.beginOperation({ productionId, expectedRevision: 0, lease: leases[0]!, logicalStepId: "voice-step-0", inputBindingDigest: prepared.requestDigest });
 expect(begun.operation.state).toBe("reserved");
 await withdraw(db, "grant_a");
 await expect(operations.authorizeDispatch({ operationId: begun.operation.id, productionId, expectedRevision: 0, lease: leases[0]! })).rejects.toThrow("rights_withdrawn");
 expect((await db.get<{ state: string }>(hostedOperationPath(accountId, begun.operation.id)))?.state).toBe("reserved");
});

test("only work that makes a picture, a voice or a sound is held; reading and writing text is not", () => {
 const held = OPERATION_CLASS_IDS.filter((id) => studioClassExercisesRights(id));
 expect(held).toEqual(["poc-study", "board-study", "shot-still", "still-edit", "shot-video", "shot-edit", "model-3d", "scratch-narration", "final-voice", "temp-score", "score", "sound-effect", "lip-sync"]);
 for (const id of ["model-review", "gate-instrument", "change-interpretation", "agent-authoring"] as const) expect(studioClassExercisesRights(id)).toBe(false);
});

test("the cost ceiling is held where admission is, so a printed amount never promises withheld work", async () => {
 const { db } = await stack();
 const runtime = { db, clock, leaseMs: 60_000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, catalog: [loadProviderCatalog().entry("elevenLabs", model)!] };
 const items = [{ stageId: "voice" as const, operationClass: "final-voice" as const, quantity: 1, attempts: 1 }];
 expect((await studioClassCeiling(runtime, address, items)).kind).toBe("priced");
 await withdraw(db, "grant_a");
 expect(await studioClassCeiling(runtime, address, items)).toEqual({ kind: "held", reason: "rights_withdrawn" });
 expect(await db.get(hostedProductionPath(accountId, productionId))).not.toBeNull();
});
