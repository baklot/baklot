import { expect, test } from "bun:test";
import { studioRecordingsThrough } from "../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { addStudioRecording, type StudioRecordingAdded } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_STARTER } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { AUDIO_BYTES, AUDIO_CLOCK, audioRecordingFixture } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { inheritedRecordingRough } from "../../../packages/pipeline/test/studio/fixtures/audio-plan-lineage.ts";
import { studioSharedRoutes } from "../server/routes/shared.ts";
import { sessionPath } from "../server/session.ts";
import { signIn, withServer, type SignedIn } from "./agent-support.ts";
import { loopbackRequest, testDeps, type LoopbackResponse } from "./support.ts";

type AudioFixture = {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly person: StudioPerson;
 readonly store: StudioMediaStore;
 withdraw(): Promise<void>;
};
type LibraryItem = {
 readonly artifactId: string;
 readonly caption: string;
 readonly text: string | null;
 readonly held: "rights_missing" | "rights_withdrawn" | null;
 readonly media: { readonly kind: string; readonly url: string } | null;
};

const RECORDING_CAPTION = "Added recording interview";
const DERIVED_CAPTION = "Narration derived from the recording";
const COPY_CAPTION = "Copy of the recording bytes";
const SYNTHETIC_CAPTION = "Independent synthetic score";
const DERIVED_BYTES = Buffer.from("private narration derived from the recording");
const SYNTHETIC_BYTES = Buffer.from("independent synthetic score");

function libraryPath(w: AudioFixture): string {
 return `/api/studio/productions/${w.address.productionId}/library`;
}

function get(port: number, path: string, owner: SignedIn, headers: Record<string, string> = {}): Promise<LoopbackResponse> {
 return loopbackRequest(port, { method: "GET", path, headers: { cookie: owner.cookie, ...headers } });
}

async function items(port: number, w: AudioFixture, owner: SignedIn): Promise<LibraryItem[]> {
 const result = await get(port, libraryPath(w), owner);
 expect(result.status).toBe(200);
 const body: unknown = JSON.parse(result.body);
 if (body === null || typeof body !== "object" || !("items" in body) || !Array.isArray(body.items)) throw new Error("invalid Library response");
 return body.items as LibraryItem[];
}

function item(rows: readonly LibraryItem[], caption: string): LibraryItem {
 const matches = rows.filter((row) => row.caption === caption);
 expect(matches).toHaveLength(1);
 if (!matches[0]) throw new Error(`Library row missing: ${caption}`);
 return matches[0];
}

function itemId(rows: readonly LibraryItem[], artifactId: string): LibraryItem {
 const matches = rows.filter((row) => row.artifactId === artifactId);
 expect(matches).toHaveLength(1);
 if (!matches[0]) throw new Error(`Library row missing: ${artifactId}`);
 return matches[0];
}

function mediaUrl(row: LibraryItem): string {
 expect(row.media?.kind).toBe("audio");
 if (!row.media?.url) throw new Error(`Library media URL missing: ${row.caption}`);
 return row.media.url;
}

function expectNoBytes(result: LoopbackResponse, privateBytes: Buffer): void {
 expect(result.status).toBe(404);
 expect(JSON.parse(result.body)).toEqual({ error: "not_found" });
 expect(result.body.includes(privateBytes.toString("utf8"))).toBe(false);
 expect(result.body.includes(privateBytes.subarray(0, 8).toString("utf8"))).toBe(false);
 expect(result.headers["content-range"]).toBeUndefined();
 expect(result.headers["accept-ranges"]).toBeUndefined();
}

async function addDerivedItems(w: AudioFixture, added: StudioRecordingAdded): Promise<void> {
 const recording = await readStudioArtifact(w.db, { ...w.address, artifactId: added.artifactId, revision: added.revision });
 const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
 if (!recording || !script) throw new Error("recording or script missing");
 const recordingRef = { artifactId: added.artifactId, revision: added.revision, digest: recording.revision.digest };
 const scriptRef = { artifactId: "script", revision: script.revision.revision, digest: script.revision.digest };
 const derived = await w.store.put({ ...w.address, unitId: "audio", operation: "library-derived" }, DERIVED_BYTES, "audio/wav");
 await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [scriptRef, recordingRef] },
  ...w.address, artifactId: `scratch-narration/${STUDIO_STARTER.beatId}`, type: "scratch-narration", baseRevision: null,
  content: null, digest: derived.digest, author: w.person, origin: "human_edit", summary: DERIVED_CAPTION,
  inputs: [scriptRef, recordingRef],
 }, { clock: AUDIO_CLOCK });
 // This separate revision shares the recording digest without explicitly citing it.
 await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
  ...w.address, artifactId: "animatic", type: "animatic", baseRevision: null,
  content: null, digest: recording.revision.digest, author: w.person, origin: "human_edit", summary: COPY_CAPTION, inputs: [],
 }, { clock: AUDIO_CLOCK });
 const synthetic = await w.store.put({ ...w.address, unitId: "audio", operation: "library-independent" }, SYNTHETIC_BYTES, "audio/wav");
 await writeStudioArtifact(w.db, { lineage: { from: "human_input" },
  ...w.address, artifactId: "temp-score", type: "temp-score", baseRevision: null,
  content: null, digest: synthetic.digest, author: w.person, origin: "human_edit", summary: SYNTHETIC_CAPTION, inputs: [],
 }, { clock: AUDIO_CLOCK });
}

