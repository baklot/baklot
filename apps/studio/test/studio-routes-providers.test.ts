import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fundBudget } from "../../../packages/pipeline/test/studio/funding.ts";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import { BudgetRepository, legacyAccountBudgetPath, productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedCredentialDocumentId } from "../../../packages/pipeline/src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { appendOperationLedgerEntry } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, OperationRepository, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Lease } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { captureProviderPollEvidence } from "../../../packages/pipeline/src/hosted/provider-poll-evidence.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "../../../packages/pipeline/src/hosted/studio/poll-limits.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { planStudioInvitation, studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioInvitationPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioStarterPolicy } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { ownerActConsumedPath } from "../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { readStudioPollResponse, recordStudioProviderFailure } from "../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import type { StudioActivityView } from "../../../packages/pipeline/src/hosted/studio/activity.ts";
import { studioModelPageView, type StudioModelPageView, type StudioProviderPageView, type StudioProvidersView } from "../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import type { StudioSpendPage } from "../../../packages/pipeline/src/hosted/studio/spend.ts";
import { studioReferenceQuotes } from "../server/reference-quotes.ts";
import { studioRouteHoldOf } from "../server/route-holds.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { relyingPartyOf } from "../server/passkeys.ts";
import { studioLimitsViewRoute } from "../server/routes/limits.ts";
import { providerRoutes } from "../server/routes/providers.ts";
import { ACCOUNT, OTHER_ACCOUNT, signIn, withServer, type SignedIn } from "./agent-support.ts";
import { enroll, manualClock, wire, type ManualClock } from "./browser-acts.ts";
import { SoftwareAuthenticator } from "./software-authenticator.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";
import { addUnknownRuns } from "./ledger-support.ts";

const NOW = 1_700_000_000_000;
const FILM = "film_provider_routes";
const SECOND_FILM = "film_other";

interface World {
 readonly db: MemoryStateDatabase;
 readonly clock: ManualClock;
 readonly deps: StudioServerDeps;
 readonly session: SignedIn;
 readonly other: SignedIn;
 readonly member: SignedIn;
 readonly budgets: BudgetRepository;
 readonly auth: SoftwareAuthenticator;
}

/** Admits a person to a production the way an invitation does, so their session is honoured: the policy, the invitation and both indexes. */
async function admitMember(db: MemoryStateDatabase, ownerAccountId: string, productionId: string, accountId: string): Promise<void> {
 const owner = { kind: "person" as const, accountId: ownerAccountId };
 const address = { accountId: ownerAccountId, productionId };
 const createdAt = new Date(NOW).toISOString();
 const email = `${accountId}@example.test`;
 const policy = await db.get<StudioPolicySnapshot>(studioPolicyPath(ownerAccountId, productionId, 1)) ?? studioStarterPolicy(productionId, owner, createdAt);
 const plan = planStudioInvitation({ address, owner, ownerEmail: `${ownerAccountId}@example.test`, email, role: "approver", accountId, policy, invitationId: `inv_${accountId}`, invitations: [], createdAt });
 await db.transaction(async (tx) => {
  tx.set(studioPolicyPath(ownerAccountId, productionId, 1), { ...policy, memberships: plan.memberships });
  tx.create(studioInvitationPath(address, plan.invitation.id), plan.invitation);
  tx.create(studioMemberIndexPath(accountId), { format: "studio-member-v1", productions: [{ ownerAccountId, productionId, invitationId: plan.invitation.id, role: "approver" }] });
  tx.create(studioInviteeIndexPath(email), { format: "studio-invitee-v1", entries: [{ ownerAccountId, productionId, invitationId: plan.invitation.id }] });
 });
}

async function world(): Promise<World> {
 const db = new MemoryStateDatabase();
 const clock = manualClock(NOW);
 const deps = testDeps({ db, clock });
 const session = await signIn(deps, ACCOUNT);
 const other = await signIn(deps, OTHER_ACCOUNT);
 const member = await signIn(deps, "acct_member_0003", { listed: false });
 await db.transaction(async (tx) => {
  for (const [accountId, productionId] of [[ACCOUNT, FILM], [ACCOUNT, SECOND_FILM], [OTHER_ACCOUNT, "foreign_film"]] as const) {
   tx.create(hostedProductionPath(accountId, productionId), {
    id: productionId, revision: 0, status: "active", updatedAtMs: NOW,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null }
   });
   tx.create(studioTitlePath(accountId, productionId), { format: STUDIO_TITLE_FORMAT, title: `Title ${productionId}` });
  }
  tx.create(studioIndexPath(ACCOUNT), {
   format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
    { productionId: FILM, createdAt: new Date(NOW).toISOString() },
    { productionId: SECOND_FILM, createdAt: new Date(NOW + 1).toISOString() },
   ]
  });
 });
 await admitMember(db, ACCOUNT, FILM, "acct_member_0003");
 const budgets = new BudgetRepository(db, ACCOUNT);
 await budgets.createProductionBudget(FILM, 900_000);
 await budgets.createProductionBudget(SECOND_FILM, 900_000);
 const auth = new SoftwareAuthenticator();
 await enroll(db, relyingPartyOf(deps.config), auth, ACCOUNT, clock);
 return { db, clock, deps, session, other, member, budgets, auth };
}

