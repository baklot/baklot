import { describe, expect, spyOn, test } from "bun:test";
import { validateBrief } from "../../../core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../core/src/studio/documents/constraints.ts";
import { validateRecordingPlan } from "../../../core/src/studio/documents/recording-plan.ts";
import type { StudioChangeReads } from "../../src/hosted/studio/change-rules/types.ts";
import { studioChangeRules } from "../../src/hosted/studio/change-rules/index.ts";
import { acceptStudioProposal, loadStudioChangeReads, loadStudioProposal, requestStudioChange, validateStudioChangeDocument } from "../../src/hosted/studio/change.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProposalDecisionPath } from "../../src/hosted/studio/contract.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { changeScopeOf } from "../../src/hosted/studio/change-scope.ts";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioProposalPageView, type StudioProposalView } from "../../src/hosted/studio/views.ts";
import { hostedProductionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { ACCOUNT, ADDRESS, OWNER, PRODUCTION, clock, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { answer, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";

const plan: Json = { schemaVersion: 1, recordings: [
  { id: "r3", order: 3, segmentId: "s3", where: "Studio", speakerIds: ["guest"], lineIds: [], targetSeconds: 10 },
  { id: "r1", order: 1, segmentId: "s1", where: "Studio", speakerIds: ["guest"], lineIds: [], targetSeconds: 10 },
  { id: "r2", order: 2, segmentId: "s2", where: "Studio", speakerIds: ["guest"], lineIds: [], targetSeconds: 10 },
] };
const relation: Json = { schemaVersion: 1, id: "r1~r2", from: "r1", to: "r2", intent: "A straight cut.", relation: "none" };
const facts = (recordingPlan: Json | null = plan): StudioChangeReads => ({
  commission: null, brief: null, medium: "audio", beatIds: new Set(), scriptLineIds: new Set(), referenceIds: new Set(), shotCanonKeys: new Set(), recordingPlan,
});
function check(type: "audio-relation" | "recording-plan", after: Json, reads: StudioChangeReads, before: Json | null = null) {
  return validateStudioChangeDocument(type, { before, after, reads, origin: "agent_proposal", operations: [{ op: "set", path: "", value: after }] });
}

describe("audio change rules", () => {
  test("picture change scopes retain the original registry bytes", () => {
    const registry = loadStudioStageRegistry();
    for (const stage of registry.inPhaseOrder) {
      const type = stage.change?.artifactType;
      if (type === undefined) continue;
      const original = registry.inPhaseOrder.find((entry) => entry.change?.artifactType === type);
      if (original?.change == null) throw new Error(`missing picture scope for ${type}`);
      const restrictions = studioChangeRules(type)?.operationRestrictions;
      const expected = { ...original.change, stageId: original.id, ...(restrictions === undefined ? {} : { operationRestrictions: restrictions }) };
      expect(JSON.stringify(changeScopeOf(type, "picture"))).toBe(JSON.stringify(expected));
      expect(JSON.stringify(changeScopeOf(type))).toBe(JSON.stringify(expected));
    }
  });
  test("only consecutive recordings in plan order can be joined", () => {
    expect(check("audio-relation", relation, facts())).toBeNull();
    for (const [from, to] of [["r1", "r3"], ["r2", "r1"], ["r3", "r1"], ["missing", "r1"]]) {
      const after = { schemaVersion: 1, id: `${from}~${to}`, from: from!, to: to!, intent: "A cut.", relation: "none" };
      expect(check("audio-relation", after, facts())).toEqual({ code: "out_of_scope", detail: `Transitions joins neighbouring recordings in plan order: ${from} to ${to} are not neighbours` });
    }
    expect(check("audio-relation", relation, facts(null))).toEqual({ code: "out_of_scope", detail: "Transitions needs the current recording plan" });
  });
  test("recording identities cannot be rewritten and duplicate ids are refused", () => {
    expect(studioChangeRules("recording-plan")?.identities).toEqual([{ array: "/recordings", key: "id" }]);
    const changed = structuredClone(plan) as { schemaVersion: 1; recordings: { id: string }[] };
    changed.recordings[0]!.id = "other";
    expect(check("recording-plan", changed as Json, facts(), plan)?.code).toBe("out_of_scope");
    const duplicate = structuredClone(plan) as { schemaVersion: 1; recordings: { id: string }[] };
    duplicate.recordings[0]!.id = "r1";
    expect(check("recording-plan", duplicate as Json, facts())?.code).toBe("unsupported");
  });
  test("the recording plan is loaded from current production documents", async () => {
    const db = await startedProduction();
    expect((await loadStudioChangeReads(db, ADDRESS)).recordingPlan).toBeNull();
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "recording-plan", type: "recording-plan", baseRevision: null, content: plan, author: OWNER, origin: "human_edit", summary: "Recording plan" }, { clock });
    expect((await loadStudioChangeReads(db, ADDRESS)).recordingPlan).toEqual(plan);
  });
  test("a sound-only recording-plan change uses the real recording-plan scope through request and acceptance", async () => {
    const db = await startedProduction();
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "recording-plan", type: "recording-plan", baseRevision: null, content: plan, author: OWNER, origin: "human_edit", summary: "Recording plan" }, { clock });
    const interpreter = scriptedInterpreter(() => answer({ operations: [{ op: "set", path: "/recordings/0/where", value: "Remote" }] }));
    const counted = countingWrites(db);
    await expect(requestStudioChange(runtimeOver(counted.db, interpreter), ADDRESS, { person: OWNER, artifactId: "recording-plan", baseRevision: 1, text: "Record remotely." })).rejects.toMatchObject({ code: "out_of_scope" });
    expect(counted.writes()).toBe(0);
    expect(changeScopeOf("recording-plan", "picture")).toBeNull();
    expect(changeScopeOf("shot-contract", "picture")?.stageId).toBe("shot-plan");
    expect(changeScopeOf("recording-plan", "audio")?.stageId).toBe("shot-plan");
    expect(changeScopeOf("shot-contract", "audio")).toBeNull();
    expect(changeScopeOf("audio-relation", "audio")).toBeNull();
    const brief = validateBrief((await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" }))?.content);
    const constraints = validateConstraints((await readStudioArtifact(db, { ...ADDRESS, artifactId: "constraints" }))?.content);
    if (!brief.valid || !constraints.valid) throw new Error("the starter documents did not validate");
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: 1, content: { ...brief.value, form: "podcast", story: "documentary/interview", container: "episode" }, author: OWNER, origin: "human_edit", summary: "Sound-only brief" }, { clock });
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "constraints", type: "constraints", baseRevision: 1, content: { ...constraints.value, timebase: { kind: "audio", sampleRate: 48000, envelope: { minSamples: 48000, maxSamples: 3000000 } } }, author: OWNER, origin: "human_edit", summary: "Sound-only constraints" }, { clock });
    const commission = { schemaVersion: 1, productionId: PRODUCTION, title: "A recording", form: "podcast", medium: "audio", story: "documentary/interview", container: "episode", ask: "Record a conversation.", createdAt: new Date(clock()).toISOString(), createdBy: OWNER };
    await db.transaction(async (tx) => { tx.create(studioCommissionPath(ADDRESS), { format: STUDIO_COMMISSION_FORMAT, commission }); });
    const before = await readStudioArtifact(db, { ...ADDRESS, artifactId: "recording-plan" });
    const forbidden = scriptedInterpreter(() => answer({ operations: [{ op: "set", path: "/recordings/0/id", value: "replacement" }] }));
    const refused = await requestStudioChange(runtimeOver(db, forbidden), ADDRESS, { person: OWNER, artifactId: "recording-plan", baseRevision: 1, text: "Change the recording id." });
    if (refused.kind !== "proposal") throw new Error("expected a recorded refusal");
    expect((await loadStudioProposal(db, ADDRESS, refused.proposalId))?.validation).toMatchObject({ ok: false, refusal: { code: "out_of_scope" } });
    expect(await readStudioArtifact(db, { ...ADDRESS, artifactId: "recording-plan" })).toEqual(before);
    expect(await db.get(studioArtifactRevisionPath(ACCOUNT, PRODUCTION, "recording-plan", 2))).toBeNull();
    const requested = await requestStudioChange(runtimeOver(db, interpreter), ADDRESS, { person: OWNER, artifactId: "recording-plan", baseRevision: 1, text: "Record remotely." });
    if (requested.kind !== "proposal") throw new Error("expected a proposal");
    const record = await loadStudioProposal(db, ADDRESS, requested.proposalId);
    if (record === null) throw new Error("missing proposal");
    expect(record.validation).toEqual({ ok: true });
    const view: StudioProposalView = {
      proposalId: requested.proposalId, status: "proposed", request: { text: "Record remotely.", baseRevision: 1 },
      interpreterLine: null, refusal: null, clarification: null, diff: [], preflight: null, goesOutOfDate: [],
      paidRegeneration: "none", decision: null,
    };
    const page = await studioProposalPageView(db, ADDRESS, record, view);
    expect(page.stageId).toBe("shot-plan");
    expect(page.revisionLine).toBe("recording plan revision 1");
    expect(page.stageLink.text).toBe("Recording plan revision 1");
    const errors = spyOn(console, "error");
    try {
      expect(await acceptStudioProposal(runtimeOver(db, null), ADDRESS, { person: OWNER, proposalId: requested.proposalId })).toEqual({ revision: 2 });
      expect(errors.mock.calls.some(([message]) => message === "Studio continuation delivery failed")).toBe(false);
    } finally {
      errors.mockRestore();
    }
    const stored = await readStudioArtifact(db, { ...ADDRESS, artifactId: "recording-plan" });
    const checked = validateRecordingPlan(stored?.content);
    if (!checked.valid) throw new Error("recording plan did not validate");
    expect(checked.value.recordings[0]!.where).toBe("Remote");
  });
  test("a recording-plan change between validation and acceptance fences the relation write", async () => {
    const db = await startedProduction();
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "recording-plan", type: "recording-plan", baseRevision: null, content: plan, author: OWNER, origin: "human_edit", summary: "Recording plan" }, { clock });
    const relationId = "audio-relation/r1~r2";
    await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: relationId, type: "audio-relation", baseRevision: null, content: relation, author: OWNER, origin: "human_edit", summary: "Audio relation" }, { clock });
    const stage = loadStudioStageRegistry().byId.bridges;
    const previousScope = stage.change;
    stage.change = { artifactType: "audio-relation", editablePaths: ["/intent"], context: ["recording-plan"], maxOperations: 8, maxChangedBytes: 2000 };
    try {
      const interpreter = scriptedInterpreter(() => answer({ operations: [{ op: "set", path: "/intent", value: "A measured cut." }] }));
      const request = await requestStudioChange(runtimeOver(db, interpreter), ADDRESS, { person: OWNER, artifactId: relationId, baseRevision: 1, text: "Describe the cut." });
      if (request.kind !== "proposal") throw new Error("expected a proposal");
      expect((await loadStudioProposal(db, ADDRESS, request.proposalId))?.validation).toEqual({ ok: true });
      const pointerPath = studioArtifactPointerPath(ACCOUNT, PRODUCTION, relationId);
      const indexPath = studioArtifactIndexPath(ACCOUNT, PRODUCTION, "audio-relation");
      const revisionPath = studioArtifactRevisionPath(ACCOUNT, PRODUCTION, relationId, 2);
      const decisionPath = studioProposalDecisionPath(ACCOUNT, PRODUCTION, request.proposalId);
      const pointerBefore = await db.get(pointerPath);
      const indexBefore = await db.get(indexPath);
      const content = { ...(relation as Record<string, Json>), intent: "A measured cut." };
      const manifestPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/stateValues/studio-document-${studioDigest(content).slice(7)}`;
      let injected = false;
      const racing: StateDatabase = {
        get: db.get.bind(db), listActions: db.listActions.bind(db),
        async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
          let published = false;
          const result = await db.transaction((tx) => body({
            get: tx.get.bind(tx),
            create: (path, value) => { if (path === manifestPath) published = true; tx.create(path, value); },
            set: (path, value) => { if (path === manifestPath) published = true; tx.set(path, value); },
            delete: tx.delete.bind(tx),
          }));
          if (published && !injected) {
            injected = true;
            const moved = structuredClone(plan) as { schemaVersion: 1; recordings: { id: string; order: number }[] };
            moved.recordings[0]!.order = 2;
            moved.recordings[2]!.order = 3;
            await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "recording-plan", type: "recording-plan", baseRevision: 1, content: moved as Json, author: OWNER, origin: "human_edit", summary: "Reorder recordings" }, { clock });
          }
          return result;
        },
      };
      await expect(acceptStudioProposal(runtimeOver(racing, null), ADDRESS, { person: OWNER, proposalId: request.proposalId })).rejects.toMatchObject({ code: "expired" });
      expect(injected).toBe(true);
      expect(await db.get(pointerPath)).toEqual(pointerBefore);
      expect(await db.get(indexPath)).toEqual(indexBefore);
      expect(await db.get(revisionPath)).toBeNull();
      expect(await db.get(decisionPath)).toBeNull();
      expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "recording-plan" }))?.pointer.revision).toBe(2);
    } finally {
      stage.change = previousScope;
    }
  });
});
