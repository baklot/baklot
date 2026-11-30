import { describe, expect, test } from "bun:test";
import type { ArtifactType } from "../../../core/src/studio/common.ts";
import type { StudioLayer } from "../../../core/src/studio/shared-freeze.ts";
import type { StudioPointer, StudioRevision } from "../../../core/src/studio/revision.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { publishJsonValue, StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, writePreparedStudioArtifactRevisions } from "../../src/hosted/studio/artifact-store.ts";
import { studioDigest, studioReviewDecisionPath, studioReviewHeadPath, studioReviewVersionPath, studioReviewVersionStatePath, studioSubjectKey, type StudioArtifactIndex, type StudioArtifactSnapshot } from "../../src/hosted/studio/contract.ts";
import { effectiveStudioArtifacts, loadStudioLayers, readStudioEffectiveDocument, studioAssetVersionRefs, studioLayerConflicts, type StudioLayerOverride, type StudioLayerSnapshot, type StudioLayers } from "../../src/hosted/studio/effective.ts";
import { readStudioLayerArtifact, studioLayerArtifactIndexPath as sharedLayerIndexPath, studioLayerArtifactPointerPath as sharedLayerPointerPath, studioLayerStateScope as sharedLayerScope } from "../../src/hosted/studio/scope-store.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_REVIEW_HEAD_FORMAT, STUDIO_REVIEW_VERSION_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { placeStudioProduction } from "../../src/hosted/studio/projects.ts";
import { prepareStudioSharedFreeze, readCurrentStudioSharedFreeze, studioSharedFreezePath, writeStudioSharedFreeze } from "../../src/hosted/studio/shared-freeze.ts";
import { seedLegacyStarter } from "./fixtures/legacy-starter.ts";

const accountId = "assets-account";
const address = { accountId, productionId: "assets-production" };
const person = { kind: "person", accountId } as const;
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const client: StudioLayer = { kind: "project", projectId: "own" };
const series: StudioLayer = { kind: "project", projectId: "test-series" };
const placement = { productionId: address.productionId, projectId: "test-series", placedAt: at, placedBy: person };
const entry = (key: string, description = key): Json => ({ key, domain: "style", body: { description } });
const canon = (scope: "production" | "series" | "client", entries: Json[]): Json => ({ schemaVersion: 1, scope: scope === "production" ? scope : "project", entries });
const snapshot = (artifactId: string, type: ArtifactType, content: Json, revision = 1): StudioArtifactSnapshot => ({ artifactId, type, content, revision, digest: studioDigest(content), inputDigest: null });
const shared = (layer: StudioLayer, artifactId: string, type: ArtifactType, content: Json, revision = 1): StudioLayerSnapshot => ({ ...snapshot(artifactId, type, content, revision), layer });
const layers = (items: StudioLayerSnapshot[]): StudioLayers => ({ placement, chain: [{ projectId: "own", kind: "client", title: "Your own work", parentId: null, label: null, plannedEpisodes: null, createdAt: null, createdBy: null }, { projectId: "test-series", kind: "series", title: "Test series", parentId: "own", label: null, plannedEpisodes: null, createdAt: at, createdBy: person }], series: { seriesId: "test-series", kind: "series", title: "Test series" }, freeze: null, shared: items, seriesState: [] });

/** Writes the persisted layer layout that S3's layer store will produce. */
async function putLayer(db: StateDatabase, layer: StudioLayer, artifactId: string, type: ArtifactType, content: Json): Promise<StudioRevision> {
  const published = await publishJsonValue(db, sharedLayerScope(accountId, layer), "studio-document", content);
  const pointerPath = sharedLayerPointerPath(accountId, layer, artifactId);
  const indexPath = sharedLayerIndexPath(accountId, layer, type);
  return db.transaction(async (tx) => {
    const old = await tx.get<StudioPointer>(pointerPath);
    const index = await tx.get<StudioArtifactIndex>(indexPath);
    const revision = (old?.revision ?? 0) + 1;
    const record: StudioRevision = { artifactId, type, revision, digest: published.digest, parentRevision: old?.revision ?? null, baseDigest: old?.digest ?? null, schemaVersion: 1, createdAt: at, author: person, origin: "human_edit", summary: "Shared test document" };
    const pointer: StudioPointer = { schemaVersion: 1, artifactId, type, revision, digest: published.digest };
    const next: StudioArtifactIndex = { format: STUDIO_ARTIFACT_INDEX_FORMAT, type, entries: { ...(index?.entries ?? {}), [artifactId]: { revision, digest: published.digest } } };
    tx.create(`${pointerPath}/revisions/${String(revision).padStart(20, "0")}`, record);
    tx.set(pointerPath, pointer);
    tx.set(indexPath, next);
    return record;
  });
}

