import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import candidateFixture from "../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../packages/core/src/studio/agent-work.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { publishJsonValue } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { assembleAgentContext } from "../../../packages/pipeline/src/hosted/studio/agent-context.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../../packages/pipeline/src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { studioDigest, studioProductionScope } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioStageCall } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { graphStateOf } from "../../../packages/pipeline/src/hosted/studio/evaluation.ts";
import { studioArtifactCurrency } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { readStudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_STAGE_MODULES } from "../../../packages/pipeline/src/hosted/studio/stages/index.ts";
import type { StudioStageModule } from "../../../packages/pipeline/src/hosted/studio/stages/generic.ts";
import { makeEditorialFixture, EDITORIAL_LINE_IDS, EDITORIAL_SHOT_IDS } from "../proof/fixtures/editorial.ts";
import { seedEditorialProduction } from "../proof/fixtures/editorial-seed.ts";
import type { LaneStack } from "../proof/lanes.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { localStudioMediaRuntime } from "../server/media-runtime.ts";
import { testDeps } from "./support.ts";

describe("editorial candidate acceptance currency", () => {
  test("accepting the actual candidate records current qualified inputs for both cut documents", async () => {
    const dir = await mkdtemp(join(tmpdir(), "editorial-candidate-currency-"));
    const db = new MemoryStateDatabase();
    const deps = testDeps({ db });
    const media = localStudioMediaRuntime(deps);
    const stages = STUDIO_STAGE_MODULES as unknown as Record<string, StudioStageModule>;
    const original = stages.cut!;
    try {
      const fixture = await makeEditorialFixture(dir);
      const seed = await seedEditorialProduction({ local: { deps: { ...deps, media } }, accountId: "candidate-currency", productionId: "unused" } as unknown as LaneStack, fixture);
      const owner = { kind: "person" as const, accountId: seed.accountId };
      const rt = { ...studioRuntimeOf({ ...deps, media }), release: seed.release };
      const timeline = { schemaVersion: 1, fps: 30,
        items: EDITORIAL_SHOT_IDS.map((shotId) => ({ kind: "take", shotId, take: seed.takes[shotId], inFrame: 0, outFrame: 45 })),
        transitions: EDITORIAL_SHOT_IDS.slice(1).map((to, i) => {
          const from = EDITORIAL_SHOT_IDS[i];
          if (from === undefined) throw new Error("a transition has no preceding shot");
          return { from, to, method: "cut", frames: 0, audioRelation: "none" };
        }) };
      const sound = { schemaVersion: 2, duckRampFrames: 6, intentionalSilences: [], placements: Object.fromEntries(EDITORIAL_LINE_IDS.map((line, i) => {
        const shotId = EDITORIAL_SHOT_IDS[i];
        if (shotId === undefined) throw new Error(`line ${line} has no shot`);
        return [line, { kind: "voice", artifact: seed.voices[line], anchor: { shotId, offsetFrames: 0 }, sourceInFrame: 0,
          durationInFrames: 45, volume: 1, duckTo: 0.25, fadeInFrames: 0, fadeOutFrames: 0 }];
      })) };
      const candidateId = candidateFixture.candidateId;
      const instructionsDigest = studioDigest("candidate instructions");
      let work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: seed.productionId, stageId: "cut", role: "editor",
        kind: "make", startedBy: { ...workFixture.startedBy, stageId: "takes", person: owner }, state: "done", resultId: candidateId });
      stages.cut = { ...original, agentContext: async () => ({ kind: "cut-sheet", value: {} }) };
      await db.transaction(async (tx) => { tx.set(agentWorkPath(seed, work.workId), work); });
      const assembled = await assembleAgentContext(rt, seed, work);
      if (assembled.kind !== "ready") throw new Error(`cut context unavailable: ${assembled.detail}`);
      work = studioAgentWorkRecordSchema.parse({ ...work, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
      const scope = studioProductionScope(seed.accountId, seed.productionId);
      const documents = await Promise.all([{ artifactId: "timeline", value: timeline }, { artifactId: "sound-edit", value: sound }].map(async ({ artifactId, value }) => ({
        artifactId, base: null, content: await publishJsonValue(db, scope, "studio-document", value),
      })));
      const candidate = { ...candidateFixture, productionId: seed.productionId, stageId: "cut", role: "editor", workId: work.workId,
        documents, context: assembled.context, instructionsDigest, expectedEffects: ["The first cut is ready."] };
      await db.transaction(async (tx) => {
        tx.set(agentWorkPath(seed, work.workId), work);
        tx.set(agentCandidatePath(seed, candidateId), candidate);
        tx.set(agentCandidateHeadPath(seed, "cut"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId });
      });
      const view = await readStudioAgentCandidateView(rt, seed, { person: owner, candidateId });
      const options = { reads: { release: seed.release, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
      const page = await readStudioStageView(rt, seed, owner, "cut", options);
      await expect(studioStageCall(rt, seed, { person: owner, stageId: "cut", call: "accept", viewDigest: page.viewDigest,
        candidate: { candidateId, viewDigest: view.viewDigest } }, options)).rejects.toMatchObject({ code: "not_ready" });
      expect(page.call).toMatchObject({ kind: "decide", accept: { enabled: false } });
      const accepted = await acceptStudioAgentCandidate(rt, seed, { person: owner, candidateId, viewDigest: view.viewDigest });
      expect(accepted.revisions.map((item) => item.artifactId)).toEqual(["timeline", "sound-edit"]);
      const state = (await readStudioProductionView(db, seed, seed.release)).state;
      for (const artifactId of ["timeline", "sound-edit"]) {
        const currency = studioArtifactCurrency(graphStateOf(state), artifactId);
        expect(currency.recorded).not.toBeNull();
        expect(currency.current, currency.reasons.join("; ")).toBe(true);
      }
    } finally {
      stages.cut = original;
      await media.store.dispose?.();
      await rm(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
