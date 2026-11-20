import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioInvitationPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, readStudioProductionView, recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { prepareStudioGreenlight, readStudioGreenlightView } from "../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { planStudioInvitation } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { createStudioMediaStore, studioMediaRef } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { loadStudioReviewState } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { gateReleaseFor } from "../../../packages/pipeline/test/studio/fixtures/synthetic-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { studioMediaRoutes } from "../server/routes/media.ts";
import { signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const OWNER = "review-controls-owner";
const SCREENER = "review-controls-screener";
const PERSON = { kind: "person" as const, accountId: OWNER };
const NOW = Date.UTC(2026, 10, 16, 12);
const clock = () => NOW;

describe("review controls", () => {
  test("a comment without a decision leaves the human gate pending, not approved", async () => {
    const db = new MemoryStateDatabase();
    const address = { accountId: OWNER, productionId: "review-controls-gate" };
    const release = gateReleaseFor(address.productionId);
    const deps = testDeps({ db, clock: { now: clock } });
    await signIn(deps, OWNER);
    const rt = { ...studioRuntimeOf(deps), release };
    await seedStudioStarter(db, address, PERSON, { clock });
    const compiled = await recompileStudioPlan(db, address, { clock });
    await ensureStudioTitle(db, address, "Review controls");
    expect(compiled.failures).toEqual([]);
    await startStudioIntent(db, address, { clock });
    for (const [gate, authority] of [["plan", "instrument"], ["plan", "agent"], ["board", "instrument"]] as const) {
      const queued = await enqueueStudioGateAction(db, address, { unit: INTENT_UNIT, gate, authority }, { clock, maxClockSkewMs: 1000, release });
      const lease = await new ProductionRepository(db, OWNER, { maxClockSkewMs: 1000, clock }).claim(address.productionId, queued.action.id, queued.production.revision, "runner", `claim-${queued.action.id}`, 60000);
      if (lease === null) throw new Error("gate fixture could not claim action");
      await finishStudioGateAction(db, address, { lease, expectedRevision: queued.production.revision, outcome: { result: "pass", evidenceId: queued.action.id, instrumentAvailable: true, detail: "control fixture" } }, { clock, maxClockSkewMs: 1000 });
    }
    const options = { reads: { release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
    const greenlight = await readStudioGreenlightView(db, address, release);
    if (!greenlight.ok) throw new Error(`greenlight fixture is not ready: ${JSON.stringify(greenlight.reasons)}`);
    await prepareStudioGreenlight(db, address, { actor: PERSON, release, viewingDigest: greenlight.digest }, { clock });
    await db.transaction(async (tx) => {
      tx.create(studioStageNotePath(address, "storyboard", "note_review_controls"), {
        schemaVersion: 1, id: "note_review_controls", productionId: address.productionId, stageId: "storyboard",
        madeOn: { version: null, bindingDigest: studioDigest({ artifacts: [], evidence: [] }) }, anchor: null,
        author: PERSON, body: "Review the timing.", createdAt: new Date(NOW).toISOString(),
      });
      tx.create(studioStageNotesHeadPath(address, "storyboard"), {
        format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: address.productionId, stageId: "storyboard",
        notes: [{ id: "note_review_controls", answer: false, withdrawal: false }],
      });
    });
    const stage = await readStudioStageView(rt, address, PERSON, "storyboard", options);
    expect(stage.notes).toHaveLength(1);
    expect(stage.notes[0]?.state).toBe("open");
    const reviews = await loadStudioReviewState(db, address);
    expect(reviews.versions.length).toBeGreaterThan(0);
    expect(reviews.versions.flatMap((entry) => entry.decisions)).toEqual([]);
    const production = await readStudioProductionView(db, address, release);
    const gate = production.evaluation?.graph.stations.find((station) => station.id === "intent")?.units.find((unit) => unit.id === INTENT_UNIT.id)?.gates.find((item) => item.id === "greenlight");
    expect(gate).toMatchObject({ status: "pending", reason: "Gate has not run" });
  });

  test("a reviewer cannot fetch media outside the versions in their scoped view", async () => {
    const directory = await mkdtemp(join(tmpdir(), "review-controls-media-"));
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db, clock: { now: clock } });
    const owner = await signIn(deps, OWNER);
    const reviewer = await signIn(deps, SCREENER);
    const baseRuntime = studioRuntimeOf(deps);
    const productionId = await seedStarterFixture(baseRuntime, OWNER, "Review controls", "review-controls-media");
    const address = { accountId: OWNER, productionId };
    const production = await db.get<Production>(hostedProductionPath(OWNER, productionId));
    if (production === null || typeof production.state !== "object" || production.state === null || Array.isArray(production.state) || typeof production.state.policyVersion !== "number") throw new Error("policy missing");
    const version = production.state.policyVersion;
    const policy = await db.get<StudioPolicySnapshot>(studioPolicyPath(OWNER, productionId, version));
    if (policy === null) throw new Error("policy missing");
    const invitation = planStudioInvitation({ address, owner: PERSON, ownerEmail: `${OWNER}@example.test`, email: `${SCREENER}@example.test`, role: "screener", accountId: SCREENER, policy, invitationId: "inv_review_controls", invitations: [], createdAt: new Date(NOW).toISOString() });
    await db.transaction(async (tx) => {
      tx.set(studioPolicyPath(OWNER, productionId, version), { ...policy, memberships: invitation.memberships });
      tx.create(studioInvitationPath(address, invitation.invitation.id), invitation.invitation);
      tx.create(studioMemberIndexPath(SCREENER), { format: "studio-member-v1", productions: [{ ownerAccountId: OWNER, productionId, invitationId: invitation.invitation.id, role: "screener" }] });
    });
    const store = createStudioMediaStore({ db, driver: new MemoryGcsStorageDriver(), bucket: "review-controls", cacheDir: directory, probe: async () => ({ durationSeconds: 1 }) });
    const rt = { ...baseRuntime, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } } };
    const descriptor = Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES, "screening")!;
    try {
      const media = await store.put({ ...address, unitId: "fixture", operation: "hidden-version" }, Buffer.from("private timeline"), "application/json");
      const ref = studioMediaRef({ productionId, stageId: "screening", artifactId: "fixture", revision: 1, digest: media.digest, kind: "timeline" });
      const player = { stageId: "screening" as const, title: "Review", focus: "review" as const, emphasize: [], shotDetails: false, range: null, current: 1, timelines: [{ version: 1, label: "One", otio: ref, media: {} }], pins: [], state: "missing" as const, line: "", records: [] };
      Object.defineProperty(STUDIO_STAGE_MODULES, "screening", { configurable: true, enumerable: true, writable: true, value: { ...STUDIO_STAGE_MODULES.screening, async made() { return { kind: "player", madeBy: { maker: { kind: "system", label: "Studio" }, at: new Date(NOW).toISOString() }, player, blocks: [] }; } } });
      const path = `/api/studio/productions/${productionId}/stages/screening/media/${media.digest.slice(7)}`;
      await withServer(deps, [studioMediaRoutes(rt)], async (port) => {
        const owned = await loopbackRequest(port, { method: "GET", path, headers: { cookie: owner.cookie, range: "bytes=0-5" } });
        expect(owned.status).toBe(206);
        expect(owned.body).toBe("privat");
        const denied = await loopbackRequest(port, { method: "GET", path, headers: { cookie: reviewer.cookie, range: "bytes=0-5" } });
        expect(denied.status).toBe(404);
        expect(JSON.parse(denied.body)).toEqual({ error: "not_found" });
      });
    } finally {
      Object.defineProperty(STUDIO_STAGE_MODULES, "screening", descriptor);
      await store.dispose?.();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
