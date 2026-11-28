import { describe, expect, test } from "bun:test";
import {
  REVIEW_FILES_MAX_BYTES, REVIEW_ITEMS_MAX_BYTES, REVIEW_MAX_ITEM_CLIPS, REVIEW_MAX_STAGED_FILES, REVIEW_MEDIA_PERMANENT_CODES,
  REVIEW_OUTPUTS_MAX_BYTES, REVIEW_SOUND_MAX_BYTES, STUDIO_REVIEW_MEDIA_SCHEMA_SHA256, isStudioReviewPermanentCode, reviewMediaFilesRefSchema,
  reviewMediaItemsSchema, reviewMediaOutputsRefSchema, reviewMediaOutputsSchema, reviewMediaStagedFilesSchema, reviewSoundSchema, studioReviewMediaDefValidators,
  studioReviewMediaId, studioReviewRenditionFile, studioReviewRenditionRefSchema, validateReviewMediaRecord,
  validateReviewMediaState, validateReviewSource,
} from "../../src/studio/review-media.ts";
import { readJson, validatorFor } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

runMirrorAgreement("contracts/studio/review-media.schema.json", zodMirror(validateReviewMediaRecord, studioReviewMediaDefValidators), STUDIO_REVIEW_MEDIA_SCHEMA_SHA256);

function source() {
  const result = validateReviewSource(readJson("contracts/studio/review-media/valid-source-cut.json"));
  if (!result.valid) throw new Error("invalid source fixture");
  return result.value;
}