function fakeProviderMedia() {
 const blobs = new Map<string, Uint8Array>();
 let readable = true;
 let rangeReads = 0;
 const content: ArtifactStore = {
  async put(source, mediaType): Promise<StoredArtifact> {
   const bytes = typeof source === "string" ? new TextEncoder().encode(source) : source.slice();
   const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
   blobs.set(digest, bytes);
   return { digest, bytes: bytes.byteLength, mediaType, path: `memory:${digest}` };
  },
  async get(digest) {
   const bytes = blobs.get(digest);
   return bytes ? { digest, bytes: bytes.byteLength, mediaType: "application/octet-stream", path: `memory:${digest}` } : null;
  },
  async verify(digest) {
   const bytes = blobs.get(digest);
   return bytes !== undefined && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest;
  },
 };
 const store: StudioMediaStore = {
  async put() { throw new Error("unexpected media put"); },
  async putLayer() { throw new Error("unexpected layer media put"); },
  async statLayer() { throw new Error("unexpected layer media stat"); },
  async readRangeLayer() { throw new Error("unexpected layer media read"); },
  artifactStore: () => content,
  async stat(address, digest) {
   if (address.accountId !== ACCOUNT || address.productionId !== FILM || !readable) return null;
   const artifact = await content.get(digest as ArtifactDigest);
   return artifact ? { digest, bytes: artifact.bytes, mediaType: artifact.mediaType, durationSeconds: null } : null;
  },
  async readRange(address, digest, range) {
   if (address.accountId !== ACCOUNT || address.productionId !== FILM || !readable) return null;
   rangeReads++;
   const bytes = blobs.get(digest);
   return bytes?.slice(range.start, range.end + 1) ?? null;
  },
 };
 return { content, store, setReadable(value: boolean) { readable = value; }, rangeReads: () => rangeReads };
}