async function placed(db: StateDatabase, kind: "series" | "campaign" = "series"): Promise<StudioLayer> {
  const result = await placeStudioProduction(db, address, person, { client: { projectId: "own" }, part: { newProject: { parent: "client", kind, title: "A shared project" } } }, null, { clock });
  return { kind: "project", projectId: result.projectId };
}

const binding = {
  artifactDigest: studioDigest("artifact"), inputDigest: studioDigest("input"), rubricDigest: studioDigest("rubric"),
  configDigest: studioDigest("config"), controlDigest: studioDigest("control"), implementationDigest: studioDigest("implementation"),
};
function reviewVersion(version: number) {
  return { schemaVersion: 1, productionId: address.productionId, stage: "package", subject: { kind: "production" }, version, binding, eligibleReviewersByRole: { approver: [person] }, viewingDigests: [], workingDocumentsShown: [], policySnapshotVersion: 1, createdAt: at };
}
function reviewDecision(id: string, version: number, decision: "approve" | "reject", sequence: number) {
  return { schemaVersion: 1, id, version, digests: binding, actor: person, createdAt: at, committedSequence: sequence, subject: { kind: "production" }, stage: "package", policySnapshotVersion: 1, eligibilityAtDecision: { role: "approver", scope: "production", grantedAt: at }, credentialId: "test-key", challengeId: `challenge_${sequence}`, decision, ...(decision === "reject" ? { reason: "Not ready" } : {}) };
}
function reviewHead(version: number) {
  return { format: STUDIO_REVIEW_HEAD_FORMAT, productionId: address.productionId, sequence: version, nextVersion: version + 1, current: { [studioSubjectKey("package", { kind: "production" })]: version } };
}
function versionState(version: number, decisionIds: string[]) {
  return { format: STUDIO_REVIEW_VERSION_STATE_FORMAT, version, openedAtProductionRevision: 0, decisionIds };
}

async function approveAndFreeze(db: StateDatabase): Promise<void> {
  const prepared = await prepareStudioSharedFreeze(db, address);
  await db.transaction(async (tx) => {
    await writeStudioSharedFreeze(tx, prepared, "release_1", at);
    tx.set(studioReviewHeadPath(accountId, address.productionId), reviewHead(1));
    tx.set(studioReviewVersionPath(accountId, address.productionId, 1), reviewVersion(1));
    tx.set(studioReviewVersionStatePath(accountId, address.productionId, 1), versionState(1, ["release_1"]));
    tx.set(studioReviewDecisionPath(accountId, address.productionId, "release_1"), reviewDecision("release_1", 1, "approve", 1));
  });
}

