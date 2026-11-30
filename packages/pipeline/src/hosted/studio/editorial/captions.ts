import { STUDIO_CAPTION_RULES, type StudioCaptionRules } from "../../../../../core/src/studio/caption-rules.ts";
import type { Captions } from "../../../../../core/src/studio/documents/captions.ts";
import { validateScript, type Script } from "../../../../../core/src/studio/documents/script.ts";
import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { canonicalStateJson } from "../../state-values.ts";
import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { readStudioArtifact, writeStudioArtifact } from "../artifact-store.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent } from "../audio/consent.ts";
import { studioArtifactPointerPath, studioDigest } from "../contract.ts";
import { type StudioAddress, type StudioClockOptions } from "../controller-core.ts";
import { readStudioProductionView } from "../controller.ts";
import { studioArtifactInputDigest } from "../graph.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readStageSourceFence } from "../stage-calls.ts";
import type { Transcript } from "../../../../../core/src/studio/documents/transcript.ts";
import { readStudioTranscripts } from "../audio/transcripts.ts";
import { cutModelOfVersion, type StudioCutModel } from "./cut-model.ts";
import { readMediaFacts } from "./facts.ts";

export type StudioCaptionPauses = ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>;
type Cue = { text: string; fromFrame: number; toFrame: number };

/** Place one line break at a word boundary, retaining the original text's words and punctuation. */
function wrap(text: string, rules: StudioCaptionRules): string | null {
  if (text.length <= rules.maxCharactersPerLine) return text;
  if (rules.maxLines < 2) return null;
  const choices = [...text.matchAll(/\s+/g)].map((match) => ({ left: text.slice(0, match.index).trim(), right: text.slice(match.index! + match[0].length).trim() }))
    .filter(({ left, right }) => left.length > 0 && right.length > 0 && left.length <= rules.maxCharactersPerLine && right.length <= rules.maxCharactersPerLine);
  choices.sort((a, b) => Math.abs(a.left.length - a.right.length) - Math.abs(b.left.length - b.right.length));
  return choices.length === 0 ? null : `${choices[0]!.left}\n${choices[0]!.right}`;
}

function splitWords(text: string): [string, string] | null {
  const boundaries = [...text.matchAll(/\s+/g)].map((match) => match.index!).filter((at) => at > 0 && at < text.length - 1);
  boundaries.sort((a, b) => Math.abs(a - text.length / 2) - Math.abs(b - text.length / 2));
  const at = boundaries[0];
  if (at === undefined) return null;
  const left = text.slice(0, at).trim(), right = text.slice(at).trim();
  return left && right ? [left, right] : null;
}

