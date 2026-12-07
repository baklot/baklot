import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { expect, test } from "bun:test";
import type { StudioAssetRef } from "../../../core/src/studio/asset-ref.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioEffectiveDocument } from "../../src/hosted/studio/effective.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { acceptStudioSharedProposal, readStudioAssetState, readStudioSharedCall } from "../../src/hosted/studio/shared-change.ts";
import { askStudioSharedChange, readStudioSharedWork, recordStudioSharedAgentOutput } from "../../src/hosted/studio/shared-work.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";

const accountId = "shared-work-reach";
const ids = ["reach-a", "reach-b"] as const;
const owner: StudioPerson = { kind: "person", accountId };
const seriesId = STUDIO_STARTER.series.seriesId;
const series = { kind: "project", projectId: seriesId } as const;
const address = (productionId: string) => ({ accountId, productionId });
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const original = STUDIO_STARTER.series.canon as { schemaVersion: 1; scope: "series"; entries: Json[] };
const MOTIF = "motif:tuesday-afternoon-light";
const motif: Json = { key: MOTIF, domain: "style", body: { description: "Afternoon light returns in every episode." } };
const allow = async (): Promise<void> => undefined;

/** Two starter productions placed under the same series, as the preview test seeds them. */
async function setup(): Promise<{ readonly db: MemoryStateDatabase; readonly rt: StudioRuntime }> {
  const db = new MemoryStateDatabase();
  for (const productionId of ids) {
    await seedStudioStarter(db, address(productionId), owner, { clock });
    await db.transaction(async (tx) => tx.create(studioTitlePath(accountId, productionId), { format: STUDIO_TITLE_FORMAT, title: productionId }));
    if (productionId === ids[0]) {
      const first = await readStudioArtifact(db, { ...address(productionId), artifactId: "series-state" });
      if (first === null || first.content === null || typeof first.content !== "object" || Array.isArray(first.content)) throw new Error("missing episode state");
      await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer: series, artifactId: "series-state/1", type: "series-state", baseRevision: null, content: first.content, author: owner, origin: "human_edit", summary: "Lock episode one" }], { clock });
      await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address(productionId), artifactId: "series-state", type: "series-state", baseRevision: first.pointer.revision, content: { ...first.content, episodeNumber: 2, inheritance: { kind: "locked", digest: first.pointer.digest } }, author: owner, origin: "human_edit", summary: "Make this the second episode" }, { clock });
    }
  }
  return { db, rt: { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, release: STUDIO_GATE_RELEASE() } };
}

test("a change the assistant makes for a note reaches every production under the series once the person accepts it", async () => {
  const { db, rt } = await setup();
  const asset: StudioAssetRef = { projectId: seriesId, type: "canon", key: "style" };
  const takes = async (productionId: string): Promise<boolean> => JSON.stringify((await readStudioEffectiveDocument(db, address(productionId), "canon"))?.content).includes(MOTIF);
  expect(await Promise.all(ids.map(takes))).toEqual([false, false]);

  const asked = await askStudioSharedChange(rt, accountId, owner, { asset, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest, body: "Add the afternoon light the series returns to." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  expect(asked.work.work).toMatchObject({ kind: "revise", role: "continuity", noteIds: [asked.noteId] });

  const content: Json = { schemaVersion: 1, scope: "project", entries: [...original.entries, motif] };
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, asked.work.work, { content, summary: "Add afternoon light.", answers: [{ noteId: asked.noteId, body: "Added the motif." }], clientId: "assistant" }, allow);
  expect(await Promise.all(ids.map(takes))).toEqual([false, false]);

  const call = await readStudioSharedCall(rt, accountId, asset);
  if (call === null) throw new Error("the proposal waits for the person's call");
  expect(call.proposalId).toBe(proposalId);
  expect(call.preview.blockers).toEqual([]);
  expect(call.preview.productions.map((item) => item.productionId)).toEqual([...ids]);

  await acceptStudioSharedProposal(rt, accountId, owner, { asset, proposalId, viewDigest: call.viewDigest, acceptDigest: call.acceptDigest });
  expect(await Promise.all(ids.map(takes))).toEqual([true, true]);
  expect(await readStudioSharedWork(rt.db, accountId, asset)).toEqual([]);
});
