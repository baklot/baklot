import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReviewMediaState } from "../../../packages/core/src/studio/review-media.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { IsolatedMediaClient } from "../../../packages/bridge/src/isolated-media.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioReviewMediaFor, studioViewingDigests, type StudioReviewMediaRead } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStageCalls, readStageCallsHead, readStageNotesHead, readStageSourceFence, STUDIO_PLAYER_CALL_NOT_READY, type StudioStageCallView } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { makeReviewFixture, type ReviewFixture } from "../proof/fixtures/review-media.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { listAgentGrants } from "../server/oauth.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { createProduction, jsonOf, LISTED, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import { fakeSpeech, type FakeSpeech } from "./fake-speech.ts";

let directory: string;
let fixture: ReviewFixture;
let speech: FakeSpeech;
const CALL_LINE = "It is still being prepared. You can make the call when it plays.";

interface World {
  readonly actual: MemoryStateDatabase;
  readonly db: StateDatabase;
  readonly stack: StudioLocalStack;
  readonly owner: Session;
  readonly address: StudioAddress;
  readonly person: { readonly kind: "person"; readonly accountId: string };
  readonly media: StudioMediaRuntime;
  readonly root: string;
  readonly callWrites: string[];
  seed(version: 1 | 2): Promise<void>;
  statePath(id: string): string;
  setBeforeCall(run: () => Promise<void>): void;
  barrierFired(): boolean;
  page(): Promise<StudioStageView>;
  callView(): Promise<StudioStageCallView>;
  requestCopy(): Promise<string>;
  settled(version: number, id: string): Promise<StudioReviewMediaRead>;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "studio-call-readiness-"));
  fixture = await makeReviewFixture(directory);
  speech = await fakeSpeech();
}, 300_000);

afterAll(async () => {
  await speech?.dispose();
  if (directory !== undefined) await rm(directory, { recursive: true, force: true });
});

async function world(token: string): Promise<World> {
  const actual = new MemoryStateDatabase();
  const watchers = new Map<string, { readonly promise: Promise<void>; readonly resolve: () => void }>();
  const callWrites: string[] = [];
  let beforeCall: (() => Promise<void>) | null = null;
  let barrierFired = false;
  // The starter guard takes only a MemoryStateDatabase, so the hooks sit on one that forwards every call to `actual`.
  class HookedDatabase extends MemoryStateDatabase {
    override get<T>(path: string): Promise<T | null> {
      return actual.get<T>(path);
    }
    override listActions(accountKey: string, productionId?: string) {
      return actual.listActions(accountKey, productionId);
    }
    override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      // Bun drops the caller frame after async validation; name the committing callback instead of counting transactions.
      if (beforeCall !== null && body.name === "recordStageCallMutation") {
        const run = beforeCall;
        beforeCall = null;
        barrierFired = true;
        await run();
      }
      const result = await actual.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: <V>(path: string, value: V) => {
          if (path.includes("/stageCalls/animatic")) callWrites.push(path);
          tx.create(path, value);
        },
        set: <V>(path: string, value: V) => {
          if (path.includes("/stageCalls/animatic")) callWrites.push(path);
          tx.set(path, value);
        },
        delete: (path: string) => {
          if (path.includes("/stageCalls/animatic")) callWrites.push(path);
          tx.delete(path);
        },
      }));
      for (const [path, signal] of watchers) {
        const state = await actual.get<{ readonly state: string }>(path);
        if (state?.state === "finished" || state?.state === "failed") signal.resolve();
      }
      return result;
    }
  }
  const db: StateDatabase = new HookedDatabase();
  const stack = await startChangeStack({ accounts: [LISTED], db, inspectionSpawn: speech.spawn });
  try {
    const owner = await signIn(stack, LISTED);
    const productionId = await createProduction(stack, owner, token);
    const address = { accountId: owner.accountId, productionId };
    const person = { kind: "person" as const, accountId: owner.accountId };
    const media = stack.deps.media;
    if (media === undefined || media.tool === null) throw new Error("local media runtime missing");
    const root = `/api/studio/productions/${productionId}/stages/animatic`;
    const statePath = (id: string) => `${hostedProductionPath(address.accountId, productionId)}/reviewMedia/${id}/state/current`;
    const seed = async (version: 1 | 2) => {
      // Fixture media is published inside an artifact scope, as a request publishes it: the bounded local cache requires one.
      const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.store.put({ ...address, unitId: "call-readiness", operation: `animatic-${version}` }, fixture.versions[version - 1]!.bytes, "video/mp4"));
      await writeStudioArtifact(db, { lineage: { from: "human_input" },
        ...address, artifactId: "animatic", type: "animatic", baseRevision: version === 1 ? null : 1,
        content: null, digest: stored.digest, author: person, origin: "human_edit", summary: `Animatic version ${version}.`
      });
    };
    await seed(1);
    const result: World = {
      actual, db, stack, owner, address, person, media, root, seed, statePath, callWrites,
      setBeforeCall(run: () => Promise<void>) { beforeCall = run; barrierFired = false; },
      barrierFired: () => barrierFired,
      async page(): Promise<StudioStageView> {
        const response = await send(stack, "GET", root, { cookie: owner.cookie });
        expect(response.status).toBe(200);
        const page = JSON.parse(response.body) as StudioStageView;
        expect(page.call.kind).toBe("decide");
        return page;
      },
      async callView() {
        return readStudioStageCallView(studioRuntimeOf(stack.deps), address, person, "animatic", {
          reads: { release: STUDIO_GATE_RELEASE(), agentGrants: await listAgentGrants({ db }, owner.accountId) },
          hasPasskey: true, timeZone: "UTC",
        });
      },
      async requestCopy(): Promise<string> {
        const page = await this.page();
        const response = await send(stack, "POST", `${root}/review-media`, { ...owner, json: { viewDigest: page.viewDigest } });
        expect(response.status).toBe(200);
        const result: unknown = jsonOf(response);
        if (typeof result !== "object" || result === null || !("ids" in result) || !Array.isArray(result.ids)) throw new Error("review request has no record ids");
        const id: unknown = result.ids.at(-1);
        if (typeof id !== "string") throw new Error("review request has no current record id");
        return id;
      },
      async settled(version: number, id: string) {
        const path = statePath(id);
        const signal = Promise.withResolvers<void>();
        watchers.set(path, signal);
        try {
          let copy = await studioReviewMediaFor(db, address, "animatic", version);
          if (copy?.state.state !== "finished" && copy?.state.state !== "failed") {
            await signal.promise;
            copy = await studioReviewMediaFor(db, address, "animatic", version);
          }
          if (copy === null || (copy.state.state !== "finished" && copy.state.state !== "failed")) throw new Error("review copy did not settle");
          return copy;
        } finally { watchers.delete(path); }
      },
    };
    return result;
  } catch (error) {
    await stack.close();
    throw error;
  }
}