function cueTexts(text: string, rules: StudioCaptionRules): string[] {
  const parts = text.trim().match(/[^.!?]+(?:[.!?]+(?:[\u201d\u2019"']+)?|$)/g)?.map((part) => part.trim()).filter(Boolean) ?? [text.trim()];
  const result: string[] = [];
  const append = (part: string): void => {
    if (wrap(part, rules) !== null) { result.push(part); return; }
    const halves = splitWords(part);
    if (halves === null) throw new Error("A caption word is longer than a line permits.");
    append(halves[0]); append(halves[1]);
  };
  for (const part of parts) append(part);
  return result;
}

/** Caption the actual placed speech, using the end of the nearest measured pause before falling back to proportional timing. */
export function deriveStudioCaptions(locked: StudioCutModel, script: Script, pauses: StudioCaptionPauses, rules: StudioCaptionRules = STUDIO_CAPTION_RULES): Captions {
  const lines = new Map(script.lines.map((line) => [line.id, line.text]));
  const cues: Captions["cues"] = [];
  for (const item of [...locked.items].filter((entry) => entry.track === "A1").sort((a, b) => a.start - b.start)) {
    const lineId = item.cueId;
    const text = lineId === null ? undefined : lines.get(lineId);
    if (!lineId || text === undefined || item.source === null) throw new Error(`The voice placement ${item.id} has no script line or source.`);
    const start = item.start, end = item.start + item.duration;
    const available = (pauses.get(item.source.digest) ?? []).map((span) => ({
      frame: item.start + Math.round(span.end * locked.fps) - item.source!.inFrame,
      length: span.end - span.start,
    })).filter((pause) => pause.frame > start && pause.frame < end);
    const pieces = cueTexts(text, rules);
    const total = pieces.reduce((sum, part) => sum + part.length, 0);
    const timed: Cue[] = [];
    let previous = start, used = 0;
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index]!;
      used += piece.length;
      const remaining = pieces.length - index - 1;
      let boundary = end;
      if (remaining > 0) {
        const proportional = start + Math.round(item.duration * used / total);
        const candidates = available.filter((pause) => pause.frame > previous && pause.frame <= end - remaining);
        candidates.sort((a, b) => Math.abs(a.frame - proportional) - Math.abs(b.frame - proportional) || a.frame - b.frame);
        boundary = candidates[0]?.frame ?? Math.max(previous + 1, Math.min(end - remaining, proportional));
      }
      if (boundary <= previous) throw new Error(`The speech span for ${lineId} is too short for its captions.`);
      timed.push({ text: piece, fromFrame: previous, toFrame: boundary });
      previous = boundary;
    }
    const minimum = Math.ceil(rules.minDurationSeconds * locked.fps);
    for (let index = 0; index < timed.length && timed.length > 1;) {
      const cue = timed[index]!;
      if (cue.toFrame - cue.fromFrame >= minimum) { index++; continue; }
      const neighbour = index > 0 ? index - 1 : 1;
      const first = Math.min(index, neighbour), second = Math.max(index, neighbour);
      const combined = `${timed[first]!.text} ${timed[second]!.text}`;
      if (wrap(combined, rules) === null) {
        const halves = splitWords(combined);
        const from = timed[first]!.fromFrame, to = timed[second]!.toFrame;
        if (!halves || to - from < minimum * 2 || wrap(halves[0], rules) === null || wrap(halves[1], rules) === null) {
          throw new Error(`The speech span for ${lineId} cannot fit readable caption cues.`);
        }
        const proportional = from + Math.round((to - from) * halves[0].length / combined.length);
        const pausesInside = available.filter((pause) => pause.frame >= from + minimum && pause.frame <= to - minimum);
        pausesInside.sort((a, b) => Math.abs(a.frame - proportional) - Math.abs(b.frame - proportional));
        const boundary = pausesInside[0]?.frame ?? Math.max(from + minimum, Math.min(to - minimum, proportional));
        timed.splice(first, 2, { text: halves[0], fromFrame: from, toFrame: boundary }, { text: halves[1], fromFrame: boundary, toFrame: to });
        index = second + 1;
        continue;
      }
      timed.splice(first, 2, { text: combined, fromFrame: timed[first]!.fromFrame, toFrame: timed[second]!.toFrame });
      index = Math.max(0, first - 1);
    }
    const maximum = Math.floor(rules.maxDurationSeconds * locked.fps);
    for (let index = 0; index < timed.length; index++) {
      const cue = timed[index]!;
      if (cue.toFrame - cue.fromFrame <= maximum) continue;
      const halves = splitWords(cue.text);
      if (halves === null) throw new Error(`The speech span for ${lineId} cannot be split at a word.`);
      const pausesInside = available.filter((pause) => pause.frame - cue.fromFrame >= minimum && cue.toFrame - pause.frame >= minimum);
      pausesInside.sort((a, b) => b.length - a.length || a.frame - b.frame);
      const frame = pausesInside[0]?.frame ?? Math.round(cue.fromFrame + (cue.toFrame - cue.fromFrame) * halves[0].length / cue.text.length);
      if (frame <= cue.fromFrame || frame >= cue.toFrame) throw new Error(`The speech span for ${lineId} cannot be split.`);
      timed.splice(index, 1, { text: halves[0], fromFrame: cue.fromFrame, toFrame: frame }, { text: halves[1], fromFrame: frame, toFrame: cue.toFrame });
      index--;
    }
    for (const [index, cue] of timed.entries()) {
      const wrapped = wrap(cue.text, rules);
      if (wrapped === null) throw new Error(`The caption for ${lineId} is too long.`);
      cues.push({ cueId: `${lineId}-${index + 1}`, text: wrapped, fromFrame: cue.fromFrame, toFrame: cue.toFrame });
    }
  }
  return { schemaVersion: 1, timingSource: "narration_cues", cues };
}

/**
 * Caption a sound-only cut from what was said: each recording's words, grouped into sentences and kept to the caption rules,
 * timed by the transcript's own word times on the cut. Null while a recording has no transcript to caption from.
 */
export function deriveStudioAudioCaptions(locked: StudioCutModel, transcripts: ReadonlyMap<string, Transcript>, rules: StudioCaptionRules = STUDIO_CAPTION_RULES): Captions | null {
  const cues: Captions["cues"] = [];
  const minimum = Math.ceil(rules.minDurationSeconds * locked.fps), maximum = Math.floor(rules.maxDurationSeconds * locked.fps);
  for (const item of locked.items.filter((entry) => entry.track === "A1").sort((a, b) => a.start - b.start)) {
    const transcript = item.cueId === null ? undefined : transcripts.get(item.cueId);
    if (transcript === undefined || item.source === null) return null;
    const end = item.start + item.duration;
    const frameOf = (ms: number): number => item.start + Math.round(ms * locked.fps / 1000) - item.source!.inFrame;
    const inside = transcript.words.filter((word) => frameOf(word.endMs) > item.start && frameOf(word.startMs) < end);
    const timed: Cue[] = [];
    let group: typeof inside = [];
    const flush = (): void => {
      if (group.length === 0) return;
      const text = group.map((word) => word.text).join(" ");
      const fromFrame = Math.max(item.start, frameOf(group[0]!.startMs));
      const toFrame = Math.min(end, Math.max(fromFrame + 1, frameOf(group[group.length - 1]!.endMs)));
      timed.push({ text: wrap(text, rules) ?? text, fromFrame, toFrame });
      group = [];
    };
    for (const word of inside) {
      const next = [...group, word].map((entry) => entry.text).join(" ");
      if (group.length > 0 && (wrap(next, rules) === null || frameOf(word.endMs) - frameOf(group[0]!.startMs) > maximum)) flush();
      group.push(word);
      if (/[.!?]["'\u201d\u2019)]*$/.test(word.text)) flush();
    }
    flush();
    // A recording with nothing recognised in it still has to be captioned, or its voice would play with no caption.
    if (timed.length === 0) timed.push({ text: transcript.text.trim() === "" ? "[no speech]" : wrap(transcript.text.trim(), rules) ?? transcript.text.trim(), fromFrame: item.start, toFrame: end });
    timed.forEach((cue, index) => {
      const after = timed[index + 1]?.fromFrame ?? end;
      if (cue.toFrame - cue.fromFrame < minimum) cue.toFrame = Math.min(Math.max(cue.toFrame, cue.fromFrame + minimum), Math.max(after, cue.toFrame));
      if (cue.toFrame - cue.fromFrame < minimum) cue.fromFrame = Math.max(index > 0 ? timed[index - 1]!.toFrame : item.start, cue.toFrame - minimum);
    });
    timed.forEach((cue, index) => cues.push({ cueId: `${item.cueId}-${index + 1}`, text: cue.text, fromFrame: cue.fromFrame, toFrame: cue.toFrame }));
  }
  // A J-cut or L-cut plays two recordings together, so one recording's last cue can start after the next recording's first: the
  // document keeps program order, which the caption timing check holds every cue list to.
  cues.sort((a, b) => a.fromFrame - b.fromFrame || a.toFrame - b.toFrame || (a.cueId < b.cueId ? -1 : a.cueId > b.cueId ? 1 : 0));
  return cues.length === 0 ? null : { schemaVersion: 1, timingSource: "narration_cues", cues };
}

/** Derive only against a current lock and measured pauses; the write checks the same source and hold epoch. */
export async function writeStudioCaptions(db: StateDatabase, address: StudioAddress, options: StudioClockOptions & { readonly release?: StudioGateRelease } = {}): Promise<{ readonly changed: boolean; readonly waiting: boolean }> {
  const fence = await assertStudioWorkActive(db, address, options.expectedEpoch);
  const source = await readStageSourceFence(db, address);
  const view = await readStudioProductionView(db, address, options.release ?? STUDIO_GATE_RELEASE);
  const locked = view.state.qualified?.get("locked")?.get("cut");
  const decision = view.state.artifacts.get("edit-decision");
  const script = view.state.artifacts.get("script");
  if (!locked || "unavailable" in locked || !decision || locked.digest !== decision.digest || !script) return { changed: false, waiting: true };
  const checkedScript = validateScript(script.content);
  if (!checkedScript.valid) throw new Error("The script is not valid for captions.");
  const model = await cutModelOfVersion(db, address, decision.revision);
  if (model === null) return { changed: false, waiting: true };
  const voices = model.items.filter((item) => item.track === "A1" && item.source !== null);
  if (voices.length === 0) return { changed: false, waiting: true };
  let content: Captions;
  // The transcripts a sound-only caption is made from, and the consent they were read under; checked again where the captions are written.
  let transcripts: ArtifactRef[] = [];
  let consent: ((tx: Pick<StateTransaction, "get">) => Promise<void>) | null = null;
  if (model.medium === "audio") {
    // A recording's words are its own: the transcript times them, and one whose consent is withdrawn is withheld, so it captions nothing.
    const read = await readStudioTranscripts(db, address, options.clock);
    const spoken = new Map(read.flatMap((entry) => "words" in entry ? [[entry.recordingId, entry] as const] : []));
    const derived = deriveStudioAudioCaptions(model, spoken);
    if (derived === null) return { changed: false, waiting: true };
    content = derived;
    for (const entry of spoken.values()) {
      if (!voices.some((item) => item.cueId === entry.recordingId)) continue;
      const [, id, ordinal] = entry.recording.artifactId.split("/");
      const stored = await readStudioArtifact(db, { ...address, artifactId: `transcript/${id}/${ordinal}` });
      if (stored === null) return { changed: false, waiting: true };
      transcripts.push({ artifactId: stored.revision.artifactId, revision: stored.revision.revision, digest: stored.revision.digest });
    }
    transcripts = transcripts.sort((a, b) => a.artifactId.localeCompare(b.artifactId));
    // Withdrawing a grant moves no artifact, so the stage source fence cannot see it: the ledger is read again in the writing transaction.
    const scope = { refs: transcripts, digests: [] };
    const snapshot = await captureStudioAudioConsent(db, address, scope);
    consent = async (tx) => {
      const held = await studioAudioReviewConsent(tx, address, new Date((options.clock ?? Date.now)()).toISOString(), snapshot, scope);
      if (!held.covered) throw new StateConflict(`captions are held: recording consent is ${held.reason}`);
    };
  } else {
    const facts = await readMediaFacts(db, address, voices.map((item) => item.source!.digest));
    if (voices.some((item) => facts.get(item.source!.digest)?.silences == null)) return { changed: false, waiting: true };
    const pauses = new Map([...facts].map(([digest, item]) => [digest, item.silences ?? []] as const));
    content = deriveStudioCaptions(model, checkedScript.value, pauses);
  }
  const digest = studioDigest(content);
  const input = studioArtifactInputDigest(view.state, "captions");
  if (!input.ok) return { changed: false, waiting: true };
  const prior = view.state.artifacts.get("captions");
  if (prior?.digest === digest && prior.inputDigest === input.digest) return { changed: false, waiting: false };
  const sound = view.state.artifacts.get("sound-edit");
  if (!sound) return { changed: false, waiting: true };
  const sourceRefs = [...[decision, sound, script].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), ...transcripts];
  await writeStudioArtifact(db, {
    ...address, artifactId: "captions", type: "captions", baseRevision: prior?.revision ?? null,
    content: JSON.parse(canonicalStateJson(content)), digest, author: { kind: "system", component: "studio.captions" }, origin: "transform",
    summary: "Timed captions to the locked narration", inputs: sourceRefs, inputDigest: input.digest, lineage: { from: "sources", refs: sourceRefs },
  }, {
    ...options, expectedEpoch: fence.epoch, guard: async (tx) => {
      await consent?.(tx);
      for (const used of transcripts) {
        const pointer = await tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, used.artifactId));
        if (pointer?.revision !== used.revision || pointer.digest !== used.digest) throw new StateConflict("a transcript changed while captions were made");
      }
      const now = await readStageSourceFence(tx, address);
      if (studioDigest(source) !== studioDigest(now)) throw new StateConflict("the locked edit or script changed while captions were made");
    }
  });
  return { changed: true, waiting: false };
}