async function addAcknowledgedOxen(w: World, content: ArtifactStore, status: string) {
 const actionId = `action-${FILM}`;
 const spendBudgetId = await fundBudget(w.db, { accountId: ACCOUNT, productionId: FILM }, actionId, 60_000);
 const lease: Lease = { actionId, productionId: FILM, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
 const action: Action = {
  id: actionId, productionId: FILM, kind: "studio.generate", paid: false, payload: { operationClass: "shot-video" },
  fingerprint: "fixture", status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs,
  createdAtMs: NOW, updatedAtMs: NOW, result: null, spendBudgetId,
 };
 await w.db.transaction(async (tx) => {
  tx.create(hostedActionPath(ACCOUNT, actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, actionId), emptyActionOperationIndex(FILM, actionId));
 });
 const operations = new OperationRepository(w.db, ACCOUNT, {
  clock: () => NOW, maxClockSkewMs: 0, authority: {
   quote: async () => ({ provider: "oxen", endpointId: "oxen.video", model: "kling-video-v4-0-image-to-video", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", transportDigest: "transport", maximumMicros: 60_000, stationId: "takes", operationClass: "shot-video" }),
   dispatch: async () => { }, cost: async () => ({ basis: "proven_not_submitted", micros: 0, evidenceDigest: "none" }),
  },
 });
 const binding = { productionId: FILM, expectedRevision: 0, lease };
 const { operation } = await operations.beginOperation({ ...binding, logicalStepId: "take-oxen", inputBindingDigest: "binding-oxen" });
 const permit = await operations.authorizeDispatch({ ...binding, operationId: operation.id });
 await w.db.transaction(async (tx) => {
  const path = hostedOperationPath(ACCOUNT, operation.id);
  const current = await tx.get<ProviderOperation>(path);
  if (!current) throw new Error("missing operation");
  tx.set(path, { ...current, dispatchConsumed: true });
 });
 await operations.recordAcknowledgement(permit, "oxen-job-1", "acknowledgement");
 const acknowledged = await operations.getOperation(operation.id);
 if (!acknowledged) throw new Error("missing acknowledged operation");
 const responseBytes = new TextEncoder().encode(JSON.stringify({ generation_id: "oxen-job-1", status }));
 const pollEvidenceDigest = await captureProviderPollEvidence({ db: w.db, store: content, accountId: ACCOUNT, operation: acknowledged, providerJobId: "oxen-job-1", httpStatus: 200, responseBytes });
 await w.db.transaction(async (tx) => { tx.set(hostedActionPath(ACCOUNT, actionId), { ...action, status: "succeeded", updatedAtMs: NOW, result: { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure that this production cannot attest. The reservation remains until the owner resolves it.", route: "A" } }); });
 return { operation: acknowledged, pollEvidenceDigest };
}

function request(port: number, w: World, method: string, path: string, session?: SignedIn, body?: unknown, extra: Record<string, string> = {}): Promise<LoopbackResponse> {
 return loopbackRequest(port, {
  method, path, headers: {
   ...(session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.csrf }),
   origin: w.deps.config.publicOrigin, "content-type": "application/json", ...extra,
  }, body: body === undefined ? undefined : Buffer.from(JSON.stringify(body))
 });
}

function parsed<T = unknown>(response: LoopbackResponse): T { return JSON.parse(response.body) as T; }

test("provider pages, an encoded model segment, spend and activity return the P12a views", async () => {
 const w = await world();
 const ids = await addUnknownRuns(w.db, { accountId: ACCOUNT, productionId: FILM, count: 2, now: NOW });
 await w.db.transaction(async (tx) => {
  tx.create(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, state: "active", revision: 1 });
 });
 await withServer(w.deps, [providerRoutes(w.deps), [studioLimitsViewRoute]], async (port) => {
  const base = "/api/studio/account/providers";
  const list = await request(port, w, "GET", base, w.session);
  expect(list.status).toBe(200);
  const listView = parsed<StudioProvidersView>(list);
  expect(listView.category.id).toBe("video");
  expect(listView.categories.map((item) => item.id)).toEqual(["video", "images", "3d", "audio", "music", "language"]);
  expect(listView.spend.amounts).toEqual({ month: "$0.00", reserved: "$0.12", spent: "$0.00" });
  expect(["accountBudgetMicros", "budget"].filter((key) => key in listView.spend || key in listView.spend.amounts)).toEqual([]);
  expect((await request(port, w, "GET", `${base}?category=wrong`, w.session)).status).toBe(400);
  for (const category of ["images", "3d", "audio", "music", "language"] as const) {
   const response = await request(port, w, "GET", `${base}?category=${category}`, w.session);
   expect(response.status).toBe(200);
   expect(parsed<StudioProvidersView>(response).category.id).toBe(category);
  }
  const provider = await request(port, w, "GET", `${base}/fal`, w.session);
  expect(provider.status).toBe(200);
  const providerView = parsed<StudioProviderPageView>(provider);
  expect(providerView.name).toBe("fal");
  expect(providerView.key.testNotice).toBe("No documented free key test is available for fal. The studio checks it the first time it uses it.");
  expect(providerView.key.stamp).toBe("Saved");
  expect(providerView.key.savedAt).toBeNull();
  const entry = loadProviderCatalog().entries.find((item) => item.provider === "fal" && item.model.includes("/"));
  if (entry === undefined) throw new Error("catalog has no fal model with a slash");
  const model = await request(port, w, "GET", `${base}/fal/models/${encodeURIComponent(entry.model)}`, w.session);
  expect(model.status).toBe(200);
  expect(parsed<StudioModelPageView>(model).model).toBe(entry.model);
  const expectedModel = await studioModelPageView(w.db, ACCOUNT, "fal", entry.model, { now: NOW, timeZone: "UTC", quotes: studioReferenceQuotes(w.deps, ACCOUNT), holdOf: studioRouteHoldOf });
  if (expectedModel === null) throw new Error("catalog model has no provider page");
  expect(parsed<StudioModelPageView>(model)).toEqual(expectedModel);
  const catalog = loadProviderCatalog();
  for (const providerId of new Set(catalog.entries.map((item) => item.provider))) {
   const detail = await request(port, w, "GET", `${base}/${encodeURIComponent(providerId)}`, w.session);
   expect(detail.status).toBe(200);
   expect(parsed<StudioProviderPageView>(detail).id).toBe(providerId);
   const offered = catalog.entries.find((item) => item.provider === providerId);
   if (offered === undefined) throw new Error("provider has no model");
   const detailModel = await request(port, w, "GET", `${base}/${encodeURIComponent(providerId)}/models/${encodeURIComponent(offered.model)}`, w.session);
   expect(detailModel.status).toBe(200);
   expect(parsed<StudioModelPageView>(detailModel).model).toBe(offered.model);
  }
  const unpriced = catalog.entries.find((item) => !("value" in item.listPrice) && item.operationClasses.length > 0);
  if (unpriced === undefined) throw new Error("catalog has no model with an unknown listed price");
  const unknownPrice = await request(port, w, "GET", `${base}/${encodeURIComponent(unpriced.provider)}/models/${encodeURIComponent(unpriced.model)}`, w.session);
  expect(unknownPrice.status).toBe(200);
  expect(parsed<StudioModelPageView>(unknownPrice).price).toBe("No listed price. The studio compares it on the price quoted when the work runs.");
  expect((await request(port, w, "GET", `${base}/fal/models/${entry.model}`, w.session)).status).toBe(404);
  expect((await request(port, w, "GET", `${base}/missing`, w.session)).status).toBe(404);
  expect((await request(port, w, "GET", `${base}/__proto__`, w.session)).status).toBe(404);
  expect((await request(port, w, "GET", `${base}/fal/models/missing`, w.session)).status).toBe(404);
  const spend = await request(port, w, "GET", `/api/studio/productions/${FILM}/spend`, w.session);
  expect(spend.status).toBe(200);
  const spendView = parsed<StudioSpendPage>(spend);
  expect(spendView.amounts).toMatchObject({ spent: "$0.00", reserved: "$0.12", budget: "$0.90" });
  expect(Object.keys(spendView.amounts).sort()).toEqual(["budget", "left", "reserved", "spent"]);
  expect("accountBudgetMicros" in spendView).toBe(false);
  expect(spendView.toSettle.map((row) => row.operationId).sort()).toEqual([...ids].sort());
  expect(spendView.toSettle[0]?.whyLine).toBe("It may have reached the provider; nothing came back.");
  const activity = await request(port, w, "GET", `/api/studio/productions/${FILM}/activity`, w.session);
  expect(activity.status).toBe(200);
  const activityView = parsed<StudioActivityView>(activity);
  expect(activityView.runs).toHaveLength(2);
  expect(activityView.runs[0]?.cost).toBe("$0.06 reserved, may have reached the provider");
  expect(activityView.runs[0]?.what).toContain("Sources");
 });
});

test("new reads require a real current owner and hide foreign or member targets", async () => {
 const w = await world();
 await withServer(w.deps, [providerRoutes(w.deps), [studioLimitsViewRoute]], async (port) => {
  const paths = ["/api/studio/account/providers", "/api/studio/account/providers/fal", "/api/studio/account/providers/fal/models/none",
   `/api/studio/productions/${FILM}/spend`, `/api/studio/productions/${FILM}/activity`, "/api/studio/account/limits"];
  for (const path of paths) {
   const anonymous = await request(port, w, "GET", path);
   expect(anonymous.status).toBe(401);
   expect(parsed(anonymous)).toEqual({ error: "unauthenticated" });
   const bearer = await request(port, w, "GET", path, w.session, undefined, { authorization: "Bearer ignored" });
   expect(bearer.status).toBe(401);
   const member = await request(port, w, "GET", path, w.member);
   expect(member.status).toBe(404);
   expect(parsed(member)).toEqual({ error: "not_found" });
  }
  for (const path of [`/api/studio/productions/${FILM}/spend`, `/api/studio/productions/${FILM}/activity`, `/api/studio/account/limits?productionId=${FILM}`]) {
   const foreign = await request(port, w, "GET", path, w.other);
   expect(foreign.status).toBe(404);
   expect(parsed(foreign)).toEqual({ error: "not_found" });
  }
  const path = `/api/studio/productions/${FILM}/spend/settle/options`;
  expect((await request(port, w, "POST", path, w.member, { operationIds: ["x"] })).status).toBe(404);
  expect((await request(port, w, "POST", path, w.session, { operationIds: ["x"] }, { origin: "https://wrong.example" })).status).toBe(403);
  expect((await request(port, w, "POST", path, w.session, { operationIds: ["x"] }, { "x-csrf-token": "wrong" })).status).toBe(403);
  expect((await request(port, w, "POST", path, w.session, { operationIds: ["x"] }, { authorization: "Bearer ignored" })).status).toBe(401);
  expect((await request(port, w, "POST", "/account/limits/options", w.member, { accountBudgetMicros: 10 })).status).toBe(404);
  expect((await request(port, w, "POST", "/account/limits/options", w.session, { accountBudgetMicros: 10 }, { origin: "https://wrong.example" })).status).toBe(403);
  expect((await request(port, w, "POST", "/account/limits/options", w.session, { accountBudgetMicros: 10 }, { "x-csrf-token": "wrong" })).status).toBe(403);
  // Past the session's gates, the retired account budget field is refused before anything is prepared.
  expect((await request(port, w, "POST", "/account/limits/options", w.session, { accountBudgetMicros: 10 })).status).toBe(400);
 });
});

test("settlement binds the named production, all members and a passkey, and rolls back on a changed reservation", async () => {
 const w = await world();
 const ids = await addUnknownRuns(w.db, { accountId: ACCOUNT, productionId: FILM, count: 2, now: NOW });
 const otherIds = await addUnknownRuns(w.db, { accountId: ACCOUNT, productionId: SECOND_FILM, count: 1, now: NOW });
 const path = `/api/studio/productions/${FILM}/spend/settle`;
 await withServer(w.deps, [providerRoutes(w.deps)], async (port) => {
  for (const bad of [[], [ids[0], ids[0]], Array.from({ length: 51 }, (_, index) => `op-${index}`)]) {
   expect((await request(port, w, "POST", `${path}/options`, w.session, { operationIds: bad })).status).toBe(400);
  }
  expect((await request(port, w, "POST", `${path}/options`, w.session, { operationIds: [ids[0], "missing"] })).status).toBe(404);
  expect((await request(port, w, "POST", `${path}/options`, w.session, { operationIds: [ids[0], otherIds[0]] })).status).toBe(404);
  const started = await request(port, w, "POST", `${path}/options`, w.session, { operationIds: ids });
  expect(started.status).toBe(200);
  const prepared = parsed<{ challengeId: string; webAuthnChallenge: string }>(started);
  const proof = () => wire(w.auth.assert({ challenge: prepared.webAuthnChallenge, rpId: w.deps.config.relyingPartyId, origin: w.deps.config.publicOrigin }));
  const foreignPath = `/api/studio/productions/${SECOND_FILM}/spend/settle`;
  expect((await request(port, w, "POST", foreignPath, w.session, { challengeId: prepared.challengeId, response: proof() })).status).toBe(404);
  // The settling account becomes a member between prepare and record: it leaves the owner list and a live invitation from another owner admits it, so its session is honoured as a member's.
  const owners: string[] = w.deps.config.accounts as string[];
  const accountAddress = `${ACCOUNT}@example.test`;
  owners.splice(owners.indexOf(accountAddress), 1);
  await admitMember(w.db, OTHER_ACCOUNT, "foreign_film", ACCOUNT);
  expect((await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: proof() })).status).toBe(404);
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ reservedMicros: 120_000, spentMicros: 0 });
  owners.push(accountAddress);
  expect((await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: {} })).status).toBe(403);
  const firstOperation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, ids[0]!));
  const secondOperation = await w.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, ids[1]!));
  if (firstOperation === null || secondOperation === null) throw new Error("missing operation");
  expect(secondOperation.parentActionId).toBe(firstOperation.parentActionId);
  const actionPath = hostedActionPath(ACCOUNT, firstOperation.parentActionId);
  const finishedAction = await w.db.get<Action>(actionPath);
  if (finishedAction === null) throw new Error("missing action");
  await w.db.transaction(async (tx) => { tx.set(actionPath, { ...finishedAction, status: "running" }); });
  const movedAction = await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: proof() });
  expect(movedAction.status).toBe(409);
  expect(parsed(movedAction)).toEqual({ error: "moved" });
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
  await w.db.transaction(async (tx) => { tx.set(actionPath, finishedAction); });
  const reservation = (await w.db.get<Reservation>(reservationPath(ACCOUNT, ids[1]!)))!;
  await w.db.transaction(async (tx) => { tx.set(reservationPath(ACCOUNT, ids[1]!), { ...reservation, status: "settled" }); });
  const moved = await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: proof() });
  expect(moved.status).toBe(409);
  expect(parsed(moved)).toEqual({ error: "moved" });
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ reservedMicros: 120_000, spentMicros: 0 });
  await w.db.transaction(async (tx) => { tx.set(reservationPath(ACCOUNT, ids[1]!), reservation); });
  const settled = await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: proof() });
  expect(settled.status).toBe(200);
  expect(parsed<{ kind: string; line: string }>(settled)).toMatchObject({ kind: "write_off_many", line: "Settled 2 runs." });
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ reservedMicros: 0, spentMicros: 120_000 });
  expect(await w.budgets.getProductionBudget(SECOND_FILM)).toMatchObject({ reservedMicros: 60_000, spentMicros: 0 });
  expect(await w.db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  expect((await request(port, w, "POST", path, w.session, { challengeId: prepared.challengeId, response: proof() })).status).toBe(409);
 });
});

