import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import type { StudioPolicySnapshot } from "../../../packages/core/src/studio/policy.ts";
import type { StudioReviewSource } from "../../../packages/core/src/studio/review-media.ts";
import { hostedArtifactLayerGrantPath, hostedArtifactProductionGrantPath } from "../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Production, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioAccessOf, studioInvitationPath, studioInvitationWithdrawalPath, studioMemberIndexPath, type StudioAccess } from "../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { addStudioRecording } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { recordStudioRights } from "../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import { studioHeadPath, studioPolicyPath, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { createStudioProduction } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { seedStarterFixture } from "../../../packages/pipeline/test/studio/fixtures/starter-production.ts";
import { audioRecordingFixture, AUDIO_NOW } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { inheritedRecordingRough } from "../../../packages/pipeline/test/studio/fixtures/audio-plan-lineage.ts";
import { planStudioInvitation } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { createStudioMediaStore, studioMediaRef } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaOwner, StudioMediaStore, StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { readStudioPlacement } from "../../../packages/pipeline/src/hosted/studio/projects.ts";
import { STUDIO_STARTER } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { requestStudioReviewMedia, studioViewMediaDigests, type StudioReviewRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readScopedStudioStageView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StageId, StudioBlock, StudioMediaRef, StudioStageMade } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/audio/stages/index.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import { createStudioRequestListener, studioRuntimeOf } from "../server/app.ts";
import type { StudioServerDeps } from "../server/deps.ts";
import { MEDIA_RANGE_CAP } from "../server/media-range.ts";
import { studioMediaRoutes } from "../server/routes/media.ts";
import { studioReviewRoutes } from "../server/routes/review.ts";
import { revokeSession } from "../server/session.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { closeServer, commissionBody, listenLoopback, loopbackRequest, testDeps } from "./support.ts";

const OWNER = "acct_media_owner";
const SCREENER = "acct_media_screener";
const STRANGER = "acct_media_stranger";
const PERSON = { kind: "person" as const, accountId: OWNER };
const NOW = Date.UTC(2026, 10, 16, 12);
const MADE_BY = { maker: { kind: "system" as const, label: "Studio" }, at: new Date(NOW).toISOString() };
const OPTIONS = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };
const ownerAgentGrants = async (_accountId: string) => [];
const BUCKET = "media-route-fixture";

type Response = { readonly status: number; readonly headers: IncomingHttpHeaders; readonly body: Buffer };
function request(port: number, path: string, session?: SignedIn, headers: Record<string, string> = {}): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const req = httpRequest({
    host: "127.0.0.1", port, method: "GET", path, agent: false,
    headers: { ...(session === undefined ? {} : { cookie: session.cookie }), ...headers }
  }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer) => chunks.push(chunk));
    res.on("error", reject);
    res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on("error", reject);
  req.end();
  return promise;
}
function expectError(response: Response, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(JSON.parse(response.body.toString("utf8"))).toEqual({ error: code });
}