/** Interrupt just before the response transaction reads the session, then retry on the changed snapshot. */
function withdrawAtResponseFence(w: AudioFixture, owner: SignedIn, ready: () => boolean) {
 const interrupt = new Error("withdraw before Library response transaction");
 let fired = false;
 const db: StateDatabase = {
  get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   try {
    return await w.db.transaction((tx) => body({
     ...tx,
     get: <V>(path: string) => {
      if (!fired && ready() && path === sessionPath(owner.token)) throw interrupt;
      return tx.get<V>(path);
     },
    }));
   } catch (error) {
    if (error !== interrupt) throw error;
    fired = true;
    await w.withdraw();
    return w.db.transaction(body);
   }
  },
 };
 studioRecordingsThrough(db, w.db);
 return { db, fired: () => fired };
}

test("owner Library holds a withdrawn recording and its derived media, but keeps unrelated audio available", async () => {
 const w = await audioRecordingFixture();
 try {
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  await addDerivedItems(w, added);
  await withServer(deps, [studioSharedRoutes(w.rt)], async (port) => {
   const before = await items(port, w, owner);
   const recording = item(before, RECORDING_CAPTION);
   const derived = item(before, DERIVED_CAPTION);
   const copy = item(before, COPY_CAPTION);
   const synthetic = item(before, SYNTHETIC_CAPTION);
   const recordingUrl = mediaUrl(recording), derivedUrl = mediaUrl(derived), copyUrl = mediaUrl(copy), syntheticUrl = mediaUrl(synthetic);
   expect(typeof derived.text).toBe("string");
   expect(derived.text).not.toBe("");
   for (const [url, bytes] of [[recordingUrl, AUDIO_BYTES], [derivedUrl, DERIVED_BYTES], [copyUrl, AUDIO_BYTES], [syntheticUrl, SYNTHETIC_BYTES]] as const) {
    const result = await get(port, url, owner);
    expect(result.status).toBe(200);
    expect(result.body).toBe(bytes.toString("utf8"));
   }
   const validRange = await get(port, recordingUrl, owner, { range: "bytes=0-7" });
   expect(validRange.status).toBe(206);
   expect(validRange.body).toBe(AUDIO_BYTES.subarray(0, 8).toString("utf8"));

   await w.withdraw();
   const after = await items(port, w, owner);
   for (const artifactId of [added.artifactId, `scratch-narration/${STUDIO_STARTER.beatId}`, "animatic"]) {
    expect(itemId(after, artifactId)).toMatchObject({ held: "rights_withdrawn", media: null, text: null });
   }
   for (const [url, bytes] of [[recordingUrl, AUDIO_BYTES], [derivedUrl, DERIVED_BYTES], [copyUrl, AUDIO_BYTES]] as const) {
    expectNoBytes(await get(port, url, owner), bytes);
    expectNoBytes(await get(port, url, owner, { range: "bytes=0-7" }), bytes);
   }
   expect(item(after, SYNTHETIC_CAPTION)).toMatchObject({ held: null, media: { kind: "audio", url: syntheticUrl } });
   const independent = await get(port, syntheticUrl, owner);
   expect(independent.status).toBe(200);
   expect(independent.body).toBe(SYNTHETIC_BYTES.toString("utf8"));
   for (const row of [recording, derived, copy, synthetic]) expect(row.held).toBeNull();
  });
 } finally { await w.close(); }
});