test("a newly saved stage budget adopts earlier spend and reservations and follows later settlement", async () => {
 const w = await world();
 const ids = await addUnknownRuns(w.db, { accountId: ACCOUNT, productionId: FILM, count: 2, now: NOW });
 await withServer(w.deps, [providerRoutes(w.deps)], async (port) => {
  const settlement = `/api/studio/productions/${FILM}/spend/settle`;
  const sign = (challenge: string) => wire(w.auth.assert({ challenge, rpId: w.deps.config.relyingPartyId, origin: w.deps.config.publicOrigin }));
  const first = await request(port, w, "POST", `${settlement}/options`, w.session, { operationIds: [ids[0]] });
  expect(first.status).toBe(200);
  const firstChallenge = parsed<{ challengeId: string; webAuthnChallenge: string }>(first);
  expect((await request(port, w, "POST", settlement, w.session, {
   challengeId: firstChallenge.challengeId, response: sign(firstChallenge.webAuthnChallenge),
  })).status).toBe(200);
  const form = { productionId: FILM, stageBudgets: { sources: 119_999 } };
  const refused = await request(port, w, "POST", "/account/limits/options", w.session, form);
  expect(refused.status).toBe(409);
  expect(parsed(refused)).toEqual({ error: "below_committed" });
  expect(await w.budgets.getStationBudget(FILM, "sources")).toBeNull();
  const started = await request(port, w, "POST", "/account/limits/options", w.session, { productionId: FILM, stageBudgets: { sources: 120_000 } });
  expect(started.status).toBe(200);
  const limits = parsed<{ challengeId: string; webAuthnChallenge: string }>(started);
  expect((await request(port, w, "POST", "/account/limits", w.session, {
   challengeId: limits.challengeId, response: sign(limits.webAuthnChallenge),
  })).status).toBe(200);
  expect(await w.budgets.getStationBudget(FILM, "sources")).toMatchObject({ limitMicros: 120_000, spentMicros: 60_000, reservedMicros: 60_000 });
  expect((await w.db.get<Reservation>(reservationPath(ACCOUNT, ids[1]!)))?.stationId).toBe("sources");
  const second = await request(port, w, "POST", `${settlement}/options`, w.session, { operationIds: [ids[1]] });
  expect(second.status).toBe(200);
  const secondChallenge = parsed<{ challengeId: string; webAuthnChallenge: string }>(second);
  expect((await request(port, w, "POST", settlement, w.session, {
   challengeId: secondChallenge.challengeId, response: sign(secondChallenge.webAuthnChallenge),
  })).status).toBe(200);
  expect(await w.budgets.getStationBudget(FILM, "sources")).toMatchObject({ spentMicros: 120_000, reservedMicros: 0 });
 });
});

