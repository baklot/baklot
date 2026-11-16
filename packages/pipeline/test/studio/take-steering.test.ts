import { describe, expect, test } from "bun:test";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { studioGenerationRequest, studioStepInputs, type StudioAdmissionContext } from "../../src/hosted/studio/admission.ts";
import { studioShotAttempts } from "../../src/hosted/studio/attempts.ts";
import { promptFor, studioRepairSteering } from "../../src/hosted/studio/check-words.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { shotUnit, studioGenerationInputDigest, type StudioArtifactSnapshot, type StudioGenerateActionPayload, type StudioInstrumentCheck } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGeneration, executeStudioGeneration, loadStudioGenerationContext } from "../../src/hosted/studio/generation.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { STUDIO_GENERATE_ACTION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { loadStudioReviewState, type StudioReviewState } from "../../src/hosted/studio/review.ts";
import { seedF3 } from "./fixtures/produce-production.ts";
import { claimAction, generate, judgeStillGate, lockIntent, reviewStills, runGate, runtimeOf, seedWorld, type Spend } from "./fixtures/produce-flow.ts";

const ACCOUNT = "f3-account";
const PRODUCTION = "f3-produce";
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const SHOT = "SH02";
const STILL = `shot-still/${SHOT}/1`;
const DIGEST = `sha256:${"a".repeat(64)}`;
const clock = () => Date.UTC(2026, 10, 12, 9);
const frame = { artifactId: STILL, revision: 1, digest: DIGEST };
const repairLine = "Size: It is 1024 by 576; the plan asks for 1920 by 1080.";
const sizeCheck: StudioInstrumentCheck = {
  instrument: "container-facts-ffprobe", check: "size", result: "fail", reasons: ["wrong_size"],
  measured: { command: ["ffprobe"], input: ["take"], sha256: DIGEST, values: { w: 1024, h: 576, W: 1920, H: 1080 }, ran: "2026-11-12T09:00:00.000Z", tool: "ffprobe", toolVersion: "test", read: null },
};

async function contextOf(): Promise<StudioAdmissionContext> {
  const db = new MemoryStateDatabase();
  const seeded = await seedF3(db, { clock });
  const loaded = await loadStudioBindingState(db, ADDRESS, seeded.release);
  const head = await readStudioHead(db, ADDRESS);
  if (head === null) throw new Error("fixture has no controller head");
  const still: StudioArtifactSnapshot = { ...frame, type: "shot-still", content: null, inputDigest: null };
  const artifacts = new Map(loaded.artifacts);
  artifacts.set(STILL, still);
  return { state: { ...loaded, artifacts, qualified: new Map([["approved", new Map([[shotUnit(SHOT).id, { artifactId: STILL, digest: DIGEST }]])]]) }, run: await loadStudioRun(db, ADDRESS, head), review: await loadStudioReviewState(db, ADDRESS) };
}

function payloadOf(context: StudioAdmissionContext, artifact: "shot-still" | "take", steering: readonly string[], technique: string | null = null): StudioGenerateActionPayload {
  const input = studioArtifactInputDigest(context.state, `${artifact}/${SHOT}/1`);
  if (!input.ok) throw new Error(input.reasons.join(", "));
  return { format: STUDIO_GENERATE_ACTION_FORMAT, unitId: shotUnit(SHOT).id, shotId: SHOT, artifact, mode: "generation", operationClass: artifact === "take" ? "shot-video" : "shot-still",
    attempt: 1, logicalStepId: `shot/${SHOT}/${artifact}/1`, expectedOrdinal: 0, inputDigest: studioGenerationInputDigest(input.digest, steering, technique), contextDigest: input.digest,
    planRevision: 1, planDigest: DIGEST, startFrame: artifact === "take" ? frame : null, steering, technique };
}

describe("take steering", () => {
  test("a deciding size failure becomes the product sentence carried by the repair request", async () => {
    const context = await contextOf();
    const steering = studioRepairSteering([sizeCheck]);
    expect(steering).toEqual([repairLine]);
    const payload = payloadOf(context, "take", steering, "still-before-video");
    const inputs = studioStepInputs(context, payload);
    const request = studioGenerationRequest({ state: context.state, shotId: SHOT, operationClass: "shot-video", model: { provider: "kie", model: "kling-3.0/video" }, ...inputs });
    expect(request.startFrame).toEqual(frame);
    expect(request.steering).toEqual([repairLine]);
    expect(promptFor(request.prompt, request.steering)).toBe(`${request.prompt}\nChange: ${repairLine}`);
  });

  test("a failed take queues and sends its repair on the same approval and attempt budget", async () => {
    const { db, release } = await seedWorld();
    const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);
    await lockIntent(db, release);
    const runtime = runtimeOf(release, spend);
    await generate(db, runtime, SHOT, "shot-still");
    await judgeStillGate(db, runtime, release, SHOT);
    await reviewStills(db, release, [SHOT], { [SHOT]: "approve" });
    const first = await generate(db, runtime, SHOT, "take");
    expect(first.finished.outcome.outcome).toBe("result");
    await runGate(db, release, shotUnit(SHOT), "technical", "instrument", { result: "fail", detail: "wrong_size" });
    const steering = studioRepairSteering([sizeCheck]);
    const next = await enqueueStudioGeneration(db, ADDRESS, { shotId: SHOT, artifact: "take", steering, technique: "still-before-video" }, { release, clock });
    expect(next.payload.startFrame).toEqual(first.enqueued.payload.startFrame);
    expect(next.payload.contextDigest).toBe(first.enqueued.payload.inputDigest);
    expect(next.payload.inputDigest).not.toBe(first.enqueued.payload.inputDigest);
    const lease = await claimAction(db, next.actionId, next.production.revision);
    const finished = await executeStudioGeneration(db, ADDRESS, { lease, expectedRevision: next.production.revision }, runtime);
    expect(finished.outcome.outcome).toBe("result");
    expect(runtime.routed.takes.sent.at(-1)?.steering).toEqual([repairLine]);
    const current = await loadStudioGenerationContext(db, ADDRESS, release);
    expect(studioShotAttempts({ state: current.state, run: current.run, review: current.review, policy: current.state.policy, shotId: SHOT }).take.used).toBe(2);
  });

  test("steering and technique change the action input digest without changing the graph context", async () => {
    const context = await contextOf();
    const plain = payloadOf(context, "take", []);
    const repair = payloadOf(context, "take", [repairLine]);
    const different = payloadOf(context, "take", ["Keep the camera still."]);
    const technique = payloadOf(context, "take", [], "still-before-video");
    expect(plain.contextDigest).toBe(plain.inputDigest);
    expect(repair.contextDigest).toBe(plain.contextDigest);
    expect(new Set([plain.inputDigest, repair.inputDigest, different.inputDigest, technique.inputDigest]).size).toBe(4);
  });

  test("a still carries reject reasons in decision order before new steering", async () => {
    const context = await contextOf();
    const decision = (n: number, reason: string) => ({ stage: "still", decision: "reject", reason, subject: { kind: "shot", shotId: SHOT }, id: `reject-${n}`, version: n, committedSequence: n, digests: {} });
    const record = (n: number, reason: string) => ({ version: { version: n, createdAt: "2026-11-12T09:00:00.000Z", round: { items: [{ shotId: SHOT, stillDigest: DIGEST }] } }, state: {}, decisions: [decision(n, reason)] });
    const review = { head: { current: {} }, versions: [record(2, "The second hand is wrong."), record(1, "The first hand is wrong.")] } as unknown as StudioReviewState;
    const payload = payloadOf(context, "shot-still", ["Keep the room bright."]);
    expect(studioStepInputs({ ...context, review }, payload).steering).toEqual(["The first hand is wrong.", "The second hand is wrong.", "Keep the room bright."]);
  });

  test("advisory and editorial failures cannot start a technical repair", () => {
    expect(studioRepairSteering([{ ...sizeCheck, decides: false }, { ...sizeCheck, instrument: "produce-assessment" }, { ...sizeCheck, result: "pass" }])).toEqual([]);
  });

  test("a failed check without its measured wording is refused instead of inventing a repair", () => {
    expect(() => studioRepairSteering([{ ...sizeCheck, measured: { ...sizeCheck.measured!, values: { w: 1024 } } }])).toThrow("no repair wording");
  });

  test("every mapped reason requires a measurement before it can steer a repair", () => {
    const cases: readonly { readonly reason: string; readonly values: Readonly<Record<string, string | number>> }[] = [
      { reason: "does_not_decode", values: {} }, { reason: "wrong_shape", values: {} }, { reason: "blank", values: {} },
      { reason: "text_present", values: {} }, { reason: "abrupt_end", values: {} }, { reason: "overlap", values: {} },
      { reason: "digest_mismatch", values: {} }, { reason: "handle_deficit", values: {} }, { reason: "off_cue", values: {} },
      { reason: "wrong_size", values: { w: 1024, h: 576, W: 1920, H: 1080 } },
      { reason: "wrong_rate", values: { f: 24, F: 30 } }, { reason: "too_few_frames", values: { n: 24, N: 48 } },
      { reason: "words_missing", values: { words: "one word" } },
      { reason: "too_loud", values: { x: -10, t: -16 } }, { reason: "too_quiet", values: { x: -20, t: -16 } },
    ];
    for (const { reason, values } of cases) {
      const measured = { ...sizeCheck.measured!, values };
      const check: StudioInstrumentCheck = { instrument: "still-decode-dimensions", check: "decodes", result: "fail", reasons: [reason], measured };
      expect(studioRepairSteering([check])).toHaveLength(1);
      const { measured: _measured, ...unmeasured } = check;
      expect(() => studioRepairSteering([unmeasured])).toThrow("no repair wording");
      expect(() => studioRepairSteering([{ ...unmeasured, measured: null } as unknown as StudioInstrumentCheck])).toThrow("no repair wording");
    }
  });
});
