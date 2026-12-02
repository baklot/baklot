import { expect, test } from "bun:test";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { deliveryWorkId, type DeliveryWorkHead } from "../../../packages/core/src/studio/delivery-work.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { CUT_UNIT, studioDigest, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioMastersStart } from "../../../packages/pipeline/src/hosted/studio/delivery/masters.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, readStudioDeliveryWorkView, runStudioDeliveryWork, StudioDeliveryFailure } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { advanceFinalLock } from "../../../packages/pipeline/src/hosted/studio/editorial/finishing-advance.ts";
import { writeImportedProduction, type ImportedProductionInput } from "../../../packages/pipeline/src/hosted/studio/imported.ts";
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
import { admitMember, signIn, withServer, type SignedIn } from "./agent-support.ts";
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
    const member = await signIn(deps, "acct_again_member", { listed: false });
    const other = await signIn(deps, "acct_again_other");
    // A person's session is honoured only while an invitation admits them: this member holds a real one on this production.
    await admitMember(world.db, ADDRESS, { ownerEmail: "owner@example.test", accountId: "acct_again_member" });
    const imported = await writeImportedProduction(world.db, { owner: person(ACCOUNT), title: "Imported", state: importedState, records: [{ name: "Brief", sha256: "a".repeat(64), views: [{ stageId: "brief", blocks: [] }], kind: "document", source: "brief.json", recordedAt: "2026-10-02T09:00:00.000Z", mediaType: "application/json", bytes: null, size: 1, content: { text: "Brief" }, durationSeconds: null, summary: "Brief", acceptance: null, checks: [], costMicros: 0 }], media: null }, { clock, dryRun: false });
    await withServer(deps, [studioDeliveryRoutes(rt), stageRoutes(rt)], async (port) => {
      const base = `/api/studio/productions/${ADDRESS.productionId}`;
      const send = (session: SignedIn, body: unknown, id = ADDRESS.productionId, extra: Record<string, string> = {}) => {
        const bytes = Buffer.from(JSON.stringify(body));
        return loopbackRequest(port, { method: "POST", path: `/api/studio/productions/${id}/delivery/again`, body: bytes,
          headers: { origin: ORIGIN, cookie: session.cookie, "x-csrf-token": session.csrf, "content-type": "application/json", ...extra } });
      };
      const stage = async (stageId = "master-spec") => {
        const response = await loopbackRequest(port, { method: "GET", path: `${base}/stages/${stageId}?tz=UTC`, headers: { cookie: owner.cookie } });
        expect(response.status).toBe(200);
        return JSON.parse(response.body);
      };
      const view = await stage();
      const briefDigest = (await stage("brief")).viewDigest;
      expect(view.delivery.again).toMatchObject({ kind: "masters", workId: failedId });
      expect(JSON.stringify(view.made)).toContain("The master could not be made. The studio could not store a file.");
      const body = { stageId: "master-spec", viewDigest: view.viewDigest, workId: failedId, tz: "UTC" };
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
      expect(await answer(owner, { ...body, stageId: "brief" })).toEqual([400, "invalid_body"]);
      // The Archive stage is a Make again stage too; this view is not its view, so the request is refused as stale and not as malformed.
      expect(await answer(owner, { ...body, stageId: "archive" })).toEqual([409, "view_changed"]);
      const path = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head/records/${failedId}`;
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "queued", failure: null, outputs: null, finishedAt: null, lease: null, runner: null, launchAccepted: false }));
      const staleMaster = await stage();
      expect(staleMaster.delivery.again).toMatchObject({ kind: "masters", workId: failedId });
      expect(JSON.stringify(staleMaster.made)).toContain("The studio could not start making the master. Make again starts it.");
      expect(staleMaster.viewDigest).not.toBe(view.viewDigest);
      expect((await stage("brief")).viewDigest).toBe(briefDigest);
      expect(await answer(owner, body)).toEqual([409, "view_changed"]);
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "queued", failure: null, outputs: null, finishedAt: null, lease: null, runner: null, launchAccepted: true }));
      const alreadyLive = await stage();
      expect(alreadyLive.viewDigest).not.toBe(staleMaster.viewDigest);
      expect(await answer(owner, { ...body, viewDigest: alreadyLive.viewDigest })).toEqual([409, "view_changed"]);
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "queued", failure: null, outputs: null, finishedAt: null, lease: null, runner: null, launchAccepted: false }));
      const restarted = await send(owner, { ...body, viewDigest: staleMaster.viewDigest });
      expect(restarted.status).toBe(200);
      expect(JSON.parse(restarted.body)).toEqual({ workId: failedId });
      expect((await world.db.get<DeliveryWorkHead>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`))?.workIds).toEqual([failedId]);
      const running = await stage();
      expect(running.viewDigest).not.toBe(staleMaster.viewDigest);
      expect(JSON.stringify(running.made)).toContain("The master is being made.");
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "finished", failure: null, outputs: { kind: "masters", masters: [] }, finishedAt: new Date(clock()).toISOString() }));
      const finished = await stage();
      expect(finished.viewDigest).not.toBe(view.viewDigest);
      expect(finished.viewDigest).not.toBe(running.viewDigest);
      expect(await answer(owner, { ...body, viewDigest: finished.viewDigest })).toEqual([409, "view_changed"]);
      expect((await stage("brief")).viewDigest).toBe(briefDigest);
      await world.db.transaction(async (tx) => tx.set(path, failed));
      const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: "03f16684-cb07-4897-82d8-0dbba29f369c", archivedAt: new Date(clock()).toISOString(), archivedBy: person(ACCOUNT), source: { kind: "pause_act", id: "pause" }, state: "held" };
      await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), hold));
      const paused = await send(owner, body);
      expect(paused.status).toBe(409);
      expect(JSON.parse(paused.body)).toMatchObject({ error: "production_paused", links: [{ text: "Review waiting work", path: `/studio/${ADDRESS.productionId}/resume` }] });
      await world.db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { ...hold, state: "released", release: { previewDigest: studioDigest("reviewed"), at: new Date(clock()).toISOString(), by: person(ACCOUNT) }, wake: "done" }));
      await world.db.transaction(async (tx) => tx.set(path, { ...failed, state: "running", failure: null, finishedAt: null, runner: "old-runner", lease: { owner: "studio-delivery", claimId: "old-claim", until: new Date(clock() + 60_000).toISOString() } }));
      const olderEpoch = await stage();
      expect(olderEpoch.delivery.again).toMatchObject({ kind: "masters", workId: failedId });
      expect(JSON.stringify(olderEpoch.made)).toContain("The studio could not start making the master. Make again starts it.");
      const epochRetry = await send(owner, { ...body, viewDigest: olderEpoch.viewDigest });
      expect(epochRetry.status).toBe(200);
      const epochWorkId = JSON.parse(epochRetry.body).workId;
      expect(epochWorkId).not.toBe(failedId);
      expect((await world.db.get<{ state: string }>(path))?.state).toBe("superseded");
      const epochFailure = await runStudioDeliveryWork(rt, ADDRESS, epochWorkId, { runner: "test", execute: {
        masters: async () => { throw new StudioDeliveryFailure("store_failed", "private engine detail"); },
        package: async () => { throw new Error("unexpected package"); },
      } });
      expect(epochFailure.state).toBe("failed");
      const before = await stage();
      const retryBody = { ...body, workId: epochWorkId, viewDigest: before.viewDigest };
      const retry = await send(owner, retryBody);
      expect(retry.status).toBe(200);
      const workId = JSON.parse(retry.body).workId;
      expect(JSON.parse(retry.body)).toEqual({ workId });
      expect(workId).toMatch(/^dw_[0-9a-f]{64}$/);
      expect(workId).not.toBe(epochWorkId);
      const latest = await readLatestStudioDeliveryWork(world.db, ADDRESS, "masters");
      expect(latest).toMatchObject({ workId, state: "queued", attempt: 3, epoch: hold.holdId, startedBy: { kind: "again", person: person(ACCOUNT) } });
      const head = await world.db.get<{ workIds: string[] }>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`);
      expect(head?.workIds).toEqual([failedId, epochWorkId, workId]);
      expect(launches).toEqual([failedId, failedId, epochWorkId, workId]);
      expect(await answer(owner, retryBody)).toEqual([409, "view_changed"]);
      if (latest === null) throw new Error("missing retried masters");
      const latestPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head/records/${workId}`;
      await world.db.transaction(async (tx) => tx.set(latestPath, { ...latest, state: "failed", failure: failed.failure, finishedAt: new Date(clock()).toISOString() }));
      const newerFailed = await stage();
      expect(newerFailed.delivery.again.workId).toBe(workId);
      expect(newerFailed.viewDigest).not.toBe(before.viewDigest);
      expect(await answer(owner, { ...body, viewDigest: newerFailed.viewDigest })).toEqual([409, "view_changed"]);
      expect((await world.db.get<{ workIds: string[] }>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`))?.workIds).toEqual([failedId, epochWorkId, workId]);
      await world.db.transaction(async (tx) => tx.set(latestPath, latest));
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
      await world.db.transaction(async (tx) => tx.set(latestPath, { ...latest, state: "superseded" }));
      const supersededView = await stage();
      expect(supersededView.delivery.again).toMatchObject({ kind: "masters", workId });
      const supersededRetry = await send(owner, { ...body, workId, viewDigest: supersededView.viewDigest });
      expect(supersededRetry.status).toBe(200);
      const supersededWorkId = JSON.parse(supersededRetry.body).workId;
      expect(supersededWorkId).not.toBe(workId);
      expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "masters")).toMatchObject({ workId: supersededWorkId, state: "queued", attempt: 4 });
      const nextFailure = await runStudioDeliveryWork(rt, ADDRESS, supersededWorkId, { runner: "test", execute: {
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
      expect(await answer(owner, { ...body, workId: supersededWorkId, viewDigest: oldView.viewDigest })).toEqual([409, "view_changed"]);
      await world.db.transaction(async (tx) => tx.set(`${headPath}/records/${supersededWorkId}`, { ...nextFailure, state: "superseded", failure: null, finishedAt: null }));
      expect((await stage()).delivery).toBeNull();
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
        expect(view.delivery.again).toMatchObject({ kind: "package", workId: packageId });
        const body = Buffer.from(JSON.stringify({ stageId: "package", viewDigest: view.viewDigest, workId: packageId, tz: "UTC" }));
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

test("a newer failed record between the retry view and queue refuses view_changed", async () => {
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
    const [oldId] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "fixture" });
    if (!oldId) throw new Error("fixture did not queue masters");
    const failed = await runStudioDeliveryWork(rt, ADDRESS, oldId, { runner: "test", execute: {
      masters: async () => { throw new StudioDeliveryFailure("store_failed", "private engine detail"); },
      package: async () => { throw new Error("unexpected package"); },
    } });
    const owner = await signIn(deps, ACCOUNT);
    await withServer(deps, [stageRoutes(rt)], async (port) => {
      const response = await loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${ADDRESS.productionId}/stages/master-spec?tz=UTC`, headers: { cookie: owner.cookie } });
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body).delivery.again.workId).toBe(oldId);
      const headPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/deliveryWork/head`;
      let newerId = "";
      const attempt = advanceStudioDeliveryWork(rt, ADDRESS, { kind: "again", person: person(ACCOUNT), stageId: "master-spec" }, {
        expectedEpoch: null, expectedWorkId: oldId,
        starts: {
          masters: async () => {
            const candidate = await studioMastersStart(rt, ADDRESS);
            if (candidate === null) throw new Error("fixture has no masters candidate");
            newerId = deliveryWorkId(ADDRESS.productionId, "masters", candidate.inputDigest, failed.attempt + 1, null);
            await world.db.transaction(async (tx) => {
              const head = await tx.get<DeliveryWorkHead>(headPath);
              if (!head) throw new Error("missing delivery head");
              tx.create(`${headPath}/records/${newerId}`, { ...failed, workId: newerId, attempt: failed.attempt + 1 });
              tx.set(headPath, { ...head, workIds: [...head.workIds, newerId], latest: { ...head.latest, masters: newerId } });
            });
            return candidate;
          },
          package: async () => null,
        },
      });
      await expect(attempt).rejects.toThrow("view_changed");
      expect((await world.db.get<DeliveryWorkHead>(headPath))?.workIds).toEqual([oldId, newerId]);
      expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "masters")).toMatchObject({ workId: newerId, state: "failed", attempt: failed.attempt + 1 });
      expect(launches).toEqual([oldId]);
    });
  } finally {
    await media.store.dispose?.();
  }
}, 75_000);

test("Make again refuses a replacement specification accepted after the view check", async () => {
  const world = await seedDeliveryCut();
  const deps = testDeps({ db: world.db, clock: { now: clock } });
  const media = localStudioMediaRuntime(deps);
  const launches: string[] = [];
  let armed = false, changed = false;
  const productionPath = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
  const db = {
    get: async <T>(path: string): Promise<T | null> => {
      if (armed && path === productionPath && new Error().stack?.includes("advanceStudioDeliveryWork")) {
        armed = false;
        await reviseDeliveryMasterSpec(world, "16x9", (content) => {
          if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error("invalid specification");
          const loudness = content["loudness"];
          if (loudness === null || typeof loudness !== "object" || Array.isArray(loudness)) throw new Error("invalid loudness");
          return { ...content, loudness: { ...loudness, targetLufs: -19 } };
        });
        await acceptDeliveryFixtureStage(world, "master-spec");
        changed = true;
      }
      return world.db.get<T>(path);
    },
    transaction: world.db.transaction.bind(world.db),
    listActions: world.db.listActions.bind(world.db),
  };
  try {
    for (const stage of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, stage);
    await writeDeliveryFixturePrograms(world, { deps: { media } } as never);
    await writeDeliveryFixtureSpecifications(world);
    await acceptDeliveryFixtureStage(world, "master-spec");
    const rt = { ...studioRuntimeOf(deps), db, release: world.release, media,
      delivery: { tool: null, signer: null, jobs: { start: async ({ workId }: { workId: string }) => { launches.push(workId); return true; } } } };
    const [id] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "fixture" });
    if (!id) throw new Error("fixture did not queue masters");
    const failed = await runStudioDeliveryWork(rt, ADDRESS, id, { runner: "test", execute: {
      masters: async () => { throw new StudioDeliveryFailure("store_failed", "failed master"); },
      package: async () => { throw new Error("unexpected package"); },
    } });
    expect(failed.state).toBe("failed");
    const owner = await signIn(deps, ACCOUNT);
    await withServer(deps, [studioDeliveryRoutes(rt), stageRoutes(rt)], async (port) => {
      const base = `/api/studio/productions/${ADDRESS.productionId}`;
      const stage = await loopbackRequest(port, { method: "GET", path: `${base}/stages/master-spec?tz=UTC`, headers: { cookie: owner.cookie } });
      expect(stage.status).toBe(200);
      const view = JSON.parse(stage.body);
      expect(view.delivery.again.workId).toBe(id);
      armed = true;
      const body = Buffer.from(JSON.stringify({ stageId: "master-spec", viewDigest: view.viewDigest, workId: id, tz: "UTC" }));
      const response = await loopbackRequest(port, { method: "POST", path: `${base}/delivery/again`, body,
        headers: { origin: ORIGIN, cookie: owner.cookie, "x-csrf-token": owner.csrf, "content-type": "application/json" } });
      expect(changed).toBe(true);
      expect([response.status, JSON.parse(response.body).error]).toEqual([409, "view_changed"]);
      expect(await readLatestStudioDeliveryWork(world.db, ADDRESS, "masters")).toMatchObject({ workId: id, inputDigest: failed.inputDigest, state: "failed" });
      expect(launches).toEqual([id]);
    });
  } finally {
    await media.store.dispose?.();
  }
}, 75_000);

async function retryableWorkFixture() {
  const db = new MemoryStateDatabase();
  const address = { accountId: "retry-account", productionId: "retry-production" };
  const now = Date.UTC(2026, 0, 1);
  const inputDigest = `sha256:${"1".repeat(64)}`;
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  const rt = { db, clock: () => now, delivery: { jobs: { start: async () => true }, signer: null, tool: null } } as unknown as StudioRuntime;
  const starts = { masters: async () => ({ inputDigest }), package: async () => null };
  const [id] = await advanceStudioDeliveryWork(rt, address, { kind: "state", cause: "fixture" }, { starts });
  if (!id) throw new Error("fixture did not queue masters");
  const record = await readLatestStudioDeliveryWork(db, address, "masters");
  if (!record) throw new Error("fixture has no work record");
  return { db, address, now, inputDigest, rt, starts, id, record, path: `${hostedProductionPath(address.accountId, address.productionId)}/deliveryWork/head/records/${id}` };
}

test("older-epoch running work offers Make again and queues under the current epoch", async () => {
  const f = await retryableWorkFixture();
  const holdId = "03f16684-cb07-4897-82d8-0dbba29f369c";
  const owner = { kind: "person" as const, accountId: f.address.accountId };
  const at = new Date(f.now).toISOString();
  await f.db.transaction(async (tx) => {
    tx.set(f.path, { ...f.record, state: "running", runner: "old", lease: { owner: "studio-delivery", claimId: "old", until: new Date(f.now + 60_000).toISOString() } });
    tx.set(studioResumeHoldPath(f.address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: owner, source: { kind: "pause_act", id: "pause" }, state: "released", release: { previewDigest: f.inputDigest, at, by: owner }, wake: "done" });
  });
  expect(await readStudioDeliveryWorkView(f.db, f.address, "masters", { now: f.now, timeZone: "UTC" })).toMatchObject({ state: "stale", again: true, workId: f.id });
  const [next] = await advanceStudioDeliveryWork(f.rt, f.address, { kind: "again", stageId: "master-spec", person: owner }, { starts: f.starts, expectedEpoch: holdId, expectedWorkId: f.id });
  expect(next).not.toBe(f.id);
  expect((await f.db.get<{ state: string }>(f.path))?.state).toBe("superseded");
  expect(await readLatestStudioDeliveryWork(f.db, f.address, "masters")).toMatchObject({ workId: next, state: "queued", epoch: holdId, attempt: 2 });
});

test("superseded work retries only on its current candidate digest", async () => {
  const f = await retryableWorkFixture();
  const owner = { kind: "person" as const, accountId: f.address.accountId };
  await f.db.transaction(async (tx) => tx.set(f.path, { ...f.record, state: "superseded" }));
  expect(await readStudioDeliveryWorkView(f.db, f.address, "masters", { now: f.now, timeZone: "UTC" })).toMatchObject({ state: "stale", again: true, workId: f.id });
  const mismatch = { masters: async () => ({ inputDigest: `sha256:${"2".repeat(64)}` }), package: async () => null };
  const act = { kind: "again", stageId: "master-spec", person: owner } as const;
  await expect(advanceStudioDeliveryWork(f.rt, f.address, act, { starts: mismatch, expectedWorkId: f.id })).rejects.toThrow("view_changed");
  expect((await readLatestStudioDeliveryWork(f.db, f.address, "masters"))?.workId).toBe(f.id);
  const [next] = await advanceStudioDeliveryWork(f.rt, f.address, act, { starts: f.starts, expectedWorkId: f.id });
  expect(next).not.toBe(f.id);
  expect(await readLatestStudioDeliveryWork(f.db, f.address, "masters")).toMatchObject({ workId: next, state: "queued", attempt: 2 });
});