test("unindexed earlier spend is not presented as an empty history or assigned an invented date", async () => {
 const w = await world();
 await w.db.transaction(async (tx) => {
  const productionPath = productionBudgetPath(ACCOUNT, FILM);
  const production = await tx.get<Budget>(productionPath);
  if (production === null) throw new Error("missing budget");
  tx.set(productionPath, { ...production, spentMicros: 123_000 });
 });
 await withServer(w.deps, [providerRoutes(w.deps)], async (port) => {
  const activity = await request(port, w, "GET", `/api/studio/productions/${FILM}/activity`, w.session);
  expect(activity.status).toBe(200);
  const view = parsed<StudioActivityView>(activity);
  expect(view.runs).toEqual([]);
  expect(view.note).toBe("Earlier work is counted in the total and is not listed here yet.");
  expect(view.empty).toBeNull();
  const spend = await request(port, w, "GET", `/api/studio/productions/${FILM}/spend`, w.session);
  const spendView = parsed<StudioSpendPage>(spend);
  expect(spendView.byStage).toMatchObject([{ label: "Earlier work", spentMicros: 123_000 }]);
  expect(spendView.note).toBe("Earlier work is counted in the total and is not listed here yet.");
  // Spent in total on Providers counts the production's earlier work too, with no account budget record to read.
  const providers = parsed<StudioProvidersView>(await request(port, w, "GET", "/api/studio/account/providers", w.session));
  expect(providers.spend).toMatchObject({ spentMicros: 123_000, reservedMicros: 0, amounts: { spent: "$0.1230" }, note: "Earlier work is counted in the total and is not listed here yet." });
  expect(await w.db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
 });
});

test("an unattested Oxen failure on a real route A hold is offered only once the reconcile limit has passed", async () => {
 const w = await world();
 const media = fakeProviderMedia();
 const { operation } = await addAcknowledgedOxen(w, media.content, "failed");
 const heldAt = w.clock.now();
 await w.db.transaction(async (tx) => {
  const path = hostedActionPath(ACCOUNT, `action-${FILM}`);
  const parent = await tx.get<Action>(path);
  if (parent === null) throw new Error("missing parent action");
  tx.set(path, {
   ...parent, status: "succeeded", updatedAtMs: heldAt,
   result: { outcome: "held", reason: "submission_unknown", detail: "The provider's failure response could not be attested. The reservation remains until it is resolved.", route: "A" },
  });
 });
 const deps: StudioServerDeps = { ...w.deps, media: { store: media.store, tool: null, jobs: { start: async () => false }, notify: async () => { } } };
 const path = `/api/studio/productions/${FILM}/spend`;
 await withServer(deps, [providerRoutes(deps)], async (port) => {
  w.clock.set(heldAt + STUDIO_POLL_UNUSABLE_LIMIT_MS - 1);
  const within = await request(port, w, "GET", path, w.session);
  expect(within.status).toBe(200);
  expect(parsed<StudioSpendPage>(within).toSettle).toEqual([]);
  const prepare = await request(port, w, "POST", `${path}/settle/options`, w.session, { operationIds: [operation.id] });
  expect(prepare.status).toBe(400);
  expect(parsed(prepare)).toEqual({ error: "invalid_payload" });
  w.clock.set(heldAt + STUDIO_POLL_UNUSABLE_LIMIT_MS);
  const after = await request(port, w, "GET", path, w.session);
  expect(parsed<StudioSpendPage>(after).toSettle).toMatchObject([{ operationId: operation.id, why: "unverified" }]);
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 60_000 });
  const accepted = await request(port, w, "POST", `${path}/settle/options`, w.session, { operationIds: [operation.id] });
  expect(accepted.status).toBe(200);
  expect(parsed<{ challengeId: string }>(accepted).challengeId).toEqual(expect.any(String));
 });
});

