import { describe, expect, test } from "bun:test";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import type { Json } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { agentCandidateHeadPath, agentCandidatePath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import type { StudioStageModule } from "../../src/hosted/studio/stages/generic.ts";
import { ADDRESS as TEST_ADDRESS, OWNER, clock, startedProduction } from "./fixtures/change-harness.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";
import { readStudioAgentReviewSource } from "../../src/hosted/studio/agent-review-source.ts";
import { studioEditorialRenderId, type StudioEditorialRender } from "../../../core/src/studio/editorial-render.ts";
import type { StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { editorialSourceNamesSubject } from "../../src/hosted/studio/agent-review-source.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { editorialRenderIndexPath, editorialRenderPath } from "../../src/hosted/studio/editorial/renders.ts";
import { runtimeOver } from "./fixtures/change-harness.ts";

const address = { accountId: "account", productionId: "production" };
const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
const decision = { artifactId: "edit-decision", revision: 1, digest: digest("a") };
const program = digest("b");
const plan = digest("c");
const renderSubject = { stageId: "cut" as const, version: 1, candidateId: null };
const id = studioEditorialRenderId("cut", plan, renderSubject);
const source: StudioReviewSource = { schemaVersion: 1, productionId: address.productionId, stageId: "cut", version: 1,
  label: "Version 1", title: "The cut", rate: 30, frames: 30,
  programs: [{ key: "DEFAULT_MEDIA", digest: program, mediaType: "video/mp4" }], tracks: [], markers: [], joins: null };
const subject = { kind: "revision" as const, ...decision };

function render(inputs: StudioEditorialRender["inputs"]): StudioEditorialRender {
  return { format: "studio-editorial-render-v1", schemaVersion: 1, identityVersion: 2, renderId: id, productionId: address.productionId,
    kind: "cut", profile: "cut-v1", planDigest: plan, subject: renderSubject, inputs,
    writes: null, state: "finished", attempt: 1, lease: null, timeline: null, failure: null, workEpoch: null,
    outcome: { schemaVersion: 1, status: "ok", reason: null, detail: "", outputs: [{ name: "program", digest: program, bytes: 12, mediaType: "video/mp4" }],
      facts: null, measurements: [], probes: [], silences: [], tool: { name: "ffmpeg", version: "test" }, wallMs: 1 },
    worker: { service: "studio-assembly", vcpu: 8, memoryGib: 16 }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
}

describe("editorial review subject provenance", () => {
  test("accepts the bound edit decision only when the finished render names it", async () => {
    const db = new MemoryStateDatabase();
    const rt: StudioRuntime = runtimeOver(db, null);
    await db.transaction(async (tx) => {
      tx.set(editorialRenderIndexPath(address), { format: "studio-editorial-render-index-v1", schemaVersion: 1, bySubject: { "cut/1": id }, open: [] });
      tx.set(editorialRenderPath(address, id), render([decision]));
    });
    expect(await editorialSourceNamesSubject(rt, address, "cut", subject, source, [decision], 1)).toBe(true);
    expect(await editorialSourceNamesSubject(rt, address, "pages", subject, source, [decision], 1)).toBe(false);
    const audio = { key: "AUDIO" as const, digest: digest("f"), mediaType: "audio/mp4" };
    expect(await editorialSourceNamesSubject(rt, address, "cut", subject, { ...source, programs: [...source.programs, audio] }, [decision], 1)).toBe(false);
    expect(await editorialSourceNamesSubject(rt, address, "cut", subject, { ...source, programs: [{ ...source.programs[0]!, digest: digest("d") }] }, [decision], 1)).toBe(false);
    await db.transaction(async (tx) => { tx.set(editorialRenderPath(address, id), render([{ ...decision, digest: digest("e") }])); });
    expect(await editorialSourceNamesSubject(rt, address, "cut", subject, source, [decision], 1)).toBe(false);
  });
  test("the continuity reader accepts only the bound output of the current cut render", async () => {
    const db = new MemoryStateDatabase();
    const rt: StudioRuntime = runtimeOver(db, null);
    const proxy = { artifactId: "cut-proxy", revision: 1, digest: program };
    const record = { ...render([decision]), writes: { artifactId: "cut-proxy", inputs: [decision], inputDigest: digest("f") } };
    await db.transaction(async (tx) => {
      tx.set(editorialRenderIndexPath(address), { format: "studio-editorial-render-index-v1", schemaVersion: 1, bySubject: { "cut/1": id }, open: [] });
      tx.set(editorialRenderPath(address, id), record);
    });
    const continuitySource = { ...source, stageId: "continuity" as const };
    expect(await editorialSourceNamesSubject(rt, address, "continuity", { kind: "revision", ...proxy }, continuitySource, [proxy], 1)).toBe(true);
    expect(await editorialSourceNamesSubject(rt, address, "continuity", { kind: "revision", ...proxy }, continuitySource, [{ ...proxy, digest: digest("d") }], 1)).toBe(false);
    await db.transaction(async (tx) => { tx.set(editorialRenderPath(address, id), { ...record, writes: null }); });
    expect(await editorialSourceNamesSubject(rt, address, "continuity", { kind: "revision", ...proxy }, continuitySource, [proxy], 1)).toBe(false);
  });
});

describe("editorial candidate review versions", () => {
  for (const { stage, current, version } of [
    { stage: "cut", current: false, version: 1 },
    { stage: "cut", current: true, version: 2 },
    { stage: "sound-edit", current: true, version: 2 },
  ] as const) {
    test(`${stage} resolves candidate review version ${version} without a primary candidate document`, async () => {
      const db = await startedProduction();
      const rt = runtimeOver(db, null);
      const { timeline, sound } = editorialFixture();
      if (current) {
        for (const [artifactId, content] of [["timeline", timeline], ["sound-edit", sound]] as const) {
          await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...TEST_ADDRESS, artifactId, type: artifactId, baseRevision: null, content: content as unknown as Json, author: OWNER, origin: "human_edit", summary: "Current cut" }, { clock });
        }
        await rederiveStudioEditDecision(db, TEST_ADDRESS, { clock });
      }
      const entries = stage === "cut" ? [["timeline", timeline], ["sound-edit", sound]] as const : [["sound-edit", sound]] as const;
      const documents = await Promise.all(entries.map(async ([artifactId, content]) => {
        const base = await readStudioArtifact(db, { ...TEST_ADDRESS, artifactId });
        return { artifactId, base: base ? { revision: base.revision.revision, digest: base.revision.digest } : null,
          content: await publishJsonValue(db, studioProductionScope(TEST_ADDRESS.accountId, TEST_ADDRESS.productionId), "studio-document", content as unknown as Json) };
      }));
      const candidateId = candidateFixture.candidateId;
      await db.transaction(async (tx) => {
        tx.set(agentCandidatePath(TEST_ADDRESS, candidateId), { ...candidateFixture, productionId: TEST_ADDRESS.productionId, stageId: stage, role: stage === "cut" ? "editor" : "sound-reviewer", documents });
        tx.set(agentCandidateHeadPath(TEST_ADDRESS, stage), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId });
      });
      const modules = STUDIO_STAGE_MODULES as unknown as Record<string, StudioStageModule>;
      const original = modules[stage]!;
      const requested: number[] = [];
      modules[stage] = { ...original, reviewSource: async (_rt, _address, requestedVersion) => { requested.push(requestedVersion); return null; } };
      try {
        const subject = { kind: "candidate" as const, candidateId };
        expect(await readStudioAgentReviewSource(rt, TEST_ADDRESS, { stageId: stage, subject, version: null }, "state")).toEqual({ kind: "waiting" });
        expect(requested).toEqual([version]);
        requested.length = 0;
        expect(await readStudioAgentReviewSource(rt, TEST_ADDRESS, { stageId: stage, subject, version: version + 1 }, "state")).toEqual({ kind: "waiting" });
        expect(requested).toEqual([]);
      } finally {
        modules[stage] = original;
      }
    });
  }
});
