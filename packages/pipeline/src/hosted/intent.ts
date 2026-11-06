import { createHash } from "node:crypto";
import { productionPlanV2Schema } from "../../../core/src/production-plan-v2.ts";

/** All inputs must be read from server-owned records in the admission transaction. */
export type HostedPurpose =
 | { kind: "board-study" }
 | { kind: "animatic-narration" }
 | { kind: "animatic-score" }
 | { kind: "production-generation" }
 | { kind: "analysis"; stage: "board" | "animatic" | "production"; actionId: string };
export interface NativeDigests { artifact: string; input: string; rubric: string; config: string }
export interface NativeReview {
 id: string; accountId: string; productionId?: string; reviewers: string[];
 versions: { number: number; digests: NativeDigests; eligibleReviewers?: string[]; production?: { id: string; revision: number; stageId: string; policyVersion: string } }[];
 decisions: { id: string; version: number; digests: NativeDigests; actor: string; decision: "approve" | "reject"; createdAt: number }[];
 comments: { id: string; version: number; artifactDigest: string }[];
 resolutions: { id: string; commentId: string; resolved: boolean; createdAt: number }[];
}
export interface StageReview {
 reviewId: string; version: number; revision: number; stageId: string; policyVersion: string;
 artifactDigest: string; inputDigest: string; rubricDigest: string; configDigest: string;
 eligibleReviewers: string[];
}
export interface HostedIntentInput {
 accountId: string; productionId: string; purpose: HostedPurpose;
 /** Immutable decoded production plan and its content-addressed JSON digest. */
 plan: unknown; planDigest: string;
 readout: { text: string; version: number; currentVersion: number; approval?: { kind: "hosted-readout-approval"; approvalId: string; approvedAt: string; accountId: string; readoutDigest: string; version: number; email: string } };
 policy: { version: string; reviewMode: "connected-agent" | "hosted-model"; digest: string; rubricDigest: string; configDigest: string; implementationDigest: string; approvers: string[]; screeners: string[]; minimumScreeners: number; independentScreeners: boolean };
 board?: { artifactDigest: string; review: StageReview };
 animatic?: { artifactDigest: string; timelineDigest: string; evidenceDigest?: string; review: StageReview };
 nativeReview?: NativeReview;
 /** Current controller-owned action. Required for paid analysis. */
 action?: { id: string; stage: "board" | "animatic" | "production"; status: string };
}
export interface VerifiedHostedIntent { accountId: string; productionId: string; purpose: HostedPurpose; planDigest: string; readoutDigest: string; boardDigest?: string; animaticDigest?: string; timelineDigest?: string }
export type HostedIntentResult = { ok: true; intent: VerifiedHostedIntent } | { ok: false; reasons: string[] };
const hash = (s: string): string => `sha256:${createHash("sha256").update(s).digest("hex")}`;
const validDigest = (s: unknown): s is string => typeof s === "string" && /^sha256:[a-f0-9]{64}$/.test(s);
const validId = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(s);
function canonical(v: unknown): string {
 if (v === null || typeof v !== "object") {
  const result = JSON.stringify(v);
  if (result === undefined) throw new Error("non-JSON content");
  return result;
 }
 if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
 const o = v as Record<string, unknown>;
 return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}
export function hostedContentDigest(value: unknown): string { return hash(canonical(value)); }
/** Input digests are derived, never supplied by a reviewer or a client. */
export function hostedStageInputDigest(input: Pick<HostedIntentInput, "accountId" | "productionId" | "planDigest" | "policy" | "board" | "animatic">, stage: "board" | "screening", readoutDigest: string): string {
 return hostedContentDigest({ accountId: input.accountId, productionId: input.productionId, planDigest: input.planDigest, readoutDigest, policy: input.policy, ...(stage === "screening" ? { boardDigest: input.board?.artifactDigest, animaticDigest: input.animatic?.artifactDigest, timelineDigest: input.animatic?.timelineDigest, ...(input.animatic?.evidenceDigest !== undefined ? { animaticEvidenceDigest: input.animatic.evidenceDigest } : {}) } : {}) });
}