test("a held Oxen route A row that a captured failure verifies is offered at once as a provider failure, inside the six hour window", async () => {
 const w = await world();
 const media = fakeProviderMedia();
 const { operation } = await addAcknowledgedOxen(w, media.content, "failed");
 const heldAt = w.clock.now();
 await w.db.transaction(async (tx) => {
  const path = hostedActionPath(ACCOUNT, `action-${FILM}`);
  const parent = await tx.get<Action>(path);
  if (parent === null) throw new Error("missing parent action");
  tx.set(path, {
   ...parent, status: "succeeded", updatedAtMs: heldAt,
   result: { outcome: "held", reason: "submission_unknown", detail: "The provider reported a terminal failure that this production cannot attest. The reservation remains until the owner resolves it.", route: "A" },
  });
 });
 const address = { accountId: ACCOUNT, productionId: FILM };
 const verified = await readStudioPollResponse(w.db, media.store, address, operation);
 if (!verified) throw new Error("missing poll response");
 await recordStudioProviderFailure(w.db, address, operation, verified, async () => { });
 const deps: StudioServerDeps = { ...w.deps, media: { store: media.store, tool: null, jobs: { start: async () => false }, notify: async () => { } } };
 const path = `/api/studio/productions/${FILM}/spend`;
 await withServer(deps, [providerRoutes(deps)], async (port) => {
  const spend = await request(port, w, "GET", path, w.session);
  expect(spend.status).toBe(200);
  expect(parsed<StudioSpendPage>(spend).toSettle).toMatchObject([{ operationId: operation.id, why: "provider_failed", reservedMicros: 60_000 }]);
  const started = await request(port, w, "POST", `${path}/settle/options`, w.session, { operationIds: [operation.id] });
  expect(started.status).toBe(200);
 });
});

