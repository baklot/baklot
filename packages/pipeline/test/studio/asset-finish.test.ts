import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { ArtifactStore } from "../../../core/src/ports.ts";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact } from "../../../core/src/provider-catalog-entry.ts";
import { studioRouteFor } from "../../../core/src/provider-endpoints.ts";
import type { StudioAssetRef } from "../../../core/src/studio/asset-ref.ts";
import { createOwnedArtifactStore, type ArtifactWriteGuard } from "../../src/hosted/artifact-registry-v2.ts";
import { hasArtifactLayerGrant, hostedArtifactLayerSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { operationInputDigest } from "../../src/hosted/operation-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { dispatchRefusedOnce } from "./fixtures/refuse-dispatch.ts";
import { studioAssetGenerationRequestPath, studioAssetGenerationSlotPath, type StudioAssetGenerationOwnerFence } from "../../src/hosted/studio/asset-generation-request.ts";
import { makeStudioFreeformAsset, readStudioAssetMaking, storeStudioLibraryUpload } from "../../src/hosted/studio/asset-new.ts";
import { proposeStudioMadeAsset, recoverStudioMadeAsset } from "../../src/hosted/studio/asset-result.ts";
import { studioArtifactRevisionPath, type StudioMediaRequest, type StudioMediaTransport, type StudioQuoteSource, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ensureStudioLibrary, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { advanceStudioMediaJob, readStudioMediaJob, type StudioMediaRuntime } from "../../src/hosted/studio/media-jobs.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { placeStudioProduction, studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { studioLayerRoot } from "../../src/hosted/studio/scope-store.ts";
import { prepareStudioProviderFailure, settleStudioOperation, type StudioSettlementOptions } from "../../src/hosted/studio/settlement.ts";
import { readStudioLedger } from "../../src/hosted/studio/provider-views.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { acceptStudioSharedProposal, readStudioAssetState, StudioSharedRefused } from "../../src/hosted/studio/shared-change.ts";
import { readStudioAssetView, readStudioProductionShared, readStudioSharedLibrary } from "../../src/hosted/studio/shared-views.ts";
import { STUDIO_STARTER, studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { f3Release } from "./fixtures/produce-production.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { validPng } from "./fixtures/raster.ts";

interface World {
  readonly db: MemoryStateDatabase;
  readonly store: MemoryArtifacts;
  readonly rt: StudioRuntime;
  readonly runtime: StudioMediaRuntime;
  /** Every request the fake provider accepted, every poll it answered, and every download it served. */
  readonly sent: StudioMediaRequest[];
  readonly polls: string[];
  readonly downloads: { readonly endpointId: string; readonly url: string }[];
}

const ACCOUNT = "asset-finish-owner";
const OWNER = { kind: "person", accountId: ACCOUNT } as const;
const ADDRESS = studioLibraryAddress(ACCOUNT);
const PRODUCTION = "asset-finish-production";
const NOW = Date.UTC(2026, 10, 23);
const AT = "2026-11-23T00:00:00.000Z";
const WORDS = "A host in a blue coat.";
const CAST: StudioAssetRef = { projectId: "own", type: "cast", key: "host" };
const CAST_LAYER = { kind: "project", projectId: "own" } as const;
const CAST_INDEX = `${studioLayerRoot(ACCOUNT, CAST_LAYER)}/sharedProposalIndex/${Buffer.from("cast/host", "utf8").toString("base64url")}`;
/** The made image the fake fal host returns. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.from("fake-png-body")]);
const PNG_DIGEST = `sha256:${createHash("sha256").update(PNG).digest("hex")}`;
/** The reference image the owner uploads. Its bytes differ from the made image, so the two digests never collide. */
const REFERENCE = validPng(6, 5);
const FAL_RESULT_URL = "https://v3.fal.media/files/fake/made-host.png";
const FAL_FAILURE = "The model could not make this image.";
const model = "fal-ai/flux-pro/kontext";
const unknown = { unknown: true } as const;
const fact = <T>(value: T): Fact<T> => ({ value, source: { kind: "measurement", observedAt: "2026-11-23T00:00:00Z" } });
const entry: CatalogEntry = {
  schemaVersion: 1, provider: "fal", model, name: model, identity: unknown, quoteRate: unknown, operationClasses: ["still-edit"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, fact(true)])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: unknown, aspectRatios: unknown, resolutions: unknown, inputBytes: unknown, promptChars: unknown },
  outputHosts: unknown, rate: { requestsPerMinute: unknown, concurrentJobs: unknown }, region: unknown,
  licence: { commercialUse: fact("allowed" as const) }, deprecation: unknown, listPrice: unknown, revision: `sha256:${"2".repeat(64)}`,
  requestShape: { editInput: fact(true) },
};
const ownerFence: StudioAssetGenerationOwnerFence = async (tx, accountId, actor) => {
  const owner = await tx.get<{ accountId: string; active: boolean }>("fixture/owner");
  return owner?.active === true && owner.accountId === accountId && actor.accountId === accountId;
};
const ownerOptions = { authority: personAccountAuthority, clock: () => NOW };
const verifier = {
  async verify({ response }: { response: Json }) {
    if (response !== "passkey-ok") throw new Error("invalid assertion");
    return { credentialId: "test-passkey" };
  },
};

/** The fal billing read for the make's request id: 0.00008 USD, which is 80 micros, under the 100 micros quoted. */
function billingFetch(): typeof fetch {
  const events = [{ request_id: "fake-job", cost_total: 0.00008 }];
  return (async () => new Response(JSON.stringify({ billing_events: events, has_more: false }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

function settlementOf(w: World): StudioSettlementOptions {
  return { store: w.store, readBytes: async (digest) => w.store.bytesOf(digest).bytes, resolveCredential: async () => "fake-key", fetchImpl: billingFetch(), clock: () => NOW, maxClockSkewMs: 0 };
}

/**
 * Storage that gets the made image wrong after the job has written it. The job's own write check passes first; the first
 * check after it flips the last byte of the stored copy, so every later read of that digest sees bytes that no longer match.
 */
function corruptAfterWriteCheck(inner: MemoryArtifacts): ArtifactStore {
  let checks = 0;
  return {
    put: (source, mediaType) => inner.put(source, mediaType),
    get: (digest) => inner.get(digest),
    async verify(digest) {
      const ok = await inner.verify(digest);
      if (digest === PNG_DIGEST && checks++ === 0) {
        const bytes = inner.bytesOf(digest).bytes!;
        bytes[bytes.length - 1]! ^= 0xff;
      }
      return ok;
    },
  };
}

/** Storage that fails the proposal's read of the made image: the job's own write check passes, the next check throws. */
function storeUnreachableAtProposal(inner: MemoryArtifacts): ArtifactStore {
  let checks = 0;
  return {
    put: (source, mediaType) => inner.put(source, mediaType),
    get: (digest) => inner.get(digest),
    async verify(digest) {
      if (digest === PNG_DIGEST && ++checks === 2) throw new Error("The result store is unreachable.");
      return inner.verify(digest);
    },
  };
}

/**
 * Lands a production placement just before the next transaction starts. The proposal read the placements before it, so its
 * own check refuses with a conflict that the next attempt does not meet.
 */
function placementChangesAtNextTransaction(db: MemoryStateDatabase): void {
  const transaction = db.transaction.bind(db);
  let pending = true;
  db.transaction = (async (body: Parameters<typeof transaction>[0]) => {
    if (pending) {
      pending = false;
      await transaction(async (tx) => {
        tx.create(studioProjectsPath(ACCOUNT), { schemaVersion: 1, projects: [], placements: [{ productionId: PRODUCTION, projectId: "own", placedAt: AT, placedBy: OWNER }] });
      });
    }
    return transaction(body);
  }) as typeof db.transaction;
}

/**
 * For the next `count` proposals, the placement their write transaction reads is one the proposal did not see, so its own
 * check refuses as transient. Only that transactional read changes; the stored placement and every other read do not.
 */
function placementReadChangedInNextProposals(db: MemoryStateDatabase, count: number): void {
  const transaction = db.transaction.bind(db);
  let remaining = count;
  const seen = { schemaVersion: 1, projects: [], placements: [{ productionId: PRODUCTION, projectId: "own", placedAt: AT, placedBy: OWNER }] };
  db.transaction = (async (body: Parameters<typeof transaction>[0]) => transaction((tx) => body({
    ...tx,
    get: (async (path: string) => {
      if (remaining > 0 && path === studioProjectsPath(ACCOUNT)) { remaining--; return seen; }
      return tx.get(path);
    }) as typeof tx.get,
  }))) as typeof db.transaction;
}

/**
 * Makes the proposal writer's own read of the placements, inside its transaction, refuse with an invalid document while the
 * control is on. That read is the writer's first check, so the refusal comes before any write.
 */
function proposalsRefusedWhile(db: MemoryStateDatabase, control: { on: boolean }): void {
  const transaction = db.transaction.bind(db);
  db.transaction = (async (body: Parameters<typeof transaction>[0]) => transaction((tx) => body({
    ...tx,
    get: (async (path: string) => {
      if (control.on && path === studioProjectsPath(ACCOUNT)) throw new StudioSharedRefused("invalid_document", "The changed document does not validate.");
      return tx.get(path);
    }) as typeof tx.get,
  }))) as typeof db.transaction;
}

/** The owner's reference image, uploaded with their declaration, which is the source licence a paid make from a client's file needs. */
async function uploadReference(w: World) {
  return storeStudioLibraryUpload(w.rt, ACCOUNT, { name: "Reference.png", declaredType: "image/png", bytes: REFERENCE }, OWNER, ownerFence, { holderId: "own", basis: "licensed", where: null, commercialEditing: true });
}

/** A world with the library, the owner, a fal key, a fake provider that finishes, and a fake fal result host. Nothing leaves the process. */
async function world(options: { readonly corruptResult?: boolean; readonly unreachableAtProposal?: boolean; readonly failedPoll?: boolean } = {}): Promise<World> {
  const db = new MemoryStateDatabase();
  const store = new MemoryArtifacts();
  await ensureStudioLibrary(db, ACCOUNT);
  await db.transaction(async (tx) => {
    tx.create("fixture/owner", { accountId: ACCOUNT, active: true });
    tx.create(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1000 } } });
    tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
  });
  const catalog = { revision: `sha256:${"3".repeat(64)}`, entries: [entry], entry: (provider: string, id: string) => provider === "fal" && id === model ? entry : undefined, forClass: (value: string) => value === "still-edit" ? [entry] : [] };
  const sent: StudioMediaRequest[] = [], polls: string[] = [], downloads: { endpointId: string; url: string }[] = [];
  const transport: StudioMediaTransport = {
    async prepare(request) {
      if (!("kind" in request)) throw new Error("expected a media request");
      const route = studioRouteFor(request.provider, request.operationClass);
      if (route === null) throw new Error("missing fake route");
      return { operationClass: request.operationClass, transport: { endpointId: route.endpointId, url: "https://vendor.test.invalid/submit", method: "POST", bodyDigest: operationInputDigest(request as unknown as Json) }, handle: request };
    },
    async send(prepared) {
      sent.push(prepared.handle as StudioMediaRequest);
      return { providerJobId: "fake-job", pending: true };
    },
    async poll(context) {
      polls.push(context.providerJobId);
      // fal documents a failure only as COMPLETED with an error, which the studio attests before it treats the job as failed.
      if (options.failedPoll === true) return { state: "failed", reason: FAL_FAILURE, evidence: { httpStatus: 200, responseBytes: new TextEncoder().encode(JSON.stringify({ request_id: "fake-job", status: "COMPLETED", error: FAL_FAILURE })) } };
      const fetched = await context.downloadMedia("fal.queue", FAL_RESULT_URL);
      return { state: "result", bytes: fetched.bytes, mediaType: fetched.mediaType, evidence: null };
    },
  };
  const quotes: StudioQuoteSource = {
    async quote({ candidate, request }) {
      if (!("kind" in request)) throw new Error("expected a media quote");
      return { ...candidate, accountId: ACCOUNT, ref: `${candidate.provider}/${candidate.model}`, maximumMicroUsd: 100, source: "provider_facts", current: true };
    },
  };
  const artifacts: ArtifactStore = options.corruptResult === true ? corruptAfterWriteCheck(store) : options.unreachableAtProposal === true ? storeUnreachableAtProposal(store) : store;
  const runtime: StudioMediaRuntime = {
    release: f3Release(), transport, quotes, artifacts, credentials: { forOperation: async () => "fake-key", forRead: async () => "fake-key" },
    pricing: { trustedTariffKeys: {}, quoteMaxAgeMs: null }, catalog: () => catalog, maxClockSkewMs: 0, workerId: "asset-finish", leaseMs: 1000, clock: () => NOW,
    measuredDuration: async () => null,
    downloadMedia: async (endpointId: string, url: string) => {
      downloads.push({ endpointId, url });
      return { bytes: new Uint8Array(PNG), mediaType: "image/png" };
    },
  };
  const media = { store: { put: (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, bytes: Uint8Array, mediaType: string, guard?: ArtifactWriteGuard) => createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: db, store, ...(guard === undefined ? {} : { guard }) }).put(bytes, mediaType) } };
  const rt = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, isProven: () => false, interpreter: null, agentReadiness: fixedAgentReadiness(), release: STUDIO_GATE_RELEASE(), media } as unknown as StudioRuntime;
  return { db, store, rt, runtime, sent, polls, downloads };
}

