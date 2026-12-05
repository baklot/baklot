import { lockStudioIntent } from "../../src/hosted/studio/lock.ts";
import { openStudioIntentReview } from "../../src/hosted/studio/controller.ts";
import { APPROVER, SCREENER, decide, opening, runGate } from "./fixtures/produce-flow.ts";
import { describe, expect, test } from "bun:test";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../src/hosted/production-state.ts";
import { INTENT_UNIT, shotUnit, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGeneration } from "../../src/hosted/studio/generation.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import type { StudioWorkflowView } from "../../src/hosted/studio/controller.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import {
  ADDRESS,
  OPTIONS,
  OWNER,
  SYSTEM,
  approveAllStills,
  approvedOf,
  clock,
  editDocument,
  generate,
  lockIntent,
  ownMedia,
  refusalOf,
  runtimeOf,
  seedWorld,
  shotGateStatuses,
  stateOf,
  viewOf,
  type Runtime,
} from "./fixtures/produce-flow.ts";
import { grantTestSpend, withSpendGrant } from "../../../core/src/spend-authority.ts";
import type { Spend } from "./fixtures/produce-flow.ts";

/** A still send needs a spend grant. The grant is made here, in the test file, never in the shared fixture (paid-endpoints rule f). */
const spend: Spend = (run) => withSpendGrant(grantTestSpend(), run);

const SHOTS = ["SH01", "SH02", "SH03", "SH04"] as const;

/** Every shot's approval, as the qualified table reads it: the approved still's artifact id, or null when voided. */
async function approvals(db: StateDatabase, release: StudioGateRelease): Promise<Record<string, string | null>> {
  const entries: [string, string | null][] = [];
  for (const shotId of SHOTS) entries.push([shotId, await approvedOf(db, release, shotId)]);
  return Object.fromEntries(entries);
}

/** Every shot not named in changed holds the approval it held before the change. */
function expectUntouched(before: Record<string, string | null>, after: Record<string, string | null>, changed: readonly string[]): void {
  for (const shotId of SHOTS) if (!changed.includes(shotId)) expect(after[shotId], `${shotId} keeps its approval`).toBe(before[shotId]!);
}

/** The status of one intent gate, from the view. */
function intentGateStatus(view: StudioWorkflowView, gate: string): string {
  return view.graph!.stations.find((station) => station.id === "intent")!.units.find((unit) => unit.id === INTENT_UNIT.id)!.gates.find((item) => item.id === gate)!.status;
}

/** Locked intent with every shot's still approved: the starting point of the voids table. */
async function approvedWorld(): Promise<{ readonly db: StateDatabase; readonly release: StudioGateRelease; readonly runtime: Runtime }> {
  const { db, release } = await seedWorld();
  await lockIntent(db, release);
  const runtime = runtimeOf(release, spend);
  await approveAllStills(db, runtime, release);
  return { db, release, runtime };
}

/**
 * The voids table of 03 section 4.5, one test per row, on fixture F3 through the real functions. A row names the change and
 * what it must void and what it must leave alone. No network, no spend.
 */

/**
 * A new revision of one shot's still as a transform: a media digest the still gate has not judged (L21). The engine refuses a
 * generation once the still gate has passed, so a changed still arrives as a revision, as a render or a replacement does.
 */
async function replaceStill(db: StateDatabase, release: StudioGateRelease, shotId: string): Promise<void> {
  const artifactId = `shot-still/${shotId}/1`;
  const state = await stateOf(db, release);
  const current = state.artifacts.get(artifactId);
  if (current === undefined) throw new Error(`${shotId} has no still to replace`);
  const inputs = studioArtifactInputDigest(state, artifactId);
  if (!inputs.ok) throw new Error(`${artifactId} has no input digest: ${inputs.reasons.join("; ")}`);
  const digest = studioDigest({ replacedStill: artifactId, revision: current.revision + 1 });
  await ownMedia(db, digest, "image/png");
  await writeStudioArtifact(
    db,
    { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId, type: "shot-still", baseRevision: current.revision, content: null, digest, author: SYSTEM, origin: "transform", inputs: [], inputDigest: inputs.digest, summary: `a new still of ${shotId}` },
    { clock },
  );
}

/** The status of every intent gate, from the view. */
async function intentStatuses(db: StateDatabase, release: StudioGateRelease): Promise<Record<string, string>> {
  const gates = (await viewOf(db, release)).graph!.stations.find((station) => station.id === "intent")!.units.find((unit) => unit.id === INTENT_UNIT.id)!.gates;
  return Object.fromEntries(gates.map((gate) => [gate.id, gate.status]));
}

/**
 * Re-passes the intent gates that went stale, in dependency order, and locks intent again (L34). A gate still passed keeps
 * its status. A human gate is approved again on its new binding, by the same reviewers the intent lock uses.
 */