test("the owner sees a verified Oxen failure and settles it only while the stored bytes still verify", async () => {
 const w = await world();
 const media = fakeProviderMedia();
 const { operation } = await addAcknowledgedOxen(w, media.content, "failed");
 const address = { accountId: ACCOUNT, productionId: FILM };
 const verified = await readStudioPollResponse(w.db, media.store, address, operation);
 if (!verified) throw new Error("missing poll response");
 await recordStudioProviderFailure(w.db, address, operation, verified, async () => { });
 const deps: StudioServerDeps = { ...w.deps, media: { store: media.store, tool: null, jobs: { start: async () => false }, notify: async () => { } } };
 const path = `/api/studio/productions/${FILM}/spend`;
 await withServer(deps, [providerRoutes(deps)], async (port) => {
  const spend = await request(port, w, "GET", path, w.session);
  expect(spend.status).toBe(200);
  expect(parsed<StudioSpendPage>(spend).toSettle).toMatchObject([{ operationId: operation.id, why: "provider_failed", reservedMicros: 60_000 }]);
  expect((await request(port, w, "POST", `${path}/settle/options`, w.session, { operationIds: [operation.id], providerFailure: { status: "failed" } })).status).toBe(400);
  const started = await request(port, w, "POST", `${path}/settle/options`, w.session, { operationIds: [operation.id] });
  expect(started.status).toBe(200);
  const prepared = parsed<{ challengeId: string; webAuthnChallenge: string }>(started);
  const proof = () => wire(w.auth.assert({ challenge: prepared.webAuthnChallenge, rpId: w.deps.config.relyingPartyId, origin: w.deps.config.publicOrigin }));
  expect((await request(port, w, "POST", `${path}/settle`, w.session, { challengeId: prepared.challengeId, response: proof(), providerFailureDigests: {} })).status).toBe(400);
  media.setReadable(false);
  const moved = await request(port, w, "POST", `${path}/settle`, w.session, { challengeId: prepared.challengeId, response: proof() });
  expect(moved.status).toBe(409);
  expect(parsed(moved)).toEqual({ error: "moved" });
  expect(await w.db.get(ownerActConsumedPath(ACCOUNT, prepared.challengeId))).toBeNull();
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 60_000 });
  media.setReadable(true);
  const settled = await request(port, w, "POST", `${path}/settle`, w.session, { challengeId: prepared.challengeId, response: proof() });
  expect(settled.status).toBe(200);
  expect(parsed<{ line: string }>(settled).line).toBe("Settled 1 run.");
  expect(await w.budgets.getProductionBudget(FILM)).toMatchObject({ spentMicros: 60_000, reservedMicros: 0 });
  expect(parsed<StudioSpendPage>(await request(port, w, "GET", path, w.session)).toSettle).toEqual([]);
  expect(media.rangeReads()).toBeGreaterThanOrEqual(3);
 });
});

