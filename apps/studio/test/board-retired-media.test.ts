import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { syntheticPng } from "../../../packages/providers/test/wire-fakes/png.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { deriveStudioBoard } from "../../../packages/pipeline/src/hosted/studio/board.ts";
import { readStudioBoardIndex } from "../../../packages/pipeline/src/hosted/studio/board-index-record.ts";
import { loadStudioBindingState, recompileStudioPlan } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { createStudioProduction } from "../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioArtifactInputDigest } from "../../../packages/pipeline/src/hosted/studio/graph.ts";
import { f3Documents } from "../../../packages/pipeline/test/studio/fixtures/produce-production.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

for (const shared of [false, true]) {
  test(`a retired study's media ${shared ? "remains available when shared by a live study" : "is refused when no live study shares its digest"}`, async () => {
    const stack = await startChangeStack({ accounts: [LISTED] });
    try {
      const session = await signIn(stack, LISTED);
      const person = { kind: "person", accountId: session.accountId } as const;
      const rt = studioRuntimeOf(stack.deps);
      const { productionId } = await createStudioProduction(rt, { accountId: session.accountId, person, from: "brief", createToken: randomBytes(16).toString("hex"), title: "Retired studies", form: "film", medium: "picture", story: "scripted fiction", ask: "Show a room.", choice: { client: { projectId: "own" }, part: null } });
      const address = { accountId: session.accountId, productionId };
      for (const doc of f3Documents().filter((item) => item.artifactId !== "shot-contract/SH04")) {
        await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: doc.artifactId, type: doc.type, baseRevision: null, content: doc.content, author: person, origin: "human_edit", summary: "Local retirement fixture" });
      }
      if (!rt.media) throw new Error("local media store missing");
      let retiredDigest = "";
      for (const [position, shotId] of ["SH01", "SH02"].entries()) {
        const bytes = syntheticPng(position === 0 || shared ? 320 : 321, 180);
        const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => rt.media!.store.put({ ...address, unitId: `test-${shotId}`, operation: "fixture" }, bytes, "image/png"));
        if (position === 0) retiredDigest = stored.digest;
        const artifactId = `board-study/${shotId}`;
        const input = studioArtifactInputDigest(await loadStudioBindingState(rt.db, address), artifactId);
        const shot = await readStudioArtifact(rt.db, { ...address, artifactId: `shot-contract/${shotId}` });
        if (!input.ok || !shot) throw new Error("study input missing");
        await writeStudioArtifact(rt.db, { lineage: { from: "sources", refs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }] }, ...address, artifactId, type: "board-study", baseRevision: null, content: null, digest: stored.digest, author: { kind: "system", component: "fixture" }, origin: "transform", summary: "Fake study", inputs: [{ artifactId: shot.revision.artifactId, revision: shot.revision.revision, digest: shot.revision.digest }], inputDigest: input.digest });
      }
      await deriveStudioBoard(rt, address, null);
      const url = `/api/studio/productions/${encodeURIComponent(productionId)}/stages/storyboard/media/${retiredDigest.slice(7)}`;
      expect((await send(stack, "GET", url, { cookie: session.cookie })).status).toBe(200);
      const shot = await readStudioArtifact(rt.db, { ...address, artifactId: "shot-contract/SH01" });
      if (!shot?.content || typeof shot.content !== "object" || Array.isArray(shot.content)) throw new Error("shot missing");
      await writeStudioArtifact(rt.db, { lineage: { from: "human_input" }, ...address, artifactId: "shot-contract/SH01", type: "shot-contract", baseRevision: shot.pointer.revision, content: { ...shot.content, prohibitions: [{ kind: "generated_imagery", detail: "No generated imagery." }] }, author: person, origin: "human_edit", summary: "Prohibit generated imagery" });
      expect((await recompileStudioPlan(rt.db, address)).failures).toEqual([]);
      const board = await deriveStudioBoard(rt, address, null);
      if (!board) throw new Error("board retirement missing");
      const index = await readStudioBoardIndex(rt.db, address, board.revision, board.digest);
      expect(index?.retiredStudies.map((item) => item.study.digest)).toEqual([retiredDigest]);
      expect((await send(stack, "GET", url, { cookie: session.cookie })).status).toBe(shared ? 200 : 404);
    } finally { await stack.close(); }
  }, 120_000);
}