async function relockStaleIntent(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  const status = await intentStatuses(db, release);
  if (status["plan"] !== "passed") {
    await runGate(db, release, INTENT_UNIT, "plan", "instrument");
    await runGate(db, release, INTENT_UNIT, "plan", "agent");
  }
  if (status["board"] !== "passed") await runGate(db, release, INTENT_UNIT, "board", "instrument");
  if (status["animatic"] !== "passed") await runGate(db, release, INTENT_UNIT, "animatic", "instrument");
  if (status["greenlight"] !== "passed") {
    await runGate(db, release, INTENT_UNIT, "greenlight", "instrument");
    const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release), OPTIONS);
    await decide(db, release, APPROVER, board.version, { decision: { value: "approve" } });
  }
  if (status["screening"] !== "passed") {
    await runGate(db, release, INTENT_UNIT, "screening", "instrument");
    const screening = await openStudioIntentReview(db, ADDRESS, "screening", { ...opening(release), eligibleReviewersByRole: { screener: [SCREENER] } }, OPTIONS);
    await decide(db, release, SCREENER, screening.version, { decision: { value: "approve" } });
  }
  await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
}

describe("03 section 4.5: the voids table", () => {
  test("a contract change voids the approval and the greenlight and stales produce; after re-lock the untouched shots' approvals are current again", async () => {
    const { db, release } = await approvedWorld();
    const before = await approvals(db, release);
    expect(before["SH02"]).not.toBeNull();

    await editDocument(db, release, "shot-contract/SH02", (content) => ({ ...content, prompt: "The room, dimmer, the light gone." }));
    const changed = await approvals(db, release);
    expect(changed["SH02"]).toBeNull();
    expectUntouched(before, changed, ["SH02"]);
    const stale = await viewOf(db, release);
    expect(intentGateStatus(stale, "greenlight")).toBe("stale");
    expect((await shotGateStatuses(db, release, "SH02")).still).not.toBe("passed");

    // The re-lock: only the stale intent gates run again, each on its new binding, with its human approval recorded again.
    // A gate whose binding did not move keeps its passed status (the engine refuses to pass it twice).
    await relockStaleIntent(db, release);

    const relocked = await approvals(db, release);
    expectUntouched(before, relocked, ["SH02"]);
    expect(relocked["SH02"]).toBeNull();
  });

  test("a new still voids the prior approval and stales its takes", async () => {
    const { db, release, runtime } = await approvedWorld();
    await generate(db, runtime, "SH02", "take");
    expect(await approvedOf(db, release, "SH02")).toBe("shot-still/SH02/1");

    await replaceStill(db, release, "SH02");
    expect(await approvedOf(db, release, "SH02")).toBeNull();
    const entry = (await viewOf(db, release)).qualified.get("approved")!.get(shotUnit("SH02").id);
    expect(entry).toEqual(expect.objectContaining({ unavailable: expect.stringContaining("SH02") }));
    const refusal = await refusalOf(enqueueStudioGeneration(db, ADDRESS, { shotId: "SH02", artifact: "take" }, { release, clock }));
    expect(refusal.reasons.some((reason) => reason.startsWith("shot-still/SH02@approved"))).toBe(true);
  });

  test("a referenced canon change voids only the shots that reference the entry", async () => {
    const { db, release } = await approvedWorld();
    const before = await approvals(db, release);
    expect(before["SH01"]).not.toBeNull();
    expect(before["SH02"]).not.toBeNull();

    await editDocument(db, release, "canon", (content) => ({
      ...content,
      entries: Array.isArray(content["entries"])
        ? content["entries"].map((entry) => (typeof entry === "object" && entry !== null && !Array.isArray(entry) && entry["key"] === "k1" ? { ...entry, body: { setting: "a dim studio room" } } : entry))
        : [],
    }));
    const after = await approvals(db, release);
    expect(after["SH01"]).toBeNull();
    expect(after["SH02"]).toBeNull();
    expectUntouched(before, after, ["SH01", "SH02"]);
  });

  test("a routing change voids nothing", async () => {
    const { db, release } = await approvedWorld();
    const before = await approvals(db, release);
    const routing = (await stateOf(db, release)).artifacts.get("routing/class/shot-still");
    const content = routing?.content;
    if (routing === undefined || content === null || content === undefined || typeof content !== "object" || Array.isArray(content)) throw new Error("the still routing record is missing");
    const rules = content["rules"];
    if (typeof rules !== "object" || rules === null || Array.isArray(rules) || !Array.isArray(rules["permitted"])) throw new Error("the still routing record has no permitted list");
    const permitted = rules["permitted"].filter((rule) => !(typeof rule === "object" && rule !== null && !Array.isArray(rule) && rule["model"] === "dall-e-2"));
    await writeStudioArtifact(
      db,
      { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "routing/class/shot-still", type: "routing", baseRevision: routing.revision, content: { ...content, rules: { ...rules, permitted } }, author: OWNER, origin: "human_edit", summary: "drops an unrouted model from the still route" },
      { clock },
    );
    expect(await approvals(db, release)).toEqual(before);
  });

  test("another shot's change voids nothing", async () => {
    const { db, release } = await approvedWorld();
    const before = await approvals(db, release);

    await editDocument(db, release, "shot-contract/SH04", (content) => ({ ...content, prompt: "The room, empty again, a cooler light." }));
    const after = await approvals(db, release);
    expect(after["SH04"]).toBeNull();
    expectUntouched(before, after, ["SH04"]);
  });
});