test("an owner act refused on the committed spend answers 409 with only its code", async () => {
 const low = await world();
 await addUnknownRuns(low.db, { accountId: ACCOUNT, productionId: FILM, count: 2, now: NOW });
 await withServer(low.deps, [providerRoutes(low.deps), [studioLimitsViewRoute]], async (port) => {
  const refused = await request(port, low, "POST", "/account/limits/options", low.session, { productionId: FILM, productionBudgetMicros: 100_000 });
  expect(refused.status).toBe(409);
  expect(parsed(refused)).toEqual({ error: "below_committed" });
 });
 const crowded = await world();
 for (let n = 0; n < 401; n++) {
  const id = `open-${n}`;
  await crowded.db.transaction(async (tx) => {
   const append = await appendOperationLedgerEntry(tx, ACCOUNT, FILM, { operationId: id, actionId: "old-action", operationClass: "shot-still", stationId: "sources", createdAtMs: n });
   tx.create(reservationPath(ACCOUNT, id), { actionId: id, productionId: FILM, maximumMicros: 1, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" } });
   append.commit();
  });
 }
 await withServer(crowded.deps, [providerRoutes(crowded.deps), [studioLimitsViewRoute]], async (port) => {
  const refused = await request(port, crowded, "POST", "/account/limits/options", crowded.session, { productionId: FILM, stageBudgets: { sources: 1_000 } });
  expect(refused.status).toBe(409);
  expect(parsed(refused)).toEqual({ error: "too_many_runs" });
 });
}, 120_000);