describe("shared effective documents", () => {
  test("moving an unchanged canon entry from a production to its series preserves both content and digest", () => {
    const own = snapshot("canon", "canon", canon("production", [entry("style:one")]));
    const fromProduction = effectiveStudioArtifacts([own], layers([]));
    const fromSeries = effectiveStudioArtifacts([], layers([shared(series, "canon", "canon", canon("series", [entry("style:one")]), 4)]));
    const before = fromProduction.artifacts[0]!;
    const after = fromSeries.artifacts[0]!;
    expect(after.content).toEqual(before.content);
    expect(after.digest).toBe(before.digest);
    expect(after.digest).toBe(studioDigest(before.content));
    expect(after.revision).toBe(4);
    expect(fromSeries.sources.get("canon")?.[0]?.layer).toEqual(series);
  });

  test("a duplicate key or whole document in two layers is an integrity error", () => {
    const cases: { id: string; type: ArtifactType; clientContent: Json; ownContent: Json }[] = [
      { id: "canon", type: "canon", clientContent: canon("client", [entry("style:x")]), ownContent: canon("production", [entry("style:x")]) },
      { id: "cast", type: "cast", clientContent: { schemaVersion: 1, members: [{ id: "narrator", name: "Narrator" }] }, ownContent: { schemaVersion: 1, members: [{ id: "narrator", name: "Narrator" }] } },
      { id: "references", type: "references", clientContent: { schemaVersion: 1, entries: [{ id: "source" }] }, ownContent: { schemaVersion: 1, entries: [{ id: "source" }] } },
      { id: "direction-book", type: "direction-book", clientContent: { schemaVersion: 1, scope: "client" }, ownContent: { schemaVersion: 1, scope: "production" } },
    ];
    for (const row of cases) {
      expect(() => effectiveStudioArtifacts([snapshot(row.id, row.type, row.ownContent)], layers([shared(client, row.id, row.type, row.clientContent)]))).toThrow(StateValueIntegrityError);
    }
  });

  test("duplicate inherited keys are refused even when artifact ids differ", () => {
    const inherited = shared(series, "canon", "canon", canon("series", [entry("style:x")]));
    const local = snapshot("canon/local", "canon", canon("production", [entry("style:x")]));
    expect(() => effectiveStudioArtifacts([local], layers([inherited]))).toThrow(StateValueIntegrityError);
  });

  test("keyed documents merge by type across legacy artifact ids and retain their actual source ids", () => {
    const cases: { type: ArtifactType; collection: string; inherited: Json; local: Json; expected: Json }[] = [
      { type: "canon", collection: "entries", inherited: canon("series", [entry("style:a")]), local: canon("production", [entry("style:b")]), expected: canon("production", [entry("style:a"), entry("style:b")]) },
      { type: "cast", collection: "members", inherited: { schemaVersion: 1, members: [{ id: "a", name: "A" }] }, local: { schemaVersion: 1, members: [{ id: "b", name: "B" }] }, expected: { schemaVersion: 1, members: [{ id: "a", name: "A" }, { id: "b", name: "B" }] } },
      { type: "references", collection: "entries", inherited: { schemaVersion: 1, scope: "series", seriesId: "test-series", entries: [{ id: "a" }] }, local: { schemaVersion: 1, scope: "production", entries: [{ id: "b" }] }, expected: { schemaVersion: 1, scope: "production", entries: [{ id: "a" }, { id: "b" }] } },
    ];
    for (const row of cases) {
      const result = effectiveStudioArtifacts([snapshot(`${row.type}/local`, row.type, row.local)], layers([shared(series, row.type, row.type, row.inherited)]));
      expect(result.artifacts.map((item) => item.artifactId)).toEqual([row.type]);
      expect(result.artifacts[0]?.content).toEqual(row.expected);
      expect(result.sources.get(row.type)?.map((source) => source.artifactId)).toEqual([row.type, `${row.type}/local`]);
      expect((result.artifacts[0]?.content as Record<string, Json>)[row.collection]).toHaveLength(2);
    }
  });

  test("the stored effective reader detects duplicate keys in other production artifacts", async () => {
    const db = new MemoryStateDatabase();
    await seedLegacyStarter(db, address, clock);
    const original = await readStudioArtifact(db, { ...address, artifactId: "canon" });
    if (original?.content === null || original === null) throw new Error("missing starter canon");
    const duplicate = await prepareStudioArtifactWrite(db, { lineage: { from: "human_input" }, ...address, artifactId: "canon/local", type: "canon", baseRevision: null, content: original.content, author: person, origin: "human_edit", summary: "Legacy canon" });
    await db.transaction(async (tx) => { const revision = await prepareStudioArtifactRevision(tx, duplicate, at); writePreparedStudioArtifactRevisions(tx, [revision]); });
    await placed(db);
    await expect(readStudioEffectiveDocument(db, address, "canon")).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("the stored effective reader merges legacy local ids with inherited canon", async () => {
    const db = new MemoryStateDatabase();
    await seedLegacyStarter(db, address, clock);
    const original = await readStudioArtifact(db, { ...address, artifactId: "canon" });
    if (original?.content === null || original === null || typeof original.content !== "object" || Array.isArray(original.content) || !Array.isArray(original.content.entries)) throw new Error("missing starter canon");
    const local = await prepareStudioArtifactWrite(db, { lineage: { from: "human_input" }, ...address, artifactId: "canon/local", type: "canon", baseRevision: null, content: canon("production", [entry("style:local")]), author: person, origin: "human_edit", summary: "Legacy canon" });
    await db.transaction(async (tx) => { const revision = await prepareStudioArtifactRevision(tx, local, at); writePreparedStudioArtifactRevisions(tx, [revision]); });
    const layer = await placed(db);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:shared")]));
    const expected = [...original.content.entries, entry("style:local"), entry("style:shared")].sort((a, b) => {
      const left = (a as Record<string, Json>).key as string;
      const right = (b as Record<string, Json>).key as string;
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const canonical = await readStudioEffectiveDocument(db, address, "canon");
    const legacy = await readStudioEffectiveDocument(db, address, "canon/local");
    expect(canonical?.content).toEqual(canon("production", expected));
    expect(legacy?.content).toEqual(canonical?.content);
    expect(await readStudioEffectiveDocument(db, address, "canon/not-present")).toBeNull();
    expect(canonical?.sources.map((source) => source.artifactId)).toEqual(["canon", "canon", "canon/local"]);
  });

  test("singleton holders conflict across ids, but distinct products and idents stay independent", () => {
    const inherited = shared(client, "direction-book", "direction-book", { schemaVersion: 1, scope: "client" });
    const local = snapshot("direction-book/local", "direction-book", { schemaVersion: 1, scope: "production" });
    expect(() => effectiveStudioArtifacts([local], layers([inherited]))).toThrow(StateValueIntegrityError);
    const products = [
      shared(client, "product/one", "product", { schemaVersion: 1, scope: "client", id: "one", name: "One" }),
      shared(series, "product/two", "product", { schemaVersion: 1, scope: "campaign", id: "two", name: "Two" }),
      shared(client, "ident/one", "ident", { schemaVersion: 1, scope: "client", id: "one", name: "One" }),
      shared(series, "ident/two", "ident", { schemaVersion: 1, scope: "campaign", id: "two", name: "Two" }),
    ];
    expect(effectiveStudioArtifacts([], layers(products)).artifacts.map((item) => item.artifactId).sort()).toEqual(["ident/one", "ident/two", "product/one", "product/two"]);
  });

  test("sorts inherited entries, records each source and uses the production revision and input digest", () => {
    const own = { ...snapshot("canon", "canon", canon("production", [entry("style:z")]), 5), inputDigest: studioDigest("inputs") };
    const result = effectiveStudioArtifacts([own], layers([shared(client, "canon", "canon", canon("client", [entry("style:b")]), 2), shared(series, "canon", "canon", canon("series", [entry("style:a")]), 3)]));
    expect(result.artifacts[0]).toEqual({ artifactId: "canon", type: "canon", revision: 5, digest: studioDigest(canon("production", [entry("style:a"), entry("style:b"), entry("style:z")])), content: canon("production", [entry("style:a"), entry("style:b"), entry("style:z")]), inputDigest: studioDigest("inputs") });
    expect(result.sources.get("canon")?.map((source) => source.keys)).toEqual([["style:b"], ["style:a"], ["style:z"]]);
  });

  test("normalizes inherited references without losing entries and preserves client-only document scopes", () => {
    const references: Json = { schemaVersion: 1, scope: "series", seriesId: "test-series", entries: [{ id: "z" }, { id: "a" }] };
    const brand: Json = { schemaVersion: 1, scope: "client", name: "Brand" };
    const ident: Json = { schemaVersion: 1, scope: "campaign", id: "opening", name: "Opening" };
    const result = effectiveStudioArtifacts([], layers([shared(series, "references", "references", references), shared(client, "brand", "brand", brand), shared(series, "ident/opening", "ident", ident)]));
    expect(result.artifacts.find((item) => item.artifactId === "references")?.content).toEqual({ schemaVersion: 1, scope: "production", entries: [{ id: "a" }, { id: "z" }] });
    expect(result.artifacts.find((item) => item.artifactId === "brand")?.content).toEqual(brand);
    expect(result.artifacts.find((item) => item.artifactId === "ident/opening")?.content).toEqual(ident);
  });

  test("a campaign inherits only registered campaign and client types, not a series bible", async () => {
    const db = new MemoryStateDatabase();
    const campaign = await placed(db, "campaign");
    await putLayer(db, campaign, "canon", "canon", { schemaVersion: 1, scope: "project", entries: [entry("style:campaign")] });
    await putLayer(db, campaign, "series-state", "series-state", { schemaVersion: 1, scope: "series", seriesId: campaign.projectId, elements: [] });
    const loaded = await loadStudioLayers(db, address);
    expect(loaded.series).toBeNull();
    expect(loaded.shared.map((item) => item.artifactId)).toEqual(["canon"]);
    expect(loaded.seriesState).toEqual([]);
    expect((await readStudioEffectiveDocument(db, address, "canon"))?.content).toEqual(canon("production", [entry("style:campaign")]));
  });

  test("a never-placed legacy production reads its own document without changing its content or digest", async () => {
    const db = new MemoryStateDatabase();
    await seedLegacyStarter(db, address, clock);
    const own = await readStudioArtifact(db, { ...address, artifactId: "canon" });
    const effective = await readStudioEffectiveDocument(db, address, "canon");
    expect(own).not.toBeNull();
    expect(effective?.content).toEqual(own!.content);
    expect(effective?.digest).toBe(own!.revision.digest);
    expect(effective?.revision).toBe(own!.revision.revision);
    expect((await loadStudioLayers(db, address)).placement).toBeNull();
  });

  test("reads inherited documents and applies a layer override exactly once", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:old")]));
    const read = await readStudioEffectiveDocument(db, address, "canon");
    expect(read?.content).toEqual(canon("production", [entry("style:old")]));
    expect(read?.sources[0]?.layer).toEqual(layer);
    const override: StudioLayerOverride = { writes: [{ layer, artifactId: "canon", type: "canon", content: canon("series", [entry("style:new")]) }] };
    const loaded = await loadStudioLayers(db, address, override);
    const result = effectiveStudioArtifacts([], loaded, override);
    expect(result.artifacts[0]?.content).toEqual(canon("production", [entry("style:new")]));
    expect(result.sources.get("canon")?.[0]?.revision).toBe(2);
    expect((await readStudioEffectiveDocument(db, address, "canon"))?.content).toEqual(canon("production", [entry("style:old")]));
  });

  test("owned version references name the layer, asset domain and immutable revision", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    const original = canon("series", [entry("style:old"), { key: "rule:one", domain: "rule", body: { description: "Rule" } }]);
    await putLayer(db, layer, "canon", "canon", original);
    const effective = await readStudioEffectiveDocument(db, address, "canon");
    const source = effective?.sources[0];
    if (source === undefined) throw new Error("missing canon source");
    expect(studioAssetVersionRefs(source, "canon")).toEqual([
      { projectId: layer.projectId, type: "canon", key: "rule", version: 1 },
      { projectId: layer.projectId, type: "canon", key: "style", version: 1 },
    ]);
    expect(studioAssetVersionRefs({ ...source, layer: { kind: "production", productionId: address.productionId } }, "canon")).toEqual([]);
    const { domains: _domains, ...withoutDomains } = source;
    expect(studioAssetVersionRefs(withoutDomains, "canon")).toEqual([]);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:new")]));
    expect((await readStudioLayerArtifact(db, accountId, layer, "canon", 1))?.content).toEqual(original);
    expect((await readStudioLayerArtifact(db, accountId, layer, "canon", 2))?.content).not.toEqual(original);
  });

  test("whole assets and an explicitly bound intro retain their owning version", () => {
    const base = { layer: series, revision: 3, digest: studioDigest("shared") };
    expect(studioAssetVersionRefs({ ...base, artifactId: "product/lamp", keys: "whole" }, "product")).toEqual([{ projectId: "test-series", type: "product", key: "lamp", version: 3 }]);
    expect(studioAssetVersionRefs({ ...base, artifactId: "references", keys: ["source-one"] }, "references")).toEqual([{ projectId: "test-series", type: "references", key: "references", version: 3 }]);
    expect(studioAssetVersionRefs({ ...base, artifactId: "series-state", keys: ["intro"] }, "series-state")).toEqual([{ projectId: "test-series", type: "series-state", key: "intro", version: 3 }]);
    expect(studioAssetVersionRefs({ ...base, artifactId: "series-state", keys: "whole" }, "series-state")).toEqual([]);
    expect(studioAssetVersionRefs({ ...base, artifactId: "product/other", keys: "whole" }, "ident")).toEqual([]);
  });

  test("a series bible override stays in series state when effective documents are recomputed", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    const bible: Json = { schemaVersion: 1, scope: "series", seriesId: layer.projectId, elements: [] };
    const next: Json = { ...bible as Record<string, Json>, elements: [{ key: "theme:one", role: "fixed", description: "Keep this" }] };
    await putLayer(db, layer, "series-state", "series-state", bible);
    const override: StudioLayerOverride = { writes: [{ layer, artifactId: "series-state", type: "series-state", content: next }] };
    const loaded = await loadStudioLayers(db, address, override);
    expect(loaded.seriesState[0]?.content).toEqual(next);
    expect(effectiveStudioArtifacts([], loaded, override).artifacts).toEqual([]);
  });

  test("rejects duplicate layer overrides even when their object property order differs", () => {
    const content = canon("series", [entry("style:new")]);
    const override: StudioLayerOverride = {
      writes: [
        { layer: { kind: "project", projectId: "test-series" }, artifactId: "canon", type: "canon", content },
        { layer: { projectId: "test-series", kind: "project" }, artifactId: "canon", type: "canon", content },
      ]
    };
    expect(() => effectiveStudioArtifacts([], layers([]), override)).toThrow(StateValueIntegrityError);
  });

  test("reports each inherited key with its owning layer", () => {
    const failures = studioLayerConflicts("canon", canon("production", [entry("style:a"), entry("style:b")]), { kind: "production", productionId: address.productionId }, [shared(series, "canon", "canon", canon("series", [entry("style:b")])), shared(client, "canon", "canon", canon("client", [entry("style:a")]))], new Map([["own", "your own work"], ["test-series", "Test series"]]));
    expect(failures).toEqual([{ field: "/entries/style:b", reason: "style:b is set by Test series. Change it there." }, { field: "/entries/style:a", reason: "style:a is set by your own work. Change it there." }]);
  });
});

describe("shared release freeze", () => {
  test("a current approval reads frozen versions and a voided release reads current versions", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    const old = canon("series", [entry("style:one", "original")]);
    const next = canon("series", [entry("style:one", "revised")]);
    const oldBible: Json = { schemaVersion: 1, scope: "series", seriesId: layer.projectId, elements: [] };
    const newBible: Json = { ...oldBible as Record<string, Json>, elements: [{ key: "theme:one", role: "fixed", description: "Keep this" }] };
    await putLayer(db, layer, "canon", "canon", old);
    await putLayer(db, layer, "series-state", "series-state", oldBible);
    await approveAndFreeze(db);
    expect((await readCurrentStudioSharedFreeze(db, address))?.decisionId).toBe("release_1");
    await putLayer(db, layer, "canon", "canon", next);
    await putLayer(db, layer, "series-state", "series-state", newBible);
    await putLayer(db, layer, "cast", "cast", { schemaVersion: 1, members: [{ id: "late" }] });
    const frozen = await readStudioEffectiveDocument(db, address, "canon");
    expect(frozen?.content).toEqual(canon("production", [entry("style:one", "original")]));
    if (frozen === null) throw new Error("missing frozen canon");
    expect(frozen.sources.flatMap((source) => studioAssetVersionRefs(source, "canon"))).toEqual([{ projectId: layer.projectId, type: "canon", key: "style", version: 1 }]);
    expect(await readStudioEffectiveDocument(db, address, "cast")).toBeNull();
    expect((await loadStudioLayers(db, address)).seriesState[0]?.content).toEqual(oldBible);
    await db.transaction(async (tx) => {
      tx.set(studioReviewHeadPath(accountId, address.productionId), reviewHead(2));
      tx.set(studioReviewVersionPath(accountId, address.productionId, 2), reviewVersion(2));
      tx.set(studioReviewVersionStatePath(accountId, address.productionId, 2), versionState(2, []));
    });
    expect(await readCurrentStudioSharedFreeze(db, address)).toBeNull();
    expect((await readStudioEffectiveDocument(db, address, "canon"))?.content).toEqual(canon("production", [entry("style:one", "revised")]));
    expect((await readStudioEffectiveDocument(db, address, "cast"))?.content).toEqual({ schemaVersion: 1, members: [{ id: "late" }] });
    expect((await loadStudioLayers(db, address)).seriesState[0]?.content).toEqual(newBible);
  });

  test("a release committed during a freeze read cannot make the active freeze disappear", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:one")]));
    await approveAndFreeze(db);
    const freezePath = studioSharedFreezePath(address);
    const first = await db.get<Record<string, unknown>>(freezePath);
    expect(first).not.toBeNull();
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let intercepted = false;
    async function readWithPause<T>(get: (path: string) => Promise<T | null>, path: string): Promise<T | null> {
      const value = await get(path);
      if (path === freezePath && !intercepted) {
        intercepted = true;
        paused.resolve();
        await resume.promise;
      }
      return value;
    }
    const interleaved: StateDatabase = {
      get: <T>(path: string) => readWithPause<T>(db.get.bind(db), path),
      listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => {
        const wrapped = {
          get: <V>(path: string) => readWithPause<V>(tx.get.bind(tx), path),
          create: tx.create.bind(tx),
          set: tx.set.bind(tx),
          delete: (path: string) => {
            const remove = (tx as StateTransaction & { delete?: (path: string) => void }).delete;
            if (remove === undefined) throw new Error("transaction does not support delete");
            remove.call(tx, path);
          },
        };
        return body(wrapped);
      }),
    };
    const reading = readCurrentStudioSharedFreeze(interleaved, address);
    await paused.promise;
    const release = db.transaction(async (tx) => {
      tx.set(freezePath, { ...first!, decisionId: "release_2" });
      tx.set(studioReviewHeadPath(accountId, address.productionId), reviewHead(2));
      tx.set(studioReviewVersionPath(accountId, address.productionId, 2), reviewVersion(2));
      tx.set(studioReviewVersionStatePath(accountId, address.productionId, 2), versionState(2, ["release_2"]));
      tx.set(studioReviewDecisionPath(accountId, address.productionId, "release_2"), reviewDecision("release_2", 2, "approve", 2));
    });
    resume.resolve();
    const result = await reading;
    await release;
    expect(result === null ? null : result.decisionId === "release_1" || result.decisionId === "release_2").toBe(true);
    expect((await readCurrentStudioSharedFreeze(db, address))?.decisionId).toBe("release_2");
  });

  test("a later rejection on the same review supersedes the frozen approval", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:one")]));
    await approveAndFreeze(db);
    await db.transaction(async (tx) => {
      tx.set(studioReviewVersionStatePath(accountId, address.productionId, 1), versionState(1, ["release_1", "reject_2"]));
      tx.set(studioReviewDecisionPath(accountId, address.productionId, "reject_2"), reviewDecision("reject_2", 1, "reject", 2));
    });
    expect(await readCurrentStudioSharedFreeze(db, address)).toBeNull();
  });

  test("a moved shared pointer refuses the release transaction", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:one")]));
    const prepared = await prepareStudioSharedFreeze(db, address);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:two")]));
    await expect(db.transaction((tx) => writeStudioSharedFreeze(tx, prepared, "release_1", at))).rejects.toBeInstanceOf(StateConflict);
    expect(await db.get(studioSharedFreezePath(address))).toBeNull();
  });

  test("a newly added shared artifact also refuses the release transaction", async () => {
    const db = new MemoryStateDatabase();
    const layer = await placed(db);
    const prepared = await prepareStudioSharedFreeze(db, address);
    await putLayer(db, layer, "canon", "canon", canon("series", [entry("style:new")]));
    await expect(db.transaction((tx) => writeStudioSharedFreeze(tx, prepared, "release_1", at))).rejects.toBeInstanceOf(StateConflict);
    expect(await db.get(studioSharedFreezePath(address))).toBeNull();
  });
});