async function withWorld(token: string, run: (w: World) => Promise<void>): Promise<void> {
  const w = await world(token);
  try { await run(w); } finally { await w.stack.close(); }
}

function held(page: StudioStageView, state: "missing" | "preparing" | "failed"): void {
  expect(STUDIO_PLAYER_CALL_NOT_READY).toBe(CALL_LINE);
  expect(page.call.kind).toBe("decide");
  if (page.call.kind !== "decide" || page.made.kind !== "player") throw new Error("animatic is not a player waiting for a call");
  expect(page.made.player.state).toBe(state);
  expect(page.made.callReadiness).toEqual({ ready: false, line: CALL_LINE });
  expect(page.call.accept.enabled).toBe(false);
  expect(page.call.accept.why).toBe(CALL_LINE);
  expect(page.call.accept.whyLinks).toEqual([]);
  expect(page.call.sendBack.enabled).toBe(false);
}

async function unchangedCalls(w: World, page: StudioStageView, kinds: readonly ("accept" | "send_back")[]): Promise<void> {
  const head = await readStageCallsHead(w.db, w.address, "animatic");
  const calls = await readStageCalls(w.db, w.address, "animatic", head);
  const writes = w.callWrites.length;
  for (const call of kinds) {
    const response = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: page.viewDigest, call } });
    expect(response.status).toBe(409);
    expect(jsonOf(response)).toEqual({ error: "not_ready", line: STUDIO_PLAYER_CALL_NOT_READY });
    expect(await readStageCallsHead(w.db, w.address, "animatic")).toEqual(head);
    expect(await readStageCalls(w.db, w.address, "animatic", head)).toEqual(calls);
    expect(w.callWrites.length).toBe(writes);
  }
}

async function readyCopy(w: World) {
  const id = await w.requestCopy();
  const copy = await w.settled(1, id);
  expect(copy.state.state).toBe("finished");
  if (copy.state.outputs === null) throw new Error("review copy has no outputs");
  return copy;
}