/** The owner's passkey-signed write-off of one operation, which settles it at the amount reserved. The attested failure is read from the stored response, as the server reads it. */
async function writeOff(w: World, operationId: string): Promise<void> {
  const media: Pick<StudioMediaStore, "stat" | "readRange"> = {
    async stat(address, digest) {
      if (address.accountId !== ACCOUNT || address.productionId !== ADDRESS.productionId) return null;
      try { const blob = w.store.bytesOf(digest); return { digest, bytes: blob.bytes.byteLength, mediaType: blob.mediaType, durationSeconds: null }; }
      catch { return null; }
    },
    async readRange(address, digest, range) {
      if (address.accountId !== ACCOUNT || address.productionId !== ADDRESS.productionId) return null;
      try { return w.store.bytesOf(digest).bytes.slice(range.start, range.end + 1); } catch { return null; }
    },
  };
  const options = { ...ownerOptions, providerFailure: (address: typeof ADDRESS, id: string) => prepareStudioProviderFailure(w.db, media, address, id) };
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "write_off", operationId } }, options);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...options, verifier });
}

async function decide(w: World, actionId: string, maximumMicros: number): Promise<void> {
  const prepared = await prepareOwnerAct(w.db, ACCOUNT, { actor: OWNER, act: { kind: "approve_asset_fee", actionId, revision: 1, maximumMicros } }, ownerOptions);
  await recordOwnerAct(w.db, ACCOUNT, { actor: OWNER, challengeId: prepared.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
}

/** Make, quote, approve and send once. The job then waits for the fake provider's answer. Nothing here proposes the make. */
async function sentMake(w: World, token: string) {
  const file = await uploadReference(w);
  const made = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token, holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
  await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
  await decide(w, made.actionId, 100);
  await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
  return made;
}

/** The make, sent and then finished by the advance that polls the fake provider. That advance also proposes the make. */
async function finishedMake(w: World) {
  const made = await sentMake(w, "make-host-finish");
  await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
  return made;
}

/** The billing reconciliation settles the finished make's operation at 80 micros, under the 100 quoted. */
async function settleBilled(w: World, actionId: string): Promise<void> {
  const job = await readStudioMediaJob(w.db, ADDRESS, actionId);
  if (job.outcome?.outcome !== "result") throw new Error("the make did not finish with a result");
  expect(await settleStudioOperation(w.db, ADDRESS, job.outcome.operationId, settlementOf(w))).toMatchObject({ status: "settled", basis: "provider_billed", micros: 80 });
}

/** The owner's view: version 0 with the pending call, then the accept with the digests the page shows, then version 1 in use. */
async function acceptOwnerProposal(w: World, proposalId: string): Promise<void> {
  const waiting = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
  expect(waiting).toMatchObject({ version: 0, pending: { proposalId, accept: { enabled: true, why: null } } });
  await acceptStudioSharedProposal(w.rt, ACCOUNT, OWNER, { asset: CAST, proposalId, viewDigest: waiting.viewDigest, acceptDigest: waiting.pending!.acceptDigest });
  expect(await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST)).toMatchObject({ version: 1, pending: null, pictures: [{ kind: "still", digest: PNG_DIGEST }], value: { actualCostMicros: 80, versions: [{ version: 1, actualCostMicros: 80 }] } });
}

/** A production placed under the same holder reads the asset at version 1. */
async function placeProduction(w: World): Promise<void> {
  await commissionStudioProduction(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: 0, policy: studioStarterPolicy(PRODUCTION, OWNER, AT) }, { clock: () => NOW });
  await w.db.transaction(async (tx) => {
    tx.create(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "Launch film" });
    tx.create(studioProjectsPath(ACCOUNT), { schemaVersion: 1, projects: [], placements: [{ productionId: PRODUCTION, projectId: "own", placedAt: AT, placedBy: OWNER }] });
  });
  const shared = await readStudioProductionShared(w.rt, { accountId: ACCOUNT, productionId: PRODUCTION }, OWNER);
  expect(shared.groups.flatMap((group) => group.assets)).toMatchObject([{ asset: CAST, version: 1 }]);
}