class ReplacingDriver extends MemoryGcsStorageDriver {
  calls = 0;
  replaceOnCall: number | null = null;
  readonly ranges: { start: number; end: number }[] = [];
  holdNextRange = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  readonly twoStats = Promise.withResolvers<void>();
  watchedStats = 0;
  watchStats = false;
  abortedRanges = 0;
  // Starts the phase under test: the publication reads made during setup are not part of it.
  beginSegment(): void {
    this.ranges.splice(0);
    this.abortedRanges = 0;
  }
  override async stat(bucket: string, path: string) {
    if (this.watchStats && ++this.watchedStats === 2) this.twoStats.resolve();
    return super.stat(bucket, path);
  }
  override async downloadRange(bucket: string, path: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
    this.calls++;
    this.ranges.push(range);
    if (this.holdNextRange) {
      this.holdNextRange = false;
      this.entered.resolve();
      const aborted = Promise.withResolvers<void>();
      const onAbort = () => { this.abortedRanges++; aborted.resolve(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (signal?.aborted) onAbort();
        await Promise.race([this.release.promise, aborted.promise]);
        signal?.throwIfAborted();
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    }
    if (this.calls === this.replaceOnCall) {
      const existing = await super.stat(bucket, path);
      if (existing === null) throw new Error("fixture object missing");
      await super.upload(bucket, path, Buffer.alloc(existing.size, 0x91));
    }
    return super.downloadRange(bucket, path, range, generation);
  }
}

interface MediaWorld {
  readonly db: MemoryStateDatabase;
  readonly deps: StudioServerDeps;
  readonly rt: StudioRuntime & { readonly media: StudioMediaRuntime };
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly owner: SignedIn;
  readonly productionId: string;
  readonly driver: ReplacingDriver;
  readonly store: StudioMediaStore;
  readonly ownerOf: (operation: string) => StudioMediaOwner;
  readonly show: (stage: "brief" | "audience" | "screening", refs: readonly StudioMediaRef[], productionId?: string) => void;
  readonly showMade: (stage: "brief" | "audience" | "screening", made: StudioStageMade) => void;
  readonly ref: (stage: StageId, digest: string, kind?: StudioMediaRef["kind"]) => StudioMediaRef;
  readonly path: (stage: string, digest: string, id?: string) => string;
  readonly screener: () => Promise<{ session: SignedIn; access: StudioAccess; invitation: { readonly id: string } }>;
  readonly reads: () => number;
  readonly setHiddenProbe: (value: boolean) => void;
  readonly afterRead: (action: () => Promise<void>) => void;
  readonly beforeFence: (action: () => Promise<void>) => void;
  readonly close: () => Promise<void>;
}

async function withWorld(run: (w: MediaWorld) => Promise<void>): Promise<void> {
  const w = await makeWorld();
  try { await run(w); } finally { await w.close(); }
}

async function detachFixtureEngine(db: MemoryStateDatabase, address: { accountId: string; productionId: string }) {
  const path = hostedProductionPath(address.accountId, address.productionId);
  const production = await db.get<Production>(path);
  await ensureStudioTitle(db, address, "Recorded conversation");
  if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("fixture production missing");
  await db.transaction(async (tx) => {
    tx.delete(studioHeadPath(address.accountId, address.productionId));
    tx.set(path, { ...production, state: { ...production.state as Record<string, unknown>, engine: null } });
  });
}

async function makeWorld(): Promise<MediaWorld> {
  const dir = await mkdtemp(join(tmpdir(), "studio-media-route-"));
  const db = new MemoryStateDatabase();
  const deps = testDeps({ db, clock: { now: () => NOW } });
  const owner = await signIn(deps, OWNER);
  const baseRuntime = studioRuntimeOf(deps);
  const productionId = await seedStarterFixture(baseRuntime, OWNER, "Media route", "media-route");
  const address = { accountId: OWNER, productionId };
  const driver = new ReplacingDriver();
  const underlying = createStudioMediaStore({ db, bucket: BUCKET, driver, cacheDir: dir, probe: async () => ({ durationSeconds: 6 }) });
  let storeReads = 0;
  let afterRead: (() => Promise<void>) | null = null;
  let beforeFence: (() => Promise<void>) | null = null;
  const store: StudioMediaStore = {
    ...underlying,
    async stat(...args) { storeReads++; return underlying.stat(...args); },
    async readRange(...args) {
      storeReads++;
      const result = await underlying.readRange(...args);
      if (afterRead !== null) { const action = afterRead; afterRead = null; await action(); }
      return result;
    },
  };
  const state: StateDatabase = {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    async transaction(body) {
      if (body.name === "mediaResponseFence" && beforeFence !== null) {
        const action = beforeFence; beforeFence = null; await action();
      }
      return db.transaction(body);
    },
  };
  const rt = { ...baseRuntime, db: state, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() { } } };
  const ownerOf = (operation: string) => ({ ...address, unitId: "fixture", operation });
  const shown = new Map<string, StudioStageMade>();
  let probeHidden = false;
  const stages = ["brief", "audience", "screening"] as const;
  const originals = stages.map((stage) => [stage, Object.getOwnPropertyDescriptor(STUDIO_STAGE_MODULES, stage)!] as const);
  for (const stage of stages) {
    const original = STUDIO_STAGE_MODULES[stage];
    Object.defineProperty(STUDIO_STAGE_MODULES, stage, {
      configurable: true, enumerable: true, writable: true,
      value: {
        ...original, async made(ctx: { address: { productionId: string } }) {
          if (stage === "brief" && probeHidden) await store.stat(address, `sha256:${"0".repeat(64)}`);
          return shown.get(`${ctx.address.productionId}:${stage}`) ?? { kind: "nothing", text: "Nothing here yet." };
        }
      },
    });
  }
  function show(stage: typeof stages[number], refs: readonly StudioMediaRef[], id = productionId): void {
    shown.set(`${id}:${stage}`, {
      kind: "document", madeBy: MADE_BY, blocks: refs.map((media, index) =>
        ({ type: "sketch" as const, shotId: `shot_${index}`, media, caption: "Still" }))
    });
  }
  function showMade(stage: typeof stages[number], made: StudioStageMade): void {
    shown.set(`${productionId}:${stage}`, made);
  }
  function ref(stage: StageId, digest: string, kind: StudioMediaRef["kind"] = "image"): StudioMediaRef {
    return studioMediaRef({ productionId, stageId: stage, artifactId: "fixture", revision: 1, digest, kind });
  }
  function path(stage: string, digest: string, id = productionId): string {
    return `/api/studio/productions/${id}/stages/${stage}/media/${digest.slice(7)}`;
  }
  async function screener() {
    const session = await signIn(deps, SCREENER);
    const production = await db.get<Production>(hostedProductionPath(OWNER, productionId));
    if (production === null || typeof production.state !== "object" || production.state === null || Array.isArray(production.state)) throw new Error("production missing");
    const version = production.state["policyVersion"];
    if (typeof version !== "number") throw new Error("policy missing");
    const policy = await db.get<StudioPolicySnapshot>(studioPolicyPath(OWNER, productionId, version));
    if (policy === null) throw new Error("policy missing");
    const plan = planStudioInvitation({
      address, owner: PERSON, ownerEmail: `${OWNER}@example.test`, email: `${SCREENER}@example.test`,
      role: "screener", accountId: SCREENER, policy, invitationId: `inv_${SCREENER}`, invitations: [], createdAt: new Date(NOW).toISOString()
    });
    await db.transaction(async (tx) => {
      tx.set(studioPolicyPath(OWNER, productionId, version), { ...policy, memberships: plan.memberships });
      tx.create(studioInvitationPath(address, plan.invitation.id), plan.invitation);
      tx.create(studioMemberIndexPath(SCREENER), {
        format: "studio-member-v1", productions: [{
          ownerAccountId: OWNER,
          productionId, invitationId: plan.invitation.id, role: "screener"
        }]
      });
    });
    const access = await studioAccessOf(db, { accountId: SCREENER, email: `${SCREENER}@example.test` }, productionId);
    return { session, access, invitation: plan.invitation };
  }
  return {
    db, deps, rt, address, owner, productionId, driver, store, ownerOf, show, showMade, ref, path, screener,
    reads: () => storeReads, setHiddenProbe: (value: boolean) => { probeHidden = value; },
    afterRead: (action: () => Promise<void>) => { afterRead = action; },
    beforeFence: (action: () => Promise<void>) => { beforeFence = action; },
    async close() { for (const [stage, descriptor] of originals) Object.defineProperty(STUDIO_STAGE_MODULES, stage, descriptor); await rm(dir, { recursive: true, force: true }); },
  };
}

describe("studio media route", () => {
  test("serves only the current stage projection, with exact binary ranges and uniform refusals", async () => {
    await withWorld(async (w) => {
      const stillBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x80, 0x01]);
      const videoBytes = Buffer.from([0x01, 0x02, 0x80, 0xff, 0x05, 0x06, 0x07, 0x08, 0x09]);
      const otherBytes = Buffer.from("other stage media");
      const still = await w.store.put(w.ownerOf("still"), stillBytes, "image/png");
      const video = await w.store.put(w.ownerOf("video"), videoBytes, "video/mp4");
      const other = await w.store.put(w.ownerOf("other"), otherBytes, "image/jpeg");
      const html = await w.store.put(w.ownerOf("html"), Buffer.from("<script>bad</script>"), "text/html");
      w.show("brief", [w.ref("brief", still.digest), w.ref("brief", video.digest, "video"), w.ref("brief", html.digest)]);
      w.show("audience", [w.ref("audience", other.digest)]);
      const stranger = await signIn(w.deps, STRANGER);
      // A second production in the same account, a real commission: an account holds one starter.
      const second = await createStudioProduction(w.rt, { accountId: OWNER, person: PERSON, ...commissionBody("Other", "other-media") });
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const stillResult = await request(port, w.path("brief", still.digest), w.owner);
        expect(stillResult.status).toBe(200);
        expect(stillResult.body.equals(stillBytes)).toBe(true);
        expect(stillResult.headers["content-type"]).toBe("image/png");
        expect(stillResult.headers["content-length"]).toBe(String(stillBytes.length));
        expect(stillResult.headers["accept-ranges"]).toBe("bytes");
        expect(stillResult.headers["cache-control"]).toBe("private, no-store");
        expect(stillResult.headers["x-content-type-options"]).toBe("nosniff");
        expect(stillResult.headers["content-security-policy"]).toContain("default-src 'self'");
        const part = await request(port, w.path("brief", video.digest), w.owner, { range: "bytes=2-5" });
        expect(part.status).toBe(206);
        expect(part.body.equals(videoBytes.subarray(2, 6))).toBe(true);
        expect(part.headers["content-range"]).toBe(`bytes 2-5/${videoBytes.length}`);
        expect(part.headers["content-type"]).toBe("video/mp4");
        expect(part.headers["content-length"]).toBe("4");
        expect(part.headers["cache-control"]).toBe("private, no-store");
        for (const range of ["bytes=5-2", "bytes=0-1,4-5", `bytes=${videoBytes.length}-`]) {
          const invalid = await request(port, w.path("brief", video.digest), w.owner, { range });
          expect(invalid.status).toBe(416);
          expect(invalid.headers["content-range"]).toBe(`bytes */${videoBytes.length}`);
          expect(invalid.body.byteLength).toBe(0);
        }
        expectError(await request(port, w.path("brief", still.digest)), 401, "unauthenticated");
        expectError(await request(port, w.path("brief", still.digest), w.owner, { authorization: "Bearer token" }), 401, "bearer_refused");
        const misses = [
          await request(port, w.path("brief", still.digest, second.productionId), w.owner),
          await request(port, w.path("brief", other.digest), w.owner),
          await request(port, w.path("brief", `sha256:${"f".repeat(64)}`), w.owner),
          await request(port, w.path("brief", still.digest), stranger),
          await request(port, w.path("no-such-stage", still.digest), w.owner),
          await request(port, w.path("brief", `sha256:${"A".repeat(64)}`), w.owner),
          await request(port, w.path("brief", html.digest), w.owner),
        ];
        for (const miss of misses) expectError(miss, 404, "not_found");
        expect(new Set(misses.map((miss) => miss.body.toString("utf8"))).size).toBe(1);
      });
    });
  });

  test("caps open-ended ranges and requires a range above sixteen MiB", async () => {
    await withWorld(async (w) => {
      const bytes = Buffer.alloc(8 * 1024 * 1024, 0xa6);
      bytes[0] = 0x01; bytes[MEDIA_RANGE_CAP - 1] = 0x02; bytes[MEDIA_RANGE_CAP] = 0x03;
      const large = Buffer.alloc(16 * 1024 * 1024 + 1, 0xb7);
      const video = await w.store.put(w.ownerOf("large-video"), bytes, "video/mp4");
      const bigger = await w.store.put(w.ownerOf("larger-still"), large, "image/png");
      w.show("brief", [w.ref("brief", video.digest, "video"), w.ref("brief", bigger.digest)]);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const partial = await request(port, w.path("brief", video.digest), w.owner, { range: "bytes=0-" });
        expect(partial.status).toBe(206);
        expect(partial.headers["content-range"]).toBe(`bytes 0-${MEDIA_RANGE_CAP - 1}/${bytes.length}`);
        expect(partial.body.equals(bytes.subarray(0, MEDIA_RANGE_CAP))).toBe(true);
        expect(w.driver.ranges.at(-1)).toEqual({ start: 0, end: MEDIA_RANGE_CAP - 1 });
        const missingRange = await request(port, w.path("brief", bigger.digest), w.owner);
        expectError(missingRange, 416, "range_required");
        expect(missingRange.headers["content-range"]).toBe(`bytes */${large.length}`);
        const tail = await request(port, w.path("brief", bigger.digest), w.owner, { range: "bytes=-2" });
        expect(tail.status).toBe(206);
        expect(tail.headers["content-range"]).toBe(`bytes ${large.length - 2}-${large.length - 1}/${large.length}`);
        expect(tail.body.equals(large.subarray(large.length - 2))).toBe(true);
      });
    });
  });

  test("rechecks the fresh projection even when its stage digest did not move", async () => {
    await withWorld(async (w) => {
      const old = await w.store.put(w.ownerOf("old"), Buffer.from("old still"), "image/png");
      const current = await w.store.put(w.ownerOf("current"), Buffer.from("new still"), "image/png");
      const access = await studioAccessOf(w.db, { accountId: OWNER, email: `${OWNER}@example.test` }, w.productionId);
      w.show("brief", [w.ref("brief", old.digest)]);
      const first = await readScopedStudioStageView(w.rt, access, "brief", OPTIONS, ownerAgentGrants);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        expect((await request(port, w.path("brief", old.digest), w.owner)).status).toBe(200);
        w.show("brief", [w.ref("brief", current.digest)]);
        const next = await readScopedStudioStageView(w.rt, access, "brief", OPTIONS, ownerAgentGrants);
        expect(next.viewDigest).toBe(first.viewDigest);
        expectError(await request(port, w.path("brief", old.digest), w.owner), 404, "not_found");
        expect((await request(port, w.path("brief", current.digest), w.owner)).status).toBe(200);
        w.afterRead(async () => { w.show("brief", []); });
        const removedDuringRead = await request(port, w.path("brief", current.digest), w.owner);
        expectError(removedDuringRead, 404, "not_found");
        expect(removedDuringRead.body.includes(Buffer.from("new still"))).toBe(false);
      });
    });
  });

  test("serves a member's visible media, rejects hidden stages without a store read, and honors withdrawal", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const image = await w.store.put(w.ownerOf("screen"), Buffer.from("screened image"), "image/png");
      w.show("screening", [w.ref("screening", image.digest)]);
      w.show("brief", [w.ref("brief", image.digest)]);
      const view = await readScopedStudioStageView(w.rt, member.access, "screening", OPTIONS, ownerAgentGrants);
      expect(view.viewer).toEqual({ kind: "member", role: "screener" });
      expect(studioViewMediaDigests(view).has(image.digest)).toBe(true);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const inside = await request(port, w.path("screening", image.digest), member.session);
        expect(inside.status).toBe(200);
        expect(inside.body.toString("utf8")).toBe("screened image");
        w.setHiddenProbe(true);
        const before = w.reads();
        expectError(await request(port, w.path("brief", image.digest), member.session), 404, "not_found");
        expect(w.reads()).toBe(before);
        await w.db.transaction(async (tx) => {
          tx.create(studioInvitationWithdrawalPath(w.address, member.invitation.id), { by: PERSON, at: new Date(NOW).toISOString() });
        });
        const beforeRevoked = w.reads();
        expectError(await request(port, w.path("screening", image.digest), member.session), 404, "not_found");
        expect(w.reads()).toBe(beforeRevoked);
      });
    });
  });

  test("a visible stage cannot leak media removed from the member's rebuilt projection", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const media = await w.store.put(w.ownerOf("unshown-review"), Buffer.from("owner only timeline"), "application/json");
      const timeline = w.ref("screening", media.digest, "timeline");
      const player = {
        stageId: "screening" as const, title: "Review", focus: "review" as const, emphasize: [],
        shotDetails: false, range: null, current: 1, timelines: [{ version: 1, label: "One", otio: timeline, media: {} }],
        pins: [], state: "missing" as const, line: "", records: []
      };
      w.showMade("screening", { kind: "player", madeBy: MADE_BY, player, blocks: [] });
      const scoped = await readScopedStudioStageView(w.rt, member.access, "screening", OPTIONS, ownerAgentGrants);
      expect(scoped.made.kind).toBe("nothing");
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const owner = await request(port, w.path("screening", media.digest), w.owner);
        expect(owner.status).toBe(200);
        expect(owner.body.toString("utf8")).toBe("owner only timeline");
        const before = w.reads();
        expectError(await request(port, w.path("screening", media.digest), member.session), 404, "not_found");
        expect(w.reads()).toBe(before);
      });
    });
  });

  test("layer media is limited to its production chain and hidden from members without a production grant", async () => {
    await withWorld(async (w) => {
      const placement = await readStudioPlacement(w.db, w.address);
      const project = placement?.chain.at(-1);
      if (project === undefined || project.projectId === "own") throw new Error("starter series missing");
      const layer = { kind: "project" as const, projectId: project.projectId };
      const bytes = Buffer.from("shared reference image");
      const shared = await w.store.putLayer({ accountId: OWNER, layer, requestId: "request-reference" }, bytes, "image/png");
      const svg = await w.store.putLayer({ accountId: OWNER, layer, requestId: "request-mark" }, Buffer.from("<svg/>"), "image/svg+xml");
      const ordinary = await w.store.put(w.ownerOf("production-owned"), Buffer.from("production picture"), "image/png");
      const member = await w.screener();
      const other = await createStudioProduction(w.rt, { accountId: OWNER, person: PERSON, ...commissionBody("Other layer", "other-layer") });
      w.show("screening", [w.ref("screening", shared.digest), w.ref("screening", ordinary.digest), w.ref("screening", svg.digest)]);
      const foreign = studioMediaRef({ productionId: other.productionId, stageId: "screening", artifactId: "fixture", revision: 1, digest: shared.digest, kind: "image" });
      w.show("screening", [foreign], other.productionId);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const granted = await request(port, w.path("screening", shared.digest), w.owner, { range: "bytes=0-5" });
        expect(granted.status).toBe(206);
        expect(granted.body.toString()).toBe("shared");
        expectError(await request(port, w.path("screening", shared.digest, other.productionId), w.owner, { range: "bytes=0-5" }), 404, "not_found");
        expectError(await request(port, w.path("screening", svg.digest), w.owner, { range: "bytes=0-5" }), 404, "not_found");
        expectError(await request(port, w.path("screening", shared.digest), member.session, { range: "bytes=0-5" }), 404, "not_found");
        await w.db.transaction(async (tx) => tx.create(hostedArtifactProductionGrantPath(OWNER, shared.digest, w.productionId),
          { digest: shared.digest, productionId: w.productionId }));
        const memberGranted = await request(port, w.path("screening", shared.digest), member.session, { range: "bytes=0-5" });
        expect(memberGranted.status).toBe(206);
        expect(memberGranted.body.toString()).toBe("shared");
        w.afterRead(async () => w.beforeFence(async () => {
          await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(OWNER, shared.digest, w.productionId)));
        }));
        const removedProductionGrant = await request(port, w.path("screening", shared.digest), member.session, { range: "bytes=0-5" });
        expectError(removedProductionGrant, 404, "not_found");
        expect(await w.store.stat(w.address, shared.digest)).not.toBeNull();
        const memberOwned = await request(port, w.path("screening", ordinary.digest), member.session, { range: "bytes=0-5" });
        expect(memberOwned.status).toBe(206);
        expect(memberOwned.body.toString()).toBe("produc");
        w.afterRead(async () => {
          await w.db.transaction(async (tx) => tx.delete(hostedArtifactLayerGrantPath(OWNER, shared.digest, layer)));
        });
        const revoked = await request(port, w.path("screening", shared.digest), w.owner, { range: "bytes=0-5" });
        expectError(revoked, 404, "not_found");
        expect(revoked.body.includes(bytes.subarray(0, 6))).toBe(false);
      });
    });
  });

  test("a member's production grant is checked again after the range read", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const media = await w.store.put(w.ownerOf("revoke-grant"), Buffer.from("member production media"), "image/png");
      w.show("screening", [w.ref("screening", media.digest)]);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const initial = await request(port, w.path("screening", media.digest), member.session, { range: "bytes=0-5" });
        expect(initial.status).toBe(206);
        w.afterRead(async () => {
          await w.db.transaction(async (tx) => tx.delete(hostedArtifactProductionGrantPath(OWNER, media.digest, w.productionId)));
        });
        const revoked = await request(port, w.path("screening", media.digest), member.session, { range: "bytes=0-5" });
        expectError(revoked, 404, "not_found");
        expect(revoked.body.includes(Buffer.from("member"))).toBe(false);
      });
    });
  });

  test("withdrawal during a recorded playback range read prevents every response byte", async () => {
    await withWorld(async (w) => {
      const audio = await audioRecordingFixture({ accountId: "acct_audio_media_owner", db: w.db });
      try {
        const owner = await signIn(w.deps, audio.address.accountId);
        await audio.grant();
        const added = await addStudioRecording(audio.rt, audio.address, audio.input);
        const file = await readStudioArtifact(w.db, { ...audio.address, artifactId: added.artifactId });
        if (!file) throw new Error("recording missing");
        const ref = studioMediaRef({ productionId: audio.address.productionId, stageId: "brief", artifactId: added.artifactId, revision: added.revision, digest: file.revision.digest, kind: "audio" });
        w.show("brief", [ref], audio.address.productionId);
        let withdraw = false;
        const store: StudioMediaStore = { ...audio.store, async readRange(...args) {
          const bytes = await audio.store.readRange(...args);
          if (withdraw) { withdraw = false; await audio.withdraw(); }
          return bytes;
        } };
        await detachFixtureEngine(w.db, audio.address);
        const rt = { ...audio.rt, media: { ...audio.media, store } };
        await withServer(w.deps, [studioMediaRoutes(rt)], async (port) => {
          const url = w.path("brief", file.revision.digest, audio.address.productionId);
          expect((await request(port, url, owner, { range: "bytes=0-5" })).status).toBe(206);
          withdraw = true;
          const result = await request(port, url, owner, { range: "bytes=0-5" });
          expectError(result, 404, "not_found");
          expect(result.body.includes(audio.input.bytes.subarray(0, 6))).toBe(false);
        });
      } finally { await audio.close(); }
    });
  });

  test("removing a speaker cannot expose playback or review copies after withdrawal", async () => {
    await withWorld(async (w) => {
      const audio = await audioRecordingFixture({ accountId: "acct_audio_media_owner", db: w.db, twoSpeakers: true });
      try {
        const owner = await signIn(w.deps, audio.address.accountId);
        await audio.grant("person-a"); await audio.grant("person-b");
        const added = await addStudioRecording(audio.rt, audio.address, audio.input);
        const file = await readStudioArtifact(w.db, { ...audio.address, artifactId: added.artifactId });
        const set = await readStudioArtifact(w.db, { ...audio.address, artifactId: "recording-set" });
        const plan = await readStudioArtifact(w.db, { ...audio.address, artifactId: "recording-plan" });
        if (!file || !set || !plan) throw new Error("recording or plan missing");
        const source = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(audio.rt, audio.address, added.setRevision, "voice");
        if (!source) throw new Error("recording review source missing");
        const rt: StudioReviewRuntime = { ...audio.rt, media: audio.media };
        const requested = await requestStudioReviewMedia(rt, audio.address, source, null);
        const copyOwner = { ...audio.address, unitId: "audio", operation: "finished-removed-speaker" };
        const timeline = await audio.store.put(copyOwner, Buffer.from("timeline"), "application/json");
        const proxy = await audio.store.put(copyOwner, Buffer.from("private review proxy"), "audio/mp4");
        await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(audio.address.accountId, audio.address.productionId)}/reviewMedia/${requested.id}/state/current`, {
          ...requested.state, state: "finished", outputs: {
            rate: 25, frames: 50, timeline: { digest: timeline.digest, bytes: timeline.bytes },
            proxies: [{ key: "DEFAULT_MEDIA", digest: proxy.digest, mediaType: "audio/mp4", bytes: proxy.bytes, frames: 50, width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true }],
            windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
          },
        }));
        const ref = studioMediaRef({ productionId: audio.address.productionId, stageId: "brief", artifactId: added.artifactId, revision: added.revision, digest: file.revision.digest, kind: "audio" });
        w.show("brief", [ref], audio.address.productionId);
        await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...audio.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: plan.pointer.revision,
          content: { schemaVersion: 1, recordings: [{ id: "interview", order: 1, segmentId: STUDIO_STARTER.sceneId, where: "Studio", speakerIds: ["guest-a"], lineIds: [STUDIO_STARTER.beatId], targetSeconds: 30 }] },
          author: audio.person, origin: "human_edit", summary: "Removed a speaker from the plan." }, { clock: () => AUDIO_NOW });
        expect((await readStudioArtifact(w.db, { ...audio.address, artifactId: "recording-set" }))?.pointer).toEqual(set.pointer);
        await detachFixtureEngine(w.db, audio.address);
        await withServer(w.deps, [studioMediaRoutes(rt), studioReviewRoutes(rt)], async (port) => {
          const raw = w.path("brief", file.revision.digest, audio.address.productionId);
          const review = `/api/studio/productions/${audio.address.productionId}/stages/voice/review-media/${requested.id}`;
          const reviewAudio = w.path("voice", proxy.digest, audio.address.productionId);
          expect((await request(port, raw, owner, { range: "bytes=0-5" })).status).toBe(206);
          expect((await request(port, review, owner)).status).toBe(200);
          expect((await request(port, reviewAudio, owner, { range: "bytes=0-4" })).status).toBe(206);
          await audio.withdraw("person-b");
          expectError(await request(port, raw, owner, { range: "bytes=0-5" }), 404, "not_found");
          expectError(await request(port, review, owner), 404, "not_found");
          expectError(await request(port, reviewAudio, owner, { range: "bytes=0-4" }), 404, "not_found");
        });
      } finally { await audio.close(); }
    });
  });

  test("nested plan consent controls rough playback, review copies and the screening stage", async () => {
    await withWorld(async (w) => {
      const audio = await audioRecordingFixture({ accountId: "acct_audio_nested_owner", db: w.db });
      try {
        const owner = await signIn(w.deps, audio.address.accountId);
        const { rough, source, bytes } = await inheritedRecordingRough(audio);
        const rt: StudioReviewRuntime = { ...audio.rt, media: audio.media };
        expect(await STUDIO_AUDIO_STAGE_MODULES.screening!.reviewSource!(rt, audio.address, 1, "screening")).toEqual(source);
        const requested = await requestStudioReviewMedia(rt, audio.address, source, null);
        const copyOwner = { ...audio.address, unitId: "audio", operation: "nested-plan-review-copy" };
        const timeline = await audio.store.put(copyOwner, Buffer.from("review timeline"), "application/json");
        const proxy = await audio.store.put(copyOwner, Buffer.from("private listening review"), "audio/mp4");
        await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(audio.address.accountId, audio.address.productionId)}/reviewMedia/${requested.id}/state/current`, {
          ...requested.state, state: "finished", outputs: {
            rate: 25, frames: 50, timeline: { digest: timeline.digest, bytes: timeline.bytes },
            proxies: [{ key: "DEFAULT_MEDIA", digest: proxy.digest, mediaType: "audio/mp4", bytes: proxy.bytes, frames: 50, width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true }],
            windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
          },
        }));
        const ref = studioMediaRef({ productionId: audio.address.productionId, stageId: "brief", ...rough, kind: "audio" });
        w.show("brief", [ref], audio.address.productionId);
        await detachFixtureEngine(w.db, audio.address);
        const access = await studioAccessOf(w.db, { accountId: audio.address.accountId, email: `${audio.address.accountId}@example.test` }, audio.address.productionId);
        await withServer(w.deps, [studioMediaRoutes(rt), studioReviewRoutes(rt)], async (port) => {
          const raw = w.path("brief", rough.digest, audio.address.productionId);
          const review = `/api/studio/productions/${audio.address.productionId}/stages/screening/review-media/${requested.id}`;
          const proxyUrl = w.path("screening", proxy.digest, audio.address.productionId);
          const playable = await request(port, raw, owner, { range: "bytes=0-7" });
          expect(playable.status).toBe(206);
          expect(playable.body).toEqual(bytes.subarray(0, 8));
          expect((await request(port, review, owner)).status).toBe(200);
          expect((await request(port, proxyUrl, owner, { range: "bytes=0-7" })).status).toBe(206);
          const before = await readScopedStudioStageView(rt, access, "screening", OPTIONS, ownerAgentGrants);
          expect(before.made).toMatchObject({ kind: "player", player: { state: "ready" } });
          await audio.withdraw("ana-ruiz");
          const rawHeld = await request(port, raw, owner, { range: "bytes=0-7" });
          const reviewHeld = await request(port, review, owner);
          const proxyHeld = await request(port, proxyUrl, owner, { range: "bytes=0-7" });
          const held = await readScopedStudioStageView(rt, access, "screening", OPTIONS, ownerAgentGrants);
          expect({ raw: rawHeld.status, review: reviewHeld.status, proxy: proxyHeld.status, made: held.made }).toMatchObject({
            raw: 404, review: 404, proxy: 404,
            made: { kind: "document", blocks: [{ type: "read", text: "A recording in this version no longer has consent, so it is held. Replace the recording on Recording to go on." }] },
          });
          for (const response of [rawHeld, reviewHeld, proxyHeld]) expectError(response, 404, "not_found");
        });
      } finally { await audio.close(); }
    });
  });

  test("recording and synthetic review copies follow their own source consent", async () => {
    await withWorld(async (w) => {
      const audio = await audioRecordingFixture({ accountId: "acct_audio_media_owner", db: w.db });
      const screening = STUDIO_AUDIO_STAGE_MODULES.screening!;
      const originalReviewSource = Object.getOwnPropertyDescriptor(screening, "reviewSource")!;
      try {
        const owner = await signIn(w.deps, audio.address.accountId);
        const grant = await audio.grant();
        const oldGrant = { ...grant, useId: "old-take-grant", terms: { ...grant.terms, expires: "2026-11-17" } };
        await recordStudioRights(w.db, audio.address.accountId, { kind: "project", projectId: "own" }, oldGrant);
        const add = async (n: number, grantId: string, expires?: string) => {
          const stored = await audio.store.put({ ...audio.address, unitId: "audio", operation: `take-${n}` }, Buffer.from(`recording take ${n}`), "audio/wav");
          const ref = { artifactId: `recording/interview/${n}`, revision: 1, digest: stored.digest };
          await writeStudioArtifact(w.db, { lineage: { from: "recording_intake" }, ...audio.address, ...ref, type: "recording", baseRevision: null, content: null, author: audio.person, origin: "human_edit", summary: "A recording.", inputs: [] }, { clock: () => AUDIO_NOW });
          await recordStudioRights(w.db, audio.address.accountId, { kind: "production", productionId: audio.address.productionId }, {
            ...grant, useId: `consent-interview-${n}-guest-a`, scope: "cue", scopeId: "interview", cites: grantId,
            terms: { ...grant.terms, ...(expires ? { expires } : {}) },
          });
          const set = await readStudioArtifact(w.db, { ...audio.address, artifactId: "recording-set" });
          await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [ref] }, ...audio.address, artifactId: "recording-set", type: "recording-set", baseRevision: set?.pointer.revision ?? null,
            content: { schemaVersion: 1, items: [{ recordingId: "interview", file: ref }] }, author: audio.person, origin: "human_edit", summary: n === 1 ? "Private words from the old take." : "Recording set.", inputs: [ref] }, { clock: () => AUDIO_NOW });
          return ref;
        };
        const old = await add(1, oldGrant.useId, "2026-11-17");
        await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [old] },
          ...audio.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null,
          content: { schemaVersion: 1, recordingId: "interview", recording: old, words: [{ text: "Old private words", startMs: 0, endMs: 20 }], text: "Old private words" },
          author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [old], inputDigest: old.digest,
        }, { clock: () => AUDIO_NOW });
        await add(2, grant.useId);
        const rt: StudioReviewRuntime = { ...audio.rt, clock: () => AUDIO_NOW + 2 * 86_400_000, media: audio.media };
        const oldRough = await audio.store.put({ ...audio.address, unitId: "intent", operation: "older-rough" }, Buffer.from("old rough with a recording"), "audio/mp4");
        await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [old] }, ...audio.address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null, digest: oldRough.digest,
          author: audio.person, origin: "human_edit", summary: "Older rough.", inputs: [old] }, { clock: () => AUDIO_NOW });
        const rough = await audio.store.put({ ...audio.address, unitId: "intent", operation: "synthetic-rough" }, Buffer.from("synthetic listening review"), "audio/mp4");
        await writeStudioArtifact(w.db, { lineage: { from: "human_input" }, ...audio.address, artifactId: "animatic", type: "animatic", baseRevision: 1, content: null, digest: rough.digest,
          author: audio.person, origin: "human_edit", summary: "Synthetic rough.", inputs: [] }, { clock: () => AUDIO_NOW });
        const roughSource: StudioReviewSource = {
          schemaVersion: 1, productionId: audio.address.productionId, stageId: "screening", version: 2, label: "Version 2", title: "The listening rough", rate: 25, frames: 50,
          programs: [{ key: "DEFAULT_MEDIA", digest: rough.digest, mediaType: "audio/mp4" }],
          tracks: [{ id: "A1", kind: "Audio", label: "Voices", items: [{ id: "line", label: "Line", description: null, start: 0, duration: 50,
            source: { artifactId: "animatic", revision: 2, digest: rough.digest, start: 0, duration: 50 } }] }], markers: [], joins: null,
        };
        const oldSource: StudioReviewSource = { ...roughSource, version: 1, label: "Version 1",
          programs: [{ key: "DEFAULT_MEDIA", digest: oldRough.digest, mediaType: "audio/mp4" }],
          tracks: [{ id: "A1", kind: "Audio", label: "Voices", items: [{ id: "line", label: "Line", description: null, start: 0, duration: 50,
            source: { artifactId: "animatic", revision: 1, digest: oldRough.digest, start: 0, duration: 50 } }] }],
        };
        const voiceSource = await STUDIO_AUDIO_STAGE_MODULES.voice!.reviewSource!(rt, audio.address, 2, "voice");
        if (!voiceSource) throw new Error("current recording source unavailable");
        const finishCopy = async (source: StudioReviewSource) => {
          const requested = await requestStudioReviewMedia(rt, audio.address, source, null);
          const owner = { ...audio.address, unitId: "audio", operation: `finished-${source.stageId}` };
          const timeline = await audio.store.put(owner, Buffer.from(`timeline ${source.stageId}`), "application/json");
          const proxy = await audio.store.put(owner, Buffer.from(`proxy ${source.stageId}`), "audio/mp4");
          await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(audio.address.accountId, audio.address.productionId)}/reviewMedia/${requested.id}/state/current`, {
            ...requested.state, state: "finished", outputs: {
              rate: 25, frames: 50, timeline: { digest: timeline.digest, bytes: timeline.bytes },
              proxies: [{ key: "DEFAULT_MEDIA", digest: proxy.digest, mediaType: "audio/mp4", bytes: proxy.bytes, frames: 50, width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true }],
              windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null,
            },
          }));
          return { id: requested.id, proxy };
        };
        const roughCopy = await finishCopy(roughSource);
        const voiceCopy = await finishCopy(voiceSource);
        await detachFixtureEngine(w.db, audio.address);
        Object.defineProperty(screening, "reviewSource", { configurable: true, value: async (_rt: unknown, _address: unknown, version: number) =>
          version === 1 ? oldSource : version === 2 ? roughSource : null });
        await withServer(w.deps, [studioMediaRoutes(rt), studioReviewRoutes(rt)], async (port) => {
          const path = (stage: string, id: string) => `/api/studio/productions/${audio.address.productionId}/stages/${stage}/review-media/${id}`;
          const roughMedia = w.path("screening", roughCopy.proxy.digest, audio.address.productionId);
          const voiceMedia = w.path("voice", voiceCopy.proxy.digest, audio.address.productionId);
          expect((await request(port, roughMedia, owner, { range: "bytes=0-4" })).status).toBe(206);
          expect((await request(port, voiceMedia, owner, { range: "bytes=0-4" })).status).toBe(206);
          const access = await studioAccessOf(w.db, { accountId: audio.address.accountId, email: `${audio.address.accountId}@example.test` }, audio.address.productionId);
          const voiceView = await readScopedStudioStageView(rt, access, "voice", OPTIONS, ownerAgentGrants);
          expect(voiceView.made.kind).toBe("player");
          expect(voiceView.versions.map((version) => version.version)).toEqual([2]);
          expect(JSON.stringify(voiceView)).not.toContain("Private words from the old take.");
          expect(JSON.stringify(voiceView)).not.toContain("Old private words");
          expect((await request(port, path("screening", roughCopy.id), owner)).status).toBe(200);
          expect((await request(port, path("voice", voiceCopy.id), owner)).status).toBe(200);
          const view = await readScopedStudioStageView(rt, access, "screening", OPTIONS, ownerAgentGrants);
          const body = Buffer.from(JSON.stringify({ viewDigest: view.viewDigest }));
          const opened = await loopbackRequest(port, { method: "POST", path: `/api/studio/productions/${audio.address.productionId}/stages/screening/review-media`,
            headers: { cookie: owner.cookie, "x-csrf-token": owner.csrf, origin: "http://localhost:4317", "content-type": "application/json", "content-length": String(body.length) }, body });
          expect(opened.status).toBe(200);
          expect(JSON.parse(opened.body)).toMatchObject({ ids: [roughCopy.id] });
          await audio.withdraw();
          expectError(await request(port, voiceMedia, owner, { range: "bytes=0-4" }), 404, "not_found");
          expectError(await request(port, path("voice", voiceCopy.id), owner), 404, "not_found");
          expect((await request(port, roughMedia, owner, { range: "bytes=0-4" })).status).toBe(206);
          expect((await request(port, path("screening", roughCopy.id), owner)).status).toBe(200);
        });
      } finally { Object.defineProperty(screening, "reviewSource", originalReviewSource); await audio.close(); }
    });
  });

  test("a reviewer withdrawn before the final response snapshot receives no bytes", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const media = await w.store.put(w.ownerOf("withdraw-at-fence"), Buffer.from("reviewer media"), "image/png");
      w.show("screening", [w.ref("screening", media.digest)]);
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        expect((await request(port, w.path("screening", media.digest), member.session, { range: "bytes=0-5" })).status).toBe(206);
        w.afterRead(async () => w.beforeFence(async () => {
          await w.db.transaction(async (tx) => tx.create(studioInvitationWithdrawalPath(w.address, member.invitation.id), { by: PERSON, at: new Date(NOW).toISOString() }));
        }));
        const withdrawn = await request(port, w.path("screening", media.digest), member.session, { range: "bytes=0-5" });
        expectError(withdrawn, 404, "not_found");
        expect(withdrawn.body.includes(Buffer.from("review"))).toBe(false);
      });
    });
  });

  test("a disconnected browser ends its handler without writing or logging an error, and a later request re-verifies", async () => {
    await withWorld(async (w) => {
      const content = Buffer.alloc(2 * 1024 * 1024 + 4, 70);
      const media = await w.store.put(w.ownerOf("disconnect"), content, "image/png");
      w.show("brief", [w.ref("brief", media.digest)]);
      w.driver.beginSegment();
      w.driver.holdNextRange = true;
      const ended = Promise.withResolvers<void>();
      const events: string[] = [];
      const route = studioMediaRoutes(w.rt)[0]!;
      const listener = createStudioRequestListener(w.deps, [[{
        ...route, async handle(ctx) {
          ctx.signal?.addEventListener("abort", () => events.push("signal"));
          try { await route.handle(ctx); } finally { ended.resolve(); }
        }
      }]]);
      const responses: ServerResponse[] = [];
      const writes: string[] = [];
      const server = createServer((req, res) => {
        responses.push(res);
        res.writeHead = new Proxy(res.writeHead, {
          apply(target, receiver, args) {
            writes.push("writeHead");
            return Reflect.apply(target, receiver, args);
          }
        });
        res.end = new Proxy(res.end, {
          apply(target, receiver, args) {
            writes.push("end");
            return Reflect.apply(target, receiver, args);
          }
        });
        req.on("aborted", () => events.push("request aborted"));
        req.on("close", () => events.push("request close"));
        req.socket.on("close", () => events.push("socket close"));
        res.on("close", () => events.push("response close"));
        listener(req, res);
      });
      const logged = spyOn(console, "log").mockImplementation(() => { });
      const port = await listenLoopback(server);
      try {
        const outgoing = httpRequest({
          host: "127.0.0.1", port, path: w.path("brief", media.digest),
          method: "GET", headers: { cookie: w.owner.cookie, range: "bytes=0-1" }, agent: false
        });
        outgoing.on("error", () => { });
        outgoing.end();
        await w.driver.entered.promise;
        outgoing.destroy();
        // Real socket close delivery is asynchronous; bound this integration assertion without sleeping on success.
        const timedOut = Promise.withResolvers<"still-waiting">();
        const timer = setTimeout(() => timedOut.resolve("still-waiting"), 1000);
        try {
          const result = await Promise.race([ended.promise.then(() => "ended"), timedOut.promise]);
          if (result !== "ended") throw new Error(`handler did not end; events: ${events.join(", ")}`);
        }
        finally { clearTimeout(timer); }
        const turn = Promise.withResolvers<void>();
        setImmediate(() => turn.resolve());
        await turn.promise;
        expect(w.driver.abortedRanges).toBe(1);
        expect(w.driver.ranges).toHaveLength(1);
        expect(writes).toEqual([]);
        expect(responses[0]?.headersSent).toBe(false);
        expect(responses[0]?.writableEnded).toBe(false);
        expect(logged.mock.calls.some((args) => String(args[0]).includes("request_failed"))).toBe(false);
        const before = w.driver.ranges.length;
        const retried = await request(port, w.path("brief", media.digest), w.owner, { range: "bytes=0-1" });
        expect(retried.status).toBe(206);
        expect(retried.body.equals(content.subarray(0, 2))).toBe(true);
        expect(w.driver.ranges.length - before).toBe(4);
      } finally {
        w.driver.release.resolve();
        logged.mockRestore();
        await closeServer(server);
      }
    });
  });

  test("a disconnect does not leave the handler waiting on media metadata", async () => {
    await withWorld(async (w) => {
      const media = await w.store.put(w.ownerOf("stat-disconnect"), Buffer.from("metadata"), "image/png");
      w.show("brief", [w.ref("brief", media.digest)]);
      w.driver.beginSegment();
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>();
      const store: StudioMediaStore = {
        ...w.store, async stat(...args) {
          entered.resolve();
          await release.promise;
          return w.store.stat(...args);
        }
      };
      const rt = { ...w.rt, media: { ...w.rt.media, store } };
      const route = studioMediaRoutes(rt)[0]!;
      await withServer(w.deps, [[{
        ...route, async handle(ctx) {
          try { await route.handle(ctx); } finally { ended.resolve(); }
        }
      }]], async (port) => {
        const outgoing = httpRequest({
          host: "127.0.0.1", port, path: w.path("brief", media.digest),
          method: "GET", headers: { cookie: w.owner.cookie }, agent: false
        });
        outgoing.on("error", () => { });
        outgoing.end();
        await entered.promise;
        outgoing.destroy();
        // This checks a real loopback disconnect, so the deadline bounds a missing close event.
        const timedOut = Promise.withResolvers<"still-waiting">();
        const timer = setTimeout(() => timedOut.resolve("still-waiting"), 1000);
        try { expect(await Promise.race([ended.promise.then(() => "ended"), timedOut.promise])).toBe("ended"); }
        finally { clearTimeout(timer); release.resolve(); }
        expect(w.driver.ranges).toHaveLength(0);
      });
    });
  });

  test("a live route returning without a response retains its 500 and error log", async () => {
    await withWorld(async (w) => {
      const logged = spyOn(console, "log").mockImplementation(() => { });
      try {
        await withServer(w.deps, [[{ method: "GET", path: "/api/no-response", handle() { } }]], async (port) => {
          expectError(await request(port, "/api/no-response"), 500, "no_response");
          expect(logged.mock.calls.some((args) => String(args[0]).includes("the route returned without a response"))).toBe(true);
        });
      } finally { logged.mockRestore(); }
    });
  });

  test("a shared verification survives one disconnect and rechecks the other member's withdrawal", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const media = await w.store.put(w.ownerOf("shared-withdrawal"), Buffer.alloc(2 * 1024 * 1024 + 4, 71), "image/png");
      w.show("screening", [w.ref("screening", media.digest)]);
      w.driver.beginSegment();
      w.driver.holdNextRange = true;
      w.driver.watchStats = true;
      const ended = Promise.withResolvers<void>();
      const route = studioMediaRoutes(w.rt)[0]!;
      await withServer(w.deps, [[{
        ...route, async handle(ctx) {
          try { await route.handle(ctx); } finally { if (ctx.headers.cookie === w.owner.cookie) ended.resolve(); }
        }
      }]], async (port) => {
        const first = httpRequest({
          host: "127.0.0.1", port, path: w.path("screening", media.digest),
          method: "GET", headers: { cookie: w.owner.cookie, range: "bytes=0-1" }, agent: false
        });
        first.on("error", () => { });
        first.end();
        await w.driver.entered.promise;
        const second = request(port, w.path("screening", media.digest), member.session, { range: "bytes=2-3" });
        await w.driver.twoStats.promise;
        const turn = Promise.withResolvers<void>();
        setImmediate(() => turn.resolve());
        await turn.promise;
        first.destroy();
        // The first handler must return while the other request still holds the verification open.
        const timedOut = Promise.withResolvers<"still-waiting">();
        const timer = setTimeout(() => timedOut.resolve("still-waiting"), 1000);
        try {
          expect(await Promise.race([ended.promise.then(() => "ended"), timedOut.promise])).toBe("ended");
          expect(w.driver.abortedRanges).toBe(0);
          await w.db.transaction(async (tx) => {
            tx.create(studioInvitationWithdrawalPath(w.address, member.invitation.id), { by: PERSON, at: new Date(NOW).toISOString() });
          });
        } finally { clearTimeout(timer); w.driver.release.resolve(); }
        expectError(await second, 404, "not_found");
        expect(w.driver.ranges.filter((range) => range.end - range.start > 2).map((range) => range.start))
          .toEqual([0, 1024 * 1024, 2 * 1024 * 1024]);
      });
    });
  });

  test("returns no bytes if membership is withdrawn during the storage read", async () => {
    await withWorld(async (w) => {
      const member = await w.screener();
      const media = await w.store.put(w.ownerOf("withdraw-race"), Buffer.from("private during withdrawal"), "image/png");
      w.show("screening", [w.ref("screening", media.digest)]);
      w.afterRead(() => w.db.transaction(async (tx) => {
        tx.create(studioInvitationWithdrawalPath(w.address, member.invitation.id), { by: PERSON, at: new Date(NOW).toISOString() });
      }));
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const result = await request(port, w.path("screening", media.digest), member.session);
        expectError(result, 404, "not_found");
        expect(result.body.includes(Buffer.from("private during withdrawal"))).toBe(false);
      });
    });
  });

  test("returns no bytes if the browser session is revoked during the storage read", async () => {
    await withWorld(async (w) => {
      const media = await w.store.put(w.ownerOf("session-race"), Buffer.from("private after sign out"), "image/png");
      w.show("brief", [w.ref("brief", media.digest)]);
      w.afterRead(async () => { await revokeSession(w.deps, w.owner.token, NOW); });
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        const result = await request(port, w.path("brief", media.digest), w.owner);
        expectError(result, 401, "unauthenticated");
        expect(result.body.includes(Buffer.from("private after sign out"))).toBe(false);
      });
    });
  });

  test("returns 404 when the object generation changes between verification and the range read", async () => {
    await withWorld(async (w) => {
      const media = await w.store.put(w.ownerOf("replaced"), Buffer.from("verified original"), "image/png");
      w.show("brief", [w.ref("brief", media.digest)]);
      w.driver.replaceOnCall = w.driver.calls + 2;
      await withServer(w.deps, [studioMediaRoutes(w.rt)], async (port) => {
        expectError(await request(port, w.path("brief", media.digest), w.owner, { range: "bytes=0-3" }), 404, "not_found");
      });
    });
  });

  test("collects every displayed media reference and ignores blocks without media", () => {
    const ref = (digit: string): StudioMediaRef => ({ artifactId: "fixture", revision: 1, digest: `sha256:${digit.repeat(64)}`, url: `/media/${digit}`, kind: "image" });
    const sketch = ref("1"), mark = ref("2"), boardRef = ref("3"), timeline = ref("4"), video = ref("5");
    const still = ref("6"), stillSketch = ref("7"), earlier = ref("8"), detail = ref("9");
    const board = { cards: [{ shotId: "one", label: "One", frames: 1, textOnly: false, exclusion: null, clauses: [], line: "", sketch: boardRef }] };
    const blocks: StudioBlock[] = [
      { type: "sketch", shotId: "one", media: sketch, caption: "" },
      { type: "mark", media: mark, background: "", caption: "" },
      { type: "mark", media: null, background: "", caption: "" },
      { type: "board", board }, { type: "rows", rows: [] }, { type: "read", text: "" },
      { type: "heading", text: "" }, { type: "list", items: [] }, { type: "quote", text: "" },
      { type: "points", items: [] }, { type: "table", head: [], rows: [] }, { type: "page", artifactId: "script", revision: 1, note: "", scenes: [] },
      { type: "shots", rows: [] }, { type: "beats", beats: [] }, { type: "swatches", items: [] },
      { type: "source", entries: [] }, { type: "archive", rows: [] }, { type: "release", gates: [] },
      { type: "uploads", items: [{ id: "recording", label: "Recording", line: "", action: "add", path: "/recordings", accept: ["audio/wav"] }] },
      {
        type: "stills", round: null, line: "", cards: [
          { shotId: "two", says: "", still, sketch: stillSketch, contract: [], source: "", stamp: "passed", word: "", line: "", tries: "", earlier: [{ still: earlier, reason: "", date: "" }], retry: null },
          { shotId: "three", says: "", still: null, sketch: null, contract: [], source: "", stamp: "pending", word: "", line: "", tries: "", earlier: [], retry: null },
        ]
      },
      {
        type: "shot-details", shots: [
          { shotId: "two", still: detail, contract: [], checks: [], read: null, stamp: "passed", word: "", line: "", tries: "" },
          { shotId: "three", still: null, contract: [], checks: [], read: null, stamp: "pending", word: "", line: "", tries: "" },
        ]
      },
    ];
    expect([...studioViewMediaDigests({ made: { kind: "document", madeBy: MADE_BY, blocks } })].sort())
      .toEqual([sketch.digest, mark.digest, boardRef.digest, still.digest, stillSketch.digest, earlier.digest, detail.digest].sort());
    expect([...studioViewMediaDigests({ made: { kind: "board", madeBy: MADE_BY, board } })]).toEqual([boardRef.digest]);
    const player: StudioStageMade = {
      kind: "player", madeBy: MADE_BY, player: {
        stageId: "brief", title: "Review", emphasize: [], shotDetails: false, pins: [], state: "ready", line: "", records: [], current: 1, focus: "review", range: null,
        timelines: [{ version: 1, label: "One", otio: timeline, media: { video } }]
      }, blocks: [{ type: "sketch", shotId: "one", media: sketch, caption: "" }]
    };
    expect([...studioViewMediaDigests({ made: player })].sort()).toEqual([timeline.digest, video.digest, sketch.digest].sort());
    expect(studioViewMediaDigests({ made: { kind: "nothing", text: "" } }).size).toBe(0);
  });
});
