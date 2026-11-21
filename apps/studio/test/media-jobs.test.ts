import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IsolatedMediaPort } from "../../../packages/bridge/src/isolated-media.ts";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { artifactCacheRoots, destroyPrivateArtifactCacheRoot, GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import type { ArtifactStore } from "../../../packages/core/src/ports.ts";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, StateConflict, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { loadJsonValue, type JsonValueRef } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { studioAccessOf, studioInvitationPath, studioMemberIndexPath } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioPolicyPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { planStudioInvitation } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { assertStudioNoteStageAccess } from "../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import { createStudioMediaStore, studioReviewStagingObjectName, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaLaunch, StudioMediaOwner, StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { prepareStudioActJournal, readStudioActJournal, studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { readStudioReviewWorkIndex } from "../../../packages/pipeline/src/hosted/studio/review-media-index.ts";
import { inspectStudioReviewArchive, reclaimStudioReviewStaging, recoverStudioReviewWork, requestStudioReviewMedia, StudioReviewMediaRefused, type StudioReviewMediaState, type StudioReviewRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { studioReviewRoutes } from "../server/routes/review.ts";
import { executeStudioMediaJob, readStudioMediaJobArguments, readStudioMediaJobEnvironment } from "../server/media-job.ts";
import { cloudRunMediaJobs, localMediaJobs } from "../server/media-jobs.ts";
import { isolatedReviewMediaTool } from "../server/media-tool.ts";
import { closeServer, listenLoopback, loopbackRequest, testDeps } from "./support.ts";
import { fixedAgentReadiness } from "../../../packages/pipeline/test/studio/fixtures/readiness-port.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";

const address = { accountId: "acct_example", productionId: "studio-example" };
const owner: StudioMediaOwner = { ...address, unitId: "fixture", operation: "fixture" };
const now = Date.UTC(2026, 10, 15, 12);
const holdId = "00000000-0000-4000-8000-000000000001";
const resumedHoldId = "00000000-0000-4000-8000-000000000002";
const readyAct = { kind: "media_ready", stageId: "animatic", version: 2 } as const;
const journalActs = async (db: StateDatabase) => Object.values((await readStudioActJournal(db, address))?.entries ?? {}).map((entry) => entry.act);
const hold = (id: string, state: "held" | "released") => ({
  format: "studio-resume-hold-v1", holdId: id, archivedAt: new Date(now).toISOString(),
  archivedBy: { kind: "person", accountId: address.accountId }, source: { kind: "legacy_archive_entry" }, state,
  ...(state === "released" ? { release: { previewDigest: `sha256:${"0".repeat(64)}`, at: new Date(now).toISOString(), by: { kind: "person", accountId: address.accountId } }, wake: "pending" } : {}),
});
const env = { STUDIO_GCP_PROJECT: "studio-test", STUDIO_FIRESTORE_DATABASE: "studio", STUDIO_MEDIA_BUCKET: "studio-test-studio-media", STUDIO_INSPECTION_URL: "https://inspection.example.run.app", CLOUD_RUN_EXECUTION: "studio-media-123" };

describe("review media job launch", () => {
  test("sends the exact Run Admin request once per start and never retries a refusal", async () => {
    const requests: Array<{ method: string | undefined; url: string | undefined; authorization: string | undefined; contentType: string | undefined; body: unknown }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization, contentType: req.headers["content-type"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
        res.statusCode = requests.length === 1 ? 200 : 503;
        res.end("{}");
      });
    });
    const port = await listenLoopback(server);
    try {
      let tokens = 0;
      const launcher = cloudRunMediaJobs({
        project: "studio-test", region: "us-central1", job: "studio-media", apiOrigin: `http://127.0.0.1:${port}`,
        token: async () => { tokens++; return "test-platform-token"; },
        fetch: async (input, init) => {
          const url = new URL(String(input));
          expect(url.hostname).toBe("127.0.0.1");
          expect(Number(url.port)).toBe(port);
          expect(init?.redirect).toBe("error");
          const reply = await loopbackRequest(port, { method: init?.method ?? "GET", path: url.pathname, headers: init?.headers as Record<string, string>, body: Buffer.from(String(init?.body ?? "")) });
          return new Response(reply.body, { status: reply.status });
        },
      });
      const target = { ...address, id: "rm_" + "a".repeat(40), epoch: null, attemptId: holdId, deadlineMs: Date.now() + 30_000, now: Date.now, authorize: async () => { } };
      expect(await launcher.start(target)).toBe(true);
      expect(await launcher.start(target)).toBe(false);
      expect(tokens).toBe(2);
      expect(requests).toHaveLength(2);
      for (const request of requests) expect(request).toEqual({
        method: "POST", url: "/v2/projects/studio-test/locations/us-central1/jobs/studio-media:run",
        authorization: "Bearer test-platform-token", contentType: "application/json",
        body: { overrides: { containerOverrides: [{ args: ["--account", address.accountId, "--production", address.productionId, "--record", target.id, "--epoch", "none", "--launch", target.attemptId] }], taskCount: 1, timeout: "3600s" } },
      });
    } finally { await closeServer(server); }
  });

  test("a missing identity token or invalid job returns false without a request", async () => {
    let calls = 0;
    const start = (job: string, token: () => Promise<string>) => cloudRunMediaJobs({ project: "studio-test", region: "us-central1", job, token, fetch: async () => { calls++; throw new Error("unexpected network"); } });
    const target = { ...address, id: "rm_" + "a".repeat(40), epoch: null, attemptId: holdId, deadlineMs: Date.now() + 30_000, now: Date.now, authorize: async () => { } };
    expect(await start("studio-media", async () => "").start(target)).toBe(false);
    expect(await start("bad/job", async () => "token").start(target)).toBe(false);
    expect(calls).toBe(0);
  });

  test("the decoder adapter sends the scoped output store and the authorized program facts", async () => {
    const calls: unknown[] = [];
    const output = { marker: "owner-bound output" };
    const store = { artifactStore(value: unknown, guard: unknown, options: unknown) { calls.push({ value, guard, options }); return output; } };
    const client = { async reviewMedia(request: unknown, actual: unknown, boundary: unknown) { calls.push({ request, actual, boundary }); return { kind: "review-media" }; } };
    const tool = isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, store as never);
    const program = { digest: `sha256:${"a".repeat(64)}`, bytes: 1024, mediaType: "video/mp4", durationSeconds: 6 };
    const guard = async () => { };
    const send = { recordId: `rm_${"a".repeat(40)}`, runner: "worker", attempt: 1, generation: 1, epoch: null, authorize: async () => { }, signal: () => new AbortController().signal, workSignal: new AbortController().signal };
    await tool.derive({ owner, program, rate: 30, windows: [{ start: 5, duration: 60 }], guard, send });
    expect(calls).toEqual([{ value: owner, guard, options: { reviewSend: send } }, { request: { sourceDigest: program.digest, programMediaType: "video/mp4", rate: 30, windows: [{ start: 5, duration: 60 }] }, actual: output, boundary: send }]);
  });

  test("transcription uses the isolated port and removes its temporary transcript store", async () => {
    let directory = "", received: unknown;
    const client = {
      async transcribe(request: unknown, output: ArtifactStore & { baseDir: string }) {
        received = request;
        directory = output.baseDir;
        await output.put(Buffer.from('{"text":"","words":[]}'), "application/json");
        return { outcome: { kind: "transcription" }, transcription: { text: "", words: [] } };
      },
    };
    const tool = isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, {} as StudioMediaStore);
    const source = { digest: `sha256:${"a".repeat(64)}`, bytes: 1024, mediaType: "video/mp4", durationSeconds: 6 };
    await tool.transcribe({ source, measuredDurationMs: 6000, send: { recordId: `rm_${"a".repeat(40)}`, runner: "worker", attempt: 1, generation: 1, epoch: null, authorize: async () => { }, signal: () => new AbortController().signal, workSignal: new AbortController().signal } });
    expect(received).toEqual({ sourceDigest: source.digest, mediaType: source.mediaType, measuredSourceDurationMs: 6000 });
    expect(directory).not.toBe("");
    expect(existsSync(directory)).toBe(false);
  });
});