test("Library holds a listening rough whose nested plan inherited a withdrawn recording", async () => {
 const w = await audioRecordingFixture();
 try {
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  const { rough, bytes } = await inheritedRecordingRough(w);
  await withServer(deps, [studioSharedRoutes(w.rt)], async (port) => {
   const before = itemId(await items(port, w, owner), rough.artifactId);
   const url = mediaUrl(before);
   expect(before.held).toBeNull();
   const playable = await get(port, url, owner);
   expect(playable.status).toBe(200);
   expect(playable.body).toBe(bytes.toString("utf8"));
   await w.withdraw("ana-ruiz");
   const after = itemId(await items(port, w, owner), rough.artifactId);
   const whole = await get(port, url, owner);
   const range = await get(port, url, owner, { range: "bytes=0-7" });
   expect({ item: after, whole: whole.status, range: range.status }).toMatchObject({
    item: { held: "rights_withdrawn", media: null, text: null }, whole: 404, range: 404,
   });
   expectNoBytes(whole, bytes);
   expectNoBytes(range, bytes);
  });
 } finally { await w.close(); }
});

test("owner Library holds an indexed legacy recording with no consent record", async () => {
 const w = await audioRecordingFixture();
 try {
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  const artifactId = `recording/${w.input.recordingId}/1`;
  const stored = await w.store.put({ ...w.address, unitId: "audio", operation: "legacy-library-recording" }, AUDIO_BYTES, "audio/wav");
  await writeStudioArtifact(w.db, { lineage: { from: "recording_intake" },
   ...w.address, artifactId, type: "recording", baseRevision: null, content: null, digest: stored.digest,
   author: w.person, origin: "human_edit", summary: "Legacy recording without consent", inputs: [],
  }, { clock: AUDIO_CLOCK });
  const url = `${libraryPath(w)}/media/${stored.digest.slice(7)}?${new URLSearchParams({ artifact: artifactId, revision: "1" })}`;
  await withServer(deps, [studioSharedRoutes(w.rt)], async (port) => {
   const rows = await items(port, w, owner);
   expect(itemId(rows, artifactId)).toMatchObject({ held: "rights_missing", media: null, text: null });
   expectNoBytes(await get(port, url, owner), AUDIO_BYTES);
   expectNoBytes(await get(port, url, owner, { range: "bytes=0-7" }), AUDIO_BYTES);
  });
 } finally { await w.close(); }
});

test("withdrawal at the final owner Library media response transaction sends no range bytes", async () => {
 const w = await audioRecordingFixture();
 try {
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  await w.grant();
  await addStudioRecording(w.rt, w.address, w.input);
  let readFinished = false;
  const store: StudioMediaStore = {
   ...w.store,
   async readRange(...args) {
    const bytes = await w.store.readRange(...args);
    readFinished = true;
    return bytes;
   },
  };
  const race = withdrawAtResponseFence(w, owner, () => readFinished);
  const rt = { ...w.rt, db: race.db, media: { ...w.media, store } };
  await withServer(deps, [studioSharedRoutes(rt)], async (port) => {
   const url = mediaUrl(item(await items(port, w, owner), RECORDING_CAPTION));
   const result = await get(port, url, owner, { range: "bytes=0-7" });
   expect(readFinished).toBe(true);
   expect(race.fired()).toBe(true);
   expectNoBytes(result, AUDIO_BYTES);
   expect(itemId(await items(port, w, owner), "recording/interview/1")).toMatchObject({ held: "rights_withdrawn", media: null, text: null });
  });
 } finally { await w.close(); }
});

test("withdrawal at the owner Library list response fence does not disclose prefetched text or media", async () => {
 const w = await audioRecordingFixture();
 try {
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  await addDerivedItems(w, added);
  await withServer(deps, [studioSharedRoutes(w.rt)], async (port) => {
   const before = item(await items(port, w, owner), DERIVED_CAPTION);
   expect(typeof before.text).toBe("string");
   expect(before.text).not.toBe("");
   const race = withdrawAtResponseFence(w, owner, () => true);
   const rt = { ...w.rt, db: race.db };
   await withServer(deps, [studioSharedRoutes(rt)], async (racingPort) => {
    const response = await get(racingPort, libraryPath(w), owner);
    expect(race.fired()).toBe(true);
    if (response.status === 409) {
     expect(JSON.parse(response.body)).toEqual({ error: "view_changed" });
    } else {
     expect(response.status).toBe(200);
     const body = JSON.parse(response.body) as { items: LibraryItem[] };
     expect(itemId(body.items, `scratch-narration/${STUDIO_STARTER.beatId}`)).toMatchObject({ held: "rights_withdrawn", media: null, text: null });
     expect(itemId(body.items, added.artifactId)).toMatchObject({ held: "rights_withdrawn", media: null, text: null });
    }
    expect(response.body.includes(before.text!)).toBe(false);
   });
  });
 } finally { await w.close(); }
});