describe("review media cross-field invariants", () => {
  test("unknown duration permits one track item starting at zero", () => {
    const cut = source();
    expect(validateReviewSource({ ...cut, frames: null }).valid).toBe(false);
    expect(validateReviewSource({ ...cut, frames: null, tracks: [cut.tracks[1]] }).valid).toBe(true);
    const track = cut.tracks[1]!;
    expect(validateReviewSource({ ...cut, frames: null, tracks: [{ ...track, items: [{ ...track.items[0]!, start: 1 }] }] }).valid).toBe(false);
  });
  test("grade requires both distinct program keys", () => {
    const grade = readJson("contracts/studio/review-media/valid-source-grade.json");
    const parsed = validateReviewSource(grade);
    if (!parsed.valid) throw new Error("invalid grade fixture");
    expect(validateReviewSource({ ...parsed.value, programs: [parsed.value.programs[1]] }).valid).toBe(false);
    expect(validateReviewSource({ ...parsed.value, programs: [parsed.value.programs[0], parsed.value.programs[0]] }).valid).toBe(false);
  });
  test("sound parts accept 2 to 500 audio files and reject picture or ambiguous programs", () => {
    const cut = source();
    const part = { digest: `sha256:${"a".repeat(64)}`, mediaType: "audio/wav" };
    const make = (parts: unknown[]) => ({ ...cut, programs: [{ key: "DEFAULT_MEDIA", mediaType: "audio/mp4", parts }] });
    const json = validatorFor("https://backlot.local/contracts/studio/review-media.schema.json#/$defs/source");
    for (const count of [2, 500]) {
      const value = make(Array.from({ length: count }, () => part));
      expect(validateReviewSource(value).valid).toBe(true);
      expect(json(value)).toBe(true);
    }
    for (const parts of [[], [part], Array.from({ length: 501 }, () => part), [part, { ...part, mediaType: "video/mp4" }], [part, { ...part, digest: "bad" }]]) {
      const value = make(parts);
      expect(validateReviewSource(value).valid).toBe(false);
      expect(json(value)).toBe(false);
    }
    for (const change of [{ key: "AS_CUT" }, { mediaType: "video/mp4" }, { digest: part.digest }]) {
      const value = { ...cut, programs: [{ key: "DEFAULT_MEDIA", mediaType: "audio/mp4", parts: [part, part], ...change }] };
      expect(validateReviewSource(value).valid).toBe(false);
      expect(json(value)).toBe(false);
    }
  });
  test("a sound read can bind an audio rendition beside the video without accepting ambiguous programs", () => {
    const cut = source();
    const video = cut.programs[0]!;
    const audio = { key: "AUDIO", digest: `sha256:${"b".repeat(64)}`, mediaType: "audio/mp4" };
    expect(validateReviewSource({ ...cut, programs: [video, audio] }).valid).toBe(true);
    expect(validateReviewSource({ ...cut, programs: [audio, video] }).valid).toBe(false);
    expect(validateReviewSource({ ...cut, programs: [video, { ...audio, mediaType: "video/mp4" }] }).valid).toBe(false);
    expect(validateReviewSource({ ...cut, programs: [audio] }).valid).toBe(false);
    expect(validateReviewSource({ ...cut, programs: [video, video] }).valid).toBe(false);
  });
  test("track identities and the global item cap are enforced", () => {
    const cut = source();
    expect(validateReviewSource({ ...cut, tracks: [cut.tracks[0], cut.tracks[0]] }).valid).toBe(false);
    const track = cut.tracks[0]!;
    const items = Array.from({ length: 2001 }, (_, start) => ({ ...track.items[0]!, start, duration: 1 }));
    expect(validateReviewSource({ ...cut, frames: 2001, tracks: [{ ...track, items }] }).valid).toBe(false);
  });
  test("items and markers stay in the program regardless of item order", () => {
    const cut = source();
    const track = cut.tracks[0]!;
    expect(validateReviewSource({ ...cut, tracks: [{ ...track, items: [...track.items].reverse() }] }).valid).toBe(true);
    expect(validateReviewSource({ ...cut, tracks: [{ ...track, items: [{ ...track.items[0]!, start: 179, duration: 2 }] }] }).valid).toBe(false);
    expect(validateReviewSource({ ...cut, markers: [{ ...cut.markers[0]!, start: 180, duration: 1 }] }).valid).toBe(false);
  });
  test("record id binds the profile and source digest", () => {
    const result = validateReviewMediaRecord(readJson("contracts/studio/review-media/valid-record.json"));
    if (!result.valid) throw new Error("invalid record fixture");
    expect(validateReviewMediaRecord({ ...result.value, sourceDigest: `sha256:${"1".repeat(64)}` }).valid).toBe(false);
  });
  test("outputs and failures belong only to their terminal state", () => {
    const state = validateReviewMediaState(readJson("contracts/studio/review-media/valid-state-finished.json"));
    if (!state.valid) throw new Error("invalid state fixture");
    expect(validateReviewMediaState({ ...state.value, outputs: null }).valid).toBe(false);
    expect(validateReviewMediaState({ ...state.value, state: "queued" }).valid).toBe(false);
    expect(validateReviewMediaState({ ...state.value, failure: { code: "invalid_source", detail: "Invalid source." } }).valid).toBe(false);
  });
  test("bounded previews and strips reject oversized media", () => {
    const state = validateReviewMediaState(readJson("contracts/studio/review-media/valid-state-finished.json"));
    if (!state.valid || !state.value.outputs?.preview || !state.value.outputs.strip) throw new Error("missing preview fixture");
    const outputs = state.value.outputs;
    expect(validateReviewMediaState({ ...state.value, outputs: { ...outputs, preview: { ...outputs.preview, width: 1537 } } }).valid).toBe(false);
    expect(validateReviewMediaState({ ...state.value, outputs: { ...outputs, strip: { ...outputs.strip, frames: Array.from({ length: 25 }, (_, i) => i) } } }).valid).toBe(false);
    expect(validateReviewMediaState({ ...state.value, outputs: { ...outputs, strip: { ...outputs.strip, frames: [0, 10, 30] } } }).valid).toBe(false);
  });
  test("text limits count Unicode code points", () => {
    const cut = source();
    expect(validateReviewSource({ ...cut, title: "\u{1D11E}".repeat(500) }).valid).toBe(true);
    expect(validateReviewSource({ ...cut, title: "\u{1D11E}".repeat(501) }).valid).toBe(false);
  });
});

function v2Outputs() {
  const state = validateReviewMediaState(readJson("contracts/studio/review-media/valid-state-finished-v2.json"));
  if (!state.valid || !state.value.outputs?.items || !state.value.outputs.sound) throw new Error("invalid v2 fixture");
  return state.value.outputs;
}

