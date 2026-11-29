import type { Page } from "playwright";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { readStudioRelease } from "../../../../packages/pipeline/src/hosted/studio/delivery/release.ts";
import { writeImportedProduction } from "../../../../packages/pipeline/src/hosted/studio/imported.ts";
import { hostedProductionPath } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioStageView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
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
import { startStudioLocalStack } from "../../server/local-stack.ts";
import { seedDeliveryCut, acceptDeliveryFixtureStage, reviseDeliveryMasterSpec, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "../fixtures/delivery-production.ts";
import type { LaneStack } from "../lanes.ts";
import { addVirtualPasskey, inviteAndSignIn } from "../review-helpers.ts";
import { assertPasskey } from "../browser.ts";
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

export async function run(stack: LaneStack): Promise<readonly string[]> {
  const lines: string[] = [];
  const world = await seedDeliveryCut();
  await world.db.transaction(async (tx) => writeIdentity(tx, EMAIL, ACCOUNT, Date.now()));
  const local = await startStudioLocalStack({ db: world.db, accounts: [EMAIL, STRANGER] });
  const restore = local.setRelease(world.release);
  const page = stack.session.page;
  const priorCookies = await page.context().cookies();
  const actor = { kind: "person" as const, accountId: ACCOUNT };
  const layer = { kind: "production" as const, productionId: ADDRESS.productionId };
  try {
    await page.context().clearCookies();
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
      records: [{ name: "Brief", kind: "document", source: "proof/brief.json", recordedAt: "2026-10-02T09:00:00.000Z",
        mediaType: "application/json", bytes: null, sha256: "c".repeat(64), size: 20, content: { text: "Imported brief." },
        durationSeconds: null, summary: "The imported brief.", views: [{ stageId: "brief", blocks: [] }], acceptance: null, checks: [], costMicros: null }],
      state: {
        hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
        import: { source: { kind: "repository", path: "proof/delivery-import", revision: "a".repeat(40) },
          sourceDigest: `sha256:${"b".repeat(64)}`, importedAt: "2026-11-14T10:00:00.000Z",
          importedBy: { kind: "system", component: "import" }, importId: "imp-delivery-proof", costMicros: 0, costs: [] },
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

    // A screener is invited through the real flow but cannot make the owner's release decision.
    const screener = await inviteAndSignIn({ ...stack, local, productionId: ADDRESS.productionId }, "screener");
    try {
      const ownerBefore = productionDocuments(world.db, ADDRESS.productionId);
      const denied = await post(screener.session.page, `${root}/stages/release/calls/prepare`, { viewDigest: ownerView.viewDigest, call: "accept", tz: "UTC" });
      requireThat(denied.status === 404 && JSON.stringify(denied.body).includes("not_found"), `screener release prepare was not hidden: ${JSON.stringify(denied)}`);
      requireThat(productionDocuments(world.db, ADDRESS.productionId) === ownerBefore, "screener release prepare changed production documents");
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
    const format = await stageJson<StudioStageView>(page, `${root}/stages/master-spec`);
    const accepted = await post(page, `${root}/stages/master-spec/calls`, { viewDigest: format.viewDigest, call: "accept", tz: "UTC" });
    requireThat(accepted.status === 200, `Master format accept: HTTP ${accepted.status} ${JSON.stringify(accepted.body)}`);
    lines.push(`master format accepted: 2 formats, fixture program ${program.frames} frames at ${program.fps} fps`);
    const masters = await finishedWork(() => readLatestStudioDeliveryWork(world.db, ADDRESS, "masters"), null, "masters");
    requireThat(masters.outputs?.kind === "masters", `masters have no outputs: ${JSON.stringify(masters)}`);
    lines.push(`masters made: ${JSON.stringify(masters.outputs.masters.map(({ deliverableId, facts }) => ({ deliverableId, facts })))}`);

    // Package: Final checks accepted, the handoff packed, the package check passed, Handoff accepted.
    await acceptDeliveryFixtureStage(world, "qc");
    const runtime = { ...studioRuntimeOf(local.deps), release: world.release };
    await advanceFinalLock(runtime, ADDRESS);
    await advanceStudioDeliveryWork(runtime, ADDRESS, { kind: "state", cause: "delivery-fixture-qc" });
    const packed = await finishedWork(() => readLatestStudioDeliveryWork(world.db, ADDRESS, "package"), null, "package");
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

    // Stale digest: the view read before the package was accepted is refused.
    const stale = await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseBefore.viewDigest, call: "accept", tz: "UTC" });
    requireThat(stale.status === 409 && stale.body !== null && typeof stale.body === "object" && "error" in stale.body && stale.body.error === "view_changed", `stale release view was not refused: ${JSON.stringify(stale)}`);
    lines.push(`stale view refused: HTTP ${stale.status} view_changed`);

    // Positive release: a recorded voice grant covers the narrator's use, then the passkey decision.
    const grant: RightsRecord = { schemaVersion: 1, useId: "delivery-voice-grant", kind: "voice", subject: "narrator", scope: "cue", scopeId: "l1",
      evidenceDigest: `sha256:${"a".repeat(64)}`, terms: { commercialUse: "allowed" }, recordedBy: actor, recordedAt: new Date(Date.now() - 1000).toISOString(),
      status: "active", withdrawnAt: null, withdrawnBy: null, cites: null };
    await recordStudioRights(world.db, ACCOUNT, layer, grant);
    const uncovered = await ensureStudioSpeakerVoiceUse(world.db, ADDRESS, { speakerId: "narrator", commercial: false, lineId: "l1" }, new Date().toISOString());
    requireThat(uncovered === null, `fixture voice grant did not cover its use: ${JSON.stringify(uncovered)}`);
    const releaseView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    const prepared = challengeOf(await post(page, `${root}/stages/release/calls/prepare`, { viewDigest: releaseView.viewDigest, call: "accept", tz: "UTC" }), "release prepare");
    const request = { challengeId: prepared.challengeId, response: await assertPasskey(page, prepared.webAuthnChallenge) };
    const recorded = await post(page, `${root}/stages/release/calls/record`, request);
    requireThat(recorded.status === 200, `release record: HTTP ${recorded.status} ${JSON.stringify(recorded.body)}`);
    const first = await readStudioRelease(world.db, ADDRESS, world.release);
    const freeze = await world.db.get<{ decisionId: string }>(studioSharedFreezePath(ADDRESS));
    requireThat(first && freeze?.decisionId === first.decisionId, "release did not write its shared freeze");
    lines.push(`released with passkey ${credential}, decision ${first.decisionId}; freeze written`);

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
    requireThat(await readStudioRelease(world.db, ADDRESS, world.release) === null, "the master-spec revision did not void the release");
    const outOf = await stageJson<StudioStageView>(page, `${root}/stages/release`);
    if (outOf.status.word !== "Out of date") {
      const direct = await readStudioStageView(runtime, ADDRESS, actor, "release", { reads: { release: world.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
      console.error(`readStudioStageView(release).status: ${JSON.stringify(direct.status)}`);
      throw new Error(`release after void did not read Out of date: ${JSON.stringify(outOf.status)}`);
    }
    lines.push(`master-spec revision ${specRevision} voided release ${first.decisionId}: masters and package rebuilt promptly, package accepted; Release status now reads "${outOf.status.word}"`);

    // Second version: ready to release again, the challenge is kept for the rights controls.
    const secondView = await stageJson<StudioStageView>(page, `${root}/stages/release`);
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
    return lines;
  } finally {
    await page.context().clearCookies();
    await page.context().addCookies(priorCookies);
    restore();
    await local.close();
    await local.deps.media?.store.dispose?.();
  }
}