describe("review media job entry", () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

  function successfulTool(store: StudioMediaStore): NonNullable<StudioReviewRuntime["media"]["tool"]> {
    return {
      async derive(input) {
        await input.send.authorize();
        input.send.signal().throwIfAborted();
        await input.send.complete?.();
        const copy = await store.put(input.owner, Buffer.from("derived review copy"), "video/mp4", input.guard, input.send);
        const windows = [];
        for (const [index, window] of input.windows.entries()) {
          const file = await store.put(input.owner, Buffer.from(`review window ${index}`), "video/mp4", input.guard, input.send);
          windows.push({ digest: file.digest, bytes: file.bytes, start: window.start, duration: window.duration });
        }
        return {
          kind: "review-media", sourceDigest: input.program.digest,
          probe: { frames: 180, rate: 30, width: 320, height: 180, audio: false, durationSeconds: 6 },
          sound: null,
          copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true },
          windows, preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" },
        };
      },
      async transcribe() { throw new Error("No audio to transcribe"); },
    };
  }

  async function world(tool: StudioReviewRuntime["media"]["tool"] = null, start?: (target: StudioMediaLaunch, rt: StudioReviewRuntime, driver: MemoryGcsStorageDriver, db: MemoryStateDatabase) => Promise<boolean>) {
    const dir = await mkdtemp(join(tmpdir(), "studio-media-job-test-"));
    dirs.push(dir);
    const db = new MemoryStateDatabase();
    const production: Production = { id: address.productionId, revision: 1, status: "active", state: { hostedAdmission: "studio-v1" }, updatedAtMs: now };
    await db.transaction(async (tx) => { tx.create(hostedProductionPath(address.accountId, address.productionId), production); });
    const driver = new MemoryGcsStorageDriver();
    let current = now;
    const store = createStudioMediaStore({
      db, bucket: "media-job-test", driver, cacheDir: dir, probe: async (_source, _type, boundary) => {
        if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
        return { durationSeconds: 6 };
      }, clock: () => current
    });
    const program = await store.put(owner, Buffer.from("original program"), "video/mp4");
    const source = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8")) as StudioReviewSource;
    const input: StudioReviewSource = { ...source, programs: [{ key: "DEFAULT_MEDIA", digest: program.digest, mediaType: "video/mp4" }] };
    const launches: StudioMediaLaunch[] = [];
    const rt: StudioReviewRuntime = { db, clock: () => current, leaseMs: 30_000, maxClockSkewMs: 1000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, media: { store, tool, jobs: { async start(target) { launches.push(target); return start ? start(target, rt, driver, db) : true; } }, async notify() { } } };
    const requested = await requestStudioReviewMedia(rt, address, input, null);
    const root = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${requested.id}`;
    return { db, driver, rt, input, root, requested, launches, statePath: `${root}/state/current`, claimPath: `${root}/claim/current`, setTime(value: number) { current = value; } };
  }

  async function expireCurrentLease(w: { readonly db: MemoryStateDatabase; readonly statePath: string; readonly setTime: (value: number) => void }): Promise<void> {
    const state = await w.db.get<StudioReviewMediaState>(w.statePath);
    const lease = state?.leaseUntil;
    if (lease === null || lease === undefined) throw new Error("Review claim has no current lease");
    const expiry = Date.parse(lease);
    if (!Number.isFinite(expiry)) throw new Error("Review claim has no current lease");
    w.setTime(expiry + 1);
  }

  test("review route checks stage visibility before disclosing a paused production", async () => {
    const db = new MemoryStateDatabase(), deps = testDeps({ db, clock: { now: () => now } });
    const memberId = "acct_review_scope_member";
    const ownerSession = await signIn(deps, address.accountId), memberSession = await signIn(deps, memberId);
    const base = studioRuntimeOf(deps);
    const productionId = await seedStarterFixture(base, address.accountId, "Review scope", "review-scope");
    const routeAddress = { accountId: address.accountId, productionId };
    const production = await db.get<Production>(hostedProductionPath(address.accountId, productionId));
    if (!production || production.state === null || typeof production.state !== "object" || Array.isArray(production.state) ||
      typeof production.state.policyVersion !== "number") throw new Error("production policy is missing");
    const version = production.state.policyVersion;
    const policy = await db.get<StudioPolicySnapshot>(studioPolicyPath(address.accountId, productionId, version));
    if (!policy) throw new Error("production policy is missing");
    const person = { kind: "person" as const, accountId: address.accountId };
    const plan = planStudioInvitation({
      address: routeAddress, owner: person, ownerEmail: `${address.accountId}@example.test`, email: `${memberId}@example.test`,
      role: "screener", accountId: memberId, policy, invitationId: "inv_route_screener", invitations: [], createdAt: new Date(now).toISOString(),
    });
    await db.transaction(async (tx) => {
      tx.set(studioPolicyPath(address.accountId, productionId, version), { ...policy, memberships: plan.memberships });
      tx.create(studioInvitationPath(routeAddress, plan.invitation.id), plan.invitation);
      tx.create(studioMemberIndexPath(memberId), {
        format: "studio-member-v1", productions: [{
          ownerAccountId: address.accountId, productionId, invitationId: plan.invitation.id, role: "screener",
        }]
      });
      tx.set(studioResumeHoldPath(routeAddress), hold(holdId, "held"));
    });
    const access = await studioAccessOf(db, { accountId: memberId, email: `${memberId}@example.test` }, productionId);
    await expect(assertStudioNoteStageAccess(db, access, "brief")).rejects.toMatchObject({ code: "not_found" });
    await expect(assertStudioNoteStageAccess(db, access, "screening")).resolves.toBeUndefined();
    const writes: string[] = [];
    const watched: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: (body) => db.transaction((tx) => body({
        get: (path) => tx.get(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    };
    const dir = await mkdtemp(join(tmpdir(), "review-route-access-"));
    dirs.push(dir);
    const driver = new MemoryGcsStorageDriver();
    const store = createStudioMediaStore({ db: watched, bucket: "route-access", driver, cacheDir: dir, clock: () => now, probe: async () => ({ durationSeconds: 1 }) });
    let launches = 0;
    const rt = { ...base, db: watched, media: { store, tool: null, jobs: { async start() { launches++; return true; } }, async notify() { } } };
    const body = Buffer.from(JSON.stringify({ viewDigest: "sha256:test" }));
    await withServer({ ...deps, db: watched }, [studioReviewRoutes(rt)], async (port) => {
      const send = (session: SignedIn) => loopbackRequest(port, {
        method: "POST", path: `/api/studio/productions/${productionId}/stages/brief/review-media`,
        headers: {
          origin: "http://localhost:4317", cookie: session.cookie, "x-csrf-token": session.csrf,
          "content-type": "application/json", "content-length": String(body.length)
        }, body,
      });
      const hidden = await send(memberSession), paused = await send(ownerSession);
      expect(hidden.status).toBe(404);
      expect(JSON.parse(hidden.body).error).toBe("not_found");
      expect(paused.status).toBe(409);
      expect(JSON.parse(paused.body).error).toBe("production_paused");
      expect(writes).toEqual([]);
      expect(launches).toBe(0);
      expect(await driver.list("route-access", { prefix: "review-staging/", limit: 100 })).toEqual([]);
      await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(routeAddress), hold(holdId, "released")); });
      const active = await send(ownerSession);
      expect(active.status).toBe(409);
      expect(JSON.parse(active.body).error).toBe("view_changed");
      expect(writes).toEqual([]);
      expect(launches).toBe(0);
    });
  });

  async function committedWorld() {
    const w = await world();
    const staging = w.rt.media.store.staging;
    if (!staging) throw new Error("staging is unavailable");
    let blocked = true;
    const store: StudioMediaStore = {
      ...w.rt.media.store, staging: {
        ...staging, async promote(...args) {
          return blocked ? null : staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store, tool: successfulTool(store) } };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "original")).toBe(1);
    const state = await w.db.get<StudioReviewMediaState>(w.statePath);
    const claim = await w.db.get<{
      readonly schemaVersion: number; readonly generation: number; readonly committed: {
        readonly outputs: JsonValueRef;
        readonly files: JsonValueRef;
      }
    }>(w.claimPath);
    if (!state || !claim?.committed) throw new Error("commit fixture was not persisted");
    const outputs = await loadJsonValue(w.db, { kind: "production", ...address }, claim.committed.outputs) as NonNullable<StudioReviewMediaState["outputs"]>;
    const files = await loadJsonValue(w.db, { kind: "production", ...address }, claim.committed.files) as { digest: string }[];
    expect(await journalActs(w.db)).toEqual([]);
    return { ...w, rt, store, staging, state, claim, outputs, files, unblock() { blocked = false; } };
  }

  for (const crash of ["before journal commit", "after finish commit"] as const) {
    test(`${crash} retains the verified media continuation without retranscoding`, async () => {
      const w = await committedWorld();
      w.unblock();
      let injected = false, transcodes = 0;
      const db: StateDatabase = {
        get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
        async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
          let finishing = false;
          const value = await w.db.transaction((tx) => body({
            get: (path) => tx.get(path),
            create(path, data) {
              if (crash === "before journal commit" && finishing && path === studioActJournalPath(address) && !injected) {
                injected = true;
                throw new Error("crash before journal commit");
              }
              tx.create(path, data);
            },
            set(path, data) {
              if (path === w.statePath && data && typeof data === "object" && "state" in data && data.state === "finished") finishing = true;
              tx.set(path, data);
            },
            delete: (path) => tx.delete(path),
          }));
          if (crash === "after finish commit" && finishing && !injected) {
            injected = true;
            throw new Error("crash after finish commit");
          }
          return value;
        },
      };
      const tool = { ...w.rt.media.tool!, async derive() { transcodes++; throw new Error("recovery retranscoded"); } };
      const rt: StudioReviewRuntime = { ...w.rt, db, media: { ...w.rt.media, tool } };
      await expireCurrentLease(w);
      expect(await executeStudioMediaJob(rt, address, w.requested.id, "recovery")).toBe(1);
      expect(injected).toBe(true);
      const firstState = await w.db.get<StudioReviewMediaState>(w.statePath);
      const firstJournal = await readStudioActJournal(w.db, address);
      if (crash === "before journal commit") {
        expect(firstState?.state).toBe("running");
        expect(firstJournal).toBeNull();
      } else {
        expect(firstState?.state).toBe("finished");
        expect(Object.values(firstJournal!.entries).map((entry) => entry.act)).toEqual([readyAct]);
      }
      if (firstState?.state === "running") await expireCurrentLease(w);
      expect(await executeStudioMediaJob({ ...rt, db: w.db }, address, w.requested.id, "retry")).toBe(0);
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
      const journal = await readStudioActJournal(w.db, address);
      expect(Object.values(journal!.entries).map((entry) => entry.act)).toEqual([readyAct]);
      if (firstJournal) expect(journal).toEqual(firstJournal);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(transcodes).toBe(0);
    });
  }

  test("a full continuation journal refuses media finish without consuming its review work", async () => {
    const w = await committedWorld();
    await w.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, address, now, null);
      for (let index = 0; index < 32; index++) journal.append({ kind: "stage_call", stageId: "animatic", callId: `call-${index}` });
      journal.write();
    });
    const before = await w.db.get<StudioReviewMediaState>(w.statePath), index = await readStudioReviewWorkIndex(w.db, address);
    const journal = await readStudioActJournal(w.db, address), claim = await w.db.get(w.claimPath);
    let transcodes = 0;
    const rt: StudioReviewRuntime = {
      ...w.rt, media: {
        ...w.rt.media, tool: {
          ...w.rt.media.tool!, async derive() { transcodes++; throw new Error("recovery retranscoded"); },
        }
      }
    };
    w.unblock();
    await expireCurrentLease(w);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "recovery")).toBe(1);
    const after = await w.db.get<StudioReviewMediaState>(w.statePath);
    expect(after).toMatchObject({ state: "running", runner: "recovery", attempt: before!.attempt + 1, outputs: null });
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(index);
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
    expect(transcodes).toBe(0);
    const proofPath = `${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`;
    const proof = await w.db.get(proofPath);
    expect(proof).not.toBeNull();
    if (!journal) throw new Error("full journal missing");
    const removed = Object.keys(journal.entries)[0]!;
    const remaining = { ...journal.entries };
    delete remaining[removed];
    await w.db.transaction(async (tx) => { tx.set(studioActJournalPath(address), { ...journal, entries: remaining }); });
    await expireCurrentLease(w);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "recovered-after-capacity")).toBe(0);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(await w.db.get(proofPath)).toEqual(proof);
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(index.filter((id) => id !== w.requested.id));
    const recovered = await readStudioActJournal(w.db, address);
    for (const [key, entry] of Object.entries(remaining)) expect(recovered?.entries[key]).toEqual(entry);
    expect(Object.values(recovered!.entries).filter((entry) => entry.act.kind === "media_ready").map((entry) => entry.act)).toEqual([readyAct]);
    expect(transcodes).toBe(0);
  });

  test("a held committed review retains its staging and original continuation until a new-epoch launch", async () => {
    const w = await committedWorld();
    w.unblock();
    w.setTime(now + 11 * 60_000);
    const oldLaunch = w.launches[0]!;
    const objects = await w.driver.list("media-job-test", { prefix: "review-staging/", limit: 100 });
    const beforeState = await w.db.get(w.statePath), beforeClaim = await w.db.get(w.claimPath);
    const beforeLaunch = await w.db.get<{ wireNonce: string }>(`${w.root}/launch/current`), beforeIndex = await readStudioReviewWorkIndex(w.db, address);
    let transcodes = 0;
    const tool = { ...w.rt.media.tool!, async derive() { transcodes++; throw new Error("recovery retranscoded"); } };
    const writes: string[] = [];
    const launchCompletion = Promise.withResolvers<void>();
    const watched: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: async (body) => {
        let accepted = false;
        const result = await w.db.transaction((tx) => body({
          get: (path) => tx.get(path),
          create: (path, value) => { writes.push(path); tx.create(path, value); },
          set: (path, value) => {
            writes.push(path);
            if (path === `${w.root}/launch/current` && typeof value === "object" && value !== null &&
              "delivery" in value && value.delivery === "accepted" && "epoch" in value && value.epoch === holdId) accepted = true;
            tx.set(path, value);
          },
          delete: (path) => { writes.push(path); tx.delete(path); },
        }));
        if (accepted) launchCompletion.resolve();
        return result;
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, db: watched, media: { ...w.rt.media, tool } };
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "held")); });
    expect(await recoverStudioReviewWork(rt, address)).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "legacy")).toBe(0);
    await expect(requestStudioReviewMedia(rt, address, w.input, null)).rejects.toThrow("production_paused");
    await expect(requestStudioReviewMedia(rt, address, w.input, { kind: "person", accountId: "other" }, async () => {
      throw new StudioReviewMediaRefused("not_found", "Production not found");
    })).rejects.toMatchObject({ code: "not_found" });
    const swept = await reclaimStudioReviewStaging(rt, { untilMs: now + 12 * 60_000 });
    expect(swept.deleted).toBe(0);
    expect(await w.driver.list("media-job-test", { prefix: "review-staging/", limit: 100 })).toEqual(objects);
    expect(await w.db.get(w.statePath)).toEqual(beforeState);
    expect(await w.db.get(w.claimPath)).toEqual(beforeClaim);
    expect(await w.db.get(`${w.root}/launch/current`)).toEqual(beforeLaunch);
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(beforeIndex);
    expect(await journalActs(w.db)).toEqual([]);
    expect(writes.filter((path) => path.startsWith(hostedProductionPath(address.accountId, address.productionId)))).toEqual([]);
    expect(w.launches).toHaveLength(1);
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "released")); });
    expect(await recoverStudioReviewWork(rt, address, null)).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "old-epoch", { epoch: oldLaunch.epoch, attemptId: oldLaunch.attemptId })).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "legacy-after-resume")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(beforeState);
    expect(await w.db.get(w.claimPath)).toEqual(beforeClaim);
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(beforeIndex);
    expect(await journalActs(w.db)).toEqual([]);
    expect(writes.filter((path) => path.startsWith(hostedProductionPath(address.accountId, address.productionId)))).toEqual([]);
    expect(await recoverStudioReviewWork(rt, address)).toBe(1);
    const firstReleaseLaunch = w.launches.at(-1)!;
    expect(firstReleaseLaunch.epoch).toBe(holdId);
    expect(firstReleaseLaunch.attemptId).not.toBe(oldLaunch.attemptId);
    // Recovery dispatch is detached. Finish its active-epoch bookkeeping before observing paused writes.
    await launchCompletion.promise;
    const firstMarker = await w.db.get<{ epoch: string | null; attemptId: string; wireNonce: string; delivery: string }>(`${w.root}/launch/current`);
    expect(firstMarker).toMatchObject({ epoch: holdId, attemptId: firstReleaseLaunch.attemptId, delivery: "accepted" });
    expect(firstMarker!.wireNonce).not.toBe(beforeLaunch!.wireNonce);
    writes.length = 0;
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(resumedHoldId, "held")); });
    expect(await recoverStudioReviewWork(rt, address, holdId)).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "prior-epoch-held", { epoch: firstReleaseLaunch.epoch, attemptId: firstReleaseLaunch.attemptId })).toBe(0);
    await firstReleaseLaunch.complete?.(false);
    expect(await w.db.get(`${w.root}/launch/current`)).toEqual(firstMarker);
    expect(await w.db.get(w.statePath)).toEqual(beforeState);
    expect(await w.db.get(w.claimPath)).toEqual(beforeClaim);
    expect(await journalActs(w.db)).toEqual([]);
    expect(writes.filter((path) => path.startsWith(hostedProductionPath(address.accountId, address.productionId)))).toEqual([]);
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(resumedHoldId, "released")); });
    expect(await recoverStudioReviewWork(rt, address, holdId)).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "prior-epoch", { epoch: firstReleaseLaunch.epoch, attemptId: firstReleaseLaunch.attemptId })).toBe(0);
    await firstReleaseLaunch.complete?.(false);
    expect(await w.db.get(`${w.root}/launch/current`)).toEqual(firstMarker);
    expect(await w.db.get(w.statePath)).toEqual(beforeState);
    expect(await w.db.get(w.claimPath)).toEqual(beforeClaim);
    expect(await journalActs(w.db)).toEqual([]);
    expect(writes.filter((path) => path.startsWith(hostedProductionPath(address.accountId, address.productionId)))).toEqual([]);
    await expect(firstReleaseLaunch.authorize()).rejects.toThrow("review launch permit lost");
    w.setTime(now + 14 * 60_000);
    expect(await recoverStudioReviewWork(rt, address)).toBe(1);
    const launch = w.launches.at(-1)!;
    expect(launch.epoch).toBe(resumedHoldId);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "resumed", { epoch: launch.epoch, attemptId: launch.attemptId })).toBe(0);
    expect(await journalActs(w.db)).toEqual([readyAct]);
    expect(transcodes).toBe(0);
  });

  test("orphan reclamation does not mark or delete an uncommitted held generation", async () => {
    const w = await world();
    const bytes = Buffer.from("unfinished held review");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const stagedOwner: StudioMediaOwner = {
      ...address, unitId: "review-media/animatic", operation: w.requested.id,
      staging: { recordId: w.requested.id, generation: 1 },
    };
    const name = studioReviewStagingObjectName(stagedOwner, digest);
    const object = await w.driver.upload("media-job-test", name, bytes, {
      contentType: "image/png", metadata: { digest, bytes: String(bytes.length), mediaType: "image/png" },
    });
    const state: StudioReviewMediaState = {
      ...w.requested.state, state: "running", runner: "old", attempt: 1,
      leaseUntil: new Date(now - 1000).toISOString(),
    };
    const claim = { schemaVersion: 1, generation: 1 };
    await w.db.transaction(async (tx) => {
      tx.set(w.statePath, state);
      tx.set(w.claimPath, claim);
      tx.set(studioResumeHoldPath(address), hold(holdId, "held"));
    });
    w.setTime(now + 11 * 60_000);
    const result = await reclaimStudioReviewStaging(w.rt, { untilMs: now + 12 * 60_000 });
    expect(result.deleted).toBe(0);
    expect((await w.driver.stat("media-job-test", name))?.generation).toBe(object.generation);
    expect(await w.db.get(w.statePath)).toEqual(state);
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(w.launches).toHaveLength(1);
  });

  test("a hold and release between promotion and finish cannot install an old-epoch continuation", async () => {
    const w = await committedWorld();
    w.unblock();
    w.setTime(now + 11 * 60_000);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const proofPath = `${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`;
    let intercepted = false, transcodes = 0;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const proof = await w.db.get<{ digests: Record<string, unknown> }>(proofPath);
        if (!intercepted && proof && Object.keys(proof.digests).length === w.files.length) {
          intercepted = true;
          entered.resolve();
          await release.promise;
        }
        return w.db.transaction(body);
      },
    };
    const tool = { ...w.rt.media.tool!, async derive() { transcodes++; throw new Error("recovery retranscoded"); } };
    const rt: StudioReviewRuntime = { ...w.rt, db, media: { ...w.rt.media, tool } };
    const old = executeStudioMediaJob(rt, address, w.requested.id, "recovery-before-hold");
    try {
      await entered.promise;
      const state = await w.db.get(w.statePath), claim = await w.db.get(w.claimPath);
      const index = await readStudioReviewWorkIndex(w.db, address);
      const proof = await w.db.get(proofPath);
      await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "held")); });
      await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "released")); });
      release.resolve();
      expect(await old).toBe(0);
      expect(await w.db.get(w.statePath)).toEqual(state);
      expect(await w.db.get(w.claimPath)).toEqual(claim);
      expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(index);
      expect(await w.db.get(proofPath)).toEqual(proof);
      expect(await journalActs(w.db)).toEqual([]);
      w.setTime(now + 22 * 60_000);
      expect(await recoverStudioReviewWork({ ...rt, db: w.db }, address)).toBe(1);
      const launch = w.launches.at(-1)!;
      expect(await executeStudioMediaJob({ ...rt, db: w.db }, address, w.requested.id, "recovery-after-resume", { epoch: launch.epoch, attemptId: launch.attemptId })).toBe(0);
      expect(await journalActs(w.db)).toEqual([readyAct]);
      expect(transcodes).toBe(0);
    } finally {
      release.resolve();
      await old.catch(() => undefined);
    }
  });

  test("a launch stopped while fetching credentials never sends a Cloud Run request", async () => {
    const w = await world();
    const target = w.launches[0]!;
    let requests = 0;
    const launcher = cloudRunMediaJobs({
      project: "studio-test", region: "us-central1", job: "studio-media",
      token: async () => {
        await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "held")); });
        return "test-platform-token";
      },
      fetch: async () => { requests++; return new Response("{}"); },
    });
    const beforeState = await w.db.get(w.statePath), beforeClaim = await w.db.get(w.claimPath);
    const beforeLaunch = await w.db.get(`${w.root}/launch/current`);
    expect(await launcher.start(target)).toBe(false);
    expect(requests).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(beforeState);
    expect(await w.db.get(w.claimPath)).toEqual(beforeClaim);
    expect(await w.db.get(`${w.root}/launch/current`)).toEqual(beforeLaunch);
  });

  test("an unconfirmed retry keeps its ticket and a delayed first execution wins only once", async () => {
    const w = await world();
    const first = w.launches[0]!;
    const rawFirst = await w.db.get<{ deadlineMs: number; wireNonce: string }>(`${w.root}/launch/current`);
    expect(first.deadlineMs).toBe(rawFirst!.deadlineMs - 1000);
    w.setTime(now + 62_001);
    expect(await recoverStudioReviewWork(w.rt, address)).toBe(1);
    const second = w.launches[1]!;
    expect(second.attemptId).toBe(first.attemptId);
    await second.complete?.(true);
    const retried = await w.db.get<{ deadlineMs: number; wireNonce: string }>(`${w.root}/launch/current`);
    expect(retried!.wireNonce).not.toBe(rawFirst!.wireNonce);
    expect(second.deadlineMs).toBe(retried!.deadlineMs - 1000);
    await first.complete?.(true);
    expect(await w.db.get(`${w.root}/launch/current`)).toEqual(retried);
    let derives = 0;
    const tool = successfulTool(w.rt.media.store);
    const rt: StudioReviewRuntime = {
      ...w.rt, media: {
        ...w.rt.media, tool: {
          ...tool, async derive(input) { derives++; return tool.derive(input); },
        }
      }
    };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "delayed-first", { epoch: first.epoch, attemptId: first.attemptId })).toBe(0);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "duplicate", { epoch: second.epoch, attemptId: second.attemptId })).toBe(0);
    expect(derives).toBe(1);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
    expect(await journalActs(w.db)).toEqual([readyAct]);
  });

  test("the review launch uses its safe cutoff after asynchronous authorization", async () => {
    let current = 500, requests = 0;
    const launcher = cloudRunMediaJobs({
      project: "studio-test", region: "us-central1", job: "studio-media",
      token: async () => "fixture", fetch: async () => { requests++; return new Response("{}"); }
    });
    const target = {
      ...address, id: `rm_${"a".repeat(40)}`, epoch: null, attemptId: holdId,
      deadlineMs: 600, now: () => current, authorize: async () => { current = 600; }
    };
    expect(await launcher.start(target)).toBe(false);
    expect(requests).toBe(0);
    current = 500;
    expect(await launcher.start({ ...target, authorize: async () => { } })).toBe(true);
    expect(requests).toBe(1);
  });

  test("archive sees a live launch permit even after the review finishes", async () => {
    const w = await world();
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: successfulTool(w.rt.media.store) } };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "fast-worker")).toBe(0);
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual([]);
    expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, address, now, 1000))).state).toBe("busy");
    expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, address, now + 31_001, 1000))).state).toBe("clear");
  });

  test("archive fails closed on malformed or mismatched live launch permits", async () => {
    const w = await world();
    const path = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMediaLaunchPermits/current`;
    const valid = await w.db.get<{ format: string; entries: { id: string; attemptId: string; deadlineMs: number }[] }>(path);
    if (!valid || !valid.entries[0]) throw new Error("launch permit missing");
    expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, address, now, 1000))).state).toBe("busy");
    const entry = valid.entries[0];
    const bad = [
      { ...valid, format: "unknown" },
      { ...valid, entries: [{ ...entry, id: "invalid" }] },
      { ...valid, entries: [{ ...entry, attemptId: "invalid" }] },
      { ...valid, entries: [{ ...entry, deadlineMs: -1 }] },
      { ...valid, entries: [{ id: entry.id, deadlineMs: entry.deadlineMs }] },
      { ...valid, entries: [entry, entry] },
      { ...valid, entries: [{ ...entry, attemptId: resumedHoldId }] },
      { ...valid, entries: [{ ...entry, deadlineMs: entry.deadlineMs + 1 }] },
    ];
    for (const value of bad) {
      await w.db.transaction(async (tx) => { tx.set(path, value); });
      expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, address, now, 1000))).state).toBe("not_ready");
    }
    await w.db.transaction(async (tx) => { tx.set(path, valid); });
    expect((await w.db.transaction((tx) => inspectStudioReviewArchive(tx, address, now, 1000))).state).toBe("busy");
  });

  test("paused recovery leaves a finished review's pending notification and token untouched", async () => {
    const w = await world();
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, tool: successfulTool(w.rt.media.store) } };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "winner")).toBe(0);
    const journal = await readStudioActJournal(w.db, address);
    expect(Object.values(journal!.entries).map((entry) => entry.act)).toEqual([readyAct]);
    const finished = await w.db.get(w.statePath);
    w.setTime(now + 32_001);
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "held")); });
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "late-replay")).toBe(0);
    expect(await recoverStudioReviewWork(rt, address)).toBe(0);
    expect((await reclaimStudioReviewStaging(rt, { untilMs: now + 35_000 })).deleted).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(finished);
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
    await w.db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold(holdId, "released")); });
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
  });

  test("a delayed same-epoch launch retains its ticket while the replaced wire nonce cannot send", async () => {
    const w = await world();
    const old = w.launches[0]!;
    const before = await w.db.get(w.statePath), index = await readStudioReviewWorkIndex(w.db, address);
    const oldMarker = await w.db.get<{ wireNonce: string }>(`${w.root}/launch/current`);
    w.setTime(now + 62_001);
    expect(await recoverStudioReviewWork(w.rt, address, null)).toBe(1);
    const current = w.launches.at(-1)!;
    await current.complete?.(true);
    const currentMarker = await w.db.get<{ wireNonce: string }>(`${w.root}/launch/current`);
    expect(current.epoch).toBeNull();
    expect(current.attemptId).toBe(old.attemptId);
    expect(currentMarker!.wireNonce).not.toBe(oldMarker!.wireNonce);
    await expect(old.authorize()).rejects.toThrow("review launch permit lost");
    expect(await w.db.get(w.statePath)).toEqual(before);
    expect(await w.db.get(w.claimPath)).toBeNull();
    expect(await readStudioReviewWorkIndex(w.db, address)).toEqual(index);
    expect(await journalActs(w.db)).toEqual([]);
    let transcodes = 0;
    const tool = successfulTool(w.rt.media.store);
    const rt: StudioReviewRuntime = {
      ...w.rt, media: {
        ...w.rt.media, tool: {
          ...tool, async derive(input) { transcodes++; return tool.derive(input); },
        }
      }
    };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "delayed-original", { epoch: old.epoch, attemptId: old.attemptId })).toBe(0);
    expect(transcodes).toBe(1);
    expect(await journalActs(w.db)).toEqual([readyAct]);
    const finished = await w.db.get(w.statePath), claim = await w.db.get(w.claimPath), journal = await readStudioActJournal(w.db, address);
    const writes: string[] = [];
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: (body) => w.db.transaction((tx) => body({
        get: (path) => tx.get(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    };
    expect(await executeStudioMediaJob({ ...rt, db }, address, w.requested.id, "duplicate", { epoch: current.epoch, attemptId: current.attemptId })).toBe(0);
    expect(writes).toEqual([]);
    expect(await w.db.get(w.statePath)).toEqual(finished);
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
    expect(transcodes).toBe(1);
  });

  for (const scenario of [
    { name: "legacy failed", state: "failed", attempt: 2, runner: "old", nextAttempt: 3 },
    { name: "legacy queued", state: "queued", attempt: 0, runner: null, nextAttempt: 1 },
    { name: "expired running", state: "running", attempt: 2, runner: "old", nextAttempt: 3 },
    { name: "queued beyond the ordinary attempt limit", state: "queued", attempt: 5, runner: null, nextAttempt: 6 },
  ] as const) {
    test(`${scenario.name} committed recovery uses the execution identity and journals once`, async () => {
      const w = await committedWorld();
      const before: StudioReviewMediaState = {
        ...w.state, state: scenario.state, attempt: scenario.attempt, runner: scenario.runner,
        leaseUntil: scenario.state === "running" ? new Date(now - 1000).toISOString() : null,
        failure: scenario.state === "failed" ? { code: "worker_unavailable", detail: "Old failure" } : null, outputs: null
      };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, before); });
      const claimBefore = JSON.stringify(await w.db.get(w.claimPath));
      w.unblock();
      expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "recovery")).toBe(0);
      const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect(finished?.state).toBe("finished");
      expect([finished?.runner, finished?.attempt, finished?.failure]).toEqual(["recovery", scenario.nextAttempt, null]);
      expect(finished?.outputs).toEqual(w.outputs);
      expect(JSON.stringify(await w.db.get(w.claimPath))).toBe(claimBefore);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(await journalActs(w.db)).toEqual([readyAct]);
      const journal = await readStudioActJournal(w.db, address);
      expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "replay")).toBe(0);
      expect(await w.db.get(w.statePath)).toEqual(finished);
      expect(await readStudioActJournal(w.db, address)).toEqual(journal);
    });
  }

  for (const failure of ["returns false", "throws"] as const) {
    test(`a ${failure} relaunch cannot demote a committed review`, async () => {
      const w = await committedWorld();
      const expired: StudioReviewMediaState = { ...w.state, leaseUntil: new Date(now - 1000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, expired); });
      w.setTime(now + 62_001);
      const claimBefore = JSON.stringify(await w.db.get(w.claimPath));
      let starts = 0;
      const rt: StudioReviewRuntime = {
        ...w.rt, media: {
          ...w.rt.media, tool: null, jobs: {
            async start() { starts++; if (failure === "throws") throw new Error("launcher unavailable"); return false; },
          }
        }
      };
      const result = await requestStudioReviewMedia(rt, address, w.input, null);
      expect(result.started).toBe(false);
      expect(starts).toBe(1);
      expect(result.state).toEqual(expired);
      expect(await w.db.get(w.statePath)).toEqual(expired);
      expect(JSON.stringify(await w.db.get(w.claimPath))).toBe(claimBefore);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
    });
  }

  test("a live committed claim defers other executions until its lease expires", async () => {
    const w = await committedWorld();
    const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
    const staging = w.store.staging!;
    let promotions = 0;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          promotions++; return staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    w.unblock();
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "R2")).toBe(0);
    expect(promotions).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(live);
    expect(await w.db.get(w.claimPath)).toEqual(w.claim);
    expect(await journalActs(w.db)).toEqual([]);
    w.setTime(now + 11 * 60_000);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "R2")).toBe(0);
    const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
    expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", "R2", 3]);
    expect(promotions).toBeGreaterThan(0);
    expect(await journalActs(w.db)).toEqual([readyAct]);
    const journal = await readStudioActJournal(w.db, address);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "R1")).toBe(0);
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
  });

  for (const invalid of [{ runner: null, attempt: 2 }, { runner: "original", attempt: 0 }] as const) {
    test(`a live committed holder without a valid runner or attempt is refused (${invalid.runner ?? "null"}, ${invalid.attempt})`, async () => {
      const w = await committedWorld();
      const live: StudioReviewMediaState = { ...w.state, ...invalid, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
      const claim = await w.db.get(w.claimPath);
      w.unblock();
      await expect(executeStudioMediaJob(w.rt, address, w.requested.id, "new-runner")).rejects.toBeInstanceOf(StateConflict);
      expect(await w.db.get(w.statePath)).toEqual(live);
      expect(await w.db.get(w.claimPath)).toEqual(claim);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(await journalActs(w.db)).toEqual([]);
    });
  }

  for (const nextRunner of ["R1", "R3"] as const) {
    test(`an expired recovery claimant loses to replacement ${nextRunner} and only the new holder journals`, async () => {
      const w = await committedWorld();
      const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
      const firstEntered = Promise.withResolvers<void>(), firstRelease = Promise.withResolvers<void>();
      const nextEntered = Promise.withResolvers<void>(), nextRelease = Promise.withResolvers<void>();
      const staging = w.store.staging!;
      let calls = 0;
      const store: StudioMediaStore = {
        ...w.store, staging: {
          ...staging, async promote(...args) {
            const call = ++calls;
            if (call === 1) { firstEntered.resolve(); await firstRelease.promise; }
            else if (call === 2) { nextEntered.resolve(); await nextRelease.promise; }
            return staging.promote(...args);
          }
        }
      };
      const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
      w.unblock();
      w.setTime(now + 11 * 60_000);
      const old = executeStudioMediaJob(rt, address, w.requested.id, "R2");
      let next: Promise<0 | 1> | null = null;
      try {
        await firstEntered.promise;
        w.setTime(now + 22 * 60_000);
        next = executeStudioMediaJob(rt, address, w.requested.id, nextRunner);
        await nextEntered.promise;
        firstRelease.resolve();
        expect(await old).toBe(0);
        const claimed = await w.db.get<StudioReviewMediaState>(w.statePath);
        expect([claimed?.state, claimed?.runner, claimed?.attempt]).toEqual(["running", nextRunner, 4]);
        expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
        expect(await journalActs(w.db)).toEqual([]);
        nextRelease.resolve();
        expect(await next).toBe(0);
        const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
        expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", nextRunner, 4]);
        expect(await w.db.get(w.claimPath)).toEqual(w.claim);
        expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
        expect(await journalActs(w.db)).toEqual([readyAct]);
      } finally {
        firstRelease.resolve(); nextRelease.resolve();
        await old.catch(() => undefined);
        if (next !== null) await next.catch(() => undefined);
      }
    });
  }

  test("a second live execution waits while the winning claimant completes", async () => {
    const w = await committedWorld();
    const live: StudioReviewMediaState = { ...w.state, runner: "R1", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, live); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const staging = w.store.staging!;
    let calls = 0;
    const store: StudioMediaStore = {
      ...w.store, staging: {
        ...staging, async promote(...args) {
          if (++calls === 1) { entered.resolve(); await release.promise; }
          return staging.promote(...args);
        }
      }
    };
    const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, store } };
    w.unblock();
    w.setTime(now + 11 * 60_000);
    const paused = executeStudioMediaJob(rt, address, w.requested.id, "R2");
    try {
      await entered.promise;
      expect(await executeStudioMediaJob(rt, address, w.requested.id, "R3")).toBe(0);
      const running = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([running?.state, running?.runner, running?.attempt]).toEqual(["running", "R2", 3]);
      expect(await journalActs(w.db)).toEqual([]);
      release.resolve();
      expect(await paused).toBe(0);
      const finished = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([finished?.state, finished?.runner, finished?.attempt]).toEqual(["finished", "R2", 3]);
      expect(await w.db.get(w.claimPath)).toEqual(w.claim);
      expect(await journalActs(w.db)).toEqual([readyAct]);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
    } finally {
      release.resolve();
      await paused.catch(() => undefined);
    }
  });

  test("a changed immutable commit is refused at the final recovery transaction", async () => {
    const w = await committedWorld();
    await w.db.transaction(async (tx) => { tx.set(w.statePath, { ...w.state, leaseUntil: new Date(now - 1000).toISOString() }); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let paused = false;
    const proofPath = `${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const proof = await w.db.get<{ digests: Record<string, unknown> }>(proofPath);
        if (!paused && proof && Object.keys(proof.digests).length === w.files.length) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return w.db.transaction(body);
      },
    };
    const rt: StudioReviewRuntime = { ...w.rt, db };
    w.unblock();
    const recovery = executeStudioMediaJob(rt, address, w.requested.id, "recovery");
    try {
      await entered.promise;
      expect(await w.db.get(`${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`)).not.toBeNull();
      const changed = {
        ...w.claim, committed: {
          ...w.claim.committed,
          outputs: { ...w.claim.committed.outputs, digest: `sha256:${"b".repeat(64)}` }
        }
      };
      await w.db.transaction(async (tx) => { tx.set(w.claimPath, changed); });
      release.resolve();
      expect(await recovery).toBe(1);
      const current = await w.db.get<StudioReviewMediaState>(w.statePath);
      expect([current?.state, current?.runner, current?.attempt]).toEqual(["running", "recovery", 2]);
      expect(await w.db.get(w.claimPath)).toEqual(changed);
      expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
      expect(await journalActs(w.db)).toEqual([]);
    } finally {
      release.resolve();
      await recovery.catch(() => undefined);
    }
  });

  test("a changed promotion proof cannot authorize finished media or a continuation", async () => {
    const w = await committedWorld();
    await w.db.transaction(async (tx) => { tx.set(w.statePath, { ...w.state, leaseUntil: new Date(now - 1000).toISOString() }); });
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const proofPath = `${w.root}/promotion/${String(w.claim.generation).padStart(20, "0")}/chunks/000000`;
    let paused = false;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        const proof = await w.db.get<{ digests: Record<string, unknown> }>(proofPath);
        if (!paused && proof && Object.keys(proof.digests).length === w.files.length) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return w.db.transaction(body);
      },
    };
    w.unblock();
    const recovery = executeStudioMediaJob({ ...w.rt, db }, address, w.requested.id, "recovery");
    try {
      await entered.promise;
      const proof = await w.db.get<{ digests: Record<string, { storeGeneration: number }> }>(proofPath);
      if (!proof) throw new Error("promotion proof missing");
      const [digest] = Object.keys(proof.digests);
      if (!digest) throw new Error("promotion proof empty");
      const changed = { ...proof, digests: { ...proof.digests, [digest]: { ...proof.digests[digest]!, storeGeneration: proof.digests[digest]!.storeGeneration + 1 } } };
      await w.db.transaction(async (tx) => { tx.set(proofPath, changed); });
      release.resolve();
      expect(await recovery).toBe(1);
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("running");
      expect(await journalActs(w.db)).toEqual([]);
    } finally {
      release.resolve();
      await recovery.catch(() => undefined);
    }
  });

  test("committed recovery attempt overflow refuses without changing state or claim", async () => {
    const w = await committedWorld();
    const queued: StudioReviewMediaState = {
      ...w.state, state: "queued", attempt: Number.MAX_SAFE_INTEGER,
      runner: null, leaseUntil: null, outputs: null, failure: null
    };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, queued); });
    const claim = await w.db.get(w.claimPath);
    w.unblock();
    await expect(executeStudioMediaJob(w.rt, address, w.requested.id, "overflow")).rejects.toBeInstanceOf(StateConflict);
    expect(await w.db.get(w.statePath)).toEqual(queued);
    expect(await w.db.get(w.claimPath)).toEqual(claim);
    expect(await w.db.get(`${w.root}/signal/media-ready`)).toBeNull();
    expect(await journalActs(w.db)).toEqual([]);
  });

  for (const kind of ["failed", "running without a lease"] as const) {
    for (const missing of ["source", "output"] as const) {
      test(`the reclaimer restarts a ${kind} committed review with staging missing from its ${missing}`, async () => {
        const w = await world();
        const fixture = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-state-finished.json", import.meta.url), "utf8")) as StudioReviewMediaState;
        const state: StudioReviewMediaState = {
          ...w.requested.state, state: kind === "failed" ? "failed" : "running",
          runner: "previous", attempt: 1, leaseUntil: null, outputs: null,
          failure: kind === "failed" ? { code: "worker_unavailable", detail: "Previous failure" } : null
        };
        const bytes = Buffer.from("unreferenced staging");
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        const stagedOwner: StudioMediaOwner = {
          ...address, unitId: "review-media/animatic", operation: w.requested.id,
          staging: { recordId: w.requested.id, generation: 1 }
        };
        const name = studioReviewStagingObjectName(stagedOwner, digest);
        const staged = await w.driver.upload("media-job-test", name, bytes, {
          contentType: "image/png", metadata: { digest, bytes: String(bytes.length), mediaType: "image/png" },
        });
        expect(JSON.stringify(fixture.outputs)).not.toContain(digest);
        const sources = missing === "source" ? {} : { [digest]: { generation: staged.generation, bytes: bytes.length, mediaType: "image/png" } };
        const claim = { schemaVersion: 1, generation: 1, committed: { outputs: fixture.outputs, sources } };
        await w.db.transaction(async (tx) => { tx.set(w.statePath, state); tx.set(w.claimPath, claim); });
        const starts: string[] = [];
        const rt: StudioReviewRuntime = { ...w.rt, media: { ...w.rt.media, jobs: { async start(target) { starts.push(target.id); return true; } } } };
        w.setTime(now + 62_001);
        const result = await reclaimStudioReviewStaging(rt, { untilMs: now + 123_000 });
        expect([result.deleted, result.kept]).toEqual([0, 2]);
        const objects = await w.driver.list("media-job-test", { prefix: "review-staging/", limit: 100 });
        expect(objects).toHaveLength(2);
        expect(objects.some((object) => object.name === name)).toBe(true);
        expect(objects.some((object) => object.name.includes("/source/"))).toBe(true);
        expect(starts).toEqual([w.requested.id]);
        expect((await w.driver.stat("media-job-test", name))?.generation).toBe(staged.generation);
        expect(await w.db.get(w.claimPath)).toEqual(claim);
      });
    }
  }

  test("finished and already failed records exit zero without touching them", async () => {
    const w = await world();
    const finished = JSON.parse(readFileSync(new URL("../../../contracts/studio/review-media/valid-state-finished.json", import.meta.url), "utf8")) as StudioReviewMediaState;
    await w.db.transaction(async (tx) => { tx.set(w.statePath, finished); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(finished);
    const failed: StudioReviewMediaState = { ...finished, state: "failed", outputs: null, failure: { code: "worker_unavailable", detail: "Unavailable" } };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, failed); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(failed);
  });

  test("a live worker's claim exits zero without changing its state", async () => {
    const w = await world();
    const running: StudioReviewMediaState = { ...w.requested.state, state: "running", runner: "other-execution", attempt: 1, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, running); tx.set(w.claimPath, { schemaVersion: 1, generation: 1 }); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(running);
    expect(await w.db.get(w.claimPath)).toEqual({ schemaVersion: 1, generation: 1 });
  });

  test("a task retry with the same execution id leaves a live claim alone", async () => {
    const w = await world();
    const running: StudioReviewMediaState = { ...w.requested.state, state: "running", runner: "same-execution", attempt: 1, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, running); tx.set(w.claimPath, { schemaVersion: 1, generation: 1 }); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "same-execution")).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(running);
  });

  test("a retry racing an earlier failed state reports its own new failure", async () => {
    const w = await world();
    const failed: StudioReviewMediaState = { ...w.requested.state, state: "failed", attempt: 1, runner: "previous", failure: { code: "worker_unavailable", detail: "Previous attempt failed" } };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, failed); });
    const transact = w.db.transaction.bind(w.db);
    let raced = false;
    w.db.transaction = async (body) => {
      if (!raced) {
        raced = true;
        await transact(async (tx) => { tx.set(w.statePath, w.requested.state); });
      }
      return transact(body);
    };
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "new-execution")).toBe(1);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.runner).toBe("new-execution");
  });

  test("a lost lease exits without overwriting the replacement claim", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const w = await world({ async derive() { entered.resolve(); await release.promise; throw new Error("old worker failed"); }, async transcribe() { throw new Error("No audio to transcribe"); } });
    const job = executeStudioMediaJob(w.rt, address, w.requested.id, "old-execution");
    await entered.promise;
    const previous = await w.db.get<StudioReviewMediaState>(w.statePath);
    if (!previous) throw new Error("worker did not claim");
    const replacement: StudioReviewMediaState = { ...previous, runner: "replacement", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, replacement); tx.set(w.claimPath, { schemaVersion: 1, generation: 2 }); });
    release.resolve();
    expect(await job).toBe(0);
    expect(await w.db.get(w.statePath)).toEqual(replacement);
    expect(await w.db.get(w.claimPath)).toEqual({ schemaVersion: 1, generation: 2 });
  });

  for (const loss of ["replacement", "expiry"] as const) test(`a decoder cannot publish or expose a copy after lease ${loss}`, async () => {
    const w = await world();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const bytes = Buffer.from("stale derived copy");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    let clock = now;
    const client = {
      async reviewMedia(_request: unknown, out: ArtifactStore) {
        entered.resolve();
        await release.promise;
        await out.put(bytes, "video/mp4");
        throw new Error("A stale copy was accepted");
      },
    };
    const rt = { ...w.rt, clock: () => clock, media: { ...w.rt.media, tool: isolatedReviewMediaTool(client as unknown as IsolatedMediaPort, w.rt.media.store) } };
    const job = executeStudioMediaJob(rt, address, w.requested.id, "old-execution");
    await entered.promise;
    const previous = await w.db.get<StudioReviewMediaState>(w.statePath);
    if (!previous) throw new Error("worker did not claim");
    let expectedState = previous;
    if (loss === "replacement") {
      expectedState = { ...previous, runner: "replacement", attempt: 2, leaseUntil: new Date(now + 600_000).toISOString() };
      await w.db.transaction(async (tx) => { tx.set(w.statePath, expectedState); tx.set(w.claimPath, { schemaVersion: 1, generation: 2 }); });
    } else {
      clock = now + 600_001;
    }
    release.resolve();
    const result = await job;
    const producedBy: StudioMediaOwner = { ...address, unitId: "review-media/animatic", operation: w.requested.id };
    expect(await w.driver.stat("media-job-test", `store-v2/sha256/${digest.slice(7, 9)}/${digest.slice(7)}`)).toBeNull();
    expect(await w.db.get(hostedArtifactPath(address.accountId, digest))).toBeNull();
    expect(await w.db.get(hostedArtifactProductionGrantPath(address.accountId, digest, address.productionId))).toBeNull();
    expect(await w.db.get(hostedArtifactSourceGrantPath(address.accountId, digest, producedBy))).toBeNull();
    expect(await w.rt.media.store.stat(address, digest)).toBeNull();
    expect(await w.rt.media.store.readRange(address, digest, { start: 0, end: bytes.length - 1 })).toBeNull();
    expect(await w.db.get(w.statePath)).toEqual(expectedState);
    expect(result).toBe(0);
  });

  test("a newly failed claim exits one and records the failure", async () => {
    const w = await world();
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "this-execution")).toBe(1);
    const state = await w.db.get<StudioReviewMediaState>(w.statePath);
    expect(state?.state).toBe("failed");
    expect(state?.failure?.code).toBe("worker_unavailable");
  });

  test("an exhausted claim exits one instead of reporting success", async () => {
    const w = await world();
    const exhausted: StudioReviewMediaState = { ...w.requested.state, attempt: 3 };
    await w.db.transaction(async (tx) => { tx.set(w.statePath, exhausted); });
    expect(await executeStudioMediaJob(w.rt, address, w.requested.id, "fourth-execution")).toBe(1);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.failure?.code).toBe("worker_unavailable");
  });

  test("a committed review journals readiness only after recovered promotion is durable", async () => {
    const w = await world();
    const store = w.rt.media.store;
    if (store.staging === undefined) throw new Error("staging is unavailable");
    let blockPromotion = true;
    const staging = {
      ...store.staging,
      async promote(...args: Parameters<NonNullable<typeof store.staging>["promote"]>) {
        return blockPromotion ? null : store.staging!.promote(...args);
      },
    };
    const guardedStore = { ...store, staging };
    const tool = successfulTool(guardedStore);
    const rt = { ...w.rt, media: { ...w.rt.media, store: guardedStore, tool } };
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "first-execution")).toBe(1);
    expect(await journalActs(w.db)).toEqual([]);
    expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).not.toBe("finished");
    expect(await w.db.get(w.claimPath)).toHaveProperty("committed");
    blockPromotion = false;
    await expireCurrentLease(w);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "recovery-execution")).toBe(0);
    expect(await journalActs(w.db)).toEqual([readyAct]);
    const journal = await readStudioActJournal(w.db, address);
    expect(await executeStudioMediaJob(rt, address, w.requested.id, "duplicate-execution")).toBe(0);
    expect(await readStudioActJournal(w.db, address)).toEqual(journal);
  });

  test("the local launcher starts the engine without waiting for its work", async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<void>(), cleaned = Promise.withResolvers<void>();
    let accepted = false;
    const w = await world({
      async derive({ send }) {
        await send.authorize();
        const signal = send.signal();
        entered.resolve();
        await release.promise;
        signal.throwIfAborted();
        await send.complete?.();
        throw new Error("local tool failed");
      },
      async transcribe() { throw new Error("No audio to transcribe"); },
    }, async (target, rt, _driver, db) => {
      const statePath = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${target.id}/state/current`;
      const transact = db.transaction.bind(db);
      db.transaction = async (body) => {
        const result = await transact(body);
        if ((await db.get<StudioReviewMediaState>(statePath))?.state === "failed") completed.resolve();
        return result;
      };
      accepted = await localMediaJobs(rt, async () => { cleaned.resolve(); }).start(target);
      return accepted;
    });
    expect(accepted).toBe(true);
    try {
      await entered.promise;
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("running");
      release.resolve();
      await completed.promise;
      await cleaned.promise;
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("failed");
    } finally { release.resolve(); }
  });

  test("repeated detached jobs release only their private cache roots", async () => {
    const parent = await mkdtemp(join(tmpdir(), "studio-local-jobs-"));
    dirs.push(parent);
    const canonicalParent = await realpath(parent);
    for (let index = 0; index < 2; index++) {
      const jobRoot = join(parent, `job-${index}`);
      const canonicalRoot = join(canonicalParent, `job-${index}`);
      const finished = Promise.withResolvers<void>();
      let accepted = false, liveDigest = "";
      const w = await world(null, async (target, base, driver, db) => {
        const live = await base.media.store.put(owner, Buffer.from(`live media ${index}`), "video/mp4");
        liveDigest = live.digest;
        const source = new GcsArtifactStore({ bucket: "media-job-test", storageDriver: driver, localCacheDir: jobRoot, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, privateCacheRoot: true });
        const store = createStudioMediaStore({
          db, bucket: "media-job-test", driver, cacheDir: jobRoot, privateCacheRoot: true,
          clock: base.clock ?? Date.now, maxClockSkewMs: base.maxClockSkewMs,
          probe: async (_source, _type, boundary) => {
            if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
            return { durationSeconds: 6 };
          },
        });
        const rt = { ...base, media: { ...base.media, store, tool: successfulTool(store) } };
        const cleanup = async () => {
          try {
            await store.dispose!();
            await source.dispose();
            await destroyPrivateArtifactCacheRoot(jobRoot);
          } finally { finished.resolve(); }
        };
        expect(artifactCacheRoots()).toContain(canonicalRoot);
        accepted = await localMediaJobs(rt, cleanup).start(target);
        return accepted;
      });
      expect(accepted).toBe(true);
      await finished.promise;
      expect((await w.db.get<StudioReviewMediaState>(w.statePath))?.state).toBe("finished");
      expect(artifactCacheRoots()).not.toContain(canonicalRoot);
      expect(existsSync(jobRoot)).toBe(false);
      expect(await w.rt.media.store.stat(address, liveDigest)).toMatchObject({ digest: liveDigest });
    }
  });

  test("validates the job environment and arguments before opening cloud clients", () => {
    expect(readStudioMediaJobEnvironment(env)).toEqual({ project: env.STUDIO_GCP_PROJECT, database: env.STUDIO_FIRESTORE_DATABASE, bucket: env.STUDIO_MEDIA_BUCKET, inspectionUrl: env.STUDIO_INSPECTION_URL, runner: env.CLOUD_RUN_EXECUTION });
    for (const name of Object.keys(env)) expect(() => readStudioMediaJobEnvironment({ ...env, [name]: "" })).toThrow(name);
    expect(() => readStudioMediaJobEnvironment({ ...env, STUDIO_INSPECTION_URL: "https://user:pass@example.com/path" })).toThrow("STUDIO_INSPECTION_URL");
    const id = "rm_" + "a".repeat(40);
    expect(readStudioMediaJobArguments(["--account", address.accountId, "--production", address.productionId, "--record", id])).toEqual({ address, id });
    const base = ["--account", address.accountId, "--production", address.productionId, "--record", id];
    expect(readStudioMediaJobArguments([...base, "--epoch", "none", "--launch", holdId])).toEqual({ address, id, launch: { epoch: null, attemptId: holdId } });
    expect(readStudioMediaJobArguments([...base, "--epoch", holdId, "--launch", resumedHoldId])).toEqual({ address, id, launch: { epoch: holdId, attemptId: resumedHoldId } });
    expect(() => readStudioMediaJobArguments([...base, "--epoch", holdId])).toThrow("Expected");
    expect(() => readStudioMediaJobArguments([...base, "--epoch", "bad", "--launch", holdId])).toThrow("Invalid media job launch");
    expect(() => readStudioMediaJobArguments(["--account", address.accountId, "--production", address.productionId, "--record", "../other"])).toThrow("Invalid media job arguments");
    expect(() => readStudioMediaJobArguments(["--record", id])).toThrow("Expected");
  });
});