interface Speech { cue: string; text: string; anchor: string; index: number }
interface Anchor { id: string; items: { speech?: Speech }[] }
/** The same block grammar used by the hosted readout renderer; block indexes are zero based per anchor. */
function parseReadout(text: string, form: "screenplay" | "shot_readout"): Anchor[] {
 const blocks: string[][] = []; let current: string[] = []; let fence = false;
 for (const line of text.split("\n")) {
  if (fence) { current.push(line); if (line.startsWith("```")) { blocks.push(current); current = []; fence = false; } continue; }
  if (line.startsWith("```")) { if (current.length) blocks.push(current); current = [line]; fence = true; continue; }
  if (!line.trim()) { if (current.length) blocks.push(current); current = []; continue; }
  if (line.startsWith("#") && current.length) { blocks.push(current); current = []; }
  current.push(line); if (line.startsWith("#")) { blocks.push(current); current = []; }
 }
 if (current.length) blocks.push(current);
 const anchors: Anchor[] = []; let anchor: Anchor | undefined; let inBody = false; let verseSpeaker: string | undefined;
 for (let i = 0; i < blocks.length; i++) {
  const block = blocks[i]!; const first = block[0] ?? ""; const joined = block.map(x => x.trim()).join(" ");
  if (first.startsWith("# ")) continue;
  if (first.startsWith("## ")) { inBody = first.slice(3).trim().toLowerCase() === (form === "screenplay" ? "screenplay" : "script"); anchor = undefined; continue; }
  if (inBody && first.startsWith("### ")) { const id = (first.slice(4).trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[.:]+$/, ""); anchor = { id, items: [] }; anchors.push(anchor); continue; }
  if (!inBody || !anchor) continue;
  const verse = joined.match(/^([A-Z][A-Z '-]*), .*:/m); if (verse) verseSpeaker = verse[1];
  const cue = first.match(/^\*\*([A-Z][A-Z0-9 '-]*(?: \([A-Z.' ]+\))?)\*\*$/);
  if (cue) {
   let rest = block.slice(1);
   if (!rest.length && blocks[i + 1] && !blocks[i + 1]![0]!.startsWith("**") && !blocks[i + 1]![0]!.startsWith("#")) rest = blocks[++i]!;
   const index = anchor.items.length;
   anchor.items.push(rest.length ? { speech: { cue: cue[1]!, text: rest.map(x => x.trim()).join(" "), anchor: anchor.id, index } } : {});
  } else if (first.startsWith("```text")) {
   for (const line of block.slice(1, -1)) if (line.trim()) { const index = anchor.items.length; anchor.items.push({ speech: { cue: verseSpeaker ?? "SPEAKER", text: line.trim(), anchor: anchor.id, index } }); }
  } else anchor.items.push({});
 }
 return anchors;
}

function latest<T extends { createdAt: number; id: string }>(items: T[]): T | undefined {
 return items.slice().sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))[0];
}
function sameStrings(a: string[], b: string[]): boolean { return a.length === b.length && new Set(a).size === a.length && a.every(x => b.includes(x)); }
function checkReview(i: HostedIntentInput, stage: "board" | "screening", readoutDigest: string, reasons: string[]): void {
 const item = stage === "board" ? i.board : i.animatic; const native = i.nativeReview;
 if (!item || !native) { reasons.push(`${stage}: review or artifact missing`); return; }
 const r = item.review;
 if (!r || !validId(r.reviewId) || native.id !== r.reviewId || native.accountId !== i.accountId || native.productionId !== i.productionId) { reasons.push(`${stage}: review identity mismatch`); return; }
 if (!validDigest(item.artifactDigest) || !Array.isArray(r.eligibleReviewers) || !Array.isArray(native.versions) || !Array.isArray(native.decisions) || !Array.isArray(native.comments) || !Array.isArray(native.resolutions)) { reasons.push(`${stage}: invalid review evidence`); return; }
 if (stage === "screening" && (!i.board || !validDigest(i.board.artifactDigest) || !i.animatic || !validDigest(i.animatic.timelineDigest))) { reasons.push("screening: missing bound artifacts"); return; }
 const versions = native.versions.filter(v => v.number === r.version);
 if (native.versions.some(v => v.production?.stageId === r.stageId && v.number > r.version)) { reasons.push(`${stage}: superseded review version`); return; }
 const version = versions[0];
 const expected: NativeDigests = { artifact: item.artifactDigest.slice(7), input: hostedStageInputDigest(i, stage, readoutDigest).slice(7), rubric: i.policy.rubricDigest.slice(7), config: i.policy.configDigest.slice(7) };
 const keys = ["artifact", "input", "rubric", "config"] as const;
 if (!validDigest(item.artifactDigest) || !validDigest(r.inputDigest) || r.artifactDigest !== item.artifactDigest || r.inputDigest !== `sha256:${expected.input}` || r.rubricDigest !== i.policy.rubricDigest || r.configDigest !== i.policy.configDigest || r.policyVersion !== i.policy.version || versions.length !== 1 || !version || keys.some(k => version.digests[k] !== expected[k]) || version.production?.id !== i.productionId || version.production.revision !== r.revision || version.production.stageId !== r.stageId || version.production.policyVersion !== r.policyVersion || !version.eligibleReviewers || !sameStrings(version.eligibleReviewers, r.eligibleReviewers)) { reasons.push(`${stage}: stale or mismatched review bindings`); return; }
 const eligible = stage === "board" ? i.policy.approvers : i.policy.screeners;
 if (!sameStrings(r.eligibleReviewers, eligible)) { reasons.push(`${stage}: reviewer eligibility mismatch`); return; }
 const decisions = native.decisions.filter(d => d.version === r.version && keys.every(k => d.digests[k] === expected[k]));
 const approvals = new Set<string>();
 for (const actor of eligible) { const decision = latest(decisions.filter(d => d.actor === actor)); if (decision?.decision === "reject") reasons.push(`${stage}: reviewer rejected`); if (decision?.decision === "approve") approvals.add(actor); }
 const minimum = stage === "board" ? 1 : i.policy.minimumScreeners;
 if (approvals.size < minimum) reasons.push(`${stage}: insufficient eligible approvals`);
 if (stage === "screening" && i.policy.independentScreeners && [...approvals].filter(actor => !i.policy.approvers.includes(actor)).length < minimum) reasons.push("screening: insufficient independent screeners");
 for (const comment of native.comments.filter(c => c.version === r.version)) {
  if (comment.artifactDigest !== expected.artifact || latest(native.resolutions.filter(e => e.commentId === comment.id))?.resolved !== true) reasons.push(`${stage}: unresolved feedback`);
 }
}

