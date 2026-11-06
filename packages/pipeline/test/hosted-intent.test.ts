import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hostedContentDigest, hostedStageInputDigest, verifyHostedIntent, type HostedIntentInput, type NativeReview, type StageReview } from "../src/hosted/intent.ts";

const d = (c: string) => `sha256:${c.repeat(64)}`;
const text = "# Film\n\n## Script\n\n### s1 (five seconds; no cast)\n\n**NARRATOR**\n\nHello there.\n";
const readoutDigest = `sha256:${createHash("sha256").update(text).digest("hex")}`;
function fixture(screener = "screener@example.com"): HostedIntentInput {
 const plan = {
  schemaVersion: 2, title: "Film", brief: "A film", canonVersion: "1", rubricVersion: "1", rubricPack: "film", aspectRatio: "16:9", resolution: { width: 1920, height: 1080 }, fps: 24, durationEnvelope: { minFrames: 96, maxFrames: 144 },
  cast: [{ id: "n", role: "narrator", voiceId: "voice" }],
  narration: [{ id: "cue", kind: "narration", speakerId: "n", text: "Hello there.", placement: { shotId: "s1", offsetFrames: 0 } }],
  shots: [{ id: "s1", sceneId: "scene", ordinal: 0, narrativePurpose: "Establish", prompt: "A room", targetFrames: 120, handleFrames: 0, requiredVisible: [], prohibited: [], canonRefs: [], requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [], narrationCueId: "cue", generator: { provider: "provider", model: "model", negativePrompt: null, referenceImages: [], seed: null, settings: {} }, performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } } }],
  readout: { path: "script.md", digest: readoutDigest, form: "shot_readout", speakers: [{ cue: "NARRATOR", narratorId: "n" }], presence: [], shots: [{ shotId: "s1", anchor: "s1", blocks: [0, 0] }], external: [] },
 };
 const i: HostedIntentInput = {
  accountId: "owner@example.com", productionId: "film", purpose: { kind: "production-generation" }, plan, planDigest: hostedContentDigest(plan),
  readout: { text, version: 1, currentVersion: 1, approval: { kind: "hosted-readout-approval", approvalId: "approval", approvedAt: "2026-11-05T00:00:00Z", accountId: "owner@example.com", email: "owner@example.com", readoutDigest, version: 1 } },
  policy: { version: "v1", reviewMode: "hosted-model", digest: d("1"), rubricDigest: d("2"), configDigest: d("3"), implementationDigest: d("4"), approvers: ["owner@example.com"], screeners: [screener], minimumScreeners: 1, independentScreeners: true },
 };
 const review: NativeReview = { id: "review", accountId: i.accountId, productionId: i.productionId, reviewers: [], versions: [], decisions: [], comments: [], resolutions: [] };
 function stage(kind: "board" | "screening", version: number, artifactDigest: string, eligibleReviewers: string[]): StageReview {
  const binding: StageReview = { reviewId: "review", version, revision: version, stageId: kind, policyVersion: "v1", artifactDigest, inputDigest: hostedStageInputDigest(i, kind, readoutDigest), rubricDigest: i.policy.rubricDigest, configDigest: i.policy.configDigest, eligibleReviewers };
  const digests = { artifact: artifactDigest.slice(7), input: binding.inputDigest.slice(7), rubric: binding.rubricDigest.slice(7), config: binding.configDigest.slice(7) };
  review.versions.push({ number: version, digests, eligibleReviewers, production: { id: i.productionId, revision: version, stageId: kind, policyVersion: "v1" } });
  review.decisions.push({ id: `decision-${version}`, version, digests, actor: eligibleReviewers[0]!, decision: "approve", createdAt: version });
  return binding;
 }
 i.board = { artifactDigest: d("5"), review: stage("board", 1, d("5"), i.policy.approvers) };
 i.animatic = { artifactDigest: d("6"), timelineDigest: d("7"), review: undefined as unknown as StageReview };
 i.animatic.review = stage("screening", 2, d("6"), i.policy.screeners);
 i.nativeReview = review;
 return i;
}
function refuses(i: HostedIntentInput, reason: string): void {
 const result = verifyHostedIntent(i); expect(result.ok).toBe(false);
 if (!result.ok) expect(result.reasons.join(" ")).toContain(reason);
}

describe("hosted stage intent", () => {
 test("a real readout and native approvals authorize their own stages", () => {
  const i = fixture(); expect(verifyHostedIntent(i).ok).toBe(true);
  i.purpose = { kind: "animatic-narration" }; delete i.animatic; expect(verifyHostedIntent(i).ok).toBe(true);
  i.purpose = { kind: "board-study" }; delete i.board; delete i.nativeReview; expect(verifyHostedIntent(i).ok).toBe(true);
  i.purpose = { kind: "production-generation" }; refuses(i, "review or artifact missing");
 });
 test("readout edits, missing approval and incomplete speech refuse", () => {
  const i = fixture(); i.readout.text += "altered"; refuses(i, "unapproved");
  const j = fixture(); delete j.readout.approval; refuses(j, "unapproved");
  const k = fixture(); const p = k.plan as { narration: { text: string }[] }; p.narration[0]!.text = "Different words"; k.planDigest = hostedContentDigest(k.plan); refuses(k, "speech mismatch");
  const m = fixture(); const p2 = m.plan as { readout: { shots: unknown[] } }; p2.readout.shots = []; m.planDigest = hostedContentDigest(m.plan); refuses(m, "incomplete shot trace");
 });
 test("stale or mismatched versions, artifacts and feedback refuse", () => {
  const i = fixture(); i.board!.artifactDigest = d("8"); refuses(i, "mismatched review bindings");
  const j = fixture(); j.nativeReview!.versions.push({ ...j.nativeReview!.versions[0]!, number: 3 }); refuses(j, "superseded review version");
  const k = fixture(); k.nativeReview!.comments.push({ id: "c", version: 2, artifactDigest: d("6").slice(7) }); refuses(k, "unresolved feedback");
  k.nativeReview!.resolutions.push({ id: "r", commentId: "c", resolved: true, createdAt: 3 }); expect(verifyHostedIntent(k).ok).toBe(true);
 });
 test("latest decisions and independent eligible human screeners are required", () => {
  const i = fixture(); i.nativeReview!.decisions[1]!.actor = "outsider"; refuses(i, "insufficient eligible approvals");
  const j = fixture(); j.nativeReview!.decisions.push({ ...j.nativeReview!.decisions[1]!, id: "later", decision: "reject", createdAt: 4 }); refuses(j, "reviewer rejected");
  const k = fixture("owner@example.com"); refuses(k, "independent screeners");
 });
 test("analysis requires its current bound action", () => {
  const i = fixture(); i.purpose = { kind: "analysis", stage: "production", actionId: "inspect" }; refuses(i, "analysis action not current");
  i.action = { id: "inspect", stage: "production", status: "running" }; expect(verifyHostedIntent(i).ok).toBe(true);
 });
});
