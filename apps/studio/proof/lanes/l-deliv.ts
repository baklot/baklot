import { createHash, randomUUID } from "node:crypto";
import type { DeliveryWork } from "../../../../packages/core/src/studio/delivery-work.ts";
import { productionBudgetPath, type Budget } from "../../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedAccountKey, hostedActionPath, type Action } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioActJournal } from "../../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../../../packages/pipeline/src/hosted/studio/controller.ts";
import { buildStudioAuditExport } from "../../../../packages/pipeline/src/hosted/studio/delivery/archive.ts";
import { studioPackageCheckPassed } from "../../../../packages/pipeline/src/hosted/studio/delivery/package-check.ts";
import { StudioDeliveryClaimLost } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { loadStudioLayers } from "../../../../packages/pipeline/src/hosted/studio/effective.ts";
import { readStudioContinuationState } from "../../../../packages/pipeline/src/hosted/studio/follow-on.ts";
import { readCurrentStudioSharedFreeze } from "../../../../packages/pipeline/src/hosted/studio/shared-freeze.ts";
import { studioChangeSendReadinessPath } from "../../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { STUDIO_WRITER_ATTESTATION_PATH } from "../../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { StudioWorkStopped } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { nudgeStudioWork } from "../../../../packages/pipeline/src/hosted/studio/work-index.ts";
import type { StudioResumePage } from "../../web/api.ts";
import { LOCAL_SOURCE_REVISION } from "../../server/config.ts";
import { studioWorkRuntime } from "../../server/runtime.ts";
import { ArchiveResumeObserver, type Barrier } from "../archive-resume-observer.ts";
import { PROOF_ATTESTATION_PUBLIC_KEY, PROOF_IMAGE_DIGEST, PROOF_ROLLOUT_ID, simulatedWriterAttestation, TEST_READINESS } from "../archive-readiness-fixture.ts";
import type { Page } from "playwright";
import { readLatestStudioDeliveryWork } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { readStudioRelease } from "../../../../packages/pipeline/src/hosted/studio/delivery/release.ts";
import { writeImportedProduction } from "../../../../packages/pipeline/src/hosted/studio/imported.ts";
import { hostedProductionPath } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioSharedFreezePath } from "../../../../packages/pipeline/src/hosted/studio/shared-freeze-path.ts";
import { ensureStudioSpeakerVoiceUse } from "../../../../packages/pipeline/src/hosted/studio/production-rights.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import type { RightsRecord } from "../../../../packages/core/src/studio/rights.ts";
import { advanceFinalLock } from "../../../../packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts";
import { CUT_UNIT } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { runStudioReviewMedia, studioReviewMediaFor } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { ACCOUNT, ADDRESS, runGate } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import type { StudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { writeIdentity } from "../../server/identity.ts";
import { studioRuntimeOf } from "../../server/app.ts";
import { startStudioLocalStack, STUDIO_LOCAL_DATABASE_IDENTITY } from "../../server/local-stack.ts";
import { seedDeliveryCut, acceptDeliveryFixtureStage, requestDeliveryFixtureQcCopy, reviseDeliveryMasterSpec, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "../fixtures/delivery-production.ts";
import type { LaneStack } from "../lanes.ts";
import { addVirtualPasskey, inviteAndSignIn } from "../review-helpers.ts";
import { assertPasskey, openBrowserSession, type BrowserSession } from "../browser.ts";
import { requireLoopbackOnly } from "../loopback.ts";
import { stageJson } from "../stages.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { MemoryGcsStorageDriver } from "../../../../packages/core/src/gcs-driver.ts";
import { readOnlyStudioDatabase, runStudioRecoveryDrill } from "../../../../packages/pipeline/src/hosted/studio/delivery/drill.ts";
import { studioStoredBytesOf, studioStoredObjectPath } from "../../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import type { DeliveryLink } from "../../../../packages/core/src/studio/delivery-link.ts";
import { validateAuditExport } from "../../../../packages/core/src/studio/audit-export.ts";
import { verifyTimelineArchive } from "../../../../packages/assembly/src/otio/archive.ts";
import { localStudioMediaStorage } from "../../server/media-runtime.ts";
import { validateCurrentDeliveryManifest } from "../../../../packages/core/src/studio/documents/delivery-manifest.ts";
import { mintStudioDeliveryLink, openStudioDeliveryLink, StudioDeliveryRefused, studioDeliveryLinkRecordPath } from "../../../../packages/pipeline/src/hosted/studio/delivery/links.ts";
import { readStudioStageView, STUDIO_DELIVERY_MEMBER_WHY, STUDIO_DELIVERY_NO_SIGNER_WHY } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { listAgentGrants } from "../../server/oauth.ts";

export const name = "l-deliv";
const EMAIL = "delivery-owner@baklot.test";
const STRANGER = "delivery-stranger@baklot.test";
const root = `/api/studio/productions/${ADDRESS.productionId}`;
const WAIT_MS = 180_000;

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function isError(body: unknown, code: string): boolean {
  return typeof body === "object" && body !== null && "error" in body && body.error === code;
}

async function refuses(code: string, action: () => Promise<unknown>): Promise<boolean> {
  try { await action(); return false; }
  catch (error) { return error instanceof StudioDeliveryRefused && error.code === code; }
}

function deliveryPost(page: Page, resource: "links" | "exports") {
  return page.waitForResponse((response) => new URL(response.url()).pathname === `${root}/delivery/${resource}` && response.request().method() === "POST");
}

async function post(page: Page, path: string, body: unknown): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async ({ path, body }) => {
    const session = await (await fetch("/auth/session")).json() as { csrfToken: string };
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-csrf-token": session.csrfToken }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }, { path, body });
}

async function get(page: Page, path: string): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async (target) => {
    const response = await fetch(target);
    return { status: response.status, body: await response.json().catch(() => null) };
  }, path);
}

/** Snapshot this production's documents, including review versions, without counting sign-in writes. */
function productionDocuments(db: unknown, productionId: string): string {
  requireThat(db !== null && typeof db === "object" && "documents" in db && db.documents instanceof Map, "fixture database does not expose its documents");
  const documents: Map<string, unknown> = db.documents;
  const prefix = hostedProductionPath(ACCOUNT, productionId);
  return JSON.stringify([...documents.entries()].filter(([path]) => path === prefix || path.startsWith(`${prefix}/`)).sort(([a], [b]) => a.localeCompare(b)));
}

/** The challenge a prepare returned, or a refusal naming the step. */
function challengeOf(prepared: { status: number; body: unknown }, step: string): { challengeId: string; webAuthnChallenge: string } {
  const body = prepared.body as { challengeId?: unknown; webAuthnChallenge?: unknown };
  requireThat(prepared.status === 200 && typeof body.challengeId === "string" && typeof body.webAuthnChallenge === "string", `${step}: HTTP ${prepared.status} ${JSON.stringify(prepared.body)}`);
  return { challengeId: body.challengeId, webAuthnChallenge: body.webAuthnChallenge };
}

/** Polls the latest work of one kind until it is a new record that finished, or the deadline passes. */
async function finishedWork<T extends { workId: string; state: string }>(read: () => Promise<T | null>, previous: string | null, step: string): Promise<T & { state: "finished" }> {
  const end = Date.now() + WAIT_MS;
  let work = await read();
  while ((!work || work.workId === previous || work.state === "queued" || work.state === "running") && Date.now() < end) {
    await Bun.sleep(200);
    work = await read();
  }
  requireThat(work && work.workId !== previous && work.state === "finished", `${step} did not finish: ${JSON.stringify(work)}`);
  return work as T & { state: "finished" };
}

const shortId = (id: string): string => id.replace(/^(?:dw_|rm_|unit-)/, "").slice(0, 12);

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean, step: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  let value = await read();
  while (!ready(value) && Date.now() < deadline) {
    await Bun.sleep(200);
    value = await read();
  }
  requireThat(ready(value), `${step}: ${JSON.stringify(value)}`);
  return value;
}

