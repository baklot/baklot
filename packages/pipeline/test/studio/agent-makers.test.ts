import { describe, expect, test } from "bun:test";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import proposalFixture from "../../../../contracts/studio/change-proposal/valid-proposed-connected-agent.json";
import requestFixture from "../../../../contracts/studio/change-proposal/valid-request-field.json";
import { studioAgentCandidateSchema } from "../../../core/src/studio/agent-work.ts";
import type { StudioAgentCharter } from "../../../core/src/studio/agent-charter.ts";
import { studioRevisionSchema, type StudioRevision } from "../../../core/src/studio/revision.ts";
import { studioProjectsSchema } from "../../../core/src/studio/projects.ts";
import { sharedProposalDecisionSchema, sharedProposalSchema, type SharedProposal } from "../../../core/src/studio/shared-proposal.ts";
import { StateConflict } from "../../src/hosted/production-state.ts";
import { StateValueIntegrityError } from "../../src/hosted/state-values.ts";
import { agentCandidatePath } from "../../src/hosted/studio/agent-records.ts";
import { agentRowMakers, agentRowsMakers, type StudioAgentMakers, type StudioMakerRow } from "../../src/hosted/studio/agent-makers.ts";
import { studioArtifactRevisionPath, studioDigest, studioProposalPath } from "../../src/hosted/studio/contract.ts";
import type { StudioReader } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_PROPOSAL_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioLayerArtifactRevisionPath, studioLayerRoot, type StudioLayer, type StudioWriteLayer } from "../../src/hosted/studio/scope-store.ts";
import { studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { proposalPath } from "../../src/hosted/studio/shared-change.ts";

const accountId = "maker-owner";
const series = { kind: "project", projectId: "shared-series" } as const;
const client = { kind: "project", projectId: "own" } as const;
const brand = { kind: "project", projectId: `p_${"b".repeat(26)}` } as const;
const unrelated = { kind: "project", projectId: `p_${"c".repeat(26)}` } as const;
const person = { kind: "person", accountId } as const;
const at = "2026-11-16T12:00:00.000Z";
const candidateId = `cand_${"2".repeat(32)}`;
const proposalId = (n: number) => `prop_${n.toString(16).padStart(32, "0")}`;
const digest = (n: number) => studioDigest({ n });
const production = (productionId: string) => ({ kind: "production" as const, productionId });
const address = (productionId: string) => ({ accountId, productionId });

class RecordingReader implements StudioReader {
  readonly documents = new Map<string, unknown>();
  readonly reads: string[] = [];
  async get<T>(path: string): Promise<T | null> {
    this.reads.push(path);
    const value = this.documents.get(path) ?? null;
    return value as T | null;
  }
}

function revision(number: number, changes: Record<string, unknown> = {}): StudioRevision {
  return studioRevisionSchema.parse({
    artifactId: "canon", type: "canon", revision: number, digest: digest(number),
    parentRevision: number === 1 ? null : number - 1, baseDigest: number === 1 ? null : digest(number - 1),
    schemaVersion: 1, createdAt: at, author: person, origin: "human_edit", summary: "A revision", ...changes,
  });
}

function saveRevision(reader: RecordingReader, layer: StudioWriteLayer, value: StudioRevision): StudioMakerRow {
  const path = layer.kind === "production"
    ? studioArtifactRevisionPath(accountId, layer.productionId, value.artifactId, value.revision)
    : studioLayerArtifactRevisionPath(accountId, layer, value.artifactId, value.revision);
  reader.documents.set(path, value);
  return { layer, artifactId: value.artifactId, revision: value.revision, digest: value.digest };
}

function saveCandidate(reader: RecordingReader, productionId: string, role: StudioAgentCharter["role"], id = candidateId) {
  const candidate = studioAgentCandidateSchema.parse({
    ...candidateFixture, candidateId: id, productionId, role, state: "accepted",
    documents: [{ ...candidateFixture.documents[0], artifactId: "canon" }],
  });
  reader.documents.set(agentCandidatePath(address(productionId), id), candidate);
  return candidate;
}

function saveAgentRevision(reader: RecordingReader, productionId: string, number: number, role: StudioAgentCharter["role"], id = candidateId): StudioMakerRow {
  saveCandidate(reader, productionId, role, id);
  return saveRevision(reader, production(productionId), revision(number, { origin: "agent_proposal", proposalId: id }));
}

function savePlacement(reader: RecordingReader, productionIds: readonly string[]): void {
  reader.documents.set(studioProjectsPath(accountId), studioProjectsSchema.parse({
    schemaVersion: 1,
    projects: [
      { projectId: brand.projectId, kind: "brand", title: "Brand", label: null, parentId: "own", plannedEpisodes: null, createdAt: at, createdBy: person },
      { projectId: series.projectId, kind: "series", title: "Series", label: null, parentId: brand.projectId, plannedEpisodes: 10, createdAt: at, createdBy: person },
      { projectId: unrelated.projectId, kind: "brand", title: "Unrelated", label: null, parentId: "own", plannedEpisodes: null, createdAt: at, createdBy: person },
    ],
    placements: [...productionIds].sort().map((productionId) => ({ productionId, projectId: series.projectId, placedAt: at, placedBy: person })),
  }));
}

function sharedWrite(layer: StudioWriteLayer, before: { revision: number; digest: string } | null, after: string): SharedProposal["writes"][number] {
  return { layer, artifactId: "canon", type: "canon", baseRevision: before?.revision ?? null, baseDigest: before?.digest ?? null, after };
}

function saveShared(reader: RecordingReader, owner: StudioLayer, id: string, maker: SharedProposal["maker"], writes: SharedProposal["writes"]): SharedProposal {
  const proposal = sharedProposalSchema.parse({
    schemaVersion: 1, proposalId: id,
    asset: { projectId: owner.projectId, type: "canon", key: "style" },
    maker, summary: "Change the canon", writes, request: null, createdAt: at,
  });
  const decided = sharedProposalDecisionSchema.parse({
    schemaVersion: 1, proposalId: id, outcome: "accepted", actor: person, at,
    revisions: writes.map((write) => ({
      layer: write.layer, artifactId: write.artifactId, revision: (write.baseRevision ?? 0) + 1,
      digest: "after" in write ? write.after : studioDigest(null),
    })),
    noteIds: [],
  });
  const root = studioLayerRoot(accountId, owner);
  reader.documents.set(proposalPath(root, id), proposal);
  reader.documents.set(`${root}/sharedProposalDecisions/${id}`, decided);
  return proposal;
}

function savePersonProposal(reader: RecordingReader, productionId: string, id: string, baseDigest: string): void {
  const target = { artifactId: "canon", baseRevision: 1, baseDigest };
  const request = { ...requestFixture, productionId, target, author: person };
  const proposal = { ...proposalFixture, proposalId: id, requestId: request.requestId, target };
  reader.documents.set(studioProposalPath(accountId, productionId, id), {
    format: STUDIO_PROPOSAL_FORMAT, request, proposal, validation: { ok: true },
    context: { items: [], digest: digest(99) }, createdAt: at, operationIds: [],
  });
}

function migrationCopy(source: StudioMakerRow, copied = true): StudioRevision {
  const ref = { artifactId: source.artifactId, revision: source.revision, digest: source.digest };
  return revision(1, {
    author: { kind: "system", component: "studio.scope-migration" }, origin: "transform", inputs: [ref], inputDigest: studioDigest([ref]),
    ...(copied && source.layer.kind === "production" ? { copiedFrom: { productionId: source.layer.productionId, ...ref } } : {}),
  });
}

describe("agent maker provenance", () => {
  test("M1: a migration copy follows the exact source production revision and fences its accepted candidate", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 3, "fact-checker");
    const candidate = reader.documents.get(agentCandidatePath(address("episode-a"), candidateId));
    const copied = saveRevision(reader, series, migrationCopy(source));

    const result = await agentRowMakers(reader, accountId, copied);
    expect(result.roles).toEqual(new Set(["fact-checker"]));
    expect(result.unknown).toBeNull();
    expect(result.fences).toEqual(new Map([[agentCandidatePath(address("episode-a"), candidateId), studioDigest(candidate)]]));
    expect(reader.reads.filter((path) => path.includes("/artifacts/") && path.includes("/revisions/")))
      .toEqual([studioArtifactRevisionPath(accountId, "episode-a", "canon", 3)]);
  });

  test("M2: an old shared transform without a recorded copy source remains unknown", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 3, "fact-checker");
    const copied = saveRevision(reader, series, migrationCopy(source, false));
    const result = await agentRowMakers(reader, accountId, copied);
    expect(result.roles).toEqual(new Set());
    expect(result.unknown).toBe("copy source not recorded");
    expect(result.fences.size).toBe(0);
    expect(reader.reads).not.toContain(studioArtifactRevisionPath(accountId, "episode-a", "canon", 3));
  });

  test("M3: copiedFrom refuses missing or wrong source revisions and a wrong digest in an already memoized row", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 3, "fact-checker");
    const wrong = { ...source, digest: digest(77) };
    const copied = saveRevision(reader, series, migrationCopy(wrong));
    await expect(agentRowMakers(reader, accountId, copied)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.delete(studioArtifactRevisionPath(accountId, "episode-a", "canon", 3));
    await expect(agentRowMakers(reader, accountId, copied)).rejects.toBeInstanceOf(StateValueIntegrityError);
    saveAgentRevision(reader, "episode-a", 3, "fact-checker");
    await expect(agentRowsMakers(reader, accountId, [source, wrong])).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("M4: the same prop id is resolved by root, and a collision or missing record is refused", async () => {
    const id = proposalId(4);
    const reader = new RecordingReader();
    const layer = production("episode-a");
    const value = revision(2, { origin: "change_request", proposalId: id });
    const row = saveRevision(reader, layer, value);
    savePlacement(reader, [layer.productionId]);
    const write = sharedWrite(layer, { revision: 1, digest: value.baseDigest! }, value.digest);
    const agent = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
    const root = studioLayerRoot(accountId, series);
    saveShared(reader, series, id, agent, [write]);
    expect((await agentRowMakers(reader, accountId, row)).roles).toEqual(new Set(["fact-checker"]));

    savePersonProposal(reader, layer.productionId, id, value.baseDigest!);
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.delete(proposalPath(root, id));
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.delete(`${root}/sharedProposalDecisions/${id}`);
    expect((await agentRowMakers(reader, accountId, row)).roles).toEqual(new Set());
    reader.documents.delete(studioProposalPath(accountId, layer.productionId, id));
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("maker provenance searches the exact project chain and fences its placement", async () => {
    const reader = new RecordingReader(), id = proposalId(44), layer = production("episode-a");
    const value = revision(2, { origin: "change_request", proposalId: id });
    const row = saveRevision(reader, layer, value);
    savePlacement(reader, [layer.productionId]);
    const write = sharedWrite(layer, { revision: 1, digest: value.baseDigest! }, value.digest);
    const maker = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
    saveShared(reader, brand, id, maker, [write]);
    const result = await agentRowMakers(reader, accountId, row);
    expect(result.roles).toEqual(new Set(["fact-checker"]));
    expect(result.fences.get(studioProjectsPath(accountId))).toBe(studioDigest(reader.documents.get(studioProjectsPath(accountId))));
    const root = studioLayerRoot(accountId, brand);
    reader.documents.delete(proposalPath(root, id));
    reader.documents.delete(`${root}/sharedProposalDecisions/${id}`);
    saveShared(reader, unrelated, id, maker, [write]);
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("M5: a share-up unions its prior shared maker and every production write base", async () => {
    const reader = new RecordingReader();
    const a = saveAgentRevision(reader, "episode-a", 1, "producer");
    const b = saveAgentRevision(reader, "episode-b", 1, "fact-checker");
    const priorId = proposalId(5);
    const priorRevision = revision(1, { origin: "change_request", proposalId: priorId, digest: digest(10) });
    const prior = saveRevision(reader, series, priorRevision);
    saveShared(reader, series, priorId, { kind: "agent", role: "story-editor", executor: "hosted", model: null, clientId: null }, [sharedWrite(series, null, prior.digest)]);

    const id = proposalId(6);
    const nextRevision = revision(2, { origin: "change_request", proposalId: id, baseDigest: prior.digest, digest: digest(11) });
    const next = saveRevision(reader, series, nextRevision);
    const writes = [sharedWrite(series, prior, next.digest), sharedWrite(a.layer, a, digest(12)), sharedWrite(b.layer, b, digest(13))];
    saveShared(reader, series, id, { kind: "system", component: "studio.share" }, writes);
    const result = await agentRowMakers(reader, accountId, next);
    expect(result.roles).toEqual(new Set(["story-editor", "producer", "fact-checker"]));
    expect(result.unknown).toBeNull();
    expect(result.fences).toEqual(new Map([
      [agentCandidatePath(address("episode-a"), candidateId), studioDigest(reader.documents.get(agentCandidatePath(address("episode-a"), candidateId)))],
      [agentCandidatePath(address("episode-b"), candidateId), studioDigest(reader.documents.get(agentCandidatePath(address("episode-b"), candidateId)))],
    ]));

    saveShared(reader, series, id, { kind: "system", component: "studio.share" }, [writes[0]!, sharedWrite(a.layer, { ...a, digest: digest(80) }, digest(12)), writes[2]!]);
    await expect(agentRowMakers(reader, accountId, next)).rejects.toBeInstanceOf(StateValueIntegrityError);

    saveShared(reader, series, id, { kind: "system", component: "studio.share" }, [writes[0]!]);
    await expect(agentRowMakers(reader, accountId, next)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("M6: migration residual and shared remainder retain their parent, but a compile has no maker", async () => {
    const reader = new RecordingReader();
    const parent = saveAgentRevision(reader, "episode-a", 1, "fact-checker");
    const migration = saveRevision(reader, parent.layer, revision(2, {
      author: { kind: "system", component: "studio.scope-migration" }, origin: "transform", inputs: [{ artifactId: parent.artifactId, revision: parent.revision, digest: parent.digest }], inputDigest: digest(40),
    }));
    expect((await agentRowMakers(reader, accountId, migration)).roles).toEqual(new Set(["fact-checker"]));

    const id = proposalId(7);
    const remainderRevision = revision(2, { origin: "change_request", proposalId: id });
    const remainder = saveRevision(reader, parent.layer, remainderRevision);
    savePlacement(reader, ["episode-a"]);
    saveShared(reader, series, id, { kind: "system", component: "studio.share" }, [sharedWrite(series, null, digest(41)), sharedWrite(parent.layer, parent, remainder.digest)]);
    expect((await agentRowMakers(reader, accountId, remainder)).roles).toEqual(new Set(["fact-checker"]));

    const compiled = saveRevision(reader, production("episode-b"), revision(1, {
      artifactId: "production-plan", type: "production-plan", author: { kind: "system", component: "studio.compile" }, origin: "transform", inputs: [], inputDigest: digest(42),
    }));
    const result = await agentRowMakers(reader, accountId, compiled);
    expect(result.roles.size).toBe(0); expect(result.unknown).toBeNull(); expect(result.fences.size).toBe(0);
  });

  test("M7: shared chains and repeated source rows read each immutable revision path once", async () => {
    const reader = new RecordingReader();
    const parent = saveAgentRevision(reader, "episode-a", 1, "producer");
    const residual = saveRevision(reader, parent.layer, revision(2, {
      author: { kind: "system", component: "studio.scope-migration" }, origin: "transform", inputs: [{ artifactId: "canon", revision: 1, digest: parent.digest }], inputDigest: digest(50),
    }));
    const copy = saveRevision(reader, series, migrationCopy(residual));
    const result = await agentRowsMakers(reader, accountId, [copy, residual, copy, parent]);
    expect(result.roles).toEqual(new Set(["producer"]));
    for (const row of [copy, residual, parent]) {
      const path = row.layer.kind === "production" ? studioArtifactRevisionPath(accountId, row.layer.productionId, row.artifactId, row.revision) : studioLayerArtifactRevisionPath(accountId, row.layer, row.artifactId, row.revision);
      expect(reader.reads.filter((item) => item === path)).toHaveLength(1);
    }
  });

  test("unknowns survive unions and the first unknown is returned without hiding known makers", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 1, "producer");
    const oldSeries = saveRevision(reader, series, migrationCopy(source, false));
    const oldClient = saveRevision(reader, client, migrationCopy(source, false));
    const result = await agentRowsMakers(reader, accountId, [oldSeries, source, oldClient]);
    expect(result.unknown).toBe("copy source not recorded");
    expect(result.roles).toEqual(new Set(["producer"]));
    expect(result.fences.size).toBe(1);
  });

  test("a share-up propagates an unknown parent as well as known production makers", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 1, "fact-checker");
    const previous = saveRevision(reader, series, migrationCopy(source, false));
    const id = proposalId(10);
    const next = saveRevision(reader, series, revision(2, { origin: "change_request", proposalId: id, baseDigest: previous.digest }));
    saveShared(reader, series, id, { kind: "system", component: "studio.share" }, [
      sharedWrite(series, previous, next.digest), sharedWrite(source.layer, source, digest(95)),
    ]);
    const makers = await agentRowMakers(reader, accountId, next);
    expect(makers.unknown).toBe("copy source not recorded");
    expect(makers.roles).toEqual(new Set(["fact-checker"]));
    expect(makers.fences.size).toBe(1);
  });

  test("shared proposals require valid roles, an accepted exact decision, and the correct owner root", async () => {
    const reader = new RecordingReader();
    const id = proposalId(8);
    const stored = revision(1, { origin: "change_request", proposalId: id });
    const row = saveRevision(reader, series, stored);
    const proposal = saveShared(reader, series, id, { kind: "agent", role: "fact-checker", executor: "hosted", model: null, clientId: null }, [sharedWrite(series, null, row.digest)]);
    const root = studioLayerRoot(accountId, series);
    const decisionPath = `${root}/sharedProposalDecisions/${id}`;
    const decision = reader.documents.get(decisionPath);
    expect((await agentRowMakers(reader, accountId, row)).roles).toEqual(new Set(["fact-checker"]));
    reader.documents.set(proposalPath(root, id), { ...proposal, maker: { ...proposal.maker, role: "not-a-role" } });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(proposalPath(root, id), { ...proposal, asset: { ...proposal.asset, projectId: "other-series" } });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(proposalPath(root, id), proposal);
    reader.documents.delete(decisionPath);
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(decisionPath, { ...(decision as object), revisions: [{ ...row, digest: digest(90) }] });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(decisionPath, { ...(decision as object), outcome: "sent_back", revisions: [], noteIds: ["note_1"] });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("invalid or unaccepted candidates and malformed provenance are refused", async () => {
    const reader = new RecordingReader();
    const source = saveAgentRevision(reader, "episode-a", 1, "producer");
    const path = agentCandidatePath(address("episode-a"), candidateId);
    const candidate = reader.documents.get(path);
    reader.documents.set(path, { ...(candidate as object), state: "current" });
    await expect(agentRowMakers(reader, accountId, source)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(path, { ...(candidate as object), role: "not-a-role" });
    await expect(agentRowMakers(reader, accountId, source)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(path, { ...(candidate as object), productionId: "episode-b" });
    await expect(agentRowMakers(reader, accountId, source)).rejects.toBeInstanceOf(StateValueIntegrityError);
    reader.documents.set(path, candidate);
    const revisionPath = studioArtifactRevisionPath(accountId, "episode-a", "canon", 1);
    reader.documents.set(revisionPath, revision(1, { artifactId: "references", type: "references" }));
    await expect(agentRowMakers(reader, accountId, source)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("person edits and generations have no role, and a shared agent proposal is invalid", async () => {
    const reader = new RecordingReader();
    const edited = saveRevision(reader, production("episode-a"), revision(1));
    const generated = saveRevision(reader, production("episode-b"), revision(1, {
      origin: "generation", operationId: `operation-${"a".repeat(64)}`, inputDigest: digest(80),
      generator: { provider: "kie", model: "model", parametersDigest: digest(81), promptDigest: digest(82), catalogRevision: digest(83) },
    }));
    const makers = await agentRowsMakers(reader, accountId, [edited, generated]);
    expect(makers.roles.size).toBe(0); expect(makers.unknown).toBeNull(); expect(makers.fences.size).toBe(0);
    const invalid = saveRevision(reader, client, revision(1, { origin: "agent_proposal", proposalId: candidateId }));
    await expect(agentRowMakers(reader, accountId, invalid)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("cycles in recorded copy provenance are refused", async () => {
    const reader = new RecordingReader();
    const layer = production("episode-a");
    const ref = { artifactId: "canon", revision: 1, digest: digest(1) };
    const cyclic = saveRevision(reader, layer, revision(1, {
      origin: "transform", author: { kind: "system", component: "studio.scope-migration" },
      inputs: [ref], inputDigest: digest(90), copiedFrom: { productionId: layer.productionId, ...ref },
    }));
    await expect(agentRowMakers(reader, accountId, cyclic)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("concurrent roots with a shared memo refuse a cross-production cycle", async () => {
    const reader = new RecordingReader();
    const ref = { artifactId: "canon", revision: 1, digest: digest(1) };
    const [firstRevision, secondRevision] = ["episode-b", "episode-a"].map((source) => revision(1, {
      origin: "transform", author: { kind: "system", component: "studio.scope-migration" },
      inputs: [ref], inputDigest: digest(91), copiedFrom: { productionId: source, ...ref },
    }));
    const first = saveRevision(reader, production("episode-a"), firstRevision!);
    const second = saveRevision(reader, production("episode-b"), secondRevision!);
    const memo = new Map<string, Promise<StudioAgentMakers>>();
    const results = await Promise.allSettled([
      agentRowMakers(reader, accountId, first, memo), agentRowMakers(reader, accountId, second, memo),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(StateValueIntegrityError);
    }
  });

  test("a malformed person proposal or placement is not treated as a human maker", async () => {
    const reader = new RecordingReader();
    const layer = production("episode-a");
    const id = proposalId(9);
    const stored = revision(2, { origin: "change_request", proposalId: id });
    const row = saveRevision(reader, layer, stored);
    savePersonProposal(reader, layer.productionId, id, stored.baseDigest!);
    expect((await agentRowMakers(reader, accountId, row)).roles.size).toBe(0);
    reader.documents.set(studioProposalPath(accountId, layer.productionId, id), { format: STUDIO_PROPOSAL_FORMAT });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
    savePersonProposal(reader, layer.productionId, id, stored.baseDigest!);
    reader.documents.set(studioProjectsPath(accountId), { schemaVersion: 1, projects: "invalid", placements: [] });
    await expect(agentRowMakers(reader, accountId, row)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });

  test("different reads of the same mutable candidate cannot produce conflicting fences", async () => {
    const reader = new RecordingReader();
    const first = saveAgentRevision(reader, "episode-a", 1, "producer");
    const second = saveAgentRevision(reader, "episode-a", 2, "producer");
    const path = agentCandidatePath(address("episode-a"), candidateId);
    const original = reader.documents.get(path);
    let reads = 0;
    const changing: StudioReader = {
      get: async <T>(requested: string): Promise<T | null> => {
        if (requested !== path) return reader.get<T>(requested);
        const value = reads++ === 0 ? original : { ...(original as object), expectedEffects: ["A changed candidate"] };
        return value as T;
      },
    };
    const result = agentRowsMakers(changing, accountId, [first, second]);
    await expect(result).rejects.toThrow("view_changed");
    await expect(result).rejects.toBeInstanceOf(StateConflict);
  });

  test("a derived edit retains the independent makers of picture and sound", async () => {
    const reader = new RecordingReader();
    const layer = production("episode-a");
    const soundId = `cand_${"3".repeat(32)}`;
    for (const [id, role, artifactId] of [[candidateId, "editor", "timeline"], [soundId, "sound-reviewer", "sound-edit"]] as const) {
      reader.documents.set(agentCandidatePath(address(layer.productionId), id), studioAgentCandidateSchema.parse({
        ...candidateFixture, candidateId: id, productionId: layer.productionId, role, state: "accepted",
        documents: [{ ...candidateFixture.documents[0], artifactId }],
      }));
    }
    const timeline = saveRevision(reader, layer, revision(1, { artifactId: "timeline", type: "timeline", origin: "agent_proposal", proposalId: candidateId }));
    const sound = saveRevision(reader, layer, revision(1, { artifactId: "sound-edit", type: "sound-edit", origin: "agent_proposal", proposalId: soundId }));
    const inputs = [timeline, sound].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const derived = saveRevision(reader, layer, revision(1, {
      artifactId: "edit-decision", type: "edit-decision", author: { kind: "system", component: "studio.edit-decision" },
      origin: "transform", inputs, inputDigest: studioDigest(inputs),
    }));
    const makers = await agentRowMakers(reader, accountId, derived);
    expect(makers.roles).toEqual(new Set(["editor", "sound-reviewer"]));
    expect(makers.unknown).toBeNull();
    expect(makers.fences.size).toBe(2);
    const missingInput = saveRevision(reader, layer, revision(2, {
      artifactId: "edit-decision", type: "edit-decision", author: { kind: "system", component: "studio.edit-decision" },
      origin: "transform", inputs: [inputs[0]], inputDigest: studioDigest([inputs[0]]),
    }));
    expect((await agentRowMakers(reader, accountId, missingInput)).unknown).toBe("edit decision inputs not recorded");
    const brokenInput = saveRevision(reader, layer, revision(3, {
      artifactId: "edit-decision", type: "edit-decision", author: { kind: "system", component: "studio.edit-decision" },
      origin: "transform", inputs: [inputs[0], { ...inputs[1], digest: digest(90) }], inputDigest: studioDigest(inputs),
    }));
    await expect(agentRowMakers(reader, accountId, brokenInput)).rejects.toBeInstanceOf(StateValueIntegrityError);
  });
});
