import { describe, expect, test } from "bun:test";
import { validateCast } from "../../../core/src/studio/documents/cast.ts";
import type { StudioProjects } from "../../../core/src/studio/projects.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, StudioArtifactRefused, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { effectiveStudioArtifacts, loadStudioLayers, studioAssetVersionRefs } from "../../src/hosted/studio/effective.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { readStudioLayerArtifact, writeStudioLayerArtifacts, type StudioLayerWrite } from "../../src/hosted/studio/scope-store.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";

const accountId = "hierarchy-inheritance";
const actor = { kind: "person", accountId } as const;
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const franchise = "p_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const seasonA = "p_bbbbbbbbbbbbbbbbbbbbbbbbbb";
const seasonB = "p_cccccccccccccccccccccccccc";
const innerSeason = "p_dddddddddddddddddddddddddd";
const outer = "outer-series";
const inner = "inner-series";
const address = (productionId: string) => ({ accountId, productionId });
const projectLayer = (projectId: string) => ({ kind: "project" as const, projectId });
const bible = (seriesId: string): Json => ({ schemaVersion: 1, scope: "series", seriesId, elements: [] });
const episode = (seriesId: string, episodeNumber: number): Json => ({ schemaVersion: 1, scope: "episode", seriesId, episodeNumber, inheritance: episodeNumber === 1 ? { kind: "genesis" } : { kind: "locked", digest: `sha256:${"a".repeat(64)}` }, adds: ["el:work"], description: "An episode." });
const cast = (id: string, name: string): Json => ({ schemaVersion: 1, members: [{ role: "character", id, name, visualIdentity: "A worker in a jacket." }] });
const shared = (projectId: string, artifactId: string, type: "cast" | "series-state", content: Json): StudioLayerWrite => ({ lineage: { from: "human_input" }, layer: projectLayer(projectId), artifactId, type, baseRevision: null, content, author: actor, origin: "human_edit", summary: "Fixture" });

async function fixture() {
 const db = new MemoryStateDatabase();
 const node = (projectId: string, kind: StudioProjects["projects"][number]["kind"], title: string, parentId: string) => ({ projectId, kind, title, parentId, label: null, plannedEpisodes: null, createdAt: at, createdBy: actor });
 const projects: StudioProjects = {
  schemaVersion: 1,
  projects: [node(franchise, "franchise", "Franchise", "own"), node(outer, "series", "Outer series", franchise), node(seasonA, "season", "Season A", outer), node(seasonB, "season", "Season B", outer), node(inner, "series", "Inner series", outer), node(innerSeason, "season", "Inner season", inner)],
  placements: [
   { productionId: "episode-a", projectId: seasonA, placedAt: at, placedBy: actor },
   { productionId: "episode-b", projectId: seasonB, placedAt: at, placedBy: actor },
   { productionId: "episode-inner", projectId: innerSeason, placedAt: at, placedBy: actor },
  ],
 };
 await db.transaction(async (tx) => tx.create(studioProjectsPath(accountId), projects));
 for (const placement of projects.placements) {
  const production = address(placement.productionId);
  await commissionStudioProduction(db, { ...production, budgetLimitMicros: 0, policy: studioStarterPolicy(placement.productionId, actor, at) }, { clock });
  await db.transaction(async (tx) => tx.create(studioTitlePath(accountId, placement.productionId), { format: STUDIO_TITLE_FORMAT, title: placement.productionId }));
 }
 return db;
}
async function productionWrite(db: MemoryStateDatabase, productionId: string, artifactId: string, type: "cast" | "series-state", content: Json) {
 return writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address(productionId), artifactId, type, content, baseRevision: null, author: actor, origin: "human_edit", summary: "Fixture" }, { clock });
}
async function rejectsReason(promise: Promise<unknown>, reason: string) {
 try { await promise; throw new Error("write unexpectedly succeeded"); }
 catch (error) {
  expect(error).toBeInstanceOf(StudioArtifactRefused);
  expect((error as StudioArtifactRefused).failures.map((failure) => failure.reason)).toContain(reason);
 }
}

describe("project ancestry and continuity", () => {
 test("a franchise holds one cast key across its series and all descendant productions", async () => {
  const db = await fixture();
  await writeStudioLayerArtifacts(db, accountId, [shared(franchise, "cast", "cast", cast("worker", "Worker"))], { clock });
  await rejectsReason(writeStudioLayerArtifacts(db, accountId, [shared(outer, "cast", "cast", cast("worker", "Worker"))], { clock }), "Worker is set by Franchise. Change it there.");
  await rejectsReason(productionWrite(db, "episode-a", "cast", "cast", cast("worker", "Worker")), "Worker is set by Franchise. Change it there.");
  await writeStudioLayerArtifacts(db, accountId, [shared(seasonA, "cast", "cast", cast("season-worker", "Season worker"))], { clock });
  const layers = await loadStudioLayers(db, address("episode-a"));
  const result = effectiveStudioArtifacts([], layers);
  const effectiveCast = validateCast(result.artifacts.find((item) => item.artifactId === "cast")?.content);
  if (!effectiveCast.valid) throw new Error("effective cast did not validate");
  expect(effectiveCast.value.members.map((member) => member.id)).toEqual(["season-worker", "worker"]);
  const sources = result.sources.get("cast")!;
  expect(sources.flatMap((source) => studioAssetVersionRefs(source, "cast"))).toEqual([
   { projectId: franchise, type: "cast", key: "worker", version: 1 },
   { projectId: seasonA, type: "cast", key: "season-worker", version: 1 },
  ]);
  const innerLayers = await loadStudioLayers(db, address("episode-inner"));
  expect(innerLayers.shared.filter((item) => item.type === "cast").map((item) => item.layer.projectId)).toEqual([franchise]);
 });

 test("nested series use their own bible; episode numbers are unique across seasons", async () => {
  const db = await fixture();
  await writeStudioLayerArtifacts(db, accountId, [shared(outer, "series-state", "series-state", bible(outer)), shared(inner, "series-state", "series-state", bible(inner))], { clock });
  await rejectsReason(writeStudioLayerArtifacts(db, accountId, [shared(seasonA, "series-state", "series-state", bible(seasonA))], { clock }), "A series continuity document belongs to a series.");
  expect(await readStudioLayerArtifact(db, accountId, projectLayer(seasonA), "series-state")).toBeNull();
  await productionWrite(db, "episode-a", "series-state", "series-state", episode(outer, 1));
  await rejectsReason(productionWrite(db, "episode-b", "series-state", "series-state", episode(outer, 1)), "Outer series already has episode 1.");
  await rejectsReason(productionWrite(db, "episode-inner", "series-state", "series-state", episode(outer, 1)), "This episode belongs to Inner series. Its series continuity names that series.");
  await productionWrite(db, "episode-inner", "series-state", "series-state", episode(inner, 1));
  const layers = await loadStudioLayers(db, address("episode-inner"));
  expect(layers.series?.seriesId).toBe(inner);
  expect(layers.seriesState.map((item) => item.content)).toEqual([bible(inner)]);
  expect(await readStudioArtifact(db, { ...address("episode-b"), artifactId: "series-state" })).toBeNull();
  await productionWrite(db, "episode-b", "series-state", "series-state", episode(outer, 2));
  expect((await readStudioArtifact(db, { ...address("episode-b"), artifactId: "series-state" }))?.content).toEqual(episode(outer, 2));
  expect((await readStudioLayerArtifact(db, accountId, projectLayer(outer), "series-state", 1))?.content).toEqual(bible(outer));
 });
});