async function within<T>(promise: Promise<T>, step: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timeout = setTimeout(() => expired.reject(new Error(`${step} timed out`)), WAIT_MS);
  try {
    return await Promise.race([promise, expired.promise]);
  } finally {
    clearTimeout(timeout);
  }
}

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];
  const db = new ArchiveResumeObserver();
  const world = await seedDeliveryCut(db);
  const claimArrived = Promise.withResolvers<string>();
  const claimRelease = Promise.withResolvers<void>();
  const claimRefused = Promise.withResolvers<unknown>();
  const lateClaimLost = Promise.withResolvers<unknown>();
  let clockOffset = 0;
  let faultNextCaption = false;
  let holdNextPackage = false;
  let heldWorkId: string | null = null;
  let expiredWorkId: string | null = null;
  let lateRunReleased = false;
  let journalDelivery = true;
  let crashBarrier: Barrier | undefined;
  await db.transaction(async (tx) => {
    writeIdentity(tx, EMAIL, ACCOUNT, Date.now());
    tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    tx.set(STUDIO_WRITER_ATTESTATION_PATH, simulatedWriterAttestation(STUDIO_LOCAL_DATABASE_IDENTITY, LOCAL_SOURCE_REVISION));
  });
  const local = await startStudioLocalStack({
    db, accounts: [EMAIL, STRANGER], clock: { now: () => Date.now() + clockOffset },
    wireFakes: stack.providers.wireFakes, providerIo: stack.providers.io,
    pricing: stack.providers.pricing, providerAffiliates: stack.providers.affiliates, inspectionSpawn: stack.speech.spawn,
    holdAttestationPublicKey: PROOF_ATTESTATION_PUBLIC_KEY, imageDigest: PROOF_IMAGE_DIGEST, rolloutId: PROOF_ROLLOUT_ID,
    testOnlyDelivery: {
      get deliverJournal() { return journalDelivery; },
      putFault: ({ mediaType }) => {
        if (faultNextCaption && mediaType === "text/vtt") {
          faultNextCaption = false;
          return new Error("injected caption storage failure");
        }
        return null;
      },
      beforeClaim: async (target) => {
        if (!holdNextPackage) return;
        const packageWork = await readLatestStudioDeliveryWork(db, ADDRESS, "package");
        if (packageWork?.workId !== target.workId) return;
        holdNextPackage = false;
        heldWorkId = target.workId;
        claimArrived.resolve(target.workId);
        await claimRelease.promise;
      },
      onRunError: (target, error) => {
        if (target.workId === heldWorkId && error instanceof StudioWorkStopped) claimRefused.resolve(error);
        if (lateRunReleased && target.workId === expiredWorkId && error instanceof StudioDeliveryClaimLost) lateClaimLost.resolve(error);
      },
    },
  });
  const restore = local.setRelease(world.release);
  let session: BrowserSession | undefined;
  const actor = { kind: "person" as const, accountId: ACCOUNT };
  const layer = { kind: "production" as const, productionId: ADDRESS.productionId };
  try {
    session = await openBrowserSession();
    const page = session.page;
    await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
    await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
    await page.fill("#email", EMAIL);
    await page.click('form[data-action="send-code"] button[type="submit"]');
    await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
    const message = local.resend.messages().findLast((entry) => entry.to === EMAIL);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    requireThat(code, "delivery fixture sign-in code was not captured");
    await page.fill("#code", code);
    await page.click('form[data-action="sign-in"] button[type="submit"]');
    await page.waitForURL(/\/account\/passkey(?:\?.*)?$/);
    const credential = await addVirtualPasskey(page);

    // An import is read-only: neither HTTP method may prepare a release or add review records.
    const imported = await writeImportedProduction(world.db, {
      owner: actor, title: "Imported delivery proof", media: null,
      records: [{
        name: "Brief", kind: "document", source: "proof/brief.json", recordedAt: "2026-10-02T09:00:00.000Z",
        mediaType: "application/json", bytes: null, sha256: "c".repeat(64), size: 20, content: { text: "Imported brief." },
        durationSeconds: null, summary: "The imported brief.", views: [{ stageId: "brief", blocks: [] }], acceptance: null, checks: [], costMicros: null
      }],
      state: {
        hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
        import: {
          source: { kind: "repository", path: "proof/delivery-import", revision: "a".repeat(40) },
          sourceDigest: `sha256:${"b".repeat(64)}`, importedAt: "2026-11-14T10:00:00.000Z",
          importedBy: { kind: "system", component: "import" }, importId: "imp-delivery-proof", costMicros: 0, costs: []
        },
        form: "film", story: "scripted fiction", medium: "picture", recordedAs: "Imported delivery proof",
      },
    }, { clock: () => Date.now(), dryRun: false });
    const importedRoot = `/api/studio/productions/${imported.productionId}`;
    const importedView = await stageJson<StudioStageView>(page, `${importedRoot}/stages/release`);
    const importedBefore = productionDocuments(world.db, imported.productionId);
    const importedGet = await get(page, `${importedRoot}/stages/release/calls/prepare`);
    const importedPost = await post(page, `${importedRoot}/stages/release/calls/prepare`, { viewDigest: importedView.viewDigest, call: "accept", tz: "UTC" });
    requireThat(importedGet.status === 405 && JSON.stringify(importedGet.body).includes("method_not_allowed") && importedPost.status === 404 && JSON.stringify(importedPost.body).includes("not_found"), `unexpected import release prepare response: ${JSON.stringify({ importedGet, importedPost })}`);
    requireThat(productionDocuments(world.db, imported.productionId) === importedBefore, "import release prepare changed production documents");
    lines.push(`import release prepare refused: GET HTTP ${importedGet.status} ${JSON.stringify(importedGet.body)}; POST HTTP ${importedPost.status} ${JSON.stringify(importedPost.body)}; production documents unchanged`);

    // A stranger has a separate session and cannot prepare against the owner's production.
    const ownerView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const browser = page.context().browser();
    requireThat(browser, "proof browser is unavailable");
    const strangerContext = await browser.newContext();
    try {
      const stranger = await strangerContext.newPage();
      await stranger.goto(`${local.origin}/signin`, { waitUntil: "load" });
      await stranger.waitForSelector('main[data-screen="signin"][data-ready="true"]');
      await stranger.fill("#email", STRANGER);
      await stranger.click('form[data-action="send-code"] button[type="submit"]');
      await stranger.waitForSelector('form[data-action="sign-in"]:not([hidden])');
      const strangerMessage = local.resend.messages().findLast((entry) => entry.to === STRANGER);
      const strangerCode = strangerMessage === undefined ? undefined : /\b(\d{8})\b/.exec(strangerMessage.text)?.[1];
      requireThat(strangerCode, "stranger sign-in code was not captured");
      await stranger.fill("#code", strangerCode);
      await stranger.click('form[data-action="sign-in"] button[type="submit"]');
      await stranger.waitForURL(/\/account\/passkey(?:\?.*)?$/);
      const ownerBefore = productionDocuments(world.db, ADDRESS.productionId);
      const denied = await post(stranger, `${root}/stages/release/calls/prepare`, { viewDigest: ownerView.viewDigest, call: "accept", tz: "UTC" });
      requireThat(denied.status === 404 && JSON.stringify(denied.body).includes("not_found"), `stranger release prepare was not hidden: ${JSON.stringify(denied)}`);
      requireThat(productionDocuments(world.db, ADDRESS.productionId) === ownerBefore, "stranger release prepare changed production documents");
      lines.push(`stranger release prepare refused: HTTP ${denied.status} ${JSON.stringify(denied.body)}; production documents unchanged`);
    } finally {
      await strangerContext.close();
    }

    // A screener is invited through the real flow but cannot make the owner's release decision: the service refuses a member's
    // prepare on Release as not_eligible (member refusals, S0), before the view, the price or the handler.
    const screener = await inviteAndSignIn({ ...stack, session, local, productionId: ADDRESS.productionId }, "screener");
    try {
      const ownerBefore = productionDocuments(world.db, ADDRESS.productionId);
      const denied = await post(screener.session.page, `${root}/stages/release/calls/prepare`, { viewDigest: ownerView.viewDigest, call: "accept", tz: "UTC" });
      requireThat(denied.status === 403 && JSON.stringify(denied.body).includes("not_eligible"), `screener release prepare was not refused as not_eligible: ${JSON.stringify(denied)}`);
      requireThat(productionDocuments(world.db, ADDRESS.productionId) === ownerBefore, "screener release prepare changed production documents");
      requireLoopbackOnly({ session: screener.session, local });
      lines.push(`screener release prepare refused: HTTP ${denied.status} ${JSON.stringify(denied.body)}; production documents unchanged`);
    } finally {
      await screener.session.close();
    }

    // No release means no link, both on the real screen and at its API.
    const beforeDestinations = await stageJson<StudioStageView>(page, `${root}/stages/destinations?tz=UTC`);
    await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/destinations`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
    requireThat((await page.locator(".delivery-area").innerText()).includes("Nothing is released yet. Links can be made once Release is accepted.")
      && await page.locator('[data-action="get-link"], .delivery-links').count() === 0, "unreleased Destinations offered a link or omitted the release sentence");
    const beforeLinkDocuments = productionDocuments(db, ADDRESS.productionId);
    const prematureLink = await post(page, `${root}/delivery/links`, { stageId: "destinations", viewDigest: beforeDestinations.viewDigest, file: "master:16x9", tz: "UTC" });
    requireThat(prematureLink.status === 409 && isError(prematureLink.body, "not_released")
      && productionDocuments(db, ADDRESS.productionId) === beforeLinkDocuments, `unreleased link was not refused without a write: ${JSON.stringify(prematureLink)}`);
    lines.push("link refused before release: not_released; no production documents changed");
    // Early refusal: Release before the handoff is packed.
    const releaseBefore = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const before = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseBefore.viewDigest, call: "accept", tz: "UTC" });
    requireThat(before.status !== 200, `release before packing was accepted: ${JSON.stringify(before)}`);
    lines.push(`release before package refused: HTTP ${before.status} ${JSON.stringify(before.body)}`);

    // Masters: picture, mix and titles accepted, programs and specifications written, the assembly checks run, Master format accepted.
    for (const id of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, id);
    const program = await writeDeliveryFixturePrograms(world, local);
    await writeDeliveryFixtureSpecifications(world);
    await runGate(world.db, world.release, CUT_UNIT, "assembly", "instrument");
    await runGate(world.db, world.release, CUT_UNIT, "assembly", "agent");
    faultNextCaption = true;
    const format = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
    const accepted = await post(page, `${root}/stages/master-spec/calls`, { viewDigest: format.viewDigest, call: "accept", tz: "UTC" });
    requireThat(accepted.status === 200, `Master format accept: HTTP ${accepted.status} ${JSON.stringify(accepted.body)}`);
    lines.push(`master format accepted: 2 formats, fixture program ${program.frames} frames at ${program.fps} fps`);
    const failed = await waitFor(() => readLatestStudioDeliveryWork(db, ADDRESS, "masters"), (work) => work?.state === "failed", "masters failure");
    requireThat(failed?.failure?.code === "store_failed" && failed.failure.deliverableId === "16x9" && failed.attempt === 1 && !faultNextCaption, `unexpected masters failure: ${JSON.stringify(failed)}`);
    const firstMaster = await readStudioArtifact(db, { ...ADDRESS, artifactId: "master/16x9" });
    requireThat(firstMaster !== null, "caption failure did not retain master/16x9");
    const failedFormat = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
    const failedLine = "The master could not be made. The studio could not store a file.";
    requireThat(JSON.stringify(failedFormat.made).includes(failedLine) && failedFormat.delivery?.again?.line === failedLine && failedFormat.delivery.again.workId === failed.workId, `Master format did not offer the failed work: ${JSON.stringify(failedFormat)}`);
    lines.push(`masters failed: store_failed on the 16x9 captions after master/16x9 revision ${firstMaster.revision.revision} was written`);
    const retriedMasters = await post(page, `${root}/delivery/again`, { stageId: "master-spec", viewDigest: failedFormat.viewDigest, workId: failedFormat.delivery.again.workId });
    requireThat(retriedMasters.status === 200 && retriedMasters.body !== null && typeof retriedMasters.body === "object" && "workId" in retriedMasters.body && typeof retriedMasters.body.workId === "string", `Make again masters: ${JSON.stringify(retriedMasters)}`);
    const masters = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "masters"), failed.workId, "masters after Make again");
    requireThat(masters.attempt === 2 && retriedMasters.body.workId === masters.workId, `Make again did not create attempt 2: ${JSON.stringify(masters)}`);
    requireThat((await readStudioArtifact(db, { ...ADDRESS, artifactId: "master/16x9" }))?.revision.revision === firstMaster.revision.revision, "Make again created another master revision");
    lines.push(`make again: HTTP 200 (work ${shortId(masters.workId)}); masters made on attempt 2; master/16x9 still revision ${firstMaster.revision.revision}`);
    requireThat(masters.outputs?.kind === "masters", `masters have no outputs: ${JSON.stringify(masters)}`);
    lines.push(`masters made: ${JSON.stringify(masters.outputs.masters.map(({ deliverableId, facts }) => ({ deliverableId, facts })))}`);

    const nonce = randomUUID();
    const noteText = `l-deliv continuity note ${nonce}`;
    const answerText = `l-deliv continuity answer ${nonce}`;
    const continuity = await stageJson<StudioStageView>(page, `${root}/stages/continuity`);
    const note = await post(page, `${root}/stages/continuity/notes`, { viewDigest: continuity.viewDigest, body: noteText });
    requireThat(note.status === 200 && note.body !== null && typeof note.body === "object" && "noteId" in note.body && typeof note.body.noteId === "string", `Continuity note: ${JSON.stringify(note)}`);
    const continuityWithNote = await stageJson<StudioStageView>(page, `${root}/stages/continuity`);
    const answer = await post(page, `${root}/stages/continuity/notes/${encodeURIComponent(note.body.noteId)}/answer`, { viewDigest: continuityWithNote.viewDigest, body: answerText });
    requireThat(answer.status === 200, `Continuity answer: ${JSON.stringify(answer)}`);

    const qcVersion = await requestDeliveryFixtureQcCopy(world, local);
    const qcCopy = await waitFor(() => studioReviewMediaFor(db, ADDRESS, "qc", qcVersion),
      (copy) => copy?.state.state === "finished" || copy?.state.state === "failed", "Final checks review copy");
    requireThat(qcCopy?.state.state === "finished", `Final checks review copy failed: ${JSON.stringify(qcCopy?.state)}`);

    // Settle the fixture's fake-provider invoices in seedDeliveryCut, then drain actual continuation roots.
    const runtime = { ...studioRuntimeOf(local.deps), release: world.release };
    const worker = studioWorkRuntime(local.deps, runtime, { log: (message) => console.error(`l-deliv sweep: ${message}`) });
    await waitFor(async () => {
      await nudgeStudioWork(worker, ADDRESS, { budgetMs: 10_000 });
      const budget = await db.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
      return { budget, continuation: await readStudioContinuationState(db, ADDRESS) };
    }, (state) => state.budget?.reservedMicros === 0 && state.continuation.deliverable === 0, "fixture settlement and continuation drain");

    // Pause after the real Final checks call launches the package but before its claim.
    holdNextPackage = true;
    const qc = await stageJson<StudioStageView>(page, `${root}/stages/qc`);
    const qcAccepted = await post(page, `${root}/stages/qc/calls`, { viewDigest: qc.viewDigest, call: "accept", tz: "UTC" });
    requireThat(qcAccepted.status === 200, `Final checks accept: ${JSON.stringify(qcAccepted)}`);
    const oldWorkId = await within(claimArrived.promise, "first package launch");
    const queued = await waitFor(() => readLatestStudioDeliveryWork(db, ADDRESS, "package"),
      (work) => work?.workId === oldWorkId && work.state === "queued" && work.launchAccepted === true, "package launch acknowledgement");
    requireThat(queued !== null, "package launch has no work record");
    lines.push(`final checks accepted through the stage call route; package work ${shortId(oldWorkId)} launched and held before its claim`);
    const pause = await waitFor(async () => {
      const response = await post(page, `${root}/pause`, {});
      if (response.status === 409 && response.body !== null && typeof response.body === "object" && "error" in response.body && response.body.error === "busy") {
        await nudgeStudioWork(worker, ADDRESS, { budgetMs: 10_000 });
      }
      return response;
    }, (response) => response.status !== 409 || response.body === null || typeof response.body !== "object" || !("error" in response.body) || response.body.error !== "busy", "Pause");
    requireThat(pause.status === 200, `Pause: ${JSON.stringify(pause)}`);
    claimRelease.resolve();
    requireThat(await within(claimRefused.promise, "paused package claim") instanceof StudioWorkStopped, "the paused claim was not refused");
    const oldPath = `${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/deliveryWork/head/records/${oldWorkId}`;
    requireThat((await db.get<DeliveryWork>(oldPath))?.state === "queued", "the refused package claim changed the queued work");
    lines.push(`pause between launch and claim: HTTP 200; the held claim was refused and ${shortId(oldWorkId)} stayed queued`);
    const preview = await stageJson<StudioResumePage>(page, `${root}/resume`);
    requireThat(typeof preview.holdId === "string" && typeof preview.previewDigest === "string" && Array.isArray(preview.items)
      && preview.items.some((item) => item.kind === "continuation" && item.label === "Handoff: pack the handoff" && item.availability === "ready" && item.cost === "no_studio_charge"),
      `Resume omitted the package continuation: ${JSON.stringify(preview)}`);
    const resumed = await post(page, `${root}/resume`, { holdId: preview.holdId, previewDigest: preview.previewDigest });
    requireThat(resumed.status === 200, `Resume: ${JSON.stringify(resumed)}`);
    lines.push(`resume preview lists Handoff: pack the handoff (Next step, ready, no Studio spend); resume HTTP 200 for hold ${preview.holdId.slice(0, 8)}`);
    await nudgeStudioWork(worker, ADDRESS, { budgetMs: 10_000 });
    const packed = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "package"), oldWorkId, "package after Resume");
    requireThat(packed.epoch === preview.holdId && (await db.get<DeliveryWork>(oldPath))?.state === "superseded", `Resume did not hand off under the hold epoch: ${JSON.stringify(packed)}`);
    lines.push(`resume wake handed off: ${shortId(oldWorkId)} superseded, ${shortId(packed.workId)} finished under hold ${preview.holdId.slice(0, 8)}`);
    requireThat(packed.outputs?.kind === "package" && packed.outputs.gate?.result === "pass", `package check did not pass: ${JSON.stringify(packed.outputs)}`);
    lines.push(`handoff packed: delivery-manifest revision ${packed.outputs.manifest.revision}; package check passed`);
    // The invited approver and the owner are shown the Handoff's own review copy: it must exist and be finished before Release prepares.
    const finishPackageCopy = async (manifestRevision: number): Promise<void> => {
      const copyOf = () => studioReviewMediaFor(world.db, ADDRESS, "package", manifestRevision);
      const copyRequested = await copyOf();
      requireThat(copyRequested !== null, `the package review copy for manifest revision ${manifestRevision} was not requested`);
      if (runtime.media) await runStudioReviewMedia({ db: world.db, media: runtime.media }, ADDRESS, copyRequested.record.id, { runner: "l-deliv" });
      let copy = await copyOf();
      for (let i = 0; i < 900 && copy?.state.state !== "finished" && copy?.state.state !== "failed"; i++) {
        await Bun.sleep(200);
        copy = await copyOf();
      }
      requireThat(copy?.state.state === "finished", `the package review copy did not finish: ${JSON.stringify(copy?.state)}`);
      lines.push(`handoff review copy finished for manifest revision ${manifestRevision}`);
    };
    await finishPackageCopy(packed.outputs.manifest.revision);
    await acceptDeliveryFixtureStage(world, "package");

    const approver = await inviteAndSignIn({ ...stack, session, local, productionId: ADDRESS.productionId }, "approver");
    try {
      const timelinePath = `${root}/delivery/timeline/${packed.outputs.manifest.revision}`;
      const memberTimeline = await get(approver.session.page, timelinePath);
      const ownerTimeline = await get(page, timelinePath);
      const memberText = JSON.stringify(memberTimeline.body);
      const ownerText = JSON.stringify(ownerTimeline.body);
      requireThat(memberTimeline.status === 200 && ownerTimeline.status === 200
        && !/"color"\s*:\s*"RED"/.test(memberText) && !/"notes"\s*:/.test(memberText)
        && !memberText.includes(noteText) && !memberText.includes(answerText)
        && ownerText.includes(noteText) && ownerText.includes(answerText),
        `timeline disclosure mismatch: ${JSON.stringify({ memberTimeline, ownerTimeline })}`);
      requireLoopbackOnly({ session: approver.session, local });
      lines.push("approver timeline: HTTP 200, no RED marker, no notes metadata, neither continuity text; owner timeline carries both");
    } finally {
      await approver.session.close();
    }

    // Stale digest: the view read before the package was accepted is refused.
    const stale = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseBefore.viewDigest, call: "accept", tz: "UTC" });
    requireThat(stale.status === 409 && stale.body !== null && typeof stale.body === "object" && "error" in stale.body && stale.body.error === "view_changed", `stale release view was not refused: ${JSON.stringify(stale)}`);
    lines.push(`stale view refused: HTTP ${stale.status} view_changed`);

    // Positive release: a recorded voice grant covers the narrator's use, then the passkey decision.
    const grant: RightsRecord = {
      schemaVersion: 1, useId: "delivery-voice-grant", kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1",
      evidenceDigest: `sha256:${"a".repeat(64)}`, terms: { commercialUse: "allowed" }, recordedBy: actor, recordedAt: new Date(Date.now() - 1000).toISOString(),
      status: "active", withdrawnAt: null, withdrawnBy: null, cites: null
    };
    await recordStudioRights(world.db, ACCOUNT, layer, grant);
    const uncovered = await ensureStudioSpeakerVoiceUse(world.db, ADDRESS, { speakerId: "narrator", commercial: false, lineId: "l1" }, new Date().toISOString());
    requireThat(uncovered === null, `fixture voice grant did not cover its use: ${JSON.stringify(uncovered)}`);
    const releaseView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const prepared = challengeOf(await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseView.viewDigest, call: "accept", tz: "UTC" }), "release prepare");
    const request = { challengeId: prepared.challengeId, response: await assertPasskey(page, prepared.webAuthnChallenge) };
    const recorded = await post(page, `${root}/stages/release/calls/record`, request);
    requireThat(recorded.status === 200, `release record: HTTP ${recorded.status} ${JSON.stringify(recorded.body)}`);
    const first = await readStudioRelease(world.db, ADDRESS);
    const freeze = await world.db.get<{ decisionId: string }>(studioSharedFreezePath(ADDRESS));
    requireThat(first && freeze?.decisionId === first.decisionId, "release did not write its shared freeze");
    lines.push(`released with passkey ${credential}, decision ${first.decisionId}; freeze written`);

    // Recording the release queued one audit export. The delivery job reads the stored bytes itself, so it finishes, and a second build of the same state is the same file.
    const auditExport = await finishedWork(() => readLatestStudioDeliveryWork(world.db, ADDRESS, "export"), null, "the audit export of the release");
    const linkable = await stageJson<StudioStageView>(page, `${root}/stages/destinations`);
    const releasedDigests = (linkable.delivery?.files ?? []).map((file) => file.digest);
    // The fixture's earlier stages name files its bucket never held, so some are missing; what the release names must be stored, and nothing stored may differ from its digest.
    const exported = auditExport.outputs;
    requireThat(exported?.kind === "export" && exported.number === 1 && exported.check.files > 0 && releasedDigests.length > 0
      && exported.check.mismatched.length === 0 && releasedDigests.every((digest) => !exported.check.missing.includes(digest)),
      `the audit export did not find the released files: ${JSON.stringify(exported)}`);
    const rebuilt = await buildStudioAuditExport(world.db, ADDRESS, { release: world.release });
    requireThat(rebuilt.digest === exported.digest, `a second build of the same state is another file: ${rebuilt.digest} against ${exported.digest}`);
    requireThat(exported.check.missing.length > 0, "the fixture's never-stored media unexpectedly disappeared from the missing list");
    lines.push(`audit export 1: ${exported.check.missing.length} missing files, no mismatches; released files are stored and rebuild digest matches`);

    // A restored copy is read-only, including the imported production. Missing fixture media must remain missing.
    const media = local.deps.media;
    requireThat(media, "local media is unavailable");
    const storage = localStudioMediaStorage(media);
    requireThat(storage?.driver instanceof MemoryGcsStorageDriver, "local media has no in-memory bucket");
    const documents = db.exportDocuments();
    const restored = MemoryStateDatabase.fromDocuments(documents);
    const restoredBefore = JSON.stringify([...restored.exportDocuments()]);
    const accounts = [...documents.keys()].filter((path) => /^studioAccounts\/[^/]+$/.test(path)).map((path) => path.split("/")[1]!).sort();
    const drillLines: string[] = [];
    const drill = await runStudioRecoveryDrill({
      db: readOnlyStudioDatabase(restored),
      bytes: studioStoredBytesOf(storage.driver, storage.bucket),
      accounts: async (after, limit) => accounts.filter((id) => after === null || id > after).slice(0, limit),
      release: world.release, timeZone: "UTC", print: (line) => drillLines.push(line),
    });
    const missing = exported.check.missing;
    const listedMissing = missing.length <= 5 ? missing.join(", ") : `${missing.slice(0, 5).join(", ")} and ${missing.length - 5} more`;
    requireThat(!drill.ok && drill.failed === 1
      && drillLines.some((line) => line.includes("imported, not exported"))
      && drillLines.filter((line) => line.includes(": FAILED:")).length === 1
      && drillLines.includes(`STUDIO DRILL ${ADDRESS.productionId}: FAILED: ${missing.length} stored files are not in the bucket: ${listedMissing}`)
      && JSON.stringify([...restored.exportDocuments()]) === restoredBefore, `unexpected recovery drill: ${JSON.stringify({ drill, drillLines })}`);
    const restoredExport = await buildStudioAuditExport(readOnlyStudioDatabase(restored), ADDRESS, { release: world.release });
    requireThat(restoredExport.digest === exported.digest, `restored export changed: ${restoredExport.digest} != ${exported.digest}`);
    lines.push(`recovery drill: ${drill.records} records, ${drill.files} files; exactly ${missing.length} fixture files missing, restored export ${restoredExport.digest} unchanged`);

    // A link to the 16x9 master: the studio path answers 302 to the stack's own loopback address, and what that serves is the manifest's file.
    const master = linkable.delivery?.files.find((file) => file.key === "master:16x9");
    requireThat(master?.linkable === true, `the 16x9 master is not linkable after the release: ${JSON.stringify(linkable.delivery)}`);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: local.origin });
    await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/destinations`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
    const renderedZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    const renderedView = await stageJson<StudioStageView>(page, `${root}/stages/destinations?tz=${encodeURIComponent(renderedZone)}`);
    requireThat(renderedView.delivery?.owner, "Destinations has no owner delivery view");
    const handoffArtifact = await readStudioArtifact(db, { ...ADDRESS, artifactId: "delivery-manifest" });
    requireThat(handoffArtifact, "delivery manifest missing");
    const handoff = validateCurrentDeliveryManifest(handoffArtifact.content);
    requireThat(handoff.valid, "delivery manifest did not pass the current contract");
    const captured = new Map<string, { linkId: string; path: string; bytes: Buffer }>();
    for (const file of renderedView.delivery.files) {
      requireThat(file.linkable, `released file is not linkable: ${file.key}`);
      const row = page.locator(`.delivery-files > li[data-file="${file.key}"]`);
      const responsePromise = deliveryPost(page, "links");
      await row.locator('[data-action="get-link"]').click();
      const response = await responsePromise;
      const answer: unknown = await response.json();
      requireThat(response.status() === 200 && typeof answer === "object" && answer !== null
        && JSON.stringify(Object.keys(answer).sort()) === JSON.stringify(["expiresAt", "line", "linkId", "path"])
        && "linkId" in answer && typeof answer.linkId === "string"
        && "path" in answer && typeof answer.path === "string"
        && "expiresAt" in answer && typeof answer.expiresAt === "string"
        && "line" in answer && typeof answer.line === "string", `unexpected link response for ${file.key}: HTTP ${response.status()}`);
      const block = row.locator(`.delivery-link[data-link="${answer.linkId}"]`);
      requireThat((await block.innerText()).includes(answer.line), `${file.key} did not print its server line`);
      const anchor = block.locator('a[data-action="download"]');
      requireThat(await anchor.getAttribute("href") === answer.path && await anchor.getAttribute("rel") === "noreferrer"
        && await anchor.getAttribute("download") === null, `${file.key} did not expose the studio download path`);
      await block.locator('[data-action="copy-link"]').click();
      await block.getByText("Copied.", { exact: true }).waitFor();
      requireThat(await page.evaluate(() => navigator.clipboard.readText()) === `${local.origin}${answer.path}`
        && (await block.locator('[role="status"]').innerText()) === "Copied.", `${file.key} clipboard did not hold the studio path`);
      const [download] = await Promise.all([page.waitForEvent("download"), anchor.click()]);
      const stream = await download.createReadStream();
      requireThat(stream, `${file.key} produced no download stream`);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const link = await db.get<DeliveryLink>(studioDeliveryLinkRecordPath(ADDRESS, answer.linkId));
      requireThat(link && download.suggestedFilename() === link.file.filename && bytes.length === link.file.bytes
        && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === file.digest, `${file.key} download differs from its recorded file`);
      if (file.key === "handoff") {
        const archivePath = await download.path();
        requireThat(archivePath, "handoff download has no file");
        const check = await verifyTimelineArchive(archivePath);
        requireThat(check.valid && check.archiveDigest === file.digest && check.contentDigest === handoff.value.handoff.contentDigest, `handoff verification failed: ${JSON.stringify(check)}`);
        lines.push(`handoff link downloaded ${download.suggestedFilename()} and verifyTimelineArchive passed`);
      }
      captured.set(file.key, { linkId: answer.linkId, path: answer.path, bytes });
    }
    const masterLink = captured.get("master:16x9");
    requireThat(masterLink, "the browser did not make the master link");
    const linkPath = masterLink.path;
    const opened = await page.request.get(`${local.origin}${linkPath}`, { maxRedirects: 0 });
    const location = opened.headers()["location"];
    requireThat(opened.status() === 302 && location !== undefined && new URL(location).hostname === "127.0.0.1", `the link did not redirect to the loopback signer: HTTP ${opened.status()} ${location}`);
    const downloaded = Buffer.from(await (await fetch(location)).arrayBuffer());
    const downloadedDigest = `sha256:${createHash("sha256").update(downloaded).digest("hex")}`;
    requireThat(master.digest === downloadedDigest, `the link served other bytes than the release names: ${downloadedDigest} against ${master.digest}`);
    lines.push(`link to the 16x9 master downloaded ${downloaded.byteLength} bytes matching ${downloadedDigest}`);
    const exposed = await page.locator("main").evaluate((element) => `${element.textContent ?? ""}\n${Array.from(element.querySelectorAll("[href], [src]"), (node) => `${node.getAttribute("href") ?? ""} ${node.getAttribute("src") ?? ""}`).join("\n")}`);
    const signerAddress = new URL(location);
    requireThat(!exposed.includes(signerAddress.origin) && !exposed.includes(signerAddress.pathname)
      && !/X-Goog|generation=/.test(exposed), "a signer address or token appeared in Destinations");

    const stopTarget = [...captured.entries()].find(([key]) => key === "handoff");
    requireThat(stopTarget, "no second link is available for the stop proof");
    const [stopKey, stopLink] = stopTarget;
    await page.locator(`.delivery-link[data-link="${stopLink.linkId}"] [data-action="stop-link"]`).click();
    const stoppedItem = page.locator(`.delivery-links > li[data-link="${stopLink.linkId}"][data-link-state="stopped"]`);
    await stoppedItem.waitFor();
    requireThat(await stoppedItem.getAttribute("data-link-state") === "stopped" && (await stoppedItem.innerText()).includes("You stopped it at "), `stopped ${stopKey} was not shown in the list`);
    const stoppedRecord = await db.get<DeliveryLink>(studioDeliveryLinkRecordPath(ADDRESS, stopLink.linkId));
    const stopAgain = await post(page, `${root}/delivery/links/${stopLink.linkId}/stop`, {});
    requireThat(stoppedRecord?.revoked && typeof stopAgain.body === "object" && stopAgain.body !== null
      && "stoppedAt" in stopAgain.body && stopAgain.body.stoppedAt === stoppedRecord.revoked.at, "stop was not idempotent");
    const beforeOpenStopped = productionDocuments(db, ADDRESS.productionId);
    const stoppedPage = await page.request.get(`${local.origin}${stopLink.path}`, { headers: { accept: "text/html" }, maxRedirects: 0 });
    const stoppedHtml = await stoppedPage.text();
    requireThat(stoppedPage.status() === 410 && stoppedHtml.includes("This link has stopped working. Make a new one.")
      && stoppedHtml.includes(`/studio/${ADDRESS.productionId}/destinations`)
      && productionDocuments(db, ADDRESS.productionId) === beforeOpenStopped, "stopped link did not return its read-only 410 page");
    lines.push("stopped link answers 410 link_stopped; stop is idempotent and opening writes nothing");

    // The no-signer case uses the same in-process world, never a second server.
    const unsignedRuntime = { ...runtime, delivery: { ...runtime.delivery!, signer: null } };
    const unsignedView = await readStudioStageView(unsignedRuntime, ADDRESS, actor, "destinations", { reads: { release: world.release, agentGrants: await listAgentGrants({ db }, ACCOUNT) }, hasPasskey: true, timeZone: "UTC" });
    requireThat(unsignedView.delivery?.why === STUDIO_DELIVERY_NO_SIGNER_WHY && unsignedView.delivery.files.every((file) => !file.linkable)
      && await refuses("signer_unavailable", () => mintStudioDeliveryLink(unsignedRuntime, ADDRESS, { person: actor, fileKey: "master:16x9" }))
      && await refuses("signer_unavailable", () => openStudioDeliveryLink(unsignedRuntime, ADDRESS, { linkId: masterLink.linkId })), "no-signer view or refusal was wrong");
    lines.push("no signer: all files unlinkable; mint and open refused signer_unavailable");

    // A real invited delegate sees the two server sentences, not owner controls.
    const member = await inviteAndSignIn({ ...stack, session, local, accountId: ACCOUNT, productionId: ADDRESS.productionId }, "delegate");
    try {
      for (const stage of ["destinations", "archive"] as const) {
        await member.session.page.goto(`${local.origin}/studio/${ADDRESS.productionId}/${stage}`, { waitUntil: "load" });
        await member.session.page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
        const area = member.session.page.locator(".delivery-area");
        requireThat((await area.innerText()).includes(STUDIO_DELIVERY_MEMBER_WHY[stage])
          && await area.locator("button, a, .delivery-files, .delivery-links").count() === 0, `member ${stage} exposed owner controls`);
      }
      const memberPage = member.session.page;
      const denialRequests = [
        await post(memberPage, `${root}/delivery/links`, { stageId: "destinations", viewDigest: linkable.viewDigest, file: "master:16x9", tz: "UTC" }),
        await post(memberPage, `${root}/delivery/links/${masterLink.linkId}/stop`, {}),
        await post(memberPage, `${root}/delivery/exports`, { viewDigest: linkable.viewDigest, tz: "UTC" }),
        await get(memberPage, masterLink.path),
      ];
      requireThat(denialRequests.every((denied) => denied.status === 403), `member delivery request was not forbidden: ${JSON.stringify(denialRequests)}`);
      requireLoopbackOnly({ session: member.session, local });
      lines.push("member: only member sentences, no owner controls; all four delivery requests refused");
    } finally {
      await member.session.close();
    }

    // Archive export 1 records the real missing fixture files rather than a false all-clear.
    await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/archive`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
    const archiveView = await stageJson<StudioStageView>(page, `${root}/stages/archive?tz=${encodeURIComponent(renderedZone)}`);
    const archiveOne = archiveView.delivery?.archive?.exports.find((entry) => entry.number === 1);
    requireThat(archiveOne && archiveView.status.word === "Failed", `missing fixture files did not fail Archive: ${JSON.stringify(archiveView.status)}`);
    const archiveRow = page.locator('li[data-export="1"]');
    requireThat((await archiveRow.innerText()).includes(archiveOne.checkLine ?? archiveOne.digestLine), "Archive omitted the server's digest check line");
    requireThat("blocks" in archiveView.made, "Archive has no ledger blocks");
    const ledgerBlock = archiveView.made.blocks.find((block) => block.type === "archive");
    requireThat(ledgerBlock?.type === "archive" && await page.locator(".scrolltable table.ledger tbody tr").count() === ledgerBlock.rows.length, "Archive ledger rows differ from its view");

    const oldArchiveUtc = await stageJson<StudioStageView>(page, `${root}/stages/archive?tz=UTC`);
    const exportResponse = deliveryPost(page, "exports");
    await page.locator('[data-action="make-export"]').click();
    requireThat((await exportResponse).status() === 200, "requesting audit export 2 failed");
    const exportTwo = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "export"), auditExport.workId, "audit export 2");
    requireThat(exportTwo.outputs?.kind === "export" && exportTwo.outputs.number === 2, "the on-request export was not number 2");
    const staleExport = await post(page, `${root}/delivery/exports`, { viewDigest: oldArchiveUtc.viewDigest, tz: "UTC" });
    const staleArchiveLink = await post(page, `${root}/delivery/links`, { stageId: "archive", viewDigest: oldArchiveUtc.viewDigest, file: `export:${auditExport.workId}`, tz: "UTC" });
    requireThat(staleExport.status === 409 && isError(staleExport.body, "view_changed")
      && staleArchiveLink.status === 409 && isError(staleArchiveLink.body, "view_changed"), "old Archive digest did not refuse both requests");
    await page.reload({ waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
    const exportRow = page.locator('li[data-export="2"]');
    const exportMintResponse = deliveryPost(page, "links");
    await exportRow.locator('[data-action="get-link"]').click();
    const exportMint = await exportMintResponse;
    const exportAnswer: unknown = await exportMint.json();
    requireThat(exportMint.status() === 200 && typeof exportAnswer === "object" && exportAnswer !== null
      && "linkId" in exportAnswer && typeof exportAnswer.linkId === "string"
      && "line" in exportAnswer && typeof exportAnswer.line === "string", `unexpected export link response: HTTP ${exportMint.status()}`);
    const exportLink = exportRow.locator(`.delivery-link[data-link="${exportAnswer.linkId}"]`);
    requireThat(await exportLink.locator(".delivery-made").innerText() === exportAnswer.line, "export link did not print its server line");
    const [exportDownload] = await Promise.all([page.waitForEvent("download"), exportLink.locator('[data-action="download"]').click()]);
    const exportStream = await exportDownload.createReadStream();
    requireThat(exportStream, "audit export download has no stream");
    const exportChunks: Buffer[] = [];
    for await (const chunk of exportStream) exportChunks.push(Buffer.from(chunk));
    const exportBytes = Buffer.concat(exportChunks);
    const exportText = exportBytes.toString("utf8");
    const exportValue = validateAuditExport(JSON.parse(exportText));
    requireThat(`sha256:${createHash("sha256").update(exportBytes).digest("hex")}` === exportTwo.outputs.digest
      && exportValue.valid && [...captured.values()].every((link) => JSON.stringify(exportValue.value.delivery.links).includes(link.linkId))
      && !/https?:\/\/|X-Goog|generation=/.test(exportText), "export bytes, links, or credential safety did not match");
    lines.push("audit export 2: browser requested and downloaded a valid export containing the link records; stale Archive requests refused");

    // Corrupt only one object in the lane's bucket, then restore its bytes even if an assertion fails.
    const sidecar = renderedView.delivery.files.find((file) => /^(captions|transcript|chapters):/.test(file.key));
    requireThat(sidecar, "the released fixture has no sidecar for the mismatch proof");
    const sidecarLink = captured.get(sidecar.key);
    const sidecarPath = studioStoredObjectPath(sidecar.digest);
    requireThat(sidecarLink && sidecarPath, "sidecar link or object path is missing");
    const markerPath = `${sidecarPath}.meta.json`;
    const original = await storage.driver.download(storage.bucket, sidecarPath);
    const marker = await storage.driver.stat(storage.bucket, markerPath);
    requireThat(original && original.bytes.length > 0 && original.metadata.contentType && marker, "sidecar object or marker is missing");
    const file = { digest: sidecar.digest, bytes: original.bytes.length, mediaType: original.metadata.contentType };
    const corrupt = Uint8Array.from(original.bytes);
    corrupt[0] = corrupt[0]! ^ 1;
    const corrupted = await storage.driver.upload(storage.bucket, sidecarPath, corrupt, {
      contentType: file.mediaType, metadata: original.metadata.metadata, precondition: { ifGenerationMatch: original.metadata.generation },
    });
    try {
      await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/destinations`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
      const sidecarRow = page.locator(`.delivery-files > li[data-file="${sidecar.key}"]`);
      const refusalResponse = deliveryPost(page, "links");
      await sidecarRow.locator('[data-action="get-link"]').click();
      const refusedResponse = await refusalResponse;
      const refusedBody: unknown = await refusedResponse.json();
      requireThat(refusedResponse.status() === 409 && isError(refusedBody, "file_unverified")
        && await sidecarRow.locator('p.call-alert[role="alert"]').innerText() === "That file does not match its digest, so no link was made.", "corrupt sidecar did not show its refusal inline");
      await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/archive`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
      const makeThird = deliveryPost(page, "exports");
      await page.locator('[data-action="make-export"]').click();
      requireThat((await makeThird).status() === 200, "requesting audit export 3 failed");
      const exportThree = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "export"), exportTwo.workId, "audit export 3");
      requireThat(exportThree.outputs?.kind === "export" && exportThree.outputs.number === 3
        && exportThree.outputs.check.mismatched.length === 1 && exportThree.outputs.check.mismatched[0] === sidecar.digest
        && JSON.stringify(exportThree.outputs.check.missing) === JSON.stringify(exported.check.missing), "export 3 did not identify precisely the corrupt sidecar and known missing files");
      const mismatchView = await stageJson<StudioStageView>(page, `${root}/stages/archive?tz=${encodeURIComponent(renderedZone)}`);
      const third = mismatchView.delivery?.archive?.exports.find((entry) => entry.number === 3);
      const ledgerRow = ledgerBlock.rows.find((row) => row.digest === sidecar.digest.replace(/^sha256:/, "").slice(0, 12));
      const firstFailure = ledgerRow ? `${ledgerRow.record}, version ${ledgerRow.version}` : sidecar.digest.replace(/^sha256:/, "").slice(0, 12);
      requireThat(third?.checkLine && third.checkLine.split(": ")[1]?.startsWith(firstFailure)
        && mismatchView.status.word === "Failed", "mismatched export did not name the corrupt file first");
      await page.reload({ waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
      requireThat((await page.locator('li[data-export="3"]').innerText()).includes(third.checkLine), "export 3 did not show its check line");
    } finally {
      // A replacement gets a new timestamp. Only the original fixture marker is stale;
      // let the immutable store hash the restored bytes and create its own new marker.
      const replacement = await storage.driver.upload(storage.bucket, sidecarPath, original.bytes, {
        contentType: file.mediaType, metadata: original.metadata.metadata, precondition: { ifGenerationMatch: corrupted.generation },
      });
      requireThat(replacement.generation !== original.metadata.generation, "the sidecar generation did not change");
      requireThat(await storage.driver.delete(storage.bucket, markerPath, { precondition: { ifGenerationMatch: marker.generation } }), "the fixture marker was not replaced");
      requireThat(await media.store.staging?.stored(file), "the immutable store rejected the restored sidecar");
    }
    const oldSidecar = await get(page, sidecarLink.path);
    requireThat(oldSidecar.status === 409 && isError(oldSidecar.body, "file_unverified"), "restored sidecar made its old-generation link valid");
    lines.push("mismatched sidecar: inline refusal and export 3 mismatch; restored bytes leave the old-generation link unverified");

    const inspection = world.release.instruments["package-inspection"];
    requireThat(inspection !== undefined, "package-inspection release entry is missing");
    const movedRelease = {
      ...world.release, instruments: {
        ...world.release.instruments,
        "package-inspection": { ...inspection, implementationDigest: studioDigest("l-deliv changed package inspection") }
      }
    };
    const restoreMovedRelease = local.setRelease(movedRelease);
    try {
      const movedView = await readStudioProductionView(db, ADDRESS, movedRelease);
      const destination = await stageJson<StudioStageView>(page, `${root}/stages/destinations`);
      const releaseStage = await stageJson<StudioStageView>(page, `${root}/stages/release`);
      requireThat(!studioPackageCheckPassed(movedView) && await readStudioRelease(db, ADDRESS) !== null
        && await readCurrentStudioSharedFreeze(db, ADDRESS) !== null && (await loadStudioLayers(db, ADDRESS)).freeze !== null
        && destination.delivery?.release.current === true && destination.delivery.release.line.startsWith("Released by ")
        && releaseStage.status.word === "Accepted",
        `readers disagreed after the package pin changed: ${JSON.stringify({ destination: destination.delivery, releaseStatus: releaseStage.status })}`);
      lines.push("package check moved on unchanged inputs: the release stays current in every reader (release, freeze, layers, Destinations, Release stage)");
    } finally {
      restoreMovedRelease();
    }

    // Replay: the same record is refused, and a second prepare says the version is already released.
    const replay = await post(page, `${root}/stages/release/calls/record`, request);
    requireThat(replay.status !== 200, `release replay accepted: ${JSON.stringify(replay)}`);
    lines.push(`release replay refused: HTTP ${replay.status} ${JSON.stringify(replay.body)}`);
    const releasedView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const again = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releasedView.viewDigest, call: "accept", tz: "UTC" });
    requireThat(JSON.stringify(again.body).includes("This version is already released."), `second prepare was not refused as already released: ${JSON.stringify(again)}`);
    lines.push(`second prepare: HTTP ${again.status} ${JSON.stringify(again.body)}`);

    // Void: a master specification revision changes the master, and so the delivery manifest, so the released version is out of date.
    const specRevision = await reviseDeliveryMasterSpec(world, "16x9", (content) => {
      const spec = content as { loudness: { maxLoudnessRangeLu: number } };
      return { ...spec, loudness: { ...spec.loudness, maxLoudnessRangeLu: 5 } } as typeof content;
    });
    const reaccepted = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
    const acceptedAgain = await post(page, `${root}/stages/master-spec/calls`, { viewDigest: reaccepted.viewDigest, call: "accept", tz: "UTC" });
    requireThat(acceptedAgain.status === 200, `Master format accept after the revision: HTTP ${acceptedAgain.status} ${JSON.stringify(acceptedAgain.body)}`);
    const remasters = await finishedWork(() => readLatestStudioDeliveryWork(world.db, ADDRESS, "masters"), masters.workId, "masters after the master-spec revision");
    requireThat(remasters.outputs?.kind === "masters", "the rebuilt masters have no outputs");
    await advanceFinalLock(runtime, ADDRESS);
    // Observe the stage as well as the work record: the package started by the masters must finish without a re-drive.
    const packageDeadline = Date.now() + 55_000;
    let repackaged = await readLatestStudioDeliveryWork(world.db, ADDRESS, "package");
    let packageView = await stageJson<StudioStageView>(page, `${root}/stages/package`);
    while ((!repackaged || repackaged.workId === packed.workId || repackaged.state === "queued" || repackaged.state === "running" || packageView.status.word === "In progress") && Date.now() < packageDeadline) {
      await Bun.sleep(200);
      packageView = await stageJson<StudioStageView>(page, `${root}/stages/package`);
      repackaged = await readLatestStudioDeliveryWork(world.db, ADDRESS, "package");
    }
    requireThat(repackaged && repackaged.workId !== packed.workId && repackaged.state === "finished", `package did not promptly finish after masters: ${JSON.stringify({ repackaged, status: packageView.status })}`);
    requireThat(repackaged.outputs?.kind === "package" && repackaged.outputs.gate?.result === "pass", `the rebuilt package did not pass: ${JSON.stringify(repackaged.outputs)}`);
    await finishPackageCopy(repackaged.outputs.manifest.revision);
    await acceptDeliveryFixtureStage(world, "package");
    const voidDestination = await stageJson<StudioStageView>(page, `${root}/stages/destinations`);
    const outOf = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    requireThat(await readStudioRelease(db, ADDRESS) === null && await readCurrentStudioSharedFreeze(db, ADDRESS) === null
      && (await loadStudioLayers(db, ADDRESS)).freeze === null && voidDestination.delivery?.release.current === false
      && voidDestination.delivery.release.line.startsWith("The last release no longer holds") && outOf.status.word === "Out of date",
      `readers disagreed after the master specification changed: ${JSON.stringify({ destination: voidDestination.delivery, releaseStatus: outOf.status })}`);
    lines.push(`master-spec revision ${specRevision} voided the release in every reader: release null, freeze null, layers unfrozen, Destinations "The last release no longer holds", Release "Out of date"`);
    const voidLink = await post(page, `${root}/delivery/links`, { stageId: "destinations", viewDigest: voidDestination.viewDigest, file: "master:16x9", tz: "UTC" });
    requireThat(voidLink.status === 409 && isError(voidLink.body, "not_released"), `void release minted a new link: ${JSON.stringify(voidLink)}`);
    const beforeOpenOld = productionDocuments(db, ADDRESS.productionId);
    const oldLink = await page.request.get(`${local.origin}${masterLink.path}`, { maxRedirects: 0 });
    const oldLocation = oldLink.headers()["location"];
    requireThat(oldLink.status() === 302 && oldLocation && new URL(oldLocation).hostname === "127.0.0.1", "old link failed after void");
    requireThat(Buffer.from(await (await fetch(oldLocation)).arrayBuffer()).equals(masterLink.bytes)
      && productionDocuments(db, ADDRESS.productionId) === beforeOpenOld, "old link after void served different bytes or wrote documents");
    await page.goto(`${local.origin}/studio/${ADDRESS.productionId}/destinations`, { waitUntil: "load" });
    await page.waitForFunction(() => document.querySelector("main")?.dataset.ready === "true");
    const oldListItem = page.locator(`.delivery-links > li[data-link="${masterLink.linkId}"]`);
    requireThat(await oldListItem.getAttribute("data-link-state") === "live"
      && await oldListItem.locator('[data-action="download"]').getAttribute("href") === masterLink.path, "old live link was not offered after the void");
    lines.push(`void: new link refused not_released, old link still serves original bytes; Destinations digest ${beforeDestinations.viewDigest === linkable.viewDigest ? "did not move on release" : "moved on release"} and ${linkable.viewDigest === voidDestination.viewDigest ? "did not move on void" : "moved on void"}`);

    // Second version: ready to release again, the challenge is kept for the rights controls.
    const secondView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    requireThat(secondView.status.word === "Out of date" && secondView.call.kind === "decide" && secondView.call.accept.enabled && secondView.call.sendBack.enabled,
      `the rebuilt Release page did not offer its decision: ${JSON.stringify({ status: secondView.status, call: secondView.call })}`);
    lines.push("rebuilt Release page: label stays Out of date and the stage call state offers Release and Send back before any round is open");
    const secondPrepare = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: secondView.viewDigest, call: "accept", tz: "UTC" });
    const second = challengeOf(secondPrepare, "second version prepare");
    lines.push("second Release version: prepare accepted (challenge issued)");

    // Rights last: the grant is withdrawn after the prepare, so the record of that prepare is refused, and a new prepare is refused with the rights line.
    const heldAssertion = await assertPasskey(page, second.webAuthnChallenge);
    await world.db.transaction(async (tx) => {
      // A withdrawal keeps the grant as revision 1 and writes the withdrawn record beside it, as production-audio-rights.test.ts does.
      tx.set(studioRightsHistoryPath(ACCOUNT, layer, grant.useId, 1), grant);
      tx.set(studioRightsPath(ACCOUNT, layer, grant.useId), { ...grant, status: "withdrawn", withdrawnAt: new Date().toISOString(), withdrawnBy: actor });
    });
    const heldView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const heldPrepare = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: heldView.viewDigest, call: "accept", tz: "UTC" });
    requireThat(heldPrepare.status !== 200 && JSON.stringify(heldPrepare.body).includes("was withdrawn"), `a withdrawn grant did not refuse the prepare: ${JSON.stringify(heldPrepare)}`);
    const heldRecord = await post(page, `${root}/stages/release/calls/record`, { challengeId: second.challengeId, response: heldAssertion });
    requireThat(heldRecord.status !== 200, `a hold between prepare and record was accepted: ${JSON.stringify(heldRecord)}`);
    lines.push(`rights hold refused prepare: HTTP ${heldPrepare.status} ${JSON.stringify(heldPrepare.body)}; a hold between prepare and record refused at record: HTTP ${heldRecord.status} ${JSON.stringify(heldRecord.body)}`);

    // Hold the original package run just after its gate creation commit, then let a replacement reclaim its lease.
    const priorGateIds = new Set((await db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).map((action) => action.id));
    const crashMark = db.mark();
    crashBarrier = db.pauseAfterCommit((writes) => writes.some((write) => {
      if (write.kind !== "create" || write.value === null || typeof write.value !== "object" || !("payload" in write.value)) return false;
      const payload = write.value.payload;
      return payload !== null && typeof payload === "object" && "gate" in payload && payload.gate === "package";
    }));
    await reviseDeliveryMasterSpec(world, "16x9", (content) => {
      const spec = content as { loudness: { maxLoudnessRangeLu: number } };
      return { ...spec, loudness: { ...spec.loudness, maxLoudnessRangeLu: 4 } } as typeof content;
    });
    const lastFormat = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
    journalDelivery = false;
    const lastAccept = await post(page, `${root}/stages/master-spec/calls`, { viewDigest: lastFormat.viewDigest, call: "accept", tz: "UTC" });
    requireThat(lastAccept.status === 200, `Master format accept before crash: ${JSON.stringify(lastAccept)}`);
    const lastMasters = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "masters"), remasters.workId, "masters before package crash");
    requireThat(lastMasters.outputs?.kind === "masters", "the final masters have no outputs");
    // The masters job settled with the journal act and delivered nothing: the package is queued only by the sweep's journal recovery.
    const packageBeforeSweep = await readLatestStudioDeliveryWork(db, ADDRESS, "package");
    const withheld = Object.values((await readStudioActJournal(db, ADDRESS))?.entries ?? {}).find((entry) => entry.act.kind === "work_finished" && entry.act.workId === lastMasters.workId);
    requireThat(withheld !== undefined, `the settled masters ${shortId(lastMasters.workId)} left no work_finished journal act`);
    await Bun.sleep(1_000);
    requireThat((await readLatestStudioDeliveryWork(db, ADDRESS, "package"))?.workId === packageBeforeSweep?.workId, "the package was queued without the journal act being delivered");
    journalDelivery = true;
    await local.sweep();
    lines.push(`masters ${shortId(lastMasters.workId)} settled with its work_finished journal act and no delivery; the package was queued only after the sweep delivered it`);
    await within(crashBarrier.reached, "package gate creation");
    const stuck = await readLatestStudioDeliveryWork(db, ADDRESS, "package");
    const manifest = await readStudioArtifact(db, { ...ADDRESS, artifactId: "delivery-manifest" });
    requireThat(stuck?.state === "running" && manifest !== null, `the package did not stop after making its manifest: ${JSON.stringify(stuck)}`);
    expiredWorkId = stuck.workId;
    const copy = await studioReviewMediaFor(db, ADDRESS, "package", manifest.revision.revision);
    const newPackageGates = (await db.listActions(hostedAccountKey(ACCOUNT), ADDRESS.productionId)).filter((action) =>
      !priorGateIds.has(action.id) && action.payload !== null && typeof action.payload === "object" && !Array.isArray(action.payload) && action.payload.gate === "package");
    requireThat(copy !== null && newPackageGates.length === 1, `the stopped package did not create one review copy and gate: ${JSON.stringify(newPackageGates)}`);
    const gateId = newPackageGates[0]!.id;
    clockOffset += 16 * 60_000;
    const staleHandoff = await stageJson<StudioStageView>(page, `${root}/stages/package`);
    requireThat(staleHandoff.status.word === "Held" && staleHandoff.status.line === "The studio could not start making the handoff. Make again starts it."
      && staleHandoff.delivery?.again?.workId === stuck.workId, `expired handoff was not offered again: ${JSON.stringify(staleHandoff)}`);
    lines.push(`crash after the review copy and gate records: package work ${shortId(stuck.workId)} stopped after gate ${shortId(gateId)}; after its lease Handoff offered Make again`);
    const retriedPackage = await post(page, `${root}/delivery/again`, { stageId: "package", viewDigest: staleHandoff.viewDigest, workId: staleHandoff.delivery.again.workId });
    requireThat(retriedPackage.status === 200 && retriedPackage.body !== null && typeof retriedPackage.body === "object"
      && "workId" in retriedPackage.body && retriedPackage.body.workId === stuck.workId, `Make again did not reclaim the same work: ${JSON.stringify(retriedPackage)}`);
    const recovered = await finishedWork(() => readLatestStudioDeliveryWork(db, ADDRESS, "package"), null, "package after expired lease");
    requireThat(recovered.workId === stuck.workId && recovered.outputs?.kind === "package" && recovered.outputs.gate?.actionId === gateId
      && recovered.outputs.manifest.revision === manifest.revision.revision, `the reclaimed package did not reuse its gate and manifest: ${JSON.stringify(recovered)}`);
    const copyCreates = db.writesSince(crashMark).filter((write) => write.kind === "create"
      && /\/reviewMedia\/rm_[a-f0-9]+$/.test(write.path) && write.value !== null && typeof write.value === "object"
      && "stageId" in write.value && write.value.stageId === "package" && "version" in write.value && write.value.version === manifest.revision.revision);
    // A finished gate action leaves the outstanding list, so the creation log is the record of how many gates were made.
    const gateCreates = db.writesSince(crashMark).filter((write) => write.kind === "create" && write.value !== null && typeof write.value === "object" && !Array.isArray(write.value)
      && "payload" in write.value && write.value.payload !== null && typeof write.value.payload === "object" && !Array.isArray(write.value.payload) && "gate" in write.value.payload && write.value.payload.gate === "package");
    requireThat(copyCreates.length === 1, `the reclaimed package created ${copyCreates.length} review copy records for manifest revision ${manifest.revision.revision}: ${JSON.stringify(copyCreates.map((write) => write.path))}`);
    requireThat(gateCreates.length === 1 && (await db.get<Action>(hostedActionPath(ACCOUNT, gateId)))?.status === "succeeded", `the reclaimed package created another gate or left the gate unfinished: ${JSON.stringify(gateCreates.map((write) => write.path))}`);
    requireThat((await studioReviewMediaFor(db, ADDRESS, "package", manifest.revision.revision))?.record.id === copy.record.id, "the reclaimed package changed the review copy record");
    requireThat((await readStudioArtifact(db, { ...ADDRESS, artifactId: "delivery-manifest" }))?.revision.revision === manifest.revision.revision, "the reclaimed package wrote another manifest revision");
    lines.push(`make again on the handoff: HTTP 200 (same work ${shortId(stuck.workId)}); finished reusing review copy ${shortId(copy.record.id)} and gate ${shortId(gateId)}; manifest revision ${manifest.revision.revision} unchanged`);
    const recoveredSnapshot = JSON.stringify(await db.get<DeliveryWork>(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/deliveryWork/head/records/${stuck.workId}`));
    const gateSnapshot = JSON.stringify(await db.get<Action>(hostedActionPath(ACCOUNT, gateId)));
    lateRunReleased = true;
    crashBarrier.release();
    crashBarrier = undefined;
    requireThat(await within(lateClaimLost.promise, "late package run") instanceof StudioDeliveryClaimLost, "the late package run did not lose its claim");
    requireThat(JSON.stringify(await db.get<DeliveryWork>(`${hostedProductionPath(ACCOUNT, ADDRESS.productionId)}/deliveryWork/head/records/${stuck.workId}`)) === recoveredSnapshot
      && JSON.stringify(await db.get<Action>(hostedActionPath(ACCOUNT, gateId))) === gateSnapshot
      && (await studioReviewMediaFor(db, ADDRESS, "package", manifest.revision.revision))?.record.id === copy.record.id
      && (await readStudioArtifact(db, { ...ADDRESS, artifactId: "delivery-manifest" }))?.revision.revision === manifest.revision.revision,
      "the expired run changed the finished package");
    requireLoopbackOnly({ session, local });
    lines.push("the stopped run resumed late and wrote nothing");
    clockOffset += 61 * 60_000;
    const expired = await page.request.get(`${local.origin}${masterLink.path}`, { headers: { accept: "text/html" }, maxRedirects: 0 });
    requireThat(expired.status() === 410 && (await expired.text()).includes("This link has stopped working. Make a new one."), "old link did not expire");
    const expiredView = await stageJson<StudioStageView>(page, `${root}/stages/destinations?tz=UTC`);
    const expiredItem = expiredView.delivery?.links.find((item) => item.linkId === masterLink.linkId);
    requireThat(expiredItem?.state === "expired" && expiredItem.line.includes("It stopped working at "), `expired link was not listed: ${JSON.stringify(expiredItem)}`);
    lines.push("old link expired: HTTP 410 and expired line shown");
    return lines;
  } finally {
    claimRelease.resolve();
    crashBarrier?.release();
    await session?.close();
    restore();
    await local.close();
    await local.deps.media?.store.dispose?.();
  }
}