interface DerivationHold {
  readonly entered: Promise<void>;
  release(): void;
  restore(): void;
}

// Holds the copy of one program at its decoder call, which sits inside the claim and its lease renewal. A local job derives with
// its own tool, so a gate on the stack's tool never reaches it. The hold is filtered by source digest and restores the saved method.
function holdDerivation(sourceDigest: string): DerivationHold {
  const decoder = IsolatedMediaClient.prototype;
  const original = decoder.reviewMedia;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  decoder.reviewMedia = async function(this: IsolatedMediaClient, ...args: Parameters<IsolatedMediaClient["reviewMedia"]>) {
    if (args[0].sourceDigest === sourceDigest) {
      entered.resolve();
      await release.promise;
    }
    return original.apply(this, args);
  };
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    restore: () => { decoder.reviewMedia = original; },
  };
}

/**
 * Fails the derivation of one program inside the tool, the way a worker that answers with an error does, so the copy fails in its
 * own run. A launch the runner refuses stays queued instead: an ambiguous launch is not a failed copy.
 */
function failDerivation(sourceDigest: string): () => void {
  const decoder = IsolatedMediaClient.prototype;
  const original = decoder.reviewMedia;
  decoder.reviewMedia = async function(this: IsolatedMediaClient, ...args: Parameters<IsolatedMediaClient["reviewMedia"]>) {
    if (args[0].sourceDigest === sourceDigest) throw new Error("The media tool did not answer.");
    return original.apply(this, args);
  };
  return () => { decoder.reviewMedia = original; };
}

test("a missing generic review copy refuses both calls", async () => {
  for (const call of ["accept", "send_back"] as const) {
    await withWorld(`missing-${call}`, async (w) => {
      expect(await studioReviewMediaFor(w.db, w.address, "animatic", 1)).toBeNull();
      const page = await w.page();
      held(page, "missing");
      if (page.made.kind !== "player") throw new Error("player missing");
      expect(page.made.player.line).toBe("Preparing this for review.");
      await unchangedCalls(w, page, [call]);
      expect(await studioReviewMediaFor(w.db, w.address, "animatic", 1)).toBeNull();
    });
  }
}, 300_000);

test("a preparing generic review copy refuses both calls", async () => {
  for (const call of ["accept", "send_back"] as const) {
    await withWorld(`preparing-${call}`, async (w) => {
      const hold = holdDerivation(fixture.versions[0].digest);
      let id: string | undefined;
      try {
        id = await w.requestCopy();
        await hold.entered;
        const page = await w.page();
        held(page, "preparing");
        await unchangedCalls(w, page, [call]);
      } finally {
        hold.release();
        try { if (id !== undefined) expect((await w.settled(1, id)).state.state).toBe("finished"); }
        finally { hold.restore(); }
      }
    });
  }
}, 300_000);

test("a failed generic review copy refuses both calls", async () => {
  for (const call of ["accept", "send_back"] as const) {
    await withWorld(`failed-${call}`, async (w) => {
      const restore = failDerivation(fixture.versions[0].digest);
      try {
        const id = await w.requestCopy();
        const copy = await w.settled(1, id);
        expect(copy.state.state).toBe("failed");
        expect(copy.state.failure?.code).toBe("worker_unavailable");
        const page = await w.page();
        held(page, "failed");
        if (page.made.kind !== "player") throw new Error("player missing");
        expect(page.made.player.line).toBe("The review copy could not be made. The studio's media tool did not answer.");
        await unchangedCalls(w, page, [call]);
      } finally { restore(); }
    });
  }
}, 300_000);