describe("a finished freeform make becomes the made version of its character", () => {
  test("counts verified productions once and estimates avoided cost only after actual settlement", async () => {
    const w = await world();
    const made = await finishedMake(w);
    const waiting = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    expect(waiting.pending?.accept.enabled).toBe(true);
    await acceptStudioSharedProposal(w.rt, ACCOUNT, OWNER, {
      asset: CAST, proposalId: waiting.pending!.proposalId,
      viewDigest: waiting.viewDigest, acceptDigest: waiting.pending!.acceptDigest,
    });

    const addresses = ["consumer-a", "consumer-b", "inherit-only"].map((productionId) => ({ accountId: ACCOUNT, productionId }));
    for (const address of addresses) {
      await commissionStudioProduction(w.db, { ...address, budgetLimitMicros: 0, policy: studioStarterPolicy(address.productionId, OWNER, AT) }, { clock: () => NOW });
      await placeStudioProduction(w.db, address, OWNER, { client: { projectId: "own" }, part: null }, null, { clock: () => NOW });
      for (const doc of STUDIO_STARTER.documents) {
        if (doc.artifactId === "series-state") continue;
        // These standalone productions take the starter's motif locally rather than inheriting its series.
        const content = doc.artifactId === "canon"
          ? { ...(STUDIO_STARTER.series.canon as Record<string, Json>), scope: "production" }
          : doc.content;
        await writeStudioArtifact(w.db, { ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content, author: OWNER, origin: "human_edit", summary: "Starter", lineage: { from: "seed" } }, { clock: () => NOW });
      }
      expect((await recompileStudioPlan(w.db, address, { clock: () => NOW })).failures).toEqual([]);
      await ensureStudioTitle(w.db, address, address.productionId);
      await ensureStudioIndexEntry(w.db, ACCOUNT, address.productionId, AT);
      const shared = await readStudioProductionShared(w.rt, address, OWNER);
      expect(shared.groups.flatMap((group) => group.assets)).toContainEqual(expect.objectContaining({ asset: CAST, version: 1 }));
    }

    const editShot = async (address: typeof addresses[number], prompt: string) => {
      const artifactId = `shot-contract/${STUDIO_STARTER.shotId}`;
      const shot = await readStudioArtifact(w.db, { ...address, artifactId });
      if (!shot || !shot.content || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("starter shot missing");
      await writeStudioArtifact(w.db, {
        ...address, artifactId, type: "shot-contract", baseRevision: shot.pointer.revision,
        content: { ...shot.content, prompt, requirements: { capabilities: [], startFrame: "required" }, performance: { source: { kind: "generated" }, characters: { kind: "present", ids: ["host"] }, audio: { mode: "native_joint", sceneIntent: "The host is present.", dialogue: [] } } },
        author: OWNER, origin: "human_edit", summary: "Add the host", lineage: { from: "human_input" },
      }, { clock: () => NOW });
      expect((await recompileStudioPlan(w.db, address, { clock: () => NOW })).failures).toEqual([]);
    };
    await editShot(addresses[0]!, "The host stands beside the harbor.");
    await editShot(addresses[1]!, "The host looks over the harbor.");
    await editShot(addresses[0]!, "The host waves beside the harbor.");

    const citingRevisions = async (address: typeof addresses[number]) => {
      const plan = await readStudioArtifact(w.db, { ...address, artifactId: "production-plan" });
      if (!plan) throw new Error("production plan missing");
      const citations = [];
      for (let revision = 1; revision <= plan.pointer.revision; revision++) {
        const row = await w.db.get<{ consumedSharedAssets?: { ref: StudioAssetRef & { version: number } }[] }>(studioArtifactRevisionPath(ACCOUNT, address.productionId, "production-plan", revision));
        if (row?.consumedSharedAssets?.some(({ ref }) => ref.projectId === CAST.projectId && ref.type === CAST.type && ref.key === CAST.key && ref.version === 1)) citations.push(revision);
      }
      return citations;
    };
    expect(await citingRevisions(addresses[0]!)).toHaveLength(2);
    expect(await citingRevisions(addresses[1]!)).toHaveLength(1);
    expect(await citingRevisions(addresses[2]!)).toEqual([]);

    const readConsumers = async () => {
      for (const address of addresses) {
        const shared = await readStudioProductionShared(w.rt, address, OWNER);
        const taken = shared.groups.flatMap((group) => group.assets).find((entry) => entry.asset.key === CAST.key && entry.asset.type === CAST.type);
        expect(taken?.version).toBe(1);
        expect(taken?.stages.map(({ id, href }) => ({ id, href }))).toEqual(address.productionId === "inherit-only"
          ? [] : [{ id: "shot-plan", href: `/studio/${address.productionId}/shot-plan` }]);
      }
    };
    await readConsumers();
    const before = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    expect(before.value.links.map(({ productionId, version, stage }) => [productionId, version, stage.id]).sort()).toEqual([
      ["consumer-a", 1, "shot-plan"], ["consumer-b", 1, "shot-plan"],
    ]);
    expect(before.value).toMatchObject({
      verifiedProductions: 2, actualCostMicros: null, costPerUseMicros: null, avoidedMicros: null,
      versions: [{ version: 1, verifiedProductions: 2, actualCostMicros: null }],
    });
    await settleBilled(w, made.actionId);
    await readConsumers();
    const after = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    expect(after.value.links).toEqual(before.value.links);
    expect(after.value).toMatchObject({
      verifiedProductions: 2, actualCostMicros: 80, costPerUseMicros: 40, avoidedMicros: 80,
      versions: [{ version: 1, verifiedProductions: 2, actualCostMicros: 80 }],
    });
  });

  test("is proposed as version 1, accepted with the page's digests, read at version 1 with its settled cost, and read by a production under the same holder", async () => {
    const w = await world();
    const file = await uploadReference(w);

    // 1. The make, on the own project, which holds cast.
    const made = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-finish", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    expect(made.asset).toEqual(CAST);

    // 2. The quote waits for the owner's passkey, then one send goes to the fake provider.
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "quote", fee: { revision: 1, maximumMicros: 100, provider: "fal", model } });
    expect(w.sent).toHaveLength(0);
    await decide(w, made.actionId, 100);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(w.sent).toHaveLength(1);

    // 3. The fake provider finishes. The job downloads from the fal result host and stores the bytes under their digest.
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(w.sent).toHaveLength(1);
    expect(w.polls).toEqual(["fake-job"]);
    expect(w.downloads).toEqual([{ endpointId: "fal.queue", url: FAL_RESULT_URL }]);
    const job = await readStudioMediaJob(w.db, ADDRESS, made.actionId);
    expect(job).toMatchObject({ state: "done", outcome: { outcome: "result", artifactId: `project/own/shot-still/${made.requestId}/1`, digest: PNG_DIGEST, mediaType: "image/png", provider: "fal", model } });
    if (job.outcome?.outcome !== "result") throw new Error("the make did not finish with a result");
    const result = job.outcome;
    expect(await w.store.verify(PNG_DIGEST as ArtifactDigest)).toBe(true);

    // The billing event settles the operation at its own cost, 80 micros, below the 100 micros quoted.
    const settlement: StudioSettlementOptions = { store: w.store, readBytes: async (digest) => w.store.bytesOf(digest).bytes, resolveCredential: async () => "fake-key", fetchImpl: billingFetch(), clock: () => NOW, maxClockSkewMs: 0 };
    expect(await settleStudioOperation(w.db, ADDRESS, result.operationId, settlement)).toMatchObject({ status: "settled", basis: "provider_billed", micros: 80 });

    // 4. The advance that finished the make already proposed it. A direct call answers with that same proposal.
    const proposed = await proposeStudioMadeAsset(w.rt, ACCOUNT, { requestId: made.requestId, actionId: made.actionId, artifacts: w.store });
    expect(proposed).toMatchObject({ asset: CAST, digest: PNG_DIGEST });
    const pending = (await readStudioAssetState(w.db, ACCOUNT, CAST)).pending;
    expect(pending).toMatchObject({ proposalId: proposed.proposalId, maker: { kind: "agent", role: "casting", executor: "hosted", model }, request: { words: WORDS, operations: [] } });
    const castWrite = pending!.writes[0]!;
    expect(castWrite).toMatchObject({ artifactId: "cast", type: "cast", baseRevision: null });
    const proposedDigest = "after" in castWrite ? castWrite.after : null;
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "made" });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();

    // 5. The page shows the pending version at version 0. The owner accepts with the digests the page shows.
    const waiting = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    expect(waiting).toMatchObject({ version: 0, pending: { proposalId: proposed.proposalId, accept: { enabled: true, why: null } } });
    const accepted = await acceptStudioSharedProposal(w.rt, ACCOUNT, OWNER, { asset: CAST, proposalId: proposed.proposalId, viewDigest: waiting.viewDigest, acceptDigest: waiting.pending!.acceptDigest });
    expect(accepted.revisions).toEqual([{ artifactId: "cast", revision: 1, digest: proposedDigest! }]);

    // 6. Version 1 is in use, with the made image and the settled cost of the fake generation.
    const inUse = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    expect(inUse).toMatchObject({ version: 1, pending: null, pictures: [{ kind: "still", digest: PNG_DIGEST }], value: { actualCostMicros: 80, versions: [{ version: 1, actualCostMicros: 80 }] } });

    // 7. A production placed under the same holder reads the asset at version 1.
    await commissionStudioProduction(w.db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: 0, policy: studioStarterPolicy(PRODUCTION, OWNER, AT) }, { clock: () => NOW });
    await w.db.transaction(async (tx) => {
      tx.create(studioTitlePath(ACCOUNT, PRODUCTION), { format: STUDIO_TITLE_FORMAT, title: "Launch film" });
      tx.create(studioProjectsPath(ACCOUNT), { schemaVersion: 1, projects: [], placements: [{ productionId: PRODUCTION, projectId: "own", placedAt: AT, placedBy: OWNER }] });
    });
    const shared = await readStudioProductionShared(w.rt, { accountId: ACCOUNT, productionId: PRODUCTION }, OWNER);
    expect(shared.groups.flatMap((group) => group.assets)).toMatchObject([{ asset: CAST, version: 1 }]);
  });

  test("the proposal grants the finished picture to the asset's exact project layer, for its owner to see before and after the call, and to no other layer", async () => {
    const w = await world();
    const made = await sentMake(w, "make-host-grant");
    expect(await hasArtifactLayerGrant(w.db, ACCOUNT, PNG_DIGEST, CAST_LAYER)).toBe(false);
    // The advance that finishes the make proposes it, and the grant commits in the proposal's own transaction.
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect((await readStudioAssetState(w.db, ACCOUNT, CAST)).pending).not.toBeNull();
    expect(await hasArtifactLayerGrant(w.db, ACCOUNT, PNG_DIGEST, CAST_LAYER)).toBe(true);
    expect(await hasArtifactLayerGrant(w.db, ACCOUNT, PNG_DIGEST, { kind: "project", projectId: "another-project" })).toBe(false);
    expect(await w.db.get(hostedArtifactLayerSourceGrantPath(ACCOUNT, PNG_DIGEST, CAST_LAYER, made.requestId))).toEqual({ digest: PNG_DIGEST, layer: CAST_LAYER, requestId: made.requestId });
    // Accepting the version changes nothing about the grant: the same picture is still the owner's, through the same layer.
    const waiting = await readStudioAssetView(w.rt, ACCOUNT, OWNER, CAST);
    await acceptStudioSharedProposal(w.rt, ACCOUNT, OWNER, { asset: CAST, proposalId: waiting.pending!.proposalId, viewDigest: waiting.viewDigest, acceptDigest: waiting.pending!.acceptDigest });
    expect(await hasArtifactLayerGrant(w.db, ACCOUNT, PNG_DIGEST, CAST_LAYER)).toBe(true);
  });

  test("a provider failure the studio attests ends the make once what it reserved is settled, and not before: the sweep comes back to it, the slot frees, and a second make quotes", async () => {
    const w = await world({ failedPoll: true });
    const made = await sentMake(w, "make-host-failed");
    const sweep = () => afterStudioAct(w.rt, ADDRESS, { kind: "action_finished", actionId: made.actionId });
    const request = () => w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId));
    const slot = () => w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"));

    // The advance that polls the provider reads its failure, which the studio attests, and finishes the action as failed.
    expect(await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).toMatchObject({ kind: "finished" });
    const job = await readStudioMediaJob(w.db, ADDRESS, made.actionId);
    if (job.outcome?.outcome !== "failed" || typeof job.outcome.operationId !== "string") throw new Error("the make did not fail with its operation");
    expect(job).toMatchObject({ state: "failed", outcome: { reason: FAL_FAILURE } });

    // What the send reserved is still open. The make keeps its slot, its page says the charge is not settled, and the sweep throws so it is tried again.
    expect(await request()).toMatchObject({ status: "active" });
    expect(await slot()).not.toBeNull();
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", held: "The make failed before a result was kept, so nothing was kept as the asset. You approved at most $0.0001. The provider's charge is not settled yet." });
    await expect(sweep()).rejects.toThrow("asset generation has unsettled liability");
    expect(await request()).toMatchObject({ status: "active" });
    expect(await slot()).not.toBeNull();

    // The owner's write-off settles it at the reserved amount. The sweep that comes back closes the request and frees the slot, and again changes nothing.
    await writeOff(w, job.outcome.operationId);
    expect(await sweep()).toBe("delivered");
    expect(await request()).toMatchObject({ status: "abandoned" });
    expect(await slot()).toBeNull();
    expect(await w.db.get(CAST_INDEX)).toBeNull();
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", held: "The make failed before a result was kept, so nothing was kept as the asset. You approved at most $0.0001. The charge was settled at the amount reserved, $0.0001." });
    expect(await sweep()).toBe("delivered");
    expect(await request()).toMatchObject({ status: "abandoned" });

    // The owner makes again in the same project: the slot is free, and a second character is requested and quoted.
    const file = await uploadReference(w);
    const second = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-guide-after-failure", holderId: "own", kind: "characters-voices", name: "Guide", words: "A guide in a green jacket.", file }, OWNER, ownerFence);
    await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "quote", fee: { revision: 1, maximumMicros: 100 } });
  });

  test("the after-work sweep leaves a finished result to its own proposal and never abandons it", async () => {
    const w = await world();
    const made = await finishedMake(w);
    const sweep = () => afterStudioAct(w.rt, ADDRESS, { kind: "action_finished", actionId: made.actionId });
    const state = await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId));
    expect(state).toMatchObject({ status: "made" });
    expect(await sweep()).toBe("delivered");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toEqual(state);
    expect((await readStudioAssetState(w.db, ACCOUNT, CAST)).pending).not.toBeNull();
  });

  test("a make held because the provider key is missing reserved nothing that is still open, so the sweep ends it and frees the slot", async () => {
    const w = await world();
    const file = await uploadReference(w);
    const made = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-no-key", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    await decide(w, made.actionId, 100);
    const withoutKey: StudioMediaRuntime = { ...w.runtime, credentials: { ...w.runtime.credentials, forOperation: async () => null } };
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, withoutKey);
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ outcome: { outcome: "held", reason: "credential_unavailable" } });
    expect(w.sent).toHaveLength(0);
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "active" });
    expect(await afterStudioAct(w.rt, ADDRESS, { kind: "action_finished", actionId: made.actionId })).toBe("delivered");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "abandoned" });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
  });

  test("a replay of the make's own token returns the same make before its proposal, after it, and after the request was abandoned, and takes nothing new", async () => {
    const replayOf = async (w: World, token: string) => {
      const file = await uploadReference(w);
      return makeStudioFreeformAsset(w.rt, ACCOUNT, { token, holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    };
    const requestOf = (w: World, requestId: string) => w.db.get(studioAssetGenerationRequestPath(ACCOUNT, requestId));

    // A make that finished and was proposed: its request has moved to made, with the proposal it produced.
    const proposed = await world();
    const made = await sentMake(proposed, "make-host-replay");
    expect(await replayOf(proposed, "make-host-replay")).toEqual(made);
    await advanceStudioMediaJob(proposed.db, ADDRESS, made.actionId, proposed.runtime);
    expect(await requestOf(proposed, made.requestId)).toMatchObject({ status: "made" });
    const before = await requestOf(proposed, made.requestId);
    expect(await replayOf(proposed, "make-host-replay")).toEqual(made);
    expect(await requestOf(proposed, made.requestId)).toEqual(before);

    // A make whose result was refused three times: its request ended abandoned and its slot is free.
    const refused = await world({ corruptResult: true });
    const ended = await sentMake(refused, "make-host-replay-ended");
    await advanceStudioMediaJob(refused.db, ADDRESS, ended.actionId, refused.runtime);
    expect(await requestOf(refused, ended.requestId)).toMatchObject({ status: "abandoned" });
    expect(await replayOf(refused, "make-host-replay-ended")).toEqual(ended);
    expect(await requestOf(refused, ended.requestId)).toMatchObject({ status: "abandoned" });
    expect(await refused.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
  });

  test("a make whose dispatch permit was refused stays on its page as one that did not start, is listed as held, and can be made again once the sweep frees its slot", async () => {
    const w = await world();
    const file = await uploadReference(w);
    const made = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-refused", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    await decide(w, made.actionId, 100);
    const restore = dispatchRefusedOnce(w.db);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    restore();
    // The authority refused, the reservation was cancelled and nothing was sent. The action is over, without a decline.
    expect(w.sent).toHaveLength(0);
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "done", outcome: { outcome: "not_submitted" } });
    // The page and the library keep the make, as held, and offer it again. Before, both dropped it.
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", retry: true, held: "The studio did not send this to the provider, so the make has not started and nothing was charged. Make it again." });
    const listed = async () => (await readStudioSharedLibrary(w.rt, ACCOUNT, OWNER, "own")).groups.flatMap((group) => group.assets).filter((asset) => asset.kindId !== "sources-rights");
    expect(await listed()).toMatchObject([{ asset: CAST, word: "Held", state: { kind: "making", status: "held" } }]);
    // The sweep ends the request and frees the slot, and the owner makes the same thing again as a new attempt, which is quoted.
    expect(await afterStudioAct(w.rt, ADDRESS, { kind: "action_finished", actionId: made.actionId })).toBe("delivered");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "abandoned" });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
    const again = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-again", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    await advanceStudioMediaJob(w.db, ADDRESS, again.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, again.asset)).toMatchObject({ status: "quote", retry: false });
  });

  test("the identical request after the character is accepted returns the same make, with its original base, and makes nothing new", async () => {
    const w = await world();
    const file = await uploadReference(w);
    const input = { token: "make-host-finish", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file };
    const made = await finishedMake(w);
    await settleBilled(w, made.actionId);
    const before = await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId));
    expect(before).toMatchObject({ status: "made", base: null, assetRef: { version: 1 } });
    await acceptOwnerProposal(w, (await readStudioAssetState(w.db, ACCOUNT, CAST)).pending!.proposalId);
    // The cast now has a revision. A request built from it binds version 2 and a base, which the stored request does not have.
    const replay = await makeStudioFreeformAsset(w.rt, ACCOUNT, input, OWNER, ownerFence);
    expect(replay).toEqual(made);
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toEqual(before);
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
    // A different request under the same token is still refused.
    await expect(makeStudioFreeformAsset(w.rt, ACCOUNT, { ...input, words: "Someone else entirely." }, OWNER, ownerFence)).rejects.toMatchObject({ code: "view_changed" });
  });

  test("a second character in a project is quoted at version 2, the cast's next revision, and the page names that version", async () => {
    const w = await world();
    const first = await finishedMake(w);
    await settleBilled(w, first.actionId);
    await acceptOwnerProposal(w, (await readStudioAssetState(w.db, ACCOUNT, CAST)).pending!.proposalId);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, first.asset)).toBeNull();
    const file = await uploadReference(w);
    const second = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-guide-second", holderId: "own", kind: "characters-voices", name: "Guide", words: "A guide in a green jacket.", file }, OWNER, ownerFence);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "pricing", version: 2 });
    await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "quote", version: 2, fee: { revision: 1, maximumMicros: 100 } });
  });

  test("the library lists a make that has no version yet, with its status, from the make until its proposal takes its place", async () => {
    const w = await world();
    const listed = async () => (await readStudioSharedLibrary(w.rt, ACCOUNT, OWNER, "own")).groups.flatMap((group) => group.assets).filter((asset) => asset.kindId !== "sources-rights");
    expect(await listed()).toEqual([]);
    const file = await uploadReference(w);
    const made = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-host-listed", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file }, OWNER, ownerFence);
    expect(await listed()).toMatchObject([{ asset: CAST, name: "Host", summary: WORDS, version: 0, word: "Being made", state: { kind: "making", status: "pricing" } }]);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    expect(await listed()).toMatchObject([{ word: "Quote waiting", state: { kind: "making", status: "quote" } }]);
    await decide(w, made.actionId, 100);
    expect(await listed()).toMatchObject([{ word: "Being made", state: { kind: "making", status: "approved" } }]);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    // The proposal the make produced takes the listing's place, so the asset is listed once.
    expect(await listed()).toMatchObject([{ asset: CAST, state: { kind: "waiting" } }]);

    const declined = await world();
    const again = await uploadReference(declined);
    const refused = await makeStudioFreeformAsset(declined.rt, ACCOUNT, { token: "make-host-declined", holderId: "own", kind: "characters-voices", name: "Host", words: WORDS, file: again }, OWNER, ownerFence);
    await advanceStudioMediaJob(declined.db, ADDRESS, refused.actionId, declined.runtime);
    const decline = await prepareOwnerAct(declined.db, ACCOUNT, { actor: OWNER, act: { kind: "decline_asset_fee", actionId: refused.actionId, revision: 1, maximumMicros: 100 } }, ownerOptions);
    await recordOwnerAct(declined.db, ACCOUNT, { actor: OWNER, challengeId: decline.challengeId, response: "passkey-ok" }, { ...ownerOptions, verifier });
    expect((await readStudioSharedLibrary(declined.rt, ACCOUNT, OWNER, "own")).groups.flatMap((group) => group.assets).filter((asset) => asset.kindId !== "sources-rights")).toMatchObject([{ word: "Quote declined", state: { kind: "making", status: "declined" } }]);
  });

  test("a corrupted result is refused: the make is abandoned, the cast slot is free, and a second make in the same project proceeds", async () => {
    const w = await world({ corruptResult: true });
    const made = await sentMake(w, "make-host-corrupt");

    // The advance that finishes the make is not an error. Its result is refused, and the refusal is recorded with the make.
    expect(await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).toMatchObject({ kind: "finished" });
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "failed", outcome: { outcome: "failed", reason: "The stored bytes do not match the result's digest." } });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "abandoned" });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
    expect(await w.db.get(CAST_INDEX)).toBeNull();
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", version: 1, held: "The provider's result did not match the copy kept for it, so nothing was kept as the asset. You approved at most $0.0001. The provider's charge is not settled yet." });

    // Advancing the settled action changes nothing and does not throw.
    expect(await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).toMatchObject({ kind: "nothing" });

    // The owner makes again in the same project: a second character is requested and quoted.
    const file = await uploadReference(w);
    const second = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-guide", holderId: "own", kind: "characters-voices", name: "Guide", words: "A guide in a green jacket.", file }, OWNER, ownerFence);
    expect(second.asset).toEqual({ projectId: "own", type: "cast", key: "guide" });
    await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "quote", fee: { revision: 1, maximumMicros: 100 } });
  });

  test("a failed make says what was approved and what the provider charged as two facts, and never calls the approval a ceiling on the charge", async () => {
    const w = await world({ corruptResult: true });
    const made = await sentMake(w, "make-host-charge");
    await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime);
    const refused = "The provider's result did not match the copy kept for it, so nothing was kept as the asset.";
    expect((await readStudioAssetMaking(w.db, ACCOUNT, made.asset))?.held).toBe(`${refused} You approved at most $0.0001. The provider's charge is not settled yet.`);
    // The provider's bill settles the operation, and the page then says what the provider charged.
    const operationId = (await readStudioLedger(w.db, ADDRESS)).rows[0]!.operationId;
    expect(await settleStudioOperation(w.db, ADDRESS, operationId, settlementOf(w))).toMatchObject({ status: "settled", basis: "provider_billed", micros: 80 });
    expect((await readStudioAssetMaking(w.db, ACCOUNT, made.asset))?.held).toBe(`${refused} You approved at most $0.0001. The provider charged under $0.0001.`);
  });

  test("two proposals of one finished make, started together, record one proposal", async () => {
    const w = await world({ unreachableAtProposal: true });
    const made = await sentMake(w, "make-host-race");
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The result store is unreachable.");
    const input = { requestId: made.requestId, actionId: made.actionId, artifacts: w.store };

    const [first, second] = await Promise.all([proposeStudioMadeAsset(w.rt, ACCOUNT, input), proposeStudioMadeAsset(w.rt, ACCOUNT, input)]);
    expect(second.proposalId).toBe(first.proposalId);
    expect(await w.db.get(CAST_INDEX)).toEqual({ proposalIds: [first.proposalId] });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "made", proposalId: first.proposalId });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
  });

  test("a transient placement conflict leaves the make active, and the next attempt proposes it", async () => {
    const w = await world({ unreachableAtProposal: true });
    const made = await sentMake(w, "make-host-transient");
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The result store is unreachable.");
    const input = { requestId: made.requestId, actionId: made.actionId, artifacts: w.store };
    const requestPath = studioAssetGenerationRequestPath(ACCOUNT, made.requestId);
    const slotPath = studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast");

    // A production is placed between the proposal's read of the placements and its transaction.
    placementChangesAtNextTransaction(w.db);
    await expect(proposeStudioMadeAsset(w.rt, ACCOUNT, input)).rejects.toThrow("The production placement changed. Reload and try again.");
    expect(await w.db.get(requestPath)).toMatchObject({ status: "active" });
    expect(await w.db.get(slotPath)).toMatchObject({ requestId: made.requestId });
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "done", outcome: { outcome: "result", digest: PNG_DIGEST } });
    expect(await w.db.get(CAST_INDEX)).toBeNull();

    // The next attempt proposes the make, and the make ends as made.
    const proposed = await proposeStudioMadeAsset(w.rt, ACCOUNT, input);
    expect(proposed).toMatchObject({ asset: CAST, digest: PNG_DIGEST });
    expect(await w.db.get(CAST_INDEX)).toEqual({ proposalIds: [proposed.proposalId] });
    expect(await w.db.get(requestPath)).toMatchObject({ status: "made", proposalId: proposed.proposalId });
    expect(await w.db.get(slotPath)).toBeNull();
  });

  test("a proposal the writer refuses three times in a row ends the make, frees its slot, and the next make in the project proceeds", async () => {
    const w = await world({ unreachableAtProposal: true });
    const made = await sentMake(w, "make-host-refused");
    // The finishing advance keeps the result and stops before proposing it, because the store is unreachable at the proposal.
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The result store is unreachable.");
    const refuse = { on: false };
    proposalsRefusedWhile(w.db, refuse);
    refuse.on = true;

    // The writer refuses every proposal. The first two refusals throw and leave the make active. The third ends it.
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The changed document does not validate.");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "active", proposalRefusals: 1 });
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The changed document does not validate.");
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "active", proposalRefusals: 2 });
    expect(await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).toMatchObject({ kind: "nothing" });
    refuse.on = false;

    // The make is abandoned with its count, its slot is free, and its action settles as failed with the page's reason.
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "abandoned", proposalRefusals: 3 });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
    expect(await w.db.get(CAST_INDEX)).toBeNull();
    // A proposal that did not commit granted nothing.
    expect(await hasArtifactLayerGrant(w.db, ACCOUNT, PNG_DIGEST, CAST_LAYER)).toBe(false);
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "failed", outcome: { outcome: "failed", code: "proposal_refused" } });
    expect(await readStudioAssetMaking(w.db, ACCOUNT, made.asset)).toMatchObject({ status: "held", held: "The make could not be kept after three tries, so nothing was kept as the asset. Make it again. You approved at most $0.0001. The provider's charge is not settled yet." });

    // The owner makes again in the same project: the slot is free, and a second character is requested and quoted.
    const file = await uploadReference(w);
    const second = await makeStudioFreeformAsset(w.rt, ACCOUNT, { token: "make-guide-after-refusals", holderId: "own", kind: "characters-voices", name: "Guide", words: "A guide in a green jacket.", file }, OWNER, ownerFence);
    expect(second.asset).toEqual({ projectId: "own", type: "cast", key: "guide" });
    await advanceStudioMediaJob(w.db, ADDRESS, second.actionId, w.runtime);
    expect(await readStudioAssetMaking(w.db, ACCOUNT, second.asset)).toMatchObject({ status: "quote", fee: { revision: 1, maximumMicros: 100 } });
  });

  test("three transient placement conflicts leave the make active, and the next attempt, with the placement settled, proposes it", async () => {
    const w = await world({ unreachableAtProposal: true });
    const made = await sentMake(w, "make-host-transient-three");
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The result store is unreachable.");
    const input = { requestId: made.requestId, actionId: made.actionId, artifacts: w.store };
    const requestPath = studioAssetGenerationRequestPath(ACCOUNT, made.requestId);
    const slotPath = studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast");

    // Each of the next three proposals reads a placement it did not see, so its own check refuses as transient.
    placementReadChangedInNextProposals(w.db, 3);
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(proposeStudioMadeAsset(w.rt, ACCOUNT, input)).rejects.toMatchObject({ code: "view_changed" });
    }
    // Transient refusals are not counted: the make stays active with its slot and its finished result.
    expect(await w.db.get(requestPath)).toMatchObject({ status: "active" });
    expect(await w.db.get(requestPath)).not.toHaveProperty("proposalRefusals");
    expect(await w.db.get(slotPath)).toMatchObject({ requestId: made.requestId });
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "done", outcome: { outcome: "result", digest: PNG_DIGEST } });
    expect(await w.db.get(CAST_INDEX)).toBeNull();

    // The placement has settled, so the next attempt proposes the make.
    const proposed = await proposeStudioMadeAsset(w.rt, ACCOUNT, input);
    expect(proposed).toMatchObject({ asset: CAST, digest: PNG_DIGEST });
    expect(await w.db.get(requestPath)).toMatchObject({ status: "made", proposalId: proposed.proposalId });
  });

  test("a finished make that was never proposed is proposed by recoverStudioMadeAsset, and the accept chain runs as before", async () => {
    const w = await world({ unreachableAtProposal: true });
    const made = await sentMake(w, "make-host-recover");

    // The job finishes; the proposal then cannot reach the stored result, and the process stops with the make unproposed.
    await expect(advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).rejects.toThrow("The result store is unreachable.");
    expect(await readStudioMediaJob(w.db, ADDRESS, made.actionId)).toMatchObject({ state: "done", outcome: { outcome: "result", digest: PNG_DIGEST } });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "active" });
    expect(await w.db.get(CAST_INDEX)).toBeNull();

    // The asset read proposes the make. A second read has nothing left to do.
    const proposalId = await recoverStudioMadeAsset(w.db, ACCOUNT, CAST, () => NOW);
    expect(proposalId).not.toBeNull();
    const pending = (await readStudioAssetState(w.db, ACCOUNT, CAST)).pending;
    expect(pending).toMatchObject({ proposalId: proposalId!, maker: { kind: "agent", role: "casting", executor: "hosted", model } });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "made", proposalId });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();
    expect(await recoverStudioMadeAsset(w.db, ACCOUNT, CAST, () => NOW)).toBeNull();

    // The accept chain runs as before: settled cost, the owner's accept, then the production.
    await settleBilled(w, made.actionId);
    await acceptOwnerProposal(w, proposalId!);
    await placeProduction(w);
  });

  test("the advance that finishes the make proposes it, with no direct call; the accept, the settled cost and the production read as before", async () => {
    const w = await world();
    const made = await sentMake(w, "make-host-advance");
    expect(await advanceStudioMediaJob(w.db, ADDRESS, made.actionId, w.runtime)).toMatchObject({ kind: "finished" });

    // The advance proposed the make and ended its request as made, which released the cast slot.
    const pending = (await readStudioAssetState(w.db, ACCOUNT, CAST)).pending;
    expect(pending).toMatchObject({ maker: { kind: "agent", role: "casting", executor: "hosted", model }, request: { words: WORDS, operations: [] } });
    expect(await w.db.get(CAST_INDEX)).toEqual({ proposalIds: [pending!.proposalId] });
    expect(await w.db.get(studioAssetGenerationRequestPath(ACCOUNT, made.requestId))).toMatchObject({ status: "made", proposalId: pending!.proposalId });
    expect(await w.db.get(studioAssetGenerationSlotPath(ACCOUNT, CAST_LAYER, "cast"))).toBeNull();

    await settleBilled(w, made.actionId);
    await acceptOwnerProposal(w, pending!.proposalId);
    await placeProduction(w);
  });
});
