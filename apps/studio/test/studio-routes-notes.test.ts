import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StageNoteAnchor } from "../../../packages/core/src/studio/stage-note.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { IsolatedMediaClient } from "../../../packages/bridge/src/isolated-media.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioDigest, studioReviewHeadPath } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioReviewMediaFor, studioViewingDigests, type StudioReviewRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { openStudioReviewVersion } from "../../../packages/pipeline/src/hosted/studio/review.ts";
import { STUDIO_REVIEW_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { readStageBinding, readStageCallsHead, readStageNotesHead, readStagePinsFence, stageViewDigest, studioStageCallsHeadPath, studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import type { StudioStageModule } from "../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import { makeReviewFixture } from "../proof/fixtures/review-media.ts";
import { encodePng } from "../proof/fixtures/png.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { listAgentGrants } from "../server/oauth.ts";
import { createProduction, LISTED, send, signIn, startChangeStack, textOf, type Session } from "./integration-change-support.ts";
import { fakeSpeech } from "./fake-speech.ts";
import { loopbackRequest, type LoopbackResponse } from "./support.ts";

const speech = await fakeSpeech();
afterAll(async () => { await speech.dispose(); });

const APPROVER = "notes-approver@example.test";
const DELEGATE = "notes-delegate@example.test";
const SCREENER = "notes-screener@example.test";
const LIMITED = "notes-limited-delegate@example.test";

function refusal(response: LoopbackResponse, status: number, code: string): void {
  expect(response.status).toBe(status);
  expect(JSON.parse(response.body)).toEqual({ error: code });
}

// Fixture media is published inside the scope a request gives it: the bounded local cache refuses writes without one.
const inRequestScope = <T>(run: () => Promise<T>): Promise<T> => withArtifactScope({ untilMs: Date.now() + 60_000 }, run);

interface DecoderHold {
  readonly entered: Promise<void>;
  release(): void;
  restore(): void;
}

// Holds the copy of one program at its decoder call, which sits inside the claim and its lease renewal. A local job derives with
// its own tool, so a gate on the stack's tool never reaches it. The hold is filtered by source digest and restores the saved method.
function holdDecoder(sourceDigest: string): DecoderHold {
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

test("real routes pin only shown targets and fence a withdrawn member", async () => {
  const dir = await mkdtemp(join(tmpdir(), "studio-note-routes-"));
  const actual = new MemoryStateDatabase();
  let beforePin: (() => Promise<void>) | null = null;
  let mediaStatePath = "";
  let trackGrants = false;
  const grantReads: string[] = [];
  let mediaSettled = Promise.withResolvers<void>();
  let decode: DecoderHold | undefined;
  // The starter guard takes only a MemoryStateDatabase, so the hooks sit on one that forwards every call to `actual`.
  class HookedDatabase extends MemoryStateDatabase {
    override get<T>(path: string): Promise<T | null> {
      if (trackGrants && path.startsWith("studioAccountAgentGrants/")) grantReads.push(path);
      return actual.get<T>(path);
    }
    override listActions(accountKey: string, productionId?: string) {
      return actual.listActions(accountKey, productionId);
    }
    override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      if (beforePin !== null && body.name === "pinStageNoteMutation") {
        const run = beforePin;
        beforePin = null;
        await run();
      }
      const result = await actual.transaction(body);
      if (mediaStatePath !== "") {
        const state = await actual.get<{ state: string }>(mediaStatePath);
        if (state?.state === "finished" || state?.state === "failed") mediaSettled.resolve();
      }
      return result;
    }
  }
  const db = new HookedDatabase();
  const stack = await startChangeStack({ accounts: [LISTED], db, inspectionSpawn: speech.spawn });
  try {
    const fixture = await makeReviewFixture(dir);
    const owner = await signIn(stack, LISTED);
    const productionId = await createProduction(stack, owner, "note-targets");
    const address = { accountId: owner.accountId, productionId };
    const principal = { kind: "person" as const, accountId: owner.accountId };
    const root = `/api/studio/productions/${productionId}`;
    const invite = async (email: string, role: "approver" | "delegate" | "screener") => {
      const result = await send(stack, "POST", `${root}/invitations`, { ...owner, json: { email, role } });
      expect(result.status).toBe(200);
      return textOf(result, "invitationId");
    };
    await invite(APPROVER, "approver");
    const delegateInvitation = await invite(DELEGATE, "delegate");
    await invite(SCREENER, "screener");
    await invite(LIMITED, "delegate");
    const approver = await signIn(stack, APPROVER);
    const delegate = await signIn(stack, DELEGATE);
    const screener = await signIn(stack, SCREENER);
    const limited = await signIn(stack, LIMITED);
    await db.transaction(async (tx) => {
      for (const [accountId, client] of [[owner.accountId, "owner-agent"], [delegate.accountId, "delegate-agent"]] as const) {
        const grantId = `grant-${client}`;
        tx.create(`studioAccountAgentGrants/${accountId}`, { format: "studio-agent-grant-index-v1", grantIds: [grantId] });
        tx.create(`studioAgentGrants/${grantId}`, { format: "studio-agent-grant-v1", grantId, clientId: client, clientName: client,
          accountId, scope: "studio:work", createdAt: 1, revokedAt: null });
      }
    });
    const stage = async (session: Session, id: string): Promise<StudioStageView> => {
      const result = await send(stack, "GET", `${root}/stages/${id}`, { cookie: session.cookie });
      expect(result.status).toBe(200);
      return JSON.parse(result.body) as StudioStageView;
    };
    const pin = async (session: Session, id: string, anchor: StageNoteAnchor, body = "Review this.") => {
      const view = await stage(session, id);
      return send(stack, "POST", `${root}/stages/${id}/notes`, { ...session, json: { viewDigest: view.viewDigest, body, anchor } });
    };
    const invalid = async (id: string, anchor: StageNoteAnchor) => {
      const before = await readStageNotesHead(db, address, id as "animatic" | "sources" | "pages");
      refusal(await pin(owner, id, anchor), 400, "invalid_body");
      expect(await readStageNotesHead(db, address, id as "animatic" | "sources" | "pages")).toEqual(before);
    };

    const media = stack.deps.media;
    if (media === undefined || media.tool === null) throw new Error("local media runtime missing");
    const hold = holdDecoder(fixture.versions[0].digest);
    decode = hold;
    const video = await inRequestScope(() => media.store.put({ ...address, unitId: "fixture", operation: "animatic" }, fixture.versions[0].bytes, "video/mp4"));
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "animatic", type: "animatic", baseRevision: null, content: null,
      digest: video.digest, author: principal, origin: "human_edit", summary: "Animatic." });
    const emptyMissing = await stage(limited, "animatic");
    const mediaView = await stage(owner, "animatic");
    const requested = await send(stack, "POST", `${root}/stages/animatic/review-media`, { ...owner, json: { viewDigest: mediaView.viewDigest } });
    expect(requested.status).toBe(200);
    const payload: unknown = JSON.parse(requested.body);
    if (typeof payload !== "object" || payload === null || !("ids" in payload) || !Array.isArray(payload.ids) || typeof payload.ids[0] !== "string") throw new Error("review request has no record");
    mediaStatePath = `${hostedProductionPath(address.accountId, productionId)}/reviewMedia/${payload.ids[0]}/state/current`;
    const copyStatePath = mediaStatePath;
    await hold.entered;
    const preparing = await stage(owner, "animatic");
    const emptyQueued = await stage(limited, "animatic");
    const runningState = await actual.get<Record<string, unknown>>(copyStatePath);
    if (runningState === null) throw new Error("review copy state missing");
    await actual.transaction(async (tx) => tx.set(copyStatePath, {
      ...runningState, state: "failed", runner: null, leaseUntil: null,
      outputs: null, failure: { code: "source_missing", detail: "PRIVATE_FAILURE_991771923" }
    }));
    const emptyFailed = await stage(limited, "animatic");
    await actual.transaction(async (tx) => tx.set(copyStatePath, runningState));
    mediaSettled = Promise.withResolvers<void>();
    if (preparing.made.kind !== "player") throw new Error("animatic player missing");
    expect(preparing.made.player.state).toBe("preparing");
    hold.release();
    let copy = await studioReviewMediaFor(db, address, "animatic", 1);
    if (copy?.state.state !== "finished" && copy?.state.state !== "failed") {
      await mediaSettled.promise;
      copy = await studioReviewMediaFor(db, address, "animatic", 1);
    }
    expect(copy?.state.state).toBe("finished");
    if (copy?.state.outputs == null) throw new Error("review copy did not finish");
    const reviewBinding = { artifactDigest: copy.record.sourceDigest, inputDigest: copy.record.sourceDigest,
      rubricDigest: copy.record.sourceDigest, configDigest: copy.record.sourceDigest,
      controlDigest: copy.record.sourceDigest, implementationDigest: copy.record.sourceDigest };
    await openStudioReviewVersion(db, address, { stage: "screening", subject: { kind: "production" },
      binding: reviewBinding, eligibleReviewersByRole: { delegate: [{ kind: "person", accountId: delegate.accountId }] },
      viewingDigests: studioViewingDigests(copy), workingDocumentsShown: [], openedAtProductionRevision: 0 });
    mediaStatePath = "";
    const readyView = await stage(owner, "animatic");
    const readyCallView = await readStudioStageCallView(studioRuntimeOf(stack.deps), address, principal, "animatic",
      { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: await listAgentGrants({ db }, owner.accountId) }, hasPasskey: true, timeZone: "UTC" });
    expect(readyCallView.viewDigest).toBe(readyView.viewDigest);
    if (readyView.made.kind !== "player") throw new Error("ready player missing");
    const sameStagePlayer = readyView.made.player;
    const unchangedPlayerPart = studioDigest({ stageId: sameStagePlayer.stageId, current: sameStagePlayer.current, state: sameStagePlayer.state,
      records: [...sameStagePlayer.records].sort(), timelines: sameStagePlayer.timelines.map((timeline) =>
        ({ version: timeline.version, record: timeline.otio.artifactId, timeline: timeline.otio.digest })) });
    expect(readyCallView.pins).toBeUndefined();
    expect(readyCallView.viewDigest).toBe(stageViewDigest({ binding: readyCallView.binding, status: readyView.status, notes: [],
      current: null, decisionViewDigest: null, player: unchangedPlayerPart }));
    const hook = STUDIO_STAGE_MODULES.animatic.reviewSource;
    if (hook === undefined) throw new Error("animatic review source missing");
    const source = await hook(studioRuntimeOf(stack.deps) as StudioReviewRuntime, address, 1, "animatic");
    if (source === null || source.tracks[0]?.items[0] === undefined) throw new Error("animatic source missing");
    const track = source.tracks[0]!, item = track.items[0]!;
    const { rate, frames } = copy.state.outputs;
    const moment: StageNoteAnchor = { kind: "timeline", start: 4, duration: 1, rate, track: null, trackLabel: null, item: null, itemLabel: null };
    const shot: StageNoteAnchor = { kind: "timeline", start: 0, duration: frames, rate,
      track: track.id, trackLabel: track.label, item: item.id, itemLabel: item.label };
    const trackAnchor: StageNoteAnchor = { kind: "timeline", start: 0, duration: frames, rate,
      track: track.id, trackLabel: track.label, item: null, itemLabel: null };
    const beforeStale = await readStageNotesHead(db, address, "animatic");
    refusal(await send(stack, "POST", `${root}/stages/animatic/notes`, { ...owner,
      json: { viewDigest: preparing.viewDigest, body: "Stale copy.", anchor: moment } }), 409, "view_changed");
    expect(await readStageNotesHead(db, address, "animatic")).toEqual(beforeStale);
    let changedMedia = false;
    beforePin = async () => {
      changedMedia = true;
      await actual.transaction(async (tx) => {
        tx.set(copyStatePath, { ...copy!.state, updatedAt: new Date(Date.parse(copy!.state.updatedAt) + 1).toISOString() });
      });
    };
    const race = await pin(owner, "animatic", moment, "Copy changed.");
    expect(changedMedia).toBe(true);
    refusal(race, 409, "view_changed");
    expect(await readStageNotesHead(db, address, "animatic")).toEqual(beforeStale);
    const momentReply = await pin(owner, "animatic", moment, "PRIVATE_TIMELINE_991771923");
    expect(momentReply.status).toBe(200);
    const momentId = textOf(momentReply, "noteId");
    const ownerPinned = await stage(owner, "animatic");
    if (ownerPinned.made.kind !== "player") throw new Error("owner player missing");
    expect(ownerPinned.made.player.pins).toMatchObject([{ id: momentId, anchorWords: "00:00:00:04" }]);
    const delegateMoment = await pin(delegate, "animatic", moment, "Delegate moment.");
    expect(delegateMoment.status).toBe(200);
    const delegateMomentId = textOf(delegateMoment, "noteId");
    const hiddenIds = [momentId, delegateMomentId];
    for (const [anchor, body] of [
      [shot, "PRIVATE_SHOT_991771923"], [trackAnchor, "PRIVATE_TRACK_991771923"],
      [{ kind: "frame", frame: frames - 1 }, "PRIVATE_FRAME_991771923"],
      [{ kind: "time", ms: 1000 }, "PRIVATE_TIME_991771923"],
    ] as [StageNoteAnchor, string][]) {
      const reply = await pin(owner, "animatic", anchor, body);
      expect(reply.status).toBe(200);
      hiddenIds.push(textOf(reply, "noteId"));
    }
    const generalView = await stage(owner, "animatic");
    const generalReply = await send(stack, "POST", `${root}/stages/animatic/notes`, { ...owner,
      json: { viewDigest: generalView.viewDigest, body: "A general note stays visible." } });
    expect(generalReply.status).toBe(200);
    const generalId = textOf(generalReply, "noteId");
    const ownerPins = await stage(owner, "animatic"), delegatePins = await stage(delegate, "animatic");
    if (ownerPins.made.kind !== "player" || delegatePins.made.kind !== "player") throw new Error("player missing after pin");
    expect(delegatePins.made.player.pins.map((note) => note.id)).toEqual(ownerPins.made.player.pins.map((note) => note.id));
    expect(delegatePins.made.player.pins.find((note) => note.id === delegateMomentId)?.author).toBe("You");
    expect(delegatePins.made.player.pins).toHaveLength(4);
    const registry = loadStudioStageRegistry();
    const screeningDefinition = registry.byId.screening as { artifacts: typeof registry.byId.screening.artifacts };
    const originalArtifacts = screeningDefinition.artifacts;
    const sourceNotesBefore = await readStageNotesHead(db, address, "animatic");
    const sourceCallsBefore = await readStageCallsHead(db, address, "animatic");
    const sourceBinding = (await readStageBinding(db, address, registry.byId.animatic)).binding;
    const modules = STUDIO_STAGE_MODULES as Record<string, StudioStageModule>;
    const previousScreening = modules["screening"]!;
    screeningDefinition.artifacts = { ...originalArtifacts, patterns: ["animatic"] };
    try {
      const player = { ...ownerPins.made, player: { ...ownerPins.made.player, pins: [] } };
      modules["screening"] = { ...previousScreening, made: async () => player };
      const crossReply = await pin(delegate, "screening", moment, "Screening note.");
      expect(crossReply.status).toBe(200);
      const crossId = textOf(crossReply, "noteId");
      expect(await db.get(studioStageNotePath(address, "screening", crossId))).toMatchObject({ madeOn: { version: 1 } });
      const ownerScreen = await stage(owner, "screening"), delegateScreen = await stage(delegate, "screening");
      if (ownerScreen.made.kind !== "player" || delegateScreen.made.kind !== "player") throw new Error("cross-stage player missing");
      const ids = [...ownerPins.made.player.pins.map((note) => note.id), crossId];
      expect(ownerScreen.made.player.pins.map((note) => note.id)).toEqual(ids);
      expect(delegateScreen.made.player.pins.map((note) => note.id)).toEqual(ids);
      expect(delegateScreen.made.player.pins.find((note) => note.id === crossId)?.author).toBe("You");
      expect((await stage(screener, "screening")).made.kind).toBe("nothing");

      expect((await pin(owner, "animatic", moment, "A new source note.")).status).toBe(200);
      const initialPageHead = await readStageNotesHead(db, address, "screening");
      refusal(await send(stack, "POST", `${root}/stages/screening/notes`, { ...owner,
        json: { viewDigest: ownerScreen.viewDigest, body: "Stale source notes.", anchor: moment } }), 409, "view_changed");
      expect(await readStageNotesHead(db, address, "screening")).toEqual(initialPageHead);
      const afterSourceNote = await stage(owner, "screening");
      expect(afterSourceNote.viewDigest).not.toBe(ownerScreen.viewDigest);
      expect((await send(stack, "POST", `${root}/stages/screening/notes`, { ...owner,
        json: { viewDigest: afterSourceNote.viewDigest, body: "Fresh source notes.", anchor: moment } })).status).toBe(200);
      const memberFresh = await stage(delegate, "screening");
      expect((await send(stack, "POST", `${root}/stages/screening/notes`, { ...delegate,
        json: { viewDigest: memberFresh.viewDigest, body: "Delegate cross-stage note.", anchor: moment } })).status).toBe(200);

      const beforeSourceCall = await stage(owner, "screening");
      const sourceView = await stage(owner, "animatic");
      const sourceNotesBeforeCall = await readStageNotesHead(db, address, "animatic");
      const sourceCallsBeforeCall = await readStageCallsHead(db, address, "animatic");
      expect((await send(stack, "POST", `${root}/stages/animatic/calls`, { ...owner,
        json: { viewDigest: sourceView.viewDigest, call: "send_back" } })).status).toBe(200);
      expect(await readStageNotesHead(db, address, "animatic")).toEqual(sourceNotesBeforeCall);
      expect(await readStageCallsHead(db, address, "animatic")).not.toEqual(sourceCallsBeforeCall);
      const afterCallHead = await readStageNotesHead(db, address, "screening");
      refusal(await send(stack, "POST", `${root}/stages/screening/notes`, { ...owner,
        json: { viewDigest: beforeSourceCall.viewDigest, body: "Stale source call.", anchor: moment } }), 409, "view_changed");
      expect(await readStageNotesHead(db, address, "screening")).toEqual(afterCallHead);
      const afterSourceCall = await stage(owner, "screening");
      expect(afterSourceCall.viewDigest).not.toBe(beforeSourceCall.viewDigest);
      expect((await send(stack, "POST", `${root}/stages/screening/notes`, { ...owner,
        json: { viewDigest: afterSourceCall.viewDigest, body: "Fresh source call.", anchor: moment } })).status).toBe(200);

      const beforeRace = await stage(owner, "screening");
      const pageHeadBeforeRace = await readStageNotesHead(db, address, "screening");
      let sourceCommitted = false;
      beforePin = async () => {
        sourceCommitted = true;
        await actual.transaction(async (tx) => {
          const head = await readStageNotesHead(tx, address, "animatic");
          if (head === null) throw new Error("source notes missing");
          const id = "note_source_race";
          tx.create(studioStageNotePath(address, "animatic", id), { schemaVersion: 1, id, productionId, stageId: "animatic",
            madeOn: { version: 1, bindingDigest: sourceBinding.digest }, anchor: moment, author: principal,
            body: "Concurrent source note.", createdAt: new Date().toISOString() });
          tx.set(studioStageNotesHeadPath(address, "animatic"), { ...head, notes: [...head.notes, { id, answer: false, withdrawal: false }] });
        });
      };
      const racedSource = await send(stack, "POST", `${root}/stages/screening/notes`, { ...owner,
        json: { viewDigest: beforeRace.viewDigest, body: "Racing source note.", anchor: moment } });
      expect(sourceCommitted).toBe(true);
      refusal(racedSource, 409, "view_changed");
      expect(await readStageNotesHead(db, address, "screening")).toEqual(pageHeadBeforeRace);
    } finally {
      beforePin = null;
      modules["screening"] = previousScreening;
      screeningDefinition.artifacts = originalArtifacts;
      await actual.transaction(async (tx) => {
        tx.set(studioStageNotesHeadPath(address, "animatic"), sourceNotesBefore);
        tx.set(studioStageCallsHeadPath(address, "animatic"), sourceCallsBefore);
      });
    }
    for (const anchor of [{ ...moment, start: frames }, { ...shot, duration: frames + 1 }, { ...shot, item: "not-shown" },
      { ...shot, itemLabel: "Wrong label" }, { ...shot, trackLabel: "Wrong track label" }, { ...trackAnchor, track: "not-shown" },
      { kind: "frame", frame: frames }, { kind: "time", ms: Math.ceil(frames * 1000 / rate) }] as StageNoteAnchor[]) await invalid("animatic", anchor);
    const openAnimatic = await stage(owner, "animatic");
    for (const note of openAnimatic.notes) {
      const session = note.id === delegateMomentId ? delegate : owner;
      expect((await send(stack, "POST", `${root}/stages/animatic/notes/${note.id}/withdraw`, { ...session, json: {} })).status).toBe(200);
    }
    const noEligibleWritten = await stage(limited, "animatic");
    const noEligibleCalls = await send(stack, "GET", `${root}/notes-calls`, { cookie: limited.cookie });
    const noEligibleHistory = await send(stack, "GET", `${root}/history`, { cookie: limited.cookie });
    expect(noEligibleCalls.status).toBe(200);
    expect(noEligibleHistory.status).toBe(200);
    for (const id of hiddenIds) {
      refusal(await send(stack, "POST", `${root}/stages/animatic/notes/${id}/answer`, { ...limited,
        json: { viewDigest: noEligibleWritten.viewDigest, body: "Not authorized." } }), 404, "not_found");
      refusal(await send(stack, "POST", `${root}/stages/animatic/notes/${id}/withdraw`, { ...limited, json: {} }), 404, "not_found");
    }
    refusal(await send(stack, "POST", `${root}/stages/animatic/notes/${generalId}/withdraw`, { ...limited, json: {} }), 403, "not_author");

    const nextVideo = await inRequestScope(() => media.store.put({ ...address, unitId: "fixture", operation: "animatic-two" },
      fixture.versions[1].bytes, "video/mp4"));
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "animatic", type: "animatic", baseRevision: 1, content: null,
      digest: nextVideo.digest, author: principal, origin: "human_edit", summary: "A new animatic." });
    mediaSettled = Promise.withResolvers<void>();
    const beforeNextCopy = await stage(owner, "animatic");
    const nextRequest = await send(stack, "POST", `${root}/stages/animatic/review-media`, { ...owner,
      json: { viewDigest: beforeNextCopy.viewDigest } });
    expect(nextRequest.status).toBe(200);
    const nextPayload: unknown = JSON.parse(nextRequest.body);
    if (typeof nextPayload !== "object" || nextPayload === null || !("ids" in nextPayload) || !Array.isArray(nextPayload.ids)
      || typeof nextPayload.ids.at(-1) !== "string") throw new Error("second review request has no record");
    const nextId = nextPayload.ids.at(-1) as string;
    mediaStatePath = `${hostedProductionPath(address.accountId, productionId)}/reviewMedia/${nextId}/state/current`;
    let nextCopy = await studioReviewMediaFor(db, address, "animatic", 2);
    if (nextCopy?.state.state !== "finished" && nextCopy?.state.state !== "failed") {
      await mediaSettled.promise;
      nextCopy = await studioReviewMediaFor(db, address, "animatic", 2);
    }
    mediaStatePath = "";
    if (nextCopy?.state.state !== "finished" || nextCopy.state.outputs === null) throw new Error("second review copy did not finish");
    await openStudioReviewVersion(db, address, { stage: "screening", subject: { kind: "production" },
      binding: reviewBinding, eligibleReviewersByRole: { delegate: [{ kind: "person", accountId: limited.accountId }] },
      viewingDigests: studioViewingDigests(nextCopy), workingDocumentsShown: [], openedAtProductionRevision: 0 });
    const allowed = await stage(limited, "animatic");
    if (allowed.made.kind !== "player") throw new Error("eligible second timeline missing");
    expect(allowed.made.player.timelines.map((timeline) => timeline.version)).toEqual([2]);
    // Library never reveals either raw program's caption to a delegate. Only the eligible copy plays on its stage.
    const ownerLibrary = await send(stack, "GET", `${root}/library`, { cookie: owner.cookie });
    const limitedLibrary = await send(stack, "GET", `${root}/library`, { cookie: limited.cookie });
    expect(ownerLibrary.status).toBe(200);
    expect(limitedLibrary.status).toBe(200);
    expect(JSON.parse(ownerLibrary.body)).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ caption: "Animatic." }), expect.objectContaining({ caption: "A new animatic." }),
      ])
    });
    expect(JSON.parse(limitedLibrary.body)).toMatchObject({ items: [] });
    const timeline = allowed.made.player.timelines[0]?.otio;
    if (timeline === undefined || timeline.digest !== nextCopy.state.outputs.timeline.digest) throw new Error("the eligible copy has no timeline");
    const range = (path: string, session: Session) => loopbackRequest(stack.port, {
      method: "GET", path, headers: { origin: stack.origin, cookie: session.cookie, range: "bytes=0-7" },
    });
    const entitled = await range(timeline.url, limited);
    expect(entitled.status).toBe(206);
    expect(entitled.headers["content-range"]).toMatch(/^bytes 0-7\//);
    const excluded = `${root}/stages/animatic/media/${copy.state.outputs.timeline.digest.slice(7)}`;
    expect((await range(excluded, owner)).status).toBe(206);
    const denied = await range(excluded, limited);
    refusal(denied, 404, "not_found");
    expect(denied.headers["content-range"]).toBeUndefined();
    expect(denied.headers["accept-ranges"]).toBeUndefined();
    expect(allowed.notes.find((note) => note.id === generalId)).toMatchObject({ madeOn: null, unansweredIn: null });
    const allowedCalls = await send(stack, "GET", `${root}/notes-calls`, { cookie: limited.cookie });
    const allowedHistory = await send(stack, "GET", `${root}/history`, { cookie: limited.cookie });
    expect(allowedCalls.status).toBe(200);
    expect(allowedHistory.status).toBe(200);
    const wholeMemberResponse = JSON.stringify({ emptyMissing, emptyQueued, emptyFailed, noEligibleWritten,
      noEligibleCalls: JSON.parse(noEligibleCalls.body), noEligibleHistory: JSON.parse(noEligibleHistory.body), allowed,
      allowedCalls: JSON.parse(allowedCalls.body), allowedHistory: JSON.parse(allowedHistory.body) },
    (key, value) => key === "viewDigest" ? undefined : value);
    for (const secret of ["991771923", "PRIVATE_", copy.record.id, copy.record.sourceDigest, video.digest, ...hiddenIds]) {
      expect(wholeMemberResponse).not.toContain(secret);
    }
    for (const empty of [emptyMissing, emptyQueued, emptyFailed, noEligibleWritten]) {
      expect(empty.made.kind).toBe("nothing");
      expect(empty.version).toBeNull();
      expect(empty.madeWhen).toBeNull();
    }
    const readyCall = await stage(owner, "animatic");
    expect((await send(stack, "POST", `${root}/stages/animatic/calls`, { ...owner,
      json: { viewDigest: readyCall.viewDigest, call: "accept" } })).status).toBe(200);

    // Sources lists the plan's shots, each with its still: the page offers the shot the plan names, not the review fixture's SH001.
    const stillsOf = async () => {
      const view = await stage(owner, "sources");
      if (view.made.kind !== "table") throw new Error(`Sources shows ${view.made.kind}, not its stills`);
      const block = view.made.blocks.find((item) => item.type === "stills");
      if (block?.type !== "stills" || block.cards.length !== 1) throw new Error("Sources does not offer one shot's still");
      return block.cards[0]!;
    };
    const planShot = (await stillsOf()).shotId;
    expect((await stillsOf()).still).toBeNull();
    const first = await inRequestScope(() => media.store.put({ ...address, unitId: "fixture", operation: "still-one" }, fixture.still.bytes, "image/png"));
    const stillRef = { artifactId: `shot-still/${planShot}/1`, revision: 1, digest: first.digest };
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: stillRef.artifactId, digest: stillRef.digest, type: "shot-still", baseRevision: null, content: null,
      author: principal, origin: "human_edit", summary: "Still." });
    const shown = (await stillsOf()).still;
    expect(shown).toMatchObject({ artifactId: stillRef.artifactId, revision: 1, digest: first.digest, kind: "image" });
    if (shown === null) throw new Error("still not shown");
    expect((await send(stack, "GET", shown.url, { cookie: approver.cookie })).status).toBe(200);
    const hidden = await inRequestScope(() => media.store.put({ ...address, unitId: "fixture", operation: "unbound-still" },
      encodePng(1, 1, new Uint8Array([255, 0, 0, 255])), "image/png"));
    expect((await send(stack, "GET", `${root}/stages/sources/media/${hidden.digest.slice(7)}`, { cookie: approver.cookie })).status).toBe(404);
    const region: StageNoteAnchor = { kind: "region", frame: 0, x: 0.1, y: 0.2, width: 0.3, height: 0.4, artifact: stillRef };
    expect((await pin(owner, "sources", region)).status).toBe(200);
    expect((await pin(approver, "sources", region)).status).toBe(200);
    const inferred = await pin(owner, "sources", { kind: "region", frame: 0, x: 0.2, y: 0.2, width: 0.2, height: 0.2 });
    expect(inferred.status).toBe(200);
    expect(await db.get(studioStageNotePath(address, "sources", textOf(inferred, "noteId")))).toMatchObject({ anchor: { artifact: stillRef } });
    expect((await pin(owner, "sources", { kind: "object", objectId: planShot, digest: first.digest })).status).toBe(200);
    await invalid("sources", { ...region, x: 0.9, width: 0.2 });
    await invalid("sources", { ...region, artifact: { ...stillRef, artifactId: "shot-still/SH999/1" } });
    // A still that is on no shot of the plan is not on the page: it is no target, and it does not make the shown still ambiguous.
    const second = await inRequestScope(() => media.store.put({ ...address, unitId: "fixture", operation: "still-two" }, fixture.still.bytes, "image/png"));
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "shot-still/SH002/1", type: "shot-still", baseRevision: null,
      content: null, digest: second.digest, author: principal, origin: "human_edit", summary: "Another still." });
    expect((await stillsOf()).still).toMatchObject({ artifactId: stillRef.artifactId });
    await invalid("sources", { ...region, artifact: { artifactId: "shot-still/SH002/1", revision: 1, digest: second.digest } });

    const script = await readStudioArtifact(db, { ...address, artifactId: "script" });
    if (script?.content === null || script === null || typeof script.content !== "object" || Array.isArray(script.content)) throw new Error("script missing");
    const lines = script.content["lines"];
    if (!Array.isArray(lines)) throw new Error("script lines missing");
    const firstLine = lines[0];
    if (firstLine === null || typeof firstLine !== "object" || Array.isArray(firstLine) || typeof firstLine["text"] !== "string") throw new Error("script line missing");
    const lineLength = firstLine["text"].length;
    const line: StageNoteAnchor = { kind: "line", artifactId: "script", revision: 1, path: "/lines/0/text", range: { from: 0, to: 6 } };
    const ownerPage = await stage(owner, "pages"), memberPage = await stage(delegate, "pages");
    expect(ownerPage.viewDigest).not.toBe(memberPage.viewDigest);
    refusal(await send(stack, "POST", `${root}/stages/pages/notes`, { ...delegate,
      json: { viewDigest: ownerPage.viewDigest, body: "Wrong scope.", anchor: line } }), 409, "view_changed");
    trackGrants = true;
    const delegated = await pin(delegate, "pages", line, "Delegate note.");
    trackGrants = false;
    expect(grantReads).toContain(`studioAccountAgentGrants/${owner.accountId}`);
    expect(grantReads).not.toContain(`studioAccountAgentGrants/${delegate.accountId}`);
    expect(delegated.status).toBe(200);
    const noteId = textOf(delegated, "noteId");
    expect(await db.get(studioStageNotePath(address, "pages", noteId))).toMatchObject({ author: { kind: "person", accountId: delegate.accountId }, anchor: line });
    await invalid("pages", { ...line, path: "/scenes/0/heading" });
    await invalid("pages", { ...line, range: { from: 0, to: lineLength + 1 } });
    refusal(await send(stack, "POST", `${root}/stages/brief/notes`, { ...approver, json: { viewDigest: "sha256:stale", body: "Outside scope." } }), 404, "not_found");

    const current = await stage(delegate, "pages");
    const before = await readStageNotesHead(db, address, "pages");
    let withdrawal: LoopbackResponse | null = null;
    beforePin = async () => { withdrawal = await send(stack, "POST", `${root}/invitations/${delegateInvitation}/withdraw`, { ...owner, json: {} }); };
    const raced = await send(stack, "POST", `${root}/stages/pages/notes`, { ...delegate, json: { viewDigest: current.viewDigest, body: "Racing withdrawal.", anchor: line } });
    expect(beforePin).toBeNull();
    expect((withdrawal as LoopbackResponse | null)?.status).toBe(200);
    refusal(raced, 404, "not_found");
    expect(await readStageNotesHead(db, address, "pages")).toEqual(before);
    expect(stack.vendor.refused()).toBe(0);
  } finally {
    decode?.release();
    decode?.restore();
    await stack.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 300_000);