test("a finished current copy releases only the media hold", async () => {
  await withWorld("ready-accept", async (w) => {
    const copy = await readyCopy(w);
    const page = await w.page();
    expect(page.call.kind).toBe("decide");
    if (page.call.kind !== "decide" || page.made.kind !== "player") throw new Error("ready player missing");
    expect(page.made.player.state).toBe("ready");
    expect(page.made.callReadiness).toEqual({ ready: true });
    expect(page.call.accept.enabled).toBe(true);
    expect(page.call.sendBack.enabled).toBe(true);
    const player = page.made.player;
    const timeline = player.timelines.find((item) => item.version === player.current);
    if (timeline === undefined) throw new Error("ready current timeline missing");
    const callView = await w.callView();
    expect(callView.viewDigest).toBe(page.viewDigest);
    expect(callView.reviewMedia).toEqual({
      stageId: page.made.player.stageId, current: page.made.player.current,
      copies: [{ version: 1, recordId: copy.record.id, viewingDigests: studioViewingDigests(copy) }]
    });
    expect(timeline.otio.artifactId).toBe(copy.record.id);
    expect(studioViewingDigests(copy)).toEqual([...new Set([timeline.otio.digest, ...Object.values(timeline.media).map((ref) => ref.digest)])].sort());
    const response = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: page.viewDigest, call: "accept" } });
    expect(response.status).toBe(200);
    const head = await readStageCallsHead(w.db, w.address, "animatic");
    const calls = await readStageCalls(w.db, w.address, "animatic", head);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toBe(textOf(response, "callId"));
    expect(calls[0]!.call).toBe("accept");
    expect(calls[0]!.binding).toEqual(callView.binding);
    expect(calls[0]!.noteIds).toEqual([]);
  });

  for (const state of ["missing", "preparing", "failed"] as const) {
    await withWorld(`old-ready-${state}`, async (w) => {
      await readyCopy(w);
      await w.seed(2);
      let id: string | undefined;
      const hold = state === "preparing" ? holdDerivation(fixture.versions[1].digest) : null;
      const restore = state === "failed" ? failDerivation(fixture.versions[1].digest) : null;
      try {
        if (state !== "missing") id = await w.requestCopy();
        if (hold !== null) await hold.entered;
        if (state === "failed" && id !== undefined) expect((await w.settled(2, id)).state.state).toBe("failed");
        const page = await w.page();
        held(page, state);
        if (page.made.kind !== "player") throw new Error("player missing");
        expect(page.made.player.current).toBe(2);
        expect(page.made.player.timelines.map((timeline) => timeline.version)).toEqual([1]);
        await unchangedCalls(w, page, ["accept", "send_back"]);
      } finally {
        hold?.release();
        try { if (hold !== null && id !== undefined) expect((await w.settled(2, id)).state.state).toBe("finished"); }
        finally { hold?.restore(); restore?.(); }
      }
    });
  }
}, 300_000);

test("a ready current copy does not wait for an unshown older copy", async () => {
  await withWorld("ready-with-unshown-history", async (w) => {
    await w.seed(2);
    const hold = holdDerivation(fixture.versions[0].digest);
    let olderId: string | undefined;
    try {
      const currentId = await w.requestCopy();
      await hold.entered;
      const older = await studioReviewMediaFor(w.db, w.address, "animatic", 1);
      if (older === null) throw new Error("older review copy missing");
      olderId = older.record.id;
      expect(["queued", "running"]).toContain(older.state.state);
      const current = await w.settled(2, currentId);
      expect(current.state.state).toBe("finished");
      const page = await w.page();
      if (page.call.kind !== "decide" || page.made.kind !== "player") throw new Error("ready player missing");
      expect(page.made.player.state).toBe("ready");
      expect(page.made.player.current).toBe(2);
      expect(page.made.player.timelines.map((timeline) => timeline.version)).toEqual([2]);
      expect(page.call.accept.enabled).toBe(true);
      const callView = await w.callView();
      expect(callView.viewDigest).toBe(page.viewDigest);
      expect(callView.reviewMedia).toEqual({
        stageId: "animatic", current: 2,
        copies: [{ version: 2, recordId: current.record.id, viewingDigests: studioViewingDigests(current) }]
      });
      const response = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: page.viewDigest, call: "accept" } });
      expect(response.status).toBe(200);
      expect((await readStageCalls(w.db, w.address, "animatic")).map((call) => call.call)).toEqual(["accept"]);
    } finally {
      hold.release();
      try {
        const id = olderId ?? (await studioReviewMediaFor(w.db, w.address, "animatic", 1))?.record.id;
        if (id !== undefined) expect((await w.settled(1, id)).state.state).toBe("finished");
      } finally { hold.restore(); }
    }
  });
}, 300_000);

