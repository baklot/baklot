import { describe, expect, test } from "bun:test";
import { STUDIO_REVIEW_MEDIA_SCHEMA_SHA256, studioReviewMediaDefValidators, validateReviewMediaRecord, validateReviewMediaState, validateReviewSource } from "../../src/studio/review-media.ts";
import { readJson } from "./harness.ts";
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
