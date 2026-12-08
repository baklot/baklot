import { describe, expect, spyOn, test } from "bun:test";
import type { Firestore } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { publishJsonValue } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { loadStudioArtifacts, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { captureStudioAudioConsent } from "../../../packages/pipeline/src/hosted/studio/audio/consent.ts";
import { STUDIO_RECORDING_CLOSED_HELD_LINE, STUDIO_RECORDING_HELD_LINE, StudioConsentHeld, studioRecordingHeldVersionLine } from "../../../packages/pipeline/src/hosted/studio/audio/consent-fence.ts";
import { cutLockReadiness } from "../../../packages/pipeline/src/hosted/studio/editorial/readiness.ts";
import { studioDecisionConsentError } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import {
  closeStudioRecordingsForTest, openStudioRecordingsForTest, STUDIO_RECORDINGS_CLOSED_LIBRARY, STUDIO_RECORDINGS_CLOSED_LINE, STUDIO_RECORDINGS_CLOSED_WORDS,
  studioRecordingsOpen, studioRecordingsThrough,
} from "../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import { readStudioTranscriptionJobs } from "../../../packages/pipeline/src/hosted/studio/audio/transcription-work.ts";
import { readStudioTranscripts } from "../../../packages/pipeline/src/hosted/studio/audio/transcripts.ts";
import { studioDigest, studioHeadPath, studioProductionScope, type StudioControllerHead } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioRun } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { loadStudioBindingState, recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { prepareStudioStageDocumentHold, type StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import { listStudioRights } from "../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { AUDIO_BYTES, AUDIO_CLOCK, AUDIO_HEX, audioRecordingFixture } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { recordingsRoutes } from "../server/routes/recordings.ts";
import { studioSharedRoutes } from "../server/routes/shared.ts";
import { stageRoutes } from "../server/routes/stages.ts";
import { signIn, withServer } from "./agent-support.ts";
import { testBundleDirectory } from "./bundle.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const firestoreStore = (): FirestoreStateDatabase => new FirestoreStateDatabase({} as Firestore);
const uploadPath = (id: string) => `/api/studio/productions/${id}/recordings/interview/files/sha256/${AUDIO_HEX}`;

type Block = { readonly type: string; readonly text?: string; readonly head?: readonly string[]; readonly items?: readonly { readonly action: string | null }[]; readonly rows?: readonly (readonly string[])[] };
type LibraryJson = { readonly items: { readonly artifactId: string; readonly held: string | null; readonly details: string[]; readonly media: { readonly url: string } | null }[] };
type StageJson = { readonly status: { readonly stamp: string; readonly line: string }; readonly call: { readonly kind: string; readonly line: string }; readonly made: { readonly blocks: readonly Block[] } };

/** A compiled audio production whose intent is locked, so its Recording and Pages stages open. */
async function lockedWorld(options: Parameters<typeof audioRecordingFixture>[0] = {}) {
  const w = await audioRecordingFixture({ ...options, locked: false });
  const headPath = studioHeadPath(w.address.accountId, w.address.productionId);
  const production = await w.db.get<Production>(hostedProductionPath(w.address.accountId, w.address.productionId));
  if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("audio production missing");
  await w.db.transaction(async (tx) => {
    tx.set(studioTitlePath(w.address.accountId, w.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "A recorded conversation" });
    tx.delete(headPath);
    tx.set(hostedProductionPath(w.address.accountId, w.address.productionId), { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
  });
  const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
  if (!compiled.pointer || compiled.failures.length) throw new Error(JSON.stringify(compiled.failures));
  await startStudioIntent(w.db, w.address, { clock: AUDIO_CLOCK });
  const started = await w.db.get<StudioControllerHead>(headPath);
  if (!started) throw new Error("audio head missing");
  const run = await loadStudioRun(w.db, w.address, started);
  const locked = { ...run, run: { ...run.run, stations: run.run.stations.map((station) => station.slug === "intent" ? { ...station, status: "locked" } : station) } };
  const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", locked as unknown as Json);
  await w.db.transaction(async (tx) => tx.set(headPath, { ...started, runRef }));
  return w;
}

describe("recording gate", () => {
  test("only an in-memory store that a test opened is open; every other store is closed", async () => {
    const memory = new MemoryStateDatabase();
    expect(studioRecordingsOpen(memory)).toBe(false);
    openStudioRecordingsForTest(memory);
    expect(studioRecordingsOpen(memory)).toBe(true);
    expect(studioRecordingsOpen(withStudioLiveFeed(memory, { clock: () => 0 }))).toBe(true);
    const wrapper: StateDatabase = { get: memory.get.bind(memory), listActions: memory.listActions.bind(memory), transaction: memory.transaction.bind(memory) };
    expect(studioRecordingsOpen(wrapper)).toBe(false);
    studioRecordingsThrough(wrapper, memory);
    expect(studioRecordingsOpen(wrapper)).toBe(true);
    closeStudioRecordingsForTest(memory);
    expect(studioRecordingsOpen(memory)).toBe(false);
    expect(studioRecordingsOpen(wrapper)).toBe(false);

    const firestore = firestoreStore();
    expect(studioRecordingsOpen(firestore)).toBe(false);
    expect(() => openStudioRecordingsForTest(firestore)).toThrow("in-memory");
    const overFirestore: StateDatabase = { get: firestore.get.bind(firestore), listActions: firestore.listActions.bind(firestore), transaction: firestore.transaction.bind(firestore) };
    studioRecordingsThrough(overFirestore, firestore);
    expect(() => openStudioRecordingsForTest(overFirestore)).toThrow("in-memory");
    expect(studioRecordingsOpen(overFirestore)).toBe(false);
    expect(studioRecordingsOpen(withStudioLiveFeed(firestore, { clock: () => 0 }))).toBe(false);
  });

  test("the local stack is closed unless it is asked to open recording, and a later stack over the same store closes it again", async () => {
    const bundleDir = await testBundleDirectory();
    const db = new MemoryStateDatabase();
    const closed = await startStudioLocalStack({ db, bundleDir });
    try {
      expect(studioRecordingsOpen(closed.deps.db)).toBe(false);
      const open = await startStudioLocalStack({ db, bundleDir, recordings: "open" });
      try {
        expect(studioRecordingsOpen(open.deps.db)).toBe(true);
        const restarted = await startStudioLocalStack({ db, bundleDir });
        try { expect(studioRecordingsOpen(db)).toBe(false); } finally { await restarted.close(); }
      } finally { await open.close(); }
    } finally { await closed.close(); }
    await expect(startStudioLocalStack({ db: firestoreStore(), bundleDir, recordings: "open" })).rejects.toThrow("in-memory");
  });

  test("a closed upload is refused 409 right after not_audio, before any write, and the Recording page offers nothing to add", async () => {
    const w = await lockedWorld({ recordings: "closed" });
    try {
      await w.grant();
      const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
      const owner = await signIn(deps, w.address.accountId);
      const put = spyOn(w.store, "put");
      const headers = { cookie: owner.cookie, origin: deps.config.publicOrigin, "x-csrf-token": owner.csrf, "content-type": "audio/wav" };
      await withServer(deps, [recordingsRoutes(w.rt), stageRoutes(w.rt)], async (port) => {
        const refused = await loopbackRequest(port, { method: "PUT", path: uploadPath(w.address.productionId), headers, body: AUDIO_BYTES });
        expect(put).not.toHaveBeenCalled();
        expect(refused.status).toBe(409);
        expect(JSON.parse(refused.body)).toEqual({ error: "recordings_closed", line: STUDIO_RECORDINGS_CLOSED_LINE });

        const page = await loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${w.address.productionId}/stages/voice`, headers: { cookie: owner.cookie } });
        expect(page.status).toBe(200);
        const view = JSON.parse(page.body) as StageJson;
        expect(view.made.blocks.some((block) => block.type === "read" && block.text === STUDIO_RECORDINGS_CLOSED_LINE)).toBe(true);
        const uploads = view.made.blocks.find((block) => block.type === "uploads");
        expect(uploads?.items?.length).toBeGreaterThan(0);
        expect(uploads?.items?.every((item) => item.action === null)).toBe(true);
      });
      expect(put).not.toHaveBeenCalled();
      expect(await loadStudioArtifacts(w.db, w.address, ["recording", "recording-set"])).toEqual([]);
      expect(await listStudioRights(w.db, w.address.accountId, [{ kind: "production", productionId: w.address.productionId }])).toEqual([]);
      expect(await readStudioTranscriptionJobs(w.db, w.address)).toBeNull();
      expect(await w.store.stat(w.address, `sha256:${AUDIO_HEX}`)).toBeNull();
    } finally { await w.close(); }
  });

  test("not_audio is still answered before the closed gate", async () => {
    const w = await audioRecordingFixture({ picture: true, recordings: "closed" });
    try {
      await expect(addStudioRecording(w.rt, w.address, w.input)).rejects.toMatchObject({ code: "not_audio" });
    } finally { await w.close(); }
  });

  test("a take added while open is held when the same store is closed: media 404, Library row, Pages, Recording page, transcript", async () => {
    const w = await lockedWorld();
    try {
      await w.grant();
      const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
      const owner = await signIn(deps, w.address.accountId);
      const added = await addStudioRecording(w.rt, w.address, w.input);
      const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
      const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Private words", startMs: 0, endMs: 20 }], text: "Private words" };
      await writeStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest, lineage: { from: "sources", refs: [file] } }, { clock: AUDIO_CLOCK });
      const root = `/api/studio/productions/${w.address.productionId}`;
      const get = (port: number, path: string) => loopbackRequest(port, { method: "GET", path, headers: { cookie: owner.cookie } });
      const library = async (port: number) => {
        const result = await get(port, `${root}/library`);
        expect(result.status).toBe(200);
        const body: LibraryJson = JSON.parse(result.body);
        return body.items;
      };

      let url = "";
      await withServer(deps, [studioSharedRoutes(w.rt), stageRoutes(w.rt)], async (port) => {
        const row = (await library(port)).find((item) => item.artifactId === added.artifactId);
        expect(row?.held).toBeNull();
        url = row?.media?.url ?? "";
        expect(url).not.toBe("");
        const served = await get(port, url);
        expect(served.status).toBe(200);
        expect(await readStudioTranscripts(w.db, w.address)).toEqual([content]);
        expect((await get(port, `${root}/stages/pages`)).body).toContain("Private words");
      });

      // A new runtime over the same store that is closed, as a deployed studio is.
      closeStudioRecordingsForTest(w.db);
      const rt = { ...w.rt };
      await withServer(deps, [studioSharedRoutes(rt), stageRoutes(rt)], async (port) => {
        const served = await get(port, url);
        expect(served.status).toBe(404);
        expect(JSON.parse(served.body)).toEqual({ error: "not_found" });
        expect(served.body).not.toContain(AUDIO_BYTES.toString("utf8"));
        const row = (await library(port)).find((item) => item.artifactId === added.artifactId);
        expect(row).toMatchObject({ held: "recordings_closed", media: null });
        expect(row?.details).toContain("Held until recording opens");

        for (const stage of ["pages", "voice"]) {
          const page = await get(port, `${root}/stages/${stage}`);
          expect(page.status).toBe(200);
          const view = JSON.parse(page.body) as StageJson;
          expect(page.body).not.toContain("Private words");
          if (stage === "pages") {
            expect(view.status).toMatchObject({ stamp: "held", line: STUDIO_RECORDINGS_CLOSED_WORDS });
            expect(view.made.blocks).toEqual([{ type: "read", text: STUDIO_RECORDINGS_CLOSED_WORDS }]);
            continue;
          }
          // Recording keeps the closure line and one row per take with its Held status, and offers no words, player or upload.
          expect(view.status).toMatchObject({ stamp: "held", line: STUDIO_RECORDINGS_CLOSED_LINE });
          expect(view.made.blocks).toEqual([
            { type: "read", text: STUDIO_RECORDINGS_CLOSED_LINE },
            { type: "table", head: ["Recording", "Consent", "Words"], rows: [["interview", "Held", STUDIO_RECORDINGS_CLOSED_WORDS]] },
          ]);
        }
      });
      expect(await readStudioTranscripts(w.db, w.address)).toEqual([{ recordingId: "interview", withheld: "recordings_closed" }]);
    } finally { await w.close(); }
  });
});

/** A take added while open, with its transcript. Its consent may be withdrawn, and recording may then close over the same store. */
async function takeWorld(consent: "covered" | "withdrawn", recording: "open" | "closed") {
  const w = await lockedWorld();
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const file = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const content = { schemaVersion: 1 as const, recordingId: "interview", recording: file, words: [{ text: "Private words", startMs: 0, endMs: 20 }], text: "Private words" };
  await writeStudioArtifact(w.db, { ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [file], inputDigest: file.digest, lineage: { from: "sources", refs: [file] } }, { clock: AUDIO_CLOCK });
  if (consent === "withdrawn") await w.withdraw();
  if (recording === "closed") closeStudioRecordingsForTest(w.db);
  return { w, added, file };
}

describe("closed recording surfaces", () => {
  test.each([
    ["voice", STUDIO_RECORDINGS_CLOSED_LINE],
    ["pages", STUDIO_RECORDINGS_CLOSED_WORDS],
    ["cut-review", STUDIO_RECORDING_CLOSED_HELD_LINE],
    ["mix", STUDIO_RECORDING_CLOSED_HELD_LINE],
    ["cut", STUDIO_RECORDING_CLOSED_HELD_LINE],
  ])("closed store uses the correct held words for %s", async (id, line) => {
    const { w, file } = await takeWorld("covered", "closed");
    try {
      const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
      const owner = await signIn(deps, w.address.accountId);
      await withServer(deps, [stageRoutes(w.rt)], async (port) => {
        const response = await loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${w.address.productionId}/stages/${id}`, headers: { cookie: owner.cookie } });
        expect(response.status).toBe(200);
        const stageView = JSON.parse(response.body) as StudioStageView;
        const state = await loadStudioBindingState(w.db, w.address);
        const snapshot = await captureStudioAudioConsent(w.db, w.address);
        if (snapshot.medium !== "audio") throw new Error("audio consent missing");
        const artifacts = [file], evidence: [] = [];
        const binding = { artifacts, evidence, digest: studioDigest({ artifacts, evidence }) };
        const { view } = await prepareStudioStageDocumentHold(w.rt, w.address, stageView, binding, state, snapshot.fence);
        expect(view.status).toMatchObject({ stamp: "held", line });
        expect(view.call).toMatchObject({ kind: "waiting", line });
        if (view.made.kind !== "document") throw new Error(`held made is ${view.made.kind}`);
        expect(view.made.blocks[0]).toEqual({ type: "read", text: line });
      });
    } finally { await w.close(); }
  });

  test.each(["open", "closed"] as const)("a take whose consent is withdrawn keeps the withdrawal words while recording is %s", async (recording) => {
    const { w, added } = await takeWorld("withdrawn", recording);
    try {
      const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
      const owner = await signIn(deps, w.address.accountId);
      const root = `/api/studio/productions/${w.address.productionId}`;
      await withServer(deps, [studioSharedRoutes(w.rt), stageRoutes(w.rt)], async (port) => {
        const stage = async (id: string) => JSON.parse((await loopbackRequest(port, { method: "GET", path: `${root}/stages/${id}`, headers: { cookie: owner.cookie } })).body) as StageJson;
        const voice = await stage("voice");
        expect(voice.status).toMatchObject({ stamp: "held", line: STUDIO_RECORDING_HELD_LINE });
        if (recording === "closed") {
          expect(voice.made.blocks).toContainEqual({ type: "read", text: STUDIO_RECORDINGS_CLOSED_LINE });
          expect(voice.made.blocks.some((block) => block.type === "uploads")).toBe(false);
        } else {
          expect(voice.made.blocks.some((block) => block.type === "uploads")).toBe(true);
          expect(JSON.stringify(voice.made)).toMatch(/add the new recording/i);
        }
        expect(JSON.stringify(voice)).not.toContain(STUDIO_RECORDINGS_CLOSED_WORDS);
        const pages = await stage("pages");
        expect(pages.status).toMatchObject({ stamp: "held", line: STUDIO_RECORDING_HELD_LINE });
        expect(JSON.stringify(pages)).not.toContain("Private words");
        const library = JSON.parse((await loopbackRequest(port, { method: "GET", path: `${root}/library`, headers: { cookie: owner.cookie } })).body) as LibraryJson;
        const row = library.items.find((item) => item.artifactId === added.artifactId);
        expect(row?.details).toContain("Consent withdrawn");
        expect(row?.details).not.toContain(STUDIO_RECORDINGS_CLOSED_LIBRARY);
      });
    } finally { await w.close(); }
  });

  test.each([
    ["closed", STUDIO_RECORDING_CLOSED_HELD_LINE],
    ["withdrawn", STUDIO_RECORDING_HELD_LINE],
  ] as const)("the cut's readiness and an accept refusal name a %s hold by its own words", async (consent, line) => {
    const { w, file } = await takeWorld(consent === "withdrawn" ? "withdrawn" : "covered", consent === "closed" ? "closed" : "open");
    try {
      // Readiness reads only the decision's own ref, so the take itself is the decision's lineage.
      const decision = new Map([["edit-decision", { artifactId: file.artifactId, revision: file.revision, digest: file.digest }]]);
      const ports = { production: async () => ({ state: { medium: "audio", artifacts: decision } }) } as unknown as Parameters<typeof cutLockReadiness>[4];
      expect(await cutLockReadiness(w.rt, w.address, w.person, { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, ports)).toEqual({ ready: false, why: line });
      const refusal = (error: unknown) => { try { studioDecisionConsentError(error); } catch (caught) { return caught; } throw new Error("no refusal"); };
      expect(refusal(new StudioConsentHeld(consent === "closed" ? "recordings_closed" : "rights_withdrawn", null))).toMatchObject({ code: "not_ready", line });
    } finally { await w.close(); }
  });

  test("a held version names a closed hold and a withdrawn one by their own words", () => {
    expect(studioRecordingHeldVersionLine(2, "recordings_closed")).toBe("Version 2 is held until recording opens on the studio.");
    expect(studioRecordingHeldVersionLine(2, "rights_withdrawn")).toBe("Version 2 is held: a recording in it no longer has consent.");
  });
});
