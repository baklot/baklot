import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { syntheticPng } from "../../../providers/test/wire-fakes/png.ts";
import { hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../src/hosted/studio/board.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { checkJoinCandidate, joinAgentContext } from "../../src/hosted/studio/joins/join-sheet.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { validateAgentMade } from "../../src/hosted/studio/agent-validate.ts";
import { agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { ADDRESS, clock, runtimeOver } from "./fixtures/change-harness.ts";
import { BRIDGE_PROMPT, seedJoinsProduction } from "./fixtures/joins-world.ts";

async function world() {
  const db = new MemoryStateDatabase();
  const release = await seedJoinsProduction(db, ADDRESS.accountId, ADDRESS, "human");
  const store = createStudioMediaStore({ db, bucket: "join-sheet-test", driver: new MemoryGcsStorageDriver(), cacheDir: tmpdir(), probe: async () => ({ durationSeconds: 1 }) });
  const rt = { ...runtimeOver(db, null), release, media: { store, tool: null, jobs: { async start() { return true; } }, async notify() {} } };
  for (const shotId of ["SH01", "SH02", "SH03", "SH04"]) {
    const artifactId = `board-study/${shotId}`;
    const before = await readStudioArtifact(db, { ...ADDRESS, artifactId });
    const input = studioArtifactInputDigest(await loadStudioBindingState(db, ADDRESS, release), artifactId);
    if (!before || !input.ok) throw new Error(`missing input for ${artifactId}`);
    const stored = await store.put({ ...ADDRESS, unitId: shotId, operation: "join-test" }, syntheticPng(320, 180, "gradient"), "image/png");
    await writeStudioArtifact(db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId, type: "board-study", baseRevision: before.revision.revision, content: null,
      digest: stored.digest, inputDigest: input.digest, inputs: [], author: { kind: "system", component: "join-test" }, origin: "transform", summary: "Study" }, { clock });
  }
  const board = await deriveStudioBoard(rt, ADDRESS, null);
  if (!board) throw new Error("board not derived");
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, stageId: "bridges", role: "editor", kind: "make" });
  return { db, rt, work, board };
}

const intent = (from: string, to: string) => ({ schemaVersion: 1, id: `${from}~${to}`, from, to, intent: "Carry the light across the cut.", method: "cut", frames: 0, audioRelation: "none" });

