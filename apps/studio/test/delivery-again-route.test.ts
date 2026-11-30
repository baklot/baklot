import { expect, test } from "bun:test";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { deliveryWorkId, type DeliveryWorkHead } from "../../../packages/core/src/studio/delivery-work.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { CUT_UNIT, studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, StudioDeliveryFailure } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { advanceFinalLock } from "../../../packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts";
import { writeImportedProduction, type ImportedProductionInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { lockStudioProduce, resolveStudioUnits } from "../../../packages/pipeline/src/hosted/studio/lock.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { ACCOUNT, ADDRESS, OPTIONS, clock, person, runGate } from "../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { acceptDeliveryFixtureStage, reviseDeliveryMasterSpec, seedDeliveryCut, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "../proof/fixtures/delivery-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { studioMasterToolOf } from "../server/delivery-jobs.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import { studioDeliveryRoutes } from "../server/routes/delivery.ts";
import { stageRoutes } from "../server/routes/stages.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const ORIGIN = "http://localhost:4317";
const importedState: ImportedProductionInput["state"] = {
  hostedAdmission: "imported-v1", stateFormat: "imported-state-v1",
  import: { source: { kind: "repository", path: "fixture/again", revision: "a".repeat(40) }, sourceDigest: `sha256:${"e".repeat(64)}`,
    importedAt: "2026-11-14T10:00:00.000Z", importedBy: { kind: "system", component: "import" }, importId: "imp-again", costMicros: 0, costs: [] },
  form: "film", story: "scripted fiction", medium: "picture", recordedAs: "A pilot",
};

test("Make again is owner-only, view-bound and idempotent on failed masters", async () => {
  const world = await seedDeliveryCut();
  const deps = testDeps({ db: world.db, clock: { now: clock } });
  const media = localStudioMediaRuntime(deps);
  const launches: string[] = [];
  try {
    for (const stage of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, stage);
    await writeDeliveryFixturePrograms(world, { deps: { media } } as never);
    await writeDeliveryFixtureSpecifications(world);
    await acceptDeliveryFixtureStage(world, "master-spec");
    const rt = { ...studioRuntimeOf(deps), release: world.release, media,
      delivery: { tool: null, signer: null, jobs: { start: async (input: { workId: string }) => { launches.push(input.workId); return true; } } } };
    const [failedId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "fixture" });
    if (!failedId) throw new Error("fixture did not queue masters");
    const failed = await runStudioDeliveryWork(rt, ADDRESS, failedId, { runner: "test", execute: {
      masters: async () => { throw new StudioDeliveryFailure("store_failed", "private engine detail"); },
      package: async () => { throw new Error("unexpected package"); },
    } });
    expect(failed.state).toBe("failed");
    const owner = await signIn(deps, ACCOUNT);
    const member = await signIn(deps, "acct_again_member");
    const other = await signIn(deps, "acct_again_other");
    await world.db.transaction(async (tx) => tx.set(studioInviteeIndexPath("acct_again_member@example.test"), { format: "studio-invitee-v1", entries: [] }));
    const imported = await writeImportedProduction(world.db, { owner: person(ACCOUNT), title: "Imported", state: importedState, records: [{ name: "Brief", sha256: "a".repeat(64), views: [{ stageId: "brief", blocks: [] }], kind: "document", source: "brief.json", recordedAt: "2026-10-02T09:00:00.000Z", mediaType: "application/json", bytes: null, size: 1, content: { text: "Brief" }, durationSeconds: null, summary: "Brief", acceptance: null, checks: [], costMicros: 0 }], media: null }, { clock, dryRun: false });
    await withServer(deps, [studioDeliveryRoutes(rt), stageRoutes(rt)], async (port) => {
      const base = `/api/studio/productions/${ADDRESS.productionId}`;
      const send = (session: SignedIn, body: unknown, id = ADDRESS.productionId, extra: Record<string, string> = {}) => {
        const bytes = Buffer.from(JSON.stringify(body));
        return loopbackRequest(port, { method: "POST", path: `/api/studio/productions/${id}/delivery/again`, body: bytes,
          headers: { origin: ORIGIN, cookie: session.cookie, "x-csrf-token": session.csrf, "content-type": "application/json", ...extra } });
      };
      const stage = async () => {
        const response = await loopbackRequest(port, { method: "GET", path: `${base}/stages/master-spec?tz=UTC`, headers: { cookie: owner.cookie } });
        expect(response.status).toBe(200);
        return JSON.parse(response.body);
      };
      const view = await stage();
      expect(view.delivery.again.kind).toBe("masters");
      expect(JSON.stringify(view.made)).toContain("The master could not be made. The studio could not store a file.");
      const body = { stageId: "master-spec", viewDigest: view.viewDigest, tz: "UTC" };
      const answer = async (session: SignedIn, data: unknown, id?: string, extra?: Record<string, string>) => {
        const reply = await send(session, data, id, extra);
        return [reply.status, JSON.parse(reply.body).error] as const;
      };
      expect(await answer(member, body)).toEqual([403, "not_an_owner"]);
      expect(await answer(other, body)).toEqual([404, "not_found"]);
      expect(await answer(owner, body, imported.productionId)).toEqual([404, "not_found"]);
      expect(await answer(owner, body, "not_a_production")).toEqual([404, "not_found"]);
      expect(await answer(owner, body, undefined, { authorization: "Bearer fake" })).toEqual([401, "bearer_refused"]);
      expect(await answer(owner, body, undefined, { origin: "https://other.example" })).toEqual([403, "origin_refused"]);
      expect(await answer(owner, body, undefined, { "x-csrf-token": "wrong" })).toEqual([403, "csrf_refused"]);
      await world.db.transaction(async (tx) => tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: ADDRESS.productionId, archivedAt: new Date(clock()).toISOString(), archivedBy: person(ACCOUNT) }] }));
      expect(await answer(owner, body)).toEqual([404, "not_found"]);
      await world.db.transaction(async (tx) => tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [] }));
      expect(await answer(owner, { ...body, extra: true })).toEqual([400, "invalid_body"]);
      expect(await answer(owner, { ...body, stageId: "archive" })).toEqual([400, "invalid_body"]);
      const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head/records/${failedId}`;
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "finished", failure: null, outputs: { kind: "masters", masters: [] }, finishedAt: new Date(clock()).toISOString() }));
      expect(await answer(owner, body)).toEqual([409, "nothing_to_make_again"]);
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "queued", failure: null, outputs: null, finishedAt: null, lease: null, runner: null, launchAccepted: false }));
      const staleMaster = await stage();
      expect(staleMaster.delivery.again.kind).toBe("masters");
      expect(JSON.stringify(staleMaster.made)).toContain("The studio could not start making the master. Make again starts it.");
      expect(staleMaster.viewDigest).toBe(view.viewDigest);
      const restarted = await send(owner, body);
      expect(restarted.status).toBe(200);
      expect(JSON.parse(restarted.body)).toEqual({ workId: failedId });
      expect((await world.db.get<DeliveryWorkHead>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`))?.workIds).toEqual([failedId]);
      expect(JSON.stringify((await stage()).made)).toContain("The master is being made.");
      await world.db.transaction(async (tx) => tx.set(path, failed));
      const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "03f16684-cb07-4897-82d8-0dbba29f369c", archivedAt: new Date(clock()).toISOString(), archivedBy: person(ACCOUNT), source: { kind: "pause_act", id: "pause" }, state: "held" };
      await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), hold));
      const paused = await send(owner, body);
      expect(paused.status).toBe(409);
      expect(JSON.parse(paused.body)).toMatchObject({ error: "production_paused", links: [{ text: "Review waiting work", path: `/studio/${ADDRESS.productionId}/resume` }] });
      await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { ...hold, state: "released", release: { previewDigest: studioDigest("reviewed"), at: new Date(clock()).toISOString(), by: person(ACCOUNT) }, wake: "done" }));
      const before = await stage();
      const retry = await send(owner, { ...body, viewDigest: before.viewDigest });
      expect(retry.status).toBe(200);
      const workId = JSON.parse(retry.body).workId;
      expect(JSON.parse(retry.body)).toEqual({ workId });
      expect(workId).toMatch(/^dw_[0-9a-f]{64}$/);
      expect(workId).not.toBe(failedId);
      const latest = await readLatestStudioDeliveryWork(world.db, ADDRESS, "masters");
      expect(latest).toMatchObject({ workId, state: "queued", attempt: 2, epoch: hold.holdId, startedBy: { kind: "again", person: person(ACCOUNT) } });
      const head = await world.db.get<{ workIds: string[] }>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`);
      expect(head?.workIds).toEqual([failedId, workId]);
      expect(launches).toEqual([failedId, failedId, workId]);
      const repeated = await send(owner, { ...body, viewDigest: before.viewDigest });
      expect(repeated.status).toBe(409);
      expect((await world.db.get<{ workIds: string[] }>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`))?.workIds).toEqual([failedId, workId]);
      expect(await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "master/16x9" })).toBeNull();
      expect(JSON.stringify((await stage()).made)).toContain("The master is being made.");
      const headPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`;
      const packageDigest = studioDigest("handoff");
      const packageId = deliveryWorkId(ADDRESS.productionId, "package", packageDigest, 1, hold.holdId);
      const packagePath = `${headPath}/records/${packageId}`;
      const pending = { ...failed, workId: packageId, kind: "package", inputDigest: packageDigest, epoch: hold.holdId,
        state: "queued", failure: null, outputs: null, finishedAt: null, lease: null, runner: null, launchAccepted: false };
      await world.db.transaction(async (tx) => {
        const current = await tx.get<DeliveryWorkHead>(headPath);
        if (!current) throw new Error("missing delivery head");
        tx.set(headPath, { ...current, workIds: [...current.workIds, packageId], latest: { ...current.latest, package: packageId } });
        tx.set(packagePath, pending);
      });
      const handoff = async () => {
        const response = await loopbackRequest(port, { method: "GET", path: `${base}/stages/package?tz=UTC`, headers: { cookie: owner.cookie } });
        expect(response.status).toBe(200);
        return JSON.parse(response.body);
      };
      const stale = await handoff();
      expect(stale.status).toMatchObject({ stamp: "held", word: "Held", line: "The studio could not start making the handoff. Make again starts it." });
      expect(stale.delivery.again.kind).toBe("package");
      await world.db.transaction(async (tx) => tx.set(packagePath, { ...pending, launchAccepted: true }));
      const fresh = await handoff();
      expect(fresh.status).toMatchObject({ stamp: "pending", word: "In progress", line: "The handoff is being made." });
      expect(fresh.delivery).toBeNull();
      await world.db.transaction(async (tx) => tx.set(packagePath, { ...pending, state: "failed", failure: { code: "store_failed", detail: "private engine detail", deliverableId: null }, finishedAt: new Date(clock()).toISOString() }));
      const failedHandoff = await handoff();
      expect(failedHandoff.status).toMatchObject({ stamp: "held", word: "Held", line: "The handoff could not be made: The studio could not store a file." });
      expect(failedHandoff.delivery.again.kind).toBe("package");
      const nextFailure = await runStudioDeliveryWork(rt, ADDRESS, workId, { runner: "test", execute: {
        masters: async () => { throw new StudioDeliveryFailure("store_failed", "private engine detail"); },
        package: async () => { throw new Error("unexpected package"); },
      } });
      expect(nextFailure.state).toBe("failed");
      const oldView = await stage();
      expect(oldView.delivery.again.kind).toBe("masters");
      await reviseDeliveryMasterSpec(world, "16x9", (content) => {
        if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error("invalid master specification");
        const loudness = content["loudness"];
        if (loudness === null || typeof loudness !== "object" || Array.isArray(loudness)) throw new Error("invalid master loudness");
        return { ...content, loudness: { ...loudness, targetLufs: -19 } };
      });
      await acceptDeliveryFixtureStage(world, "master-spec");
      const revisedView = await stage();
      expect(revisedView.viewDigest).not.toBe(oldView.viewDigest);
      expect(revisedView.delivery.again.kind).toBe("masters");
      expect(await answer(owner, { ...body, viewDigest: oldView.viewDigest })).toEqual([409, "view_changed"]);
    });
  } finally {
    await media.store.dispose?.();
  }
}, 75_000);

test("Make again queues a failed handoff through the real route", async () => {
  await withArtifactScope({ untilMs: Date.now() + 75_000 }, async () => {
    const world = await seedDeliveryCut();
    const deps = testDeps({ db: world.db, clock: { now: clock } });
    const media = localStudioMediaRuntime(deps);
    try {
      for (const stage of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, stage);
      await writeDeliveryFixturePrograms(world, { deps: { media } } as never);
      for (const unit of ["instrument", "agent"] as const) await runGate(world.db, world.release, CUT_UNIT, "assembly", unit);
      await acceptDeliveryFixtureStage(world, "qc");
      const rt = { ...studioRuntimeOf(deps), release: world.release, media, delivery: { tool: studioMasterToolOf(media), signer: null, jobs: { start: async () => true } } };
      await advanceFinalLock(rt, ADDRESS);
      await writeDeliveryFixtureSpecifications(world);
      await acceptDeliveryFixtureStage(world, "master-spec");
      const [mastersId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "masters" });
      if (!mastersId) throw new Error("fixture did not queue masters");
      const masters = await runStudioDeliveryWork(rt, ADDRESS, mastersId, { runner: "test" });
      expect(masters.state, JSON.stringify(masters.failure)).toBe("finished");
      await resolveStudioUnits(world.db, ADDRESS, { ...OPTIONS, release: world.release });
      await lockStudioProduce(world.db, ADDRESS, { ...OPTIONS, release: world.release });
      const [packageId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "handoff" });
      if (!packageId) throw new Error("fixture did not queue handoff");
      const failed = await runStudioDeliveryWork(rt, ADDRESS, packageId, { runner: "test", execute: {
        masters: async () => { throw new Error("unexpected masters"); },
        package: async () => { throw new StudioDeliveryFailure("store_failed", "private engine detail"); },
      } });
      expect(failed.state).toBe("failed");
      const owner = await signIn(deps, ACCOUNT);
      await withServer(deps, [studioDeliveryRoutes(rt), stageRoutes(rt)], async (port) => {
        const base = `/api/studio/productions/${ADDRESS.productionId}`;
        const stage = await loopbackRequest(port, { method: "GET", path: `${base}/stages/package?tz=UTC`, headers: { cookie: owner.cookie } });
        expect(stage.status).toBe(200);
        const view = JSON.parse(stage.body);
        expect(view.delivery.again.kind).toBe("package");
        const body = Buffer.from(JSON.stringify({ stageId: "package", viewDigest: view.viewDigest, tz: "UTC" }));
        const reply = await loopbackRequest(port, { method: "POST", path: `${base}/delivery/again`, body,
          headers: { origin: ORIGIN, cookie: owner.cookie, "x-csrf-token": owner.csrf, "content-type": "application/json" } });
        expect(reply.status).toBe(200);
        const workId = JSON.parse(reply.body).workId;
        expect(workId).not.toBe(packageId);
        expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "package")).toMatchObject({ workId, state: "queued", attempt: 2, startedBy: { kind: "again", id: "package" } });
      });
    } finally {
      await media.store.dispose?.();
    }
  });
}, 75_000);