test("ready media preserves the note rules for both calls", async () => {
  await withWorld("ready-notes", async (w) => {
    await readyCopy(w);
    const ready = await w.page();
    const noNote = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: ready.viewDigest, call: "send_back" } });
    expect(noNote.status).toBe(400);
    expect(jsonOf(noNote)).toEqual({ error: "note_required" });
    expect(await readStageCallsHead(w.db, w.address, "animatic")).toBeNull();
    const pin = await send(w.stack, "POST", `${w.root}/notes`, { ...w.owner, json: { viewDigest: ready.viewDigest, body: "Change the opening." } });
    expect(pin.status).toBe(200);
    const noteId = textOf(pin, "noteId");
    const withNote = await w.page();
    if (withNote.call.kind !== "decide") throw new Error("call region missing");
    expect(withNote.call.accept.enabled).toBe(false);
    expect(withNote.call.accept.why).toBe("Each open note needs an answer, or withdraw it, before you accept.");
    const accept = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: withNote.viewDigest, call: "accept" } });
    expect(accept.status).toBe(409);
    expect(jsonOf(accept)).toEqual({ error: "notes_open" });
    expect(await readStageCallsHead(w.db, w.address, "animatic")).toBeNull();
    const sendBack = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: withNote.viewDigest, call: "send_back" } });
    expect(sendBack.status).toBe(200);
    const head = await readStageCallsHead(w.db, w.address, "animatic");
    const calls = await readStageCalls(w.db, w.address, "animatic", head);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.id).toBe(textOf(sendBack, "callId"));
    expect(calls[0]!.call).toBe("send_back");
    expect(calls[0]!.noteIds).toEqual([noteId]);
  });
}, 300_000);

test("media changed after the view refuses the mutation transaction", async () => {
  for (const change of ["unfinished", "digest", "comparison"] as const) {
    await withWorld(`media-race-${change}`, async (w) => {
      const copy = await readyCopy(w);
      if (change === "comparison") {
        await w.seed(2);
        const currentId = await w.requestCopy();
        expect((await w.settled(2, currentId)).state.state).toBe("finished");
      }
      const outputs = copy.state.outputs;
      if (outputs === null) throw new Error("finished copy has no outputs");
      const bytes = await w.media.store.readRange(w.address, outputs.timeline.digest, { start: 0, end: outputs.timeline.bytes - 1 });
      if (bytes === null) throw new Error("finished timeline is not stored");
      const alternate = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => w.media.store.put({ ...w.address, unitId: "call-readiness", operation: "alternate-timeline" },
        Buffer.concat([Buffer.from(bytes), Buffer.from("\n")]), "application/json"));
      expect(alternate.digest).not.toBe(outputs.timeline.digest);
      const page = await w.page();
      if (page.made.kind !== "player") throw new Error("ready player missing");
      expect(page.made.player.state).toBe("ready");
      expect(page.made.player.timelines.map((timeline) => timeline.version)).toEqual(change === "comparison" ? [1, 2] : [1]);
      const callView = await w.callView();
      expect(callView.viewDigest).toBe(page.viewDigest);
      const seriesId = callView.fence.source.series?.id ?? null;
      const source = await readStageSourceFence(w.db, w.address, seriesId);
      expect(source).toEqual(callView.fence.source);
      const notes = await readStageNotesHead(w.db, w.address, "animatic");
      const head = await readStageCallsHead(w.db, w.address, "animatic");
      const calls = await readStageCalls(w.db, w.address, "animatic", head);
      const writes = w.callWrites.length;
      const changed = change === "unfinished"
        ? { ...copy.state, state: "failed" as const, outputs: null, leaseUntil: null, failure: { code: "worker_unavailable" as const, detail: "Media tool unavailable" } }
        : { ...copy.state, outputs: { ...outputs, timeline: { digest: alternate.digest, bytes: alternate.bytes } } };
      expect(validateReviewMediaState(changed).valid).toBe(true);
      w.setBeforeCall(async () => {
        await w.actual.transaction(async (tx) => { tx.set(w.statePath(copy.record.id), changed); });
      });
      const response = await send(w.stack, "POST", `${w.root}/calls`, { ...w.owner, json: { viewDigest: page.viewDigest, call: "accept" } });
      expect(w.barrierFired()).toBe(true);
      expect(response.status).toBe(409);
      expect(jsonOf(response)).toEqual(change === "unfinished" ? { error: "not_ready", line: CALL_LINE } : { error: "view_changed" });
      expect((await studioReviewMediaFor(w.db, w.address, "animatic", 1))?.state).toEqual(changed);
      expect(await readStageSourceFence(w.db, w.address, seriesId)).toEqual(source);
      expect(await readStageNotesHead(w.db, w.address, "animatic")).toEqual(notes);
      expect(await readStageCallsHead(w.db, w.address, "animatic")).toEqual(head);
      expect(await readStageCalls(w.db, w.address, "animatic", head)).toEqual(calls);
      expect(w.callWrites.length).toBe(writes);
    });
  }
}, 300_000);
