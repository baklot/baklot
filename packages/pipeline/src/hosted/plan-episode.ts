import { z } from "zod";
import { parseProductionPlanV2 } from "../../../core/src/production-plan-v2.ts";
import { hostedContentDigest } from "./intent.ts";

const id = z.string().min(1).max(500);
const introElement = z.object({ key: id, role: z.enum(["fixed", "progression"]) }).strict();
const slot = z.object({ id, kind: z.enum(["text", "mark"]) }).strict();
const intro = z.object({ durationFrames: z.number().int().safe().positive(), elements: z.array(introElement).min(1).max(1000), states: z.array(z.object({ episodeId: id, adds: z.array(id).min(1).max(1000) }).strict()).max(1000), hintSlots: z.array(slot).max(1000) }).strict();
export const hostedSeriesSchema = z.object({ schemaVersion: z.literal(1), episodes: z.array(z.object({ id }).strict()).min(1).max(1000), canonKeys: z.array(id).max(10000), intro: intro.nullable() }).strict();
const traceSchema = z.object({ introShots: z.array(z.object({ shotId: id, durationFrames: z.number().int().safe().positive(), compositionReceiptDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).strict()).max(1000), hints: z.array(z.discriminatedUnion("kind", [z.object({ slotId: id, kind: z.literal("text"), text: z.string().min(1), narrationCueId: id, claimIds: z.array(id).min(1) }).strict(), z.object({ slotId: id, kind: z.literal("mark"), canonKey: id, shotIds: z.array(id).min(1), narrationCueIds: z.array(id).min(1) }).strict()])).max(1000) }).strict();
export type PlanEpisodeScope = { kind: "standalone" } | { kind: "series"; seriesDigest: string; episodeId: string; episodeScopeDigest: string };
/** Inputs come from server-owned production membership and immutable series pages. A declaration
 * cannot elect standalone, invent series membership, or claim compositor execution. */
export function resolvePlanEpisodeScope(input: {
 plan: unknown;
 membership: { kind: "standalone" } | { kind: "series"; episodeId: string; seriesDigest: string; series: unknown; trace: unknown } | null;
 /** Verifies actual hosted composition capability for each bound intro shot. */
 canCompose: (shotId: string, receiptDigest: string) => boolean;
 /** Rechecks current classified source-backed evidence for the exact hint and narration. */
 verifyFactualTextHint?: (input: { text: string; narrationCueId: string; claimIds: readonly string[] }) => boolean;
}): { ok: true; scope: PlanEpisodeScope } | { ok: false; reasons: string[] } {
 if (!input.membership) return { ok: false, reasons: ["authoritative episode membership unavailable"] };
 if (input.membership.kind === "standalone") return { ok: true, scope: { kind: "standalone" } };
 const { episodeId, seriesDigest } = input.membership;
 const parsed = hostedSeriesSchema.safeParse(input.membership.series);
 if (!parsed.success || hostedContentDigest(input.membership.series) !== seriesDigest) return { ok: false, reasons: ["series record invalid or digest mismatched"] };
 const series = parsed.data; const issues: string[] = [];
 if (new Set(series.episodes.map((e) => e.id)).size !== series.episodes.length || new Set(series.canonKeys).size !== series.canonKeys.length) issues.push("duplicate series identities");
 const episodeIndex = series.episodes.findIndex((e) => e.id === episodeId);
 if (episodeIndex < 0) issues.push("episode is not a series member");
 if (issues.length) return { ok: false, reasons: issues };
 let scoped: unknown = { episodeId, intro: null };
 if (series.intro) {
  const body = series.intro; const plan = parseProductionPlanV2(input.plan); const trace = traceSchema.safeParse(input.membership.trace);
  const elements = new Map(body.elements.map((element) => [element.key, element]));
  if (elements.size !== body.elements.length || new Set(body.hintSlots.map((s) => s.id)).size !== body.hintSlots.length) issues.push("duplicate intro elements or hint slots");
  if (body.states.length !== series.episodes.length) issues.push("intro needs one state per episode");
  const added = new Set<string>();
  for (const [index, state] of body.states.entries()) {
   if (state.episodeId !== series.episodes[index]?.id) issues.push("intro states are not in series order");
   for (const key of state.adds) {
    if (elements.get(key)?.role !== "progression" || added.has(key)) issues.push(`invalid or repeated progression element: ${key}`);
    added.add(key);
   }
  }
  for (const element of body.elements) if (element.role === "progression" && !added.has(element.key)) issues.push(`missing progression element: ${element.key}`);
  if (!trace.success) issues.push("episode intro trace unavailable or invalid");
  else {
   const t = trace.data; const shots = new Map(plan.shots.map((s) => [s.id, s])); const cues = new Map(plan.narration.map((cue) => [cue.id, cue]));
   if (!t.introShots.length || new Set(t.introShots.map((s) => s.shotId)).size !== t.introShots.length || t.introShots.reduce((sum, s) => sum + s.durationFrames, 0) !== body.durationFrames) issues.push("intro shot duration or identity mismatch");
   for (const shot of t.introShots) if (!shots.has(shot.shotId) || shots.get(shot.shotId)!.targetFrames !== shot.durationFrames || !input.canCompose(shot.shotId, shot.compositionReceiptDigest)) issues.push(`intro composition unavailable: ${shot.shotId}`);
   const hints = new Map(t.hints.map((hint) => [hint.slotId, hint]));
   if (hints.size !== t.hints.length || hints.size !== body.hintSlots.length) issues.push("hint slots are not filled exactly once");
   const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
   for (const declared of body.hintSlots) {
    const hint = hints.get(declared.id);
    if (!hint || hint.kind !== declared.kind) { issues.push(`hint slot mismatch: ${declared.id}`); continue; }
    if (hint.kind === "text") {
     if (!cues.has(hint.narrationCueId) || !normalize(cues.get(hint.narrationCueId)!.text).includes(normalize(hint.text))) issues.push(`text hint is not traced to narration: ${hint.slotId}`);
     if (!input.verifyFactualTextHint?.({ text: hint.text, narrationCueId: hint.narrationCueId, claimIds: hint.claimIds })) issues.push(`text hint lacks current factual claim evidence: ${hint.slotId}`);
    } else {
     if (!series.canonKeys.includes(hint.canonKey) || !hint.shotIds.some((shotId) => shots.get(shotId)?.canonRefs.some((ref) => ref.key === hint.canonKey))) issues.push(`mark hint is not traced to episode shot canon: ${hint.slotId}`);
     for (const cueId of hint.narrationCueIds) {
      const cue = cues.get(cueId), cueShot = cue && shots.get(cue.placement.shotId);
      if (!cueShot || !hint.shotIds.some((shotId) => shots.get(shotId)?.sceneId === cueShot.sceneId)) issues.push(`mark hint narration is not traced to a cited shot scene: ${hint.slotId}`);
     }
     if (hint.shotIds.some((shotId) => !shots.has(shotId))) issues.push(`mark hint references unknown episode shot: ${hint.slotId}`);
    }
   }
   const active = body.states.slice(0, episodeIndex + 1).flatMap((state) => state.adds);
   scoped = { episodeId, durationFrames: body.durationFrames, fixed: body.elements.filter((e) => e.role === "fixed"), active, hintSlots: body.hintSlots, hints: t.hints, introShots: t.introShots };
  }
 }
 if (issues.length) return { ok: false, reasons: issues };
 return { ok: true, scope: { kind: "series", seriesDigest, episodeId, episodeScopeDigest: hostedContentDigest(scoped) } };
}