describe("versioned review media contracts", () => {
  test("profile-specific ids retain v1 and bind v2 to the complete source digest", () => {
    const v1 = validateReviewMediaRecord(readJson("contracts/studio/review-media/valid-record.json"));
    const v2 = validateReviewMediaRecord(readJson("contracts/studio/review-media/valid-record-v2.json"));
    if (!v1.valid || !v2.valid) throw new Error("invalid record fixtures");
    expect(studioReviewMediaId(v1.value.profile, v1.value.sourceDigest)).toBe(v1.value.id);
    expect(studioReviewMediaId(v2.value.profile, v2.value.sourceDigest)).toBe(v2.value.id);
    expect(v1.value.id).not.toBe(v2.value.id);
    expect(validateReviewMediaRecord({ ...v2.value, profile: "review-h264-v1" }).valid).toBe(false);
    expect(validateReviewMediaRecord({ ...v2.value, sourceDigest: `sha256:${"1".repeat(64)}` }).valid).toBe(false);
    expect(validateReviewMediaRecord({ ...v2.value, sourceDigest: "not-a-digest" }).valid).toBe(false);
    expect(validateReviewMediaRecord({ ...v2.value, profile: "review-h264-v3" }).valid).toBe(false);
  });

  test("v1 labelled and v2 compact windows validate, never a partial hybrid", () => {
    const oldState = validateReviewMediaState(readJson("contracts/studio/review-media/valid-state-finished.json"));
    if (!oldState.valid || !oldState.value.outputs) throw new Error("invalid v1 fixture");
    const current = v2Outputs();
    const compact = current.windows[0]!;
    expect(Object.keys(compact).sort()).toEqual(["at", "bytes", "digest", "duration", "start"]);
    expect(reviewMediaOutputsSchema.safeParse(oldState.value.outputs).success).toBe(true);
    expect(reviewMediaOutputsSchema.safeParse(current).success).toBe(true);
    const partial = { ...current, windows: [{ ...compact, label: "Only one label" }] };
    expect(reviewMediaOutputsSchema.safeParse(partial).success).toBe(false);
    expect(validatorFor("https://backlot.local/contracts/studio/review-media.schema.json#/$defs/outputs")(partial)).toBe(false);
    for (const window of [oldState.value.outputs.windows[0]!, compact]) {
      expect(reviewMediaOutputsSchema.safeParse({ ...current, windows: [{ ...window, duration: 151 }] }).success).toBe(false);
    }
    expect(reviewMediaOutputsSchema.safeParse({ ...current, frames: 240, windows: Array.from({ length: 200 }, (_, at) => ({ ...compact, at })) }).success).toBe(true);
    expect(reviewMediaOutputsSchema.safeParse({ ...current, frames: 240, windows: Array.from({ length: 201 }, (_, at) => ({ ...compact, at })) }).success).toBe(false);
  });

  test("item clips require 1 to 240 unique sourced identities, including unknown program lengths", () => {
    const cut = source();
    const sourceRef = { artifactId: "take/SH1/1", revision: 1, digest: `sha256:${"1".repeat(64)}`, start: 0, duration: 1 };
    const template = { ...cut.tracks[0]!.items[0]!, duration: 1, source: sourceRef };
    const clips = Array.from({ length: REVIEW_MAX_ITEM_CLIPS }, (_, start) => ({ ...template, id: `SH${start}`, start }));
    const track = { ...cut.tracks[0]!, items: clips };
    const candidate = { ...cut, frames: 240, tracks: [track], itemClips: true };
    expect(validateReviewSource(candidate).valid).toBe(true);
    expect(validateReviewSource({ ...candidate, itemClips: false }).valid).toBe(false);
    expect(validateReviewSource({ ...candidate, tracks: [{ ...track, items: [] }] }).valid).toBe(false);
    expect(validateReviewSource({ ...candidate, frames: 241, tracks: [{ ...track, items: [...clips, { ...template, id: "SH240", start: 240 }] }] }).valid).toBe(false);
    expect(validateReviewSource({ ...candidate, tracks: [{ ...track, items: [clips[0], { ...clips[1], id: clips[0]!.id }] }] }).valid).toBe(false);
    expect(validateReviewSource({ ...candidate, frames: null, tracks: [{ ...track, items: [clips[0]] }] }).valid).toBe(true);
  });

  test("item index and sound refs have bounded, strict, self-consistent units", () => {
    const outputs = v2Outputs();
    const ref = outputs.items!;
    const check = (items: unknown) => reviewMediaOutputsSchema.safeParse({ ...outputs, items }).success;
    expect(check(ref)).toBe(true);
    expect(check({ ...ref, bytes: REVIEW_ITEMS_MAX_BYTES, pageCount: 64 })).toBe(true);
    expect(check({ ...ref, bytes: REVIEW_ITEMS_MAX_BYTES + 1, pageCount: 65 })).toBe(false);
    expect(check({ ...ref, pageCount: 1 })).toBe(false);
    expect(check({ ...ref, kind: "review-media-files" })).toBe(false);
    expect(check({ ...ref, extra: true })).toBe(false);
    expect(reviewMediaOutputsSchema.safeParse({ ...outputs, sound: { ...outputs.sound, bytes: REVIEW_SOUND_MAX_BYTES } }).success).toBe(true);
    expect(reviewMediaOutputsSchema.safeParse({ ...outputs, sound: { ...outputs.sound, bytes: REVIEW_SOUND_MAX_BYTES + 1 } }).success).toBe(false);
    const filesRef = { ...ref, kind: "review-media-files", bytes: REVIEW_FILES_MAX_BYTES, pageCount: 16 };
    const outputsRef = { ...ref, kind: "review-media-outputs", bytes: REVIEW_OUTPUTS_MAX_BYTES, pageCount: 64 };
    expect(reviewMediaFilesRefSchema.safeParse(filesRef).success).toBe(true);
    expect(reviewMediaFilesRefSchema.safeParse({ ...filesRef, bytes: REVIEW_FILES_MAX_BYTES + 1, pageCount: 17 }).success).toBe(false);
    expect(reviewMediaFilesRefSchema.safeParse({ ...filesRef, pageCount: 15 }).success).toBe(false);
    expect(reviewMediaOutputsRefSchema.safeParse(outputsRef).success).toBe(true);
    expect(reviewMediaOutputsRefSchema.safeParse({ ...outputsRef, kind: "review-media-files" }).success).toBe(false);
    expect(reviewMediaOutputsRefSchema.safeParse({ ...outputsRef, bytes: REVIEW_OUTPUTS_MAX_BYTES + 1, pageCount: 65 }).success).toBe(false);
  });

  test("item indexes and staged files are bounded and have unambiguous identities", () => {
    const items = reviewMediaItemsSchema.parse(readJson("contracts/studio/review-media/valid-items.json"));
    const first = items[0]!;
    const max = Array.from({ length: REVIEW_MAX_ITEM_CLIPS }, (_, i) => ({ ...first, id: `item-${i}` }));
    expect(reviewMediaItemsSchema.safeParse(max).success).toBe(true);
    expect(reviewMediaItemsSchema.safeParse([...max, { ...first, id: "item-240" }]).success).toBe(false);
    expect(reviewMediaItemsSchema.safeParse([first, first]).success).toBe(false);
    expect(reviewMediaItemsSchema.safeParse([{ ...first, strip: { ...first.strip!, frames: [0, 20, 80] } }]).success).toBe(false);
    expect(reviewMediaItemsSchema.safeParse([{ ...first, mediaType: "audio/mp4" }]).success).toBe(false);
    const files = reviewMediaStagedFilesSchema.parse(readJson("contracts/studio/review-media/valid-staged-files.json"));
    const many = Array.from({ length: REVIEW_MAX_STAGED_FILES }, (_, i) => ({ ...files[0]!, digest: `sha256:${i.toString(16).padStart(64, "0")}` }));
    expect(reviewMediaStagedFilesSchema.safeParse(many).success).toBe(true);
    expect(reviewMediaStagedFilesSchema.safeParse([...many, { ...files[0]!, digest: `sha256:${REVIEW_MAX_STAGED_FILES.toString(16).padStart(64, "0")}` }]).success).toBe(false);
    expect(reviewMediaStagedFilesSchema.safeParse([files[1], files[0]]).success).toBe(false);
    expect(reviewMediaStagedFilesSchema.safeParse([files[0], files[0]]).success).toBe(false);
    expect(reviewMediaStagedFilesSchema.safeParse([{ ...files[0], extra: true }]).success).toBe(false);
  });

  test("speech preserves silence separately from unavailable and validates word timing", () => {
    const sound = reviewSoundSchema.parse(readJson("contracts/studio/review-media/valid-sound.json"));
    const program = sound.entries[0]!;
    if (!program.audio || program.speech.state !== "measured") throw new Error("missing measured program");
    const replace = (entry: unknown) => reviewSoundSchema.safeParse({ ...sound, entries: [entry, ...sound.entries.slice(1)] }).success;
    expect(replace(program)).toBe(true);
    expect(replace({ ...program, speech: { state: "unavailable", code: "worker_unavailable", detail: "Timed out" } })).toBe(true);
    expect(replace({ ...program, speech: { state: "skipped" } })).toBe(false);
    expect(replace({ ...program, speech: { ...program.speech, decodedMs: program.durationUs / 1000 + 141 } })).toBe(false);
    expect(replace({ ...program, speech: { ...program.speech, text: "different words" } })).toBe(false);
    expect(replace({ ...program, speech: { ...program.speech, words: [...program.speech.words].reverse() } })).toBe(false);
    expect(replace({ ...program, speech: { ...program.speech, words: [{ ...program.speech.words[0]!, endMs: 7000 }] } })).toBe(false);
    expect(reviewSoundSchema.safeParse({ ...sound, entries: [sound.entries[1], sound.entries[0]] }).success).toBe(false);
    expect(reviewSoundSchema.safeParse({ ...sound, entries: [...sound.entries, sound.entries[1]] }).success).toBe(false);
    const silence = sound.entries[2]!;
    expect(silence.audio && silence.speech.state === "measured" && silence.speech.words.length === 0).toBe(true);
    expect(REVIEW_MEDIA_PERMANENT_CODES.every(isStudioReviewPermanentCode)).toBe(true);
    expect(isStudioReviewPermanentCode("worker_unavailable")).toBe(false);
    expect(isStudioReviewPermanentCode("source_missing")).toBe(false);
  });

  test("renditions bind exact identities to the verified index, not just shared bytes", () => {
    const outputs = v2Outputs();
    const entries = reviewMediaItemsSchema.parse(readJson("contracts/studio/review-media/valid-items.json"));
    const index = { ref: outputs.items!, entries };
    const item = entries[0]!;
    const rendition = { role: "item" as const, track: item.track, id: item.id, index: index.ref.digest };
    expect(studioReviewRenditionFile(outputs, rendition, index)).toEqual({ digest: item.digest, bytes: item.bytes, mediaType: item.mediaType });
    expect(studioReviewRenditionFile(outputs, { ...rendition, role: "item-strip" }, index)).toEqual({ digest: item.strip!.digest, bytes: item.strip!.bytes, mediaType: "image/jpeg" });
    expect(studioReviewRenditionFile(outputs, { role: "speech" })).toEqual({ ...outputs.sound!, mediaType: "application/json" });
    expect(studioReviewRenditionFile(outputs, { ...rendition, id: "missing" }, index)).toBeNull();
    expect(studioReviewRenditionFile(outputs, { ...rendition, track: "other-track" }, index)).toBeNull();
    expect(studioReviewRenditionFile(outputs, { ...rendition, index: `sha256:${"f".repeat(64)}` }, index)).toBeNull();
    expect(studioReviewRenditionFile(outputs, rendition, { ...index, ref: { ...index.ref, bytes: index.ref.bytes - 1 } })).toBeNull();
    expect(studioReviewRenditionFile(outputs, rendition, { ...index, entries: [item, item] })).toBeNull();
    expect(studioReviewRenditionFile(outputs, { ...rendition, id: entries[1]!.id, track: entries[1]!.track, role: "item-strip" }, index)).toBeNull();
    expect(studioReviewRenditionFile(outputs, { ...rendition, unexpected: true } as typeof rendition, index)).toBeNull();
    expect(studioReviewRenditionRefSchema.safeParse({
      reviewMediaId: "rm_3911675d553028b76d62a4bfaf291cc6ce3a3df5", stageId: "animatic", version: 2,
      rendition, digest: item.digest, bytes: item.bytes, mediaType: item.mediaType,
    }).success).toBe(true);
    const legacy = validateReviewMediaState(readJson("contracts/studio/review-media/valid-state-finished.json"));
    if (!legacy.valid || !legacy.value.outputs) throw new Error("invalid legacy fixture");
    const legacyOutputs = legacy.value.outputs;
    const oldWindow = legacyOutputs.windows[0]!;
    expect(studioReviewRenditionFile(legacyOutputs, { role: "window", at: oldWindow.at })).toEqual({ digest: oldWindow.digest, bytes: oldWindow.bytes, mediaType: "video/mp4" });
    expect(studioReviewRenditionFile(legacyOutputs, { role: "speech" })).toBeNull();
    expect(studioReviewRenditionFile(legacyOutputs, rendition, index)).toBeNull();
    expect(studioReviewRenditionFile({ ...outputs, windows: [outputs.windows[0]!, outputs.windows[0]!] }, { role: "window", at: outputs.windows[0]!.at })).toBeNull();
    expect(studioReviewRenditionFile({ ...outputs, proxies: [outputs.proxies[0]!, outputs.proxies[0]!] }, { role: "proxy", key: outputs.proxies[0]!.key })).toBeNull();
  });
});