export function verifyHostedIntent(i: HostedIntentInput): HostedIntentResult {
 const reasons: string[] = []; const parsed = productionPlanV2Schema.safeParse(i.plan);
 if (!parsed.success) return { ok: false, reasons: ["invalid V2 plan"] };
 if (!i.readout || typeof i.readout.text !== "string") return { ok: false, reasons: ["readout missing"] };
 const p = parsed.data; const digest = hash(i.readout.text);
 if (!validId(i.accountId) || !validId(i.productionId)) reasons.push("missing account or production identity");
 if (!validDigest(i.planDigest) || hostedContentDigest(i.plan) !== i.planDigest) reasons.push("plan digest mismatch");
 const policy = i.policy;
 if (!policy || !validId(policy.version) || (policy.reviewMode !== "connected-agent" && policy.reviewMode !== "hosted-model") || ![policy.digest, policy.rubricDigest, policy.configDigest, policy.implementationDigest].every(validDigest) || !Array.isArray(policy.approvers) || !policy.approvers.length || !policy.approvers.every(validId) || new Set(policy.approvers).size !== policy.approvers.length || !Array.isArray(policy.screeners) || !policy.screeners.every(validId) || new Set(policy.screeners).size !== policy.screeners.length || !Number.isSafeInteger(policy.minimumScreeners) || policy.minimumScreeners < 1 || policy.minimumScreeners > policy.screeners.length || typeof policy.independentScreeners !== "boolean") return { ok: false, reasons: ["invalid review policy"] };
 const readout = p.readout; const receipt = i.readout.approval;
 if (!readout || readout.digest !== digest || !receipt || receipt.kind !== "hosted-readout-approval" || !validId(receipt.approvalId) || !validId(receipt.approvedAt) || receipt.accountId !== i.accountId || receipt.email !== i.accountId || receipt.readoutDigest !== digest || receipt.version !== i.readout.version || i.readout.currentVersion !== i.readout.version || !Number.isSafeInteger(i.readout.version) || i.readout.version < 1) reasons.push("readout missing, stale or unapproved");
 if (readout && readout.digest === digest) {
  const anchors = parseReadout(i.readout.text, readout.form); const byId = new Map(anchors.map(a => [a.id, a]));
  if (byId.size !== anchors.length) reasons.push("duplicate readout anchors");
  const traces = new Map(readout.shots.map(t => [t.shotId, t]));
  if (traces.size !== p.shots.length || p.shots.some(s => !traces.has(s.id))) reasons.push("incomplete shot trace");
  const mapped = new Set<Speech>();
  for (const shot of p.shots) {
   const narration = p.narration.filter(n => n.placement.shotId === shot.id);
   if (narration.length > 1 || (narration[0]?.id ?? null) !== shot.narrationCueId || narration.some(n => n.placement.offsetFrames >= shot.targetFrames)) reasons.push(`shot ${shot.id}: invalid narration placement`);
   const trace = traces.get(shot.id); const anchor = trace && byId.get(trace.anchor);
   if (!trace || !anchor || trace.blocks[0] < 0 || trace.blocks[1] >= anchor.items.length) { reasons.push(`shot ${shot.id}: invalid trace`); continue; }
   const speech = anchor.items.slice(trace.blocks[0], trace.blocks[1] + 1).flatMap(x => x.speech ? [x.speech] : []);
   const expected = [...p.narration.filter(n => n.placement.shotId === shot.id).map(n => ({ speakerId: n.speakerId, text: n.text })), ...(shot.performance.audio.mode === "none" ? [] : shot.performance.audio.dialogue)];
   if (speech.length !== expected.length) { reasons.push(`shot ${shot.id}: speech count mismatch`); continue; }
   for (let n = 0; n < speech.length; n++) {
    const actual = speech[n]!; const want = expected[n]!; const speaker = readout.speakers.filter(s => s.cue === actual.cue);
    if (mapped.has(actual) || actual.text !== want.text || speaker.length !== 1 || (speaker[0]!.characterId ?? speaker[0]!.narratorId) !== want.speakerId) reasons.push(`shot ${shot.id}: speech mismatch`);
    mapped.add(actual);
   }
  }
  if (anchors.flatMap(a => a.items).some(item => item.speech && !mapped.has(item.speech))) reasons.push("unmapped readout speech");
 }
 const purpose = i.purpose;
 if (!purpose || !["board-study", "animatic-narration", "animatic-score", "production-generation", "analysis"].includes(purpose.kind)) reasons.push("invalid spend purpose");
 if (purpose?.kind === "analysis" && (!i.action || !validId(purpose.actionId) || i.action.id !== purpose.actionId || i.action.stage !== purpose.stage || i.action.status !== "running" || !["board", "animatic", "production"].includes(purpose.stage))) reasons.push("analysis action not current");
 const stage = purpose?.kind === "analysis" ? purpose.stage : purpose?.kind === "board-study" ? "board" : purpose?.kind === "animatic-narration" || purpose?.kind === "animatic-score" ? "animatic" : "production";
 if (stage !== "board") checkReview(i, "board", digest, reasons);
 if (stage === "production") { if (!i.animatic || !validDigest(i.animatic.timelineDigest)) reasons.push("screening: timeline missing"); checkReview(i, "screening", digest, reasons); }
 if (reasons.length) return { ok: false, reasons };
 return { ok: true, intent: { accountId: i.accountId, productionId: i.productionId, purpose, planDigest: i.planDigest, readoutDigest: digest, ...(i.board ? { boardDigest: i.board.artifactDigest } : {}), ...(i.animatic ? { animaticDigest: i.animatic.artifactDigest, timelineDigest: i.animatic.timelineDigest } : {}) } };
}