describe("Transitions join sheet", () => {
  test("reads the indexed sketches, ordered plan, passage, narration and existing contracts by revision", async () => {
    const { rt, work, board } = await world();
    const sheet = await joinAgentContext(rt, ADDRESS, work);
    expect(sheet?.kind).toBe("join-sheet");
    const value = sheet!.value as { fps: number; board: { ref: { digest: string } }; beats: { ref: { artifactId: string; revision: number }; items: { id: string; purpose: string }[] };
      shots: { shotId: string; targetFrames: number; sketch: { ref: { digest: string } } | null }[];
      pairs: { from: string; to: string; passageIds: string[]; narrationIds: string[] }[]; existing: { ref: { artifactId: string; revision: number; digest: string } }[] };
    expect(value.board.ref.digest).toBe(board.digest);
    expect(value.beats.ref).toMatchObject({ artifactId: "beats", revision: 1 });
    expect(value.beats.items.some((beat) => beat.id === "b1" && beat.purpose.length > 0)).toBe(true);
    expect(value.shots.map((shot) => shot.shotId)).toEqual(["SH01", "SH02", "SH03", "SH04"]);
    expect(value.shots.every((shot) => shot.targetFrames > 0)).toBe(true);
    const indexed = board.entries.filter((entry) => entry.study !== null);
    expect(indexed.length).toBeGreaterThan(0);
    for (const entry of indexed) expect(value.shots.find((shot) => shot.shotId === entry.shotId)?.sketch?.ref.digest).toBe(entry.study!.digest);
    expect(value.pairs.find((pair) => pair.from === "SH03" && pair.to === "SH04")?.passageIds).toEqual(["P1"]);
    expect(value.pairs.some((pair) => pair.narrationIds.includes("l1"))).toBe(true);
    expect(value.existing).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: expect.objectContaining({ artifactId: "transition/SH02~SH03", revision: 1 }) }),
      expect.objectContaining({ ref: expect.objectContaining({ artifactId: "passage/P1", revision: 1 }) }),
    ]));
    expect(JSON.stringify(value)).not.toContain(BRIDGE_PROMPT);
    expect(value.existing).toEqual(expect.arrayContaining([expect.objectContaining({ document: { id: "SH02~SH03", from: "SH02", to: "SH03", method: "generated_bridge", status: "held" } })]));
  });

  test("holds if a study in the accepted board loses its production grant", async () => {
    const { db, rt, work, board } = await world();
    const study = board.entries.find((entry) => entry.study)?.study;
    if (!study) throw new Error("no indexed study");
    await db.transaction(async (tx) => { tx.delete(hostedArtifactProductionGrantPath(ADDRESS.accountId, study.digest, ADDRESS.productionId)); });
    expect(await joinAgentContext(rt, ADDRESS, work)).toBeNull();
  });

  test("rejects nonexistent, nonadjacent and passage-internal pairs and preserves note answers", async () => {
    const { rt, work } = await world();
    const input = (from: string, to: string) => ({ work, base: [], answers: [], documents: [{ artifactId: `transition-intent/${from}~${to}`, content: intent(from, to) }] });
    expect(await checkJoinCandidate(rt, ADDRESS, input("SH01", "SH02"))).toEqual([]);
    expect(await checkJoinCandidate(rt, ADDRESS, input("SH01", "SH99"))).toContain("invalid_join");
    expect(await checkJoinCandidate(rt, ADDRESS, input("SH01", "SH03"))).toContain("invalid_join");
    expect(await checkJoinCandidate(rt, ADDRESS, input("SH03", "SH04"))).toContain("invalid_join");
    const invalidMethod = input("SH01", "SH02");
    invalidMethod.documents[0]!.content.method = "generated_bridge";
    expect(await checkJoinCandidate(rt, ADDRESS, invalidMethod)).toContain("invalid_join");
    const revise = { ...work, kind: "revise" as const, noteIds: ["note_one"] };
    expect(await checkJoinCandidate(rt, ADDRESS, { ...input("SH01", "SH02"), work: revise })).toContain("notes_unanswered");
    expect(await checkJoinCandidate(rt, ADDRESS, { ...input("SH01", "SH02"), work: revise, answers: [{ noteId: "note_one", body: "Changed the cut." }] })).toEqual([]);
  });

  test("the actual agent validator refuses a candidate for a nonexistent shot pair", async () => {
    const { db, rt, work } = await world();
    await db.transaction(async (tx) => { tx.set(agentWorkPath(ADDRESS, work.workId), work); });
    const items = [{ kind: "stage", id: "bridges", digest: studioDigest("stage") }];
    const context = { items, digest: studioDigest(items) };
    const answer = (from: string, to: string) => ({ documents: [{ artifactId: `transition-intent/${from}~${to}`, operations: [
      { op: "set", path: "", from: null, before: null, value: intent(from, to) },
    ] }], expectedEffects: ["A join is described."], answers: [] });
    expect((await validateAgentMade(rt, ADDRESS, work, answer("SH01", "SH02"), context)).valid).toBe(true);
    expect(await validateAgentMade(rt, ADDRESS, work, answer("SH01", "SH99"), context)).toMatchObject({
      valid: false, failures: [{ field: "/to", reason: "SH01 and SH99 must be neighbouring shots in plan order at bridges" }],
    });
    expect(await validateAgentMade(rt, ADDRESS, work, answer("SH03", "SH04"), context)).toMatchObject({
      valid: false, failures: [{ field: "candidate", reason: "invalid_join" }],
    });
  });
});