test("a stored script line not rendered on the page is not an anchor target", async () => {
  const db = new MemoryStateDatabase();
  const stack = await startChangeStack({ accounts: [LISTED], db, inspectionSpawn: speech.spawn });
  try {
    const owner = await signIn(stack, LISTED);
    const productionId = await createProduction(stack, owner, "unshown-line");
    const address = { accountId: owner.accountId, productionId };
    const script = await readStudioArtifact(db, { ...address, artifactId: "script" });
    if (script?.content === null || script === null || typeof script.content !== "object" || Array.isArray(script.content)
      || !Array.isArray(script.content["lines"])) throw new Error("script missing");
    const content: Json = { ...script.content, lines: [...script.content["lines"], { id: "unshown-line", beatId: "unshown-beat", text: "Not on the page." }] };
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "script", type: "script", baseRevision: 1, content,
      author: { kind: "person", accountId: owner.accountId }, origin: "human_edit", summary: "Add an unshown line." });
    const base = `/api/studio/productions/${productionId}/stages/pages`;
    const response = await send(stack, "GET", base, { cookie: owner.cookie });
    expect(response.status).toBe(200);
    const view: StudioStageView = JSON.parse(response.body);
    if (view.made.kind !== "document") throw new Error("script not shown");
    const page = view.made.blocks.find((block) => block.type === "page");
    if (page?.type !== "page") throw new Error("script page missing");
    expect(page.scenes.flatMap((scene) => scene.lines.map((line) => line.path))).not.toContain("/lines/1/text");
    const pin = await send(stack, "POST", `${base}/notes`, { ...owner, json: { viewDigest: view.viewDigest, body: "Hidden line.",
      anchor: { kind: "line", artifactId: "script", revision: 2, path: "/lines/1/text", range: { from: 0, to: 3 } } } });
    refusal(pin, 400, "invalid_body");
    expect(await readStageNotesHead(db, address, "pages")).toBeNull();
  } finally { await stack.close(); }
}, 300_000);

test("only a deciding source includes its review sequence in the pin fence", async () => {
  const address = { accountId: "owner-review-fence", productionId: "production-review-fence" };
  const reviewPath = studioReviewHeadPath(address.accountId, address.productionId);
  let sequence = 7, reviewReads = 0;
  const reader = { async get<T>(path: string): Promise<T | null> {
    if (path !== reviewPath) return null;
    reviewReads++;
    return { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: address.productionId, sequence, nextVersion: 1, current: {} } as T;
  } };
  const deciding = await readStagePinsFence(reader, address, "storyboard");
  expect(deciding).toEqual({ stageId: "storyboard", notesHead: studioDigest(null), callsHead: studioDigest(null), review: 7 });
  expect((await readStagePinsFence(reader, address, "animatic")).review).toBeNull();
  expect(reviewReads).toBe(1);
  sequence++;
  expect((await readStagePinsFence(reader, address, "storyboard")).review).toBe(8);
});
