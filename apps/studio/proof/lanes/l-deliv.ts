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

export const name = "l-deliv";
const EMAIL = "delivery-owner@baklot.test";
const STRANGER = "delivery-stranger@baklot.test";
const root = `/api/studio/productions/${ADDRESS.productionId}`;
const WAIT_MS = 180_000;

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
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
    requireThat(auditExport.outputs?.kind === "export" && auditExport.outputs.number === 1 && auditExport.outputs.check.files > 0 && releasedDigests.length > 0
      && auditExport.outputs.check.mismatched.length === 0 && releasedDigests.every((digest) => !auditExport.outputs.check.missing.includes(digest)),
      `the audit export did not find the released files: ${JSON.stringify(auditExport.outputs)}`);
    const rebuilt = await buildStudioAuditExport(world.db, ADDRESS, { release: world.release });
    requireThat(rebuilt.digest === auditExport.outputs.digest, `a second build of the same state is another file: ${rebuilt.digest} against ${auditExport.outputs.digest}`);
    lines.push("audit export 1 made for the release: no file differs from its digest and every released file is stored; same state, same digest");

    // A link to the 16x9 master: the studio path answers 302 to the stack's own loopback address, and what that serves is the manifest's file.
    const master = linkable.delivery?.files.find((file) => file.key === "master:16x9");
    requireThat(master?.linkable === true, `the 16x9 master is not linkable after the release: ${JSON.stringify(linkable.delivery)}`);
    const madeLink = await post(page, `${root}/delivery/links`, { stageId: "destinations", viewDigest: linkable.viewDigest, file: "master:16x9" });
    const linkPath = (madeLink.body as { path?: unknown }).path;
    requireThat(madeLink.status === 200 && typeof linkPath === "string", `the link was not made: HTTP ${madeLink.status} ${JSON.stringify(madeLink.body)}`);
    const opened = await page.request.get(`${local.origin}${linkPath}`, { maxRedirects: 0 });
    const location = opened.headers()["location"];
    requireThat(opened.status() === 302 && location !== undefined && new URL(location).hostname === "127.0.0.1", `the link did not redirect to the loopback signer: HTTP ${opened.status()} ${location}`);
    const downloaded = Buffer.from(await (await fetch(location)).arrayBuffer());
    const downloadedDigest = `sha256:${createHash("sha256").update(downloaded).digest("hex")}`;
    requireThat(master.digest === downloadedDigest, `the link served other bytes than the release names: ${downloadedDigest} against ${master.digest}`);
    lines.push(`link to the 16x9 master downloaded ${downloaded.byteLength} bytes matching ${downloadedDigest}`);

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
