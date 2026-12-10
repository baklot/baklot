import { describe, expect, test } from "bun:test";
import { createOwnedArtifactStore, type ArtifactWriteGuard } from "../../src/hosted/artifact-registry-v2.ts";
import { MemoryArtifacts } from "./fixtures/produce-flow.ts";
import { markStudioShotReadSlotsSettled, studioCallBudgetPath, studioShotInstrumentStep } from "../../src/hosted/studio/call-budget.ts";
import { readStudioJudgedRead } from "../../src/hosted/studio/judged-read-record.ts";
import { studioShotAcceptancePath, studioShotAcceptedWorkIdentity } from "../../src/hosted/studio/shot-acceptance.ts";
import { validateShotContract } from "../../../core/src/studio/documents/shot-contract.ts";
import fixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import { studioAgentCandidateSchema } from "../../../core/src/studio/agent-work.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { studioShotCandidateQuote, studioShotQuoteCurrent } from "../../src/hosted/studio/shot-plan-quote.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioShotAcceptance } from "../../src/hosted/studio/shot-acceptance.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioAfterChange } from "../../src/hosted/studio/change.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { planProspectiveShotStudies, planStudioStudies } from "../../src/hosted/studio/intent-generation.ts";
import { checkShotDesign, studioShotDesignForecast, studioShotElementOffer } from "../../src/hosted/studio/shot-elements.ts";
import { loadStudioShotElementRegistry } from "../../src/hosted/studio/shot-element-registry.ts";
import { ADDRESS, ACCOUNT, seedWorld } from "./fixtures/produce-flow.ts";
import { acceptStage, setOperationCaps, studioRuntime } from "./fixtures/l-prod-world.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, type StudioArtifactIndex } from "../../src/hosted/studio/contract.ts";
import { STUDIO_INSTRUMENTS } from "../../src/hosted/studio/instruments/index.ts";
import { studioJudgedReadDigest } from "../../src/hosted/studio/instruments/media/judged.ts";
import { studioCheckCallPath, studioCheckCallHeadPath, studioCheckRunPath, studioCheckRunHeadPath } from "../../src/hosted/studio/control-sets.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { studioMeasurePortOf } from "../../../../apps/studio/server/measure-port.ts";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { createGeminiWireFake, GEMINI_FAKE_API_KEY } from "../../../providers/test/wire-fakes/gemini.ts";
import type { StudioModelPort } from "../../src/hosted/studio/model-call.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { readStageCalls } from "../../src/hosted/studio/stage-calls.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, ProductionRepository } from "../../src/hosted/production-state.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { studioCommitFence } from "../../src/hosted/studio/controller-core.ts";
import { INTENT_UNIT } from "../../src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../src/hosted/studio/dependency-graph.ts";
import { expandStudioMediaOperation } from "../../src/hosted/studio/instruments/media/port.ts";
import { studioShotAcceptanceDigest } from "../../src/hosted/studio/shot-acceptance.ts";
import { enqueueStudioGateAction, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { runStudioGate } from "../../src/hosted/studio/loop.ts";
import { claimAction, clock, OPTIONS } from "./fixtures/produce-flow.ts";

const camera = { size: "close", angle: "eye", lensMm: 50, move: { kind: "dolly", direction: "in", speed: "slow" } };

describe("shot design offers", () => {
 test("accepts an offered phase and refuses unavailable phases and moved offers without starting work", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const state = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const artifact = state.artifacts.get("shot-contract/SH02")!;
  const parsed = validateShotContract({ ...artifact.content as object, design: { elements: [{ element: "camera", reason: "Plan the reveal.", params: camera }] } });
  if (!parsed.valid) throw new Error("invalid synthetic shot");
  const before = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const registry = loadStudioShotElementRegistry();
  const offer = await studioShotElementOffer(rt, ADDRESS);
  expect(checkShotDesign(parsed.value, registry, offer)).toEqual([]);
  const blocked = validateShotContract({ ...parsed.value, design: { elements: [{ element: "end-frame", reason: "End on the reveal.", params: { shows: "A light", from: "edit-of-start" } }] } });
  if (!blocked.valid) throw new Error("invalid blocked shot");
  expect(checkShotDesign(blocked.value, registry, offer)[0]?.reason).toBe("implementation_missing");
  const forecast = await studioShotDesignForecast(rt, ADDRESS, [parsed.value], 24);
  expect(forecast.shots[0]?.forecast.rows.find((row) => row.element === "camera")?.price.kind).toBe("free");
  expect(forecast.maximumMicros).toBeNull();
  await setOperationCaps(world.db, { "shot-still": 700000 }, 99);
  expect((await studioShotElementOffer(rt, ADDRESS)).digest).not.toBe(offer.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(before);
 });

 test("prices studies from the prospective shot, with stable work identity", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const original = await planProspectiveShotStudies(rt, ADDRESS, before, "call_preview");
  const artifact = before.artifacts.get("shot-contract/SH02")!;
  const content = { ...artifact.content as object, prompt: "A lantern turns on a plain table." };
  const candidate = studioAfterChange(before, [{ ...artifact, revision: artifact.revision + 1, content, digest: studioDigest(content) }]);
  const planned = await planProspectiveShotStudies(rt, ADDRESS, candidate, "call_preview");
  expect(original.kind).toBe("complete");
  expect(planned.kind).toBe("jobs");
  if (planned.kind !== "jobs") throw new Error("missing study");
  expect(planned.jobs.map((job) => job.input.result.artifactId)).toEqual(["board-study/SH02"]);
  const same = await planProspectiveShotStudies(rt, ADDRESS, candidate, "call_other");
  if (same.kind !== "jobs") throw new Error("missing study");
  expect(same.jobs[0]?.workDigest).toBe(planned.jobs[0]?.workDigest);
  const persisted = await planStudioStudies(rt, ADDRESS, "storyboard", { assume: { callId: "call_preview", accepts: "shot-plan", sends: [] } });
  expect(persisted.kind).toBe(original.kind);
 });
 test("quotes the proposed shot rather than the persisted list", async () => {
  const world = await seedWorld();
  const rt = studioRuntime(world.db, world.release);
  const before = await loadStudioBindingState(world.db, ADDRESS, world.release);
  const base = before.artifacts.get("shot-contract/SH02")!;
  const content = { ...base.content as object, prompt: "A lantern turns on a plain table." };
  const value = await publishJsonValue(world.db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), "studio-document", content);
  const candidate = studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", documents: [{ artifactId: base.artifactId, base: { revision: base.revision, digest: base.digest }, content: value }] });
  const actions = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const quote = await studioShotCandidateQuote(rt, ADDRESS, candidate);
  expect(quote.studies.map((study) => study.artifactId)).toEqual(["board-study/SH02"]);
  expect(quote.shotRefs.find((ref) => ref.artifactId === base.artifactId)?.digest).toBe(value.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
 });
 test("accepts a selected camera into a pending, unfunded owner act", async () => {
  const world = await seedWorld({ ownerAccountId: ACCOUNT });
  const rt = studioRuntime(world.db, world.release);
  const owner = { kind: "person", accountId: ACCOUNT } as const;
  await acceptStage(world.db, "pages", world.release, ADDRESS, owner);
  await acceptStage(world.db, "direction-book", world.release, ADDRESS, owner);
  const base = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-contract/SH02" });
  if (!base?.content || typeof base.content !== "object" || Array.isArray(base.content)) throw new Error("missing shot");
  const baseRef = { artifactId: base.pointer.artifactId, revision: base.revision.revision, digest: base.revision.digest };
  const content = { ...base.content, prompt: "A lantern turns on a plain table.", design: { elements: [{ element: "camera", reason: "Plan the reveal.", params: camera }] } };
  const contentRef = await publishJsonValue(world.db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-document", content);
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", bases: [baseRef], startedBy: { kind: "commission", stageId: "shot-plan", id: ADDRESS.productionId, at: workFixture.createdAt, person: owner } });
  await world.db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
  const assembled = await assembleAgentContext(rt, ADDRESS, work);
  if (assembled.kind !== "ready") throw new Error(assembled.detail);
  const instructionsDigest = studioDigest("synthetic instructions");
  const candidate = studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", workId: work.workId, documents: [{ artifactId: baseRef.artifactId, base: { revision: baseRef.revision, digest: baseRef.digest }, content: contentRef }], context: assembled.context, instructionsDigest, answerDigest: studioDigest("synthetic answer") });
  await world.db.transaction(async (tx) => {
   tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
   tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
   tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
  });
  const view = await readStudioAgentCandidateView(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId });
  const actions = await world.db.listActions(ACCOUNT, ADDRESS.productionId);
  const authorityBefore = [...world.db.exportDocuments()].filter(([path]) => path.includes("/callBudgets/") || path.includes("/studyRequests/"));
  const settingsPath = operationClassSettingsPath(ACCOUNT);
  const oldSettings = await world.db.get(settingsPath);
  await setOperationCaps(world.db, { "shot-still": 777777 }, 91);
  await expect(acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest })).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: baseRef.artifactId }))?.revision.revision).toBe(baseRef.revision);
  expect(await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId)).toBeNull();
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
  await world.db.transaction(async (tx) => { if (oldSettings === null) tx.delete(settingsPath); else tx.set(settingsPath, oldSettings); });
  let raced = false;
  const racingDb: StateDatabase = {
   get: world.db.get.bind(world.db), listActions: world.db.listActions.bind(world.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const caller = new Error().stack?.split("\n")[2] ?? "";
    if (!raced && caller.includes("acceptStudioAgentCandidate")) {
     raced = true;
     await setOperationCaps(world.db, { "shot-still": 888888 }, 92);
    }
    return world.db.transaction(body);
   },
  };
  studioRecordingsThrough(racingDb, world.db);
  await expect(acceptStudioAgentCandidate({ ...rt, db: racingDb }, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest, ...(view.shotQuote?.startsDigest ? { confirmedStartsDigest: view.shotQuote.startsDigest } : {}) })).rejects.toMatchObject({ code: "price_changed" });
  expect(raced).toBe(true);
  expect((await readStudioArtifact(world.db, { ...ADDRESS, artifactId: baseRef.artifactId }))?.revision.revision).toBe(baseRef.revision);
  expect(await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId)).toBeNull();
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
  expect([...world.db.exportDocuments()].filter(([path]) => path.includes("/callBudgets/") || path.includes("/studyRequests/"))).toEqual(authorityBefore);
  await world.db.transaction(async (tx) => { if (oldSettings === null) tx.delete(settingsPath); else tx.set(settingsPath, oldSettings); });
  await acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest, ...(view.shotQuote?.startsDigest ? { confirmedStartsDigest: view.shotQuote.startsDigest } : {}) });
  const pending = await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId);
  expect(pending?.state).toBe("pending");
  if (!pending) throw new Error("missing pending acceptance");
  expect(pending.studies.map((study) => study.artifactId)).toEqual(["board-study/SH02"]);
  const due = await planStudioStudies(rt, ADDRESS, "storyboard", { assume: { callId: pending.callId, accepts: "shot-plan", sends: [] } });
  if (due.kind !== "jobs") throw new Error(`expected the accepted shot's study, got ${due.kind}`);
  expect(due.jobs.map((job) => ({ artifactId: job.input.result.artifactId, workDigest: job.workDigest }))).toEqual(pending.studies);
  expect(pending?.shotRefs.find((ref) => ref.artifactId === baseRef.artifactId)?.digest).toBe(contentRef.digest);
  expect(await world.db.listActions(ACCOUNT, ADDRESS.productionId)).toEqual(actions);
 });
});

test("a confirmed judged group is priced in the hosted shot acceptance", async () => {
 if (process.env.BAKLOT_JUDGED_GROUP_FIXTURE !== "1") {
  const child = Bun.spawn({
   cmd: [process.execPath, "test", "--preload", `${import.meta.dir}/judged-group-quote-preload.ts`, "--test-name-pattern", "a confirmed judged group is priced", import.meta.path],
   cwd: `${import.meta.dir}/../../../..`, env: { ...process.env, BAKLOT_JUDGED_GROUP_FIXTURE: "1" }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`judged shot fixture exited ${code}\n${stdout}\n${stderr}`);
  return;
 }
 const world = await seedWorld({ ownerAccountId: ACCOUNT });
const planInstrument = "basic-plan-schema", planMedium = "document" as const, planCheck = "valid", planRunId = "fixture-plan-run", planCallId = "fixture-plan-call";
const planEntry = world.release.instruments[planInstrument];
if (planEntry === undefined) throw new Error("fixture plan instrument missing");
const planManifest = planEntry.controls[planMedium];
if (planManifest === undefined) throw new Error("fixture plan controls missing");
const planRun = { format: "studio-check-run-v1", instrument: planInstrument, medium: planMedium, manifestDigest: planManifest, runId: planRunId, checks: [planCheck], judge: null, results: [] };
const planRunDigest = studioDigest(planRun);
const planRecordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument: planInstrument, medium: planMedium, manifestDigest: planManifest, runId: planRunId, runDigest: planRunDigest, checks: [planCheck], judge: null });
const planCall = { format: "studio-check-call-v1", callId: planCallId, call: "accept", instrument: planInstrument, medium: planMedium, manifestDigest: planManifest, runId: planRunId, runDigest: planRunDigest, checks: [planCheck], judge: null, recordDigest: planRecordDigest };
await world.db.transaction(async (tx) => {
 tx.set(studioCheckRunPath(planInstrument, planMedium, planRunId), planRun);
 tx.set(studioCheckRunHeadPath(planInstrument, planMedium, planManifest, null), { runId: planRunId, runDigest: planRunDigest });
 tx.set(studioCheckCallPath(planInstrument, planMedium, planCallId), planCall);
 tx.set(studioCheckCallHeadPath(planInstrument, planMedium, planManifest, null), { callId: planCallId });
});
Object.assign(world, { release: { ...world.release, instruments: { ...world.release.instruments, [planInstrument]: { ...planEntry, armed: { ...planEntry.armed, [planMedium]: { confirmation: { callId: planCallId, recordDigest: planRecordDigest }, checks: [planCheck], judge: null } } } } } });
 const owner = { kind: "person", accountId: ACCOUNT } as const;
 await acceptStage(world.db, "pages", world.release, ADDRESS, owner);
 await acceptStage(world.db, "direction-book", world.release, ADDRESS, owner);
 const study = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "board-study/SH01" });
 if (study === null) throw new Error("fixture study missing");
 const mediaBytes = new TextEncoder().encode(JSON.stringify({ f3Media: "board-study/SH01" }));
 const ownedPath = hostedArtifactPath(ACCOUNT, study.revision.digest);
 const owned = await world.db.get<Record<string, unknown>>(ownedPath);
 if (owned === null) throw new Error("fixture media missing");
 await world.db.transaction(async (tx) => {
  const indexPath = studioArtifactIndexPath(ACCOUNT, ADDRESS.productionId, study.revision.type);
  const index = await tx.get<StudioArtifactIndex>(indexPath);
  if (index === null) throw new Error("fixture index missing");
  tx.set(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, study.revision.artifactId, 2), { ...study.revision, revision: 2, parentRevision: 1, baseDigest: study.revision.digest });
  tx.set(studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, study.revision.artifactId, 3), { ...study.revision, revision: 3, parentRevision: 2, baseDigest: study.revision.digest });
  tx.set(studioArtifactPointerPath(ACCOUNT, ADDRESS.productionId, study.revision.artifactId), { ...study.pointer, revision: 3 });
  tx.set(indexPath, { ...index, entries: { ...index.entries, [study.revision.artifactId]: { revision: 3, digest: study.revision.digest } } });
  tx.set(ownedPath, { ...owned, bytes: mediaBytes.byteLength });
  tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "gemini")}`, { schema: 1, revision: 1, state: "active" });
 });
 await setOperationCaps(world.db, { "gate-instrument": 100_000, "board-study": 40_000 }, 22);
 const routeId = "routing/class/gate-instrument";
 const route = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: routeId });
 await writeStudioArtifact(world.db, { ...ADDRESS, artifactId: routeId, type: "routing", baseRevision: route?.revision.revision ?? null,
  content: { schemaVersion: 1, scope: { kind: "class", operationClass: "gate-instrument" }, rules: { permitted: [{ provider: "gemini", model: "gemini-3.5-flash-lite" }], mode: "cheapest_eligible", fallback: false, estimates: false } },
  author: owner, origin: "human_edit", summary: "Fixture route", lineage: { from: "human_input" } });
 const instrument = "still-forbidden-text", medium = "image" as const;
 const entry = STUDIO_INSTRUMENTS()[instrument];
 if (entry?.kind !== "media" || !entry.reads?.image) throw new Error("fixture judged read missing");
 const judge = { model: { provider: "gemini", model: "gemini-3.5-flash-lite" }, identity: null, instructionsDigest: studioJudgedReadDigest(entry.reads.image) };
 const original = world.release.instruments[instrument], manifestDigest = original?.controls.image;
 if (!original || !manifestDigest) throw new Error("fixture controls missing");
 const checks = ["text", "logo"], runId = "fixture-judged-run", callId = "fixture-judged-call";
 const run = { format: "studio-check-run-v1", instrument, medium, manifestDigest, runId, checks, judge, results: [] };
 const runDigest = studioDigest(run), recordDigest = studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
 const call = { format: "studio-check-call-v1", callId, call: "accept", instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest };
 const release = { ...world.release, instruments: { ...world.release.instruments, [instrument]: { ...original, armed: { ...original.armed, image: { confirmation: { callId, recordDigest }, checks, judge } } } } };
 await world.db.transaction(async (tx) => {
  tx.set(studioCheckRunPath(instrument, medium, runId), run);
  tx.set(studioCheckRunHeadPath(instrument, medium, manifestDigest, judge), { runId, runDigest });
  tx.set(studioCheckCallPath(instrument, medium, callId), call);
  tx.set(studioCheckCallHeadPath(instrument, medium, manifestDigest, judge), { callId });
 });
 const catalog = loadProviderCatalog();
 const calls: string[] = [];
 const never = (name: string) => () => { calls.push(name); throw new Error(`unexpected ${name}`); };
 const wire = createGeminiWireFake({ answer: () => ({ classification: "none", confidence: 1, explanation: "No text." }) });
 const provider = studioModelPortOf(wire.fetch);
 let acceptedBudgetId: string | null = null;
 const debitsAtSend: { committed: number; ownDebit: boolean }[] = [];
 const model: StudioModelPort = { ...provider, async send(call, options) {
  if (acceptedBudgetId === null) throw new Error("model called before acceptance");
  const current = await readStudioCallBudget(world.db, ADDRESS, acceptedBudgetId);
  debitsAtSend.push({ committed: current?.committedMicros ?? -1, ownDebit: current?.shotSlotCharges?.some((charge) => charge.admissions.some((admission) => admission.operationId === options.consent.operationId)) === true });
  return provider.send(call, options);
 } };
 const baseRuntime = studioRuntime(world.db, release);
 await setAgentExecutor(baseRuntime, ADDRESS, { person: owner, executor: "studio", expectedRevision: 0 });
 const media = {
  async stat(_address: unknown, digest: string) { return digest === study.revision.digest ? { digest, bytes: mediaBytes.byteLength, mediaType: "image/png", durationSeconds: null } : null; },
  async readRange(_address: unknown, digest: string) { return digest === study.revision.digest ? mediaBytes : null; },
 };
 const measure = studioMeasurePortOf({ db: world.db, release, offers: () => catalog.entries, media, worker: { measure: never("worker") }, model: { port: model, keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog }, clock: baseRuntime.clock!, maxClockSkewMs: 0 });
const artifactMemory = new MemoryArtifacts();
// Stills are untimed: durationSeconds is null, as media.stat reports for image/png.
const rt = { ...baseRuntime, media: { ...baseRuntime.media!, store: { ...baseRuntime.media!.store, put: async (owner: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, bytes: Uint8Array, mediaType: string, guard?: ArtifactWriteGuard) => {
  const written = await createOwnedArtifactStore({ accountId: owner.accountId, source: { productionId: owner.productionId, unitId: owner.unitId, operation: owner.operation }, state: world.db, store: artifactMemory, ...(guard === undefined ? {} : { guard }) }).put(bytes, mediaType);
  return { digest: written.digest, bytes: written.bytes, mediaType: written.mediaType, durationSeconds: null };
} } }, catalog: catalog.entries, measure, testOnlyShotJudgedQuote: true as const };
 const before = await loadStudioBindingState(world.db, ADDRESS, release);
 const base = before.artifacts.get("shot-contract/SH02")!;
 const content = { ...base.content as object, prompt: "A lantern turns on a plain table." };
 const value = await publishJsonValue(world.db, studioProductionScope(ACCOUNT, ADDRESS.productionId), "studio-document", content);
 const baseRef = { artifactId: base.artifactId, revision: base.revision, digest: base.digest };
 const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", bases: [baseRef], startedBy: { kind: "commission", stageId: "shot-plan", id: ADDRESS.productionId, at: workFixture.createdAt, person: owner } });
 await world.db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, work.workId), work));
 const assembled = await assembleAgentContext(rt, ADDRESS, work);
 if (assembled.kind !== "ready") throw new Error(assembled.detail);
 const instructionsDigest = studioDigest("synthetic judged instructions");
 const candidate = studioAgentCandidateSchema.parse({ ...fixture, productionId: ADDRESS.productionId, stageId: "shot-plan", role: "art-director", workId: work.workId, documents: [{ artifactId: baseRef.artifactId, base: { revision: baseRef.revision, digest: baseRef.digest }, content: value }], context: assembled.context, instructionsDigest, answerDigest: studioDigest("synthetic judged answer") });
 await world.db.transaction(async (tx) => {
  tx.set(agentWorkPath(ADDRESS, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
  tx.set(agentCandidatePath(ADDRESS, candidate.candidateId), candidate);
  tx.set(agentCandidateHeadPath(ADDRESS, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
 });
 const quote = await studioShotCandidateQuote(rt, ADDRESS, candidate);
 expect(quote.hold).toBeUndefined();
 expect(quote.slots.filter((slot) => slot.kind === "gate_instrument")).toHaveLength(2);
 expect(calls).toEqual([]);
 const changedJudge = { ...judge, model: { provider: "gemini", model: "gemini-3.1-flash-lite" } };
 const changedRelease = { ...release, instruments: { ...release.instruments, [instrument]: { ...release.instruments[instrument]!, armed: { ...release.instruments[instrument]!.armed, image: { confirmation: { callId, recordDigest }, checks, judge: changedJudge } } } } };
 expect((await studioShotCandidateQuote({ ...rt, release: changedRelease }, ADDRESS, candidate)).hold).toBeDefined();
 const { testOnlyShotJudgedQuote: _injection, ...normalRuntime } = rt;
 const assistantDb = MemoryStateDatabase.fromDocuments(world.db.exportDocuments());
 await setAgentExecutor({ ...normalRuntime, db: assistantDb }, ADDRESS, { person: owner, executor: "assistant", expectedRevision: 1 });
 expect((await studioShotCandidateQuote({ ...normalRuntime, db: assistantDb }, ADDRESS, candidate)).hold).toBeDefined();
 const callHeadPath = studioCheckCallHeadPath(instrument, medium, manifestDigest, judge);
 const callHead = await world.db.get(callHeadPath);
 await world.db.transaction(async (tx) => tx.set(callHeadPath, { callId: "another-judge-confirmation" }));
 expect((await studioShotCandidateQuote(rt, ADDRESS, candidate)).hold).toBeDefined();
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(false);
 await world.db.transaction(async (tx) => tx.set(callHeadPath, callHead));
 const settingsPath = operationClassSettingsPath(ACCOUNT);
 const settings = await world.db.get(settingsPath);
 await setOperationCaps(world.db, { "board-study": 40_000 }, 23);
 expect((await studioShotCandidateQuote(rt, ADDRESS, candidate)).hold).toBeDefined();
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(false);
 await world.db.transaction(async (tx) => tx.set(settingsPath, settings));
 const grantPath = hostedArtifactProductionGrantPath(ACCOUNT, study.revision.digest, ADDRESS.productionId);
 const grant = await world.db.get(grantPath);
 await world.db.transaction(async (tx) => tx.delete(grantPath));
 expect((await studioShotCandidateQuote(rt, ADDRESS, candidate)).hold).toBeDefined();
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(false);
 await world.db.transaction(async (tx) => tx.set(grantPath, grant));
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(true);
 const revisionPath = studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, study.revision.artifactId, 2);
 const secondRevision = await world.db.get<Record<string, unknown>>(revisionPath);
 if (secondRevision === null) throw new Error("fixture revision missing");
 await world.db.transaction(async (tx) => tx.delete(revisionPath));
 expect((await studioShotCandidateQuote(rt, ADDRESS, candidate)).hold).toBeDefined();
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(false);
 await world.db.transaction(async (tx) => tx.set(revisionPath, { ...secondRevision, digest: studioDigest("other media") }));
 expect((await studioShotCandidateQuote(rt, ADDRESS, candidate)).hold).toBeDefined();
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(false);
 await world.db.transaction(async (tx) => tx.set(revisionPath, secondRevision));
 expect(await world.db.transaction((tx) => studioShotQuoteCurrent(tx, quote))).toBe(true);
 expect(wire.requests).toEqual([]);
 const view = await readStudioAgentCandidateView(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId });
 expect(view.shotQuote?.digest).toBe(quote.digest);
 if (!view.shotQuote?.startsDigest) throw new Error("missing confirmed quote");
 const accepted = await acceptStudioAgentCandidate(rt, ADDRESS, { person: owner, candidateId: candidate.candidateId, viewDigest: view.viewDigest, confirmedStartsDigest: view.shotQuote.startsDigest });
 const pending = await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId);
 if (!pending) throw new Error("missing accepted shot");
 const budget = await readStudioCallBudget(world.db, ADDRESS, studioCallBudgetId("stage_call", pending.callId));
 expect(pending.state).toBe("pending");
 expect(pending.readSlotsComplete).toBe(false);
 expect(pending.slots?.filter((slot) => slot.kind === "gate_instrument")).toHaveLength(2);
 expect(budget).toMatchObject({ ceilingMicros: pending.ceilingMicros, committedMicros: 0, items: pending.items });
 expect((await readStageCalls(world.db, ADDRESS, "shot-plan")).some((call) => call.id === pending.callId)).toBe(false);
 expect(accepted.token.tokenId).toBeTruthy();
 expect(calls).toEqual([]);
 // A malformed provider answer is accounted, but cannot complete a priced read slot.
 const invalidDb = MemoryStateDatabase.fromDocuments(world.db.exportDocuments());
 let invalidReads = 0;
 const invalidWire = createGeminiWireFake({ answer: () => ++invalidReads === 1
  ? { classification: "none", confidence: "invalid", explanation: "Malformed." }
  : { classification: "none", confidence: 1, explanation: "No text." } });
 const invalidMeasure = studioMeasurePortOf({ db: invalidDb, release, offers: () => catalog.entries, media, worker: { measure: never("worker") }, model: { port: studioModelPortOf(invalidWire.fetch), keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog }, clock, maxClockSkewMs: 0 });
 const invalidRuntime = { ...rt, db: invalidDb, measure: invalidMeasure };
 await deliverStudioJournalAct(invalidRuntime, ADDRESS, accepted.token, null);
 expect(invalidWire.generations).toHaveLength(2);
 const invalidBudget = await readStudioCallBudget(invalidDb, ADDRESS, studioCallBudgetId("stage_call", pending.callId));
 const invalidAdmissions = invalidBudget?.shotSlotCharges?.flatMap((charge) => charge.admissions) ?? [];
 expect(invalidAdmissions).toHaveLength(2);
 const invalidOps = await Promise.all(invalidAdmissions.map((admission) => invalidDb.get<ProviderOperation>(hostedOperationPath(ACCOUNT, admission.operationId))));
 expect(invalidOps.every((op) => op?.state === "settled" && op.accounting?.basis === "metered_list_price" && op.resultDigest !== null)).toBe(true);
 const invalidRecords = await Promise.all(invalidAdmissions.map((admission) => invalidDb.get(`${hostedOperationPath(ACCOUNT, admission.operationId)}/studioJudgedRead/current`)));
 expect(invalidRecords.filter((record) => record !== null)).toHaveLength(1);
 expect(await readStudioShotAcceptance(invalidDb, ADDRESS, candidate.candidateId)).toMatchObject({ state: "pending", readSlotsComplete: false });
 expect(wire.requests).toEqual([]);
 // The recovery case starts from the acceptance produced above, not a fabricated budget or acceptance.
 const retryDb = MemoryStateDatabase.fromDocuments(world.db.exportDocuments());
 expect((await recompileStudioPlan(retryDb, ADDRESS, { clock, expectedEpoch: null })).failures).toEqual([]);
 await replanStudioProduction(retryDb, ADDRESS, { clock, expectedEpoch: null });
 const origin = { candidateId: pending.candidateId, callId: pending.callId, acceptanceDigest: studioShotAcceptanceDigest(pending), journal: accepted.token };
 const request = { unit: INTENT_UNIT, gate: "plan", authority: "instrument", cost: "judged" } as const;
 await expect(enqueueStudioGateAction(retryDb, ADDRESS, request, { ...OPTIONS, release, expectedEpoch: null })).rejects.toThrow();
 expect((await readStudioActJournal(retryDb, ADDRESS))?.entries[origin.journal.key]?.tokenId).toBe(origin.journal.tokenId);
 await expect(enqueueStudioGateAction(retryDb, ADDRESS, request, { ...OPTIONS, release, expectedEpoch: null, shotAcceptance: { ...origin, journal: { ...origin.journal, tokenId: "ced4d344-7e8b-40dc-8974-c9fe49eb12e1" } } })).rejects.toThrow();
 const queued = await enqueueStudioGateAction(retryDb, ADDRESS, request, { ...OPTIONS, release, expectedEpoch: null, shotAcceptance: origin });
 const lease = await claimAction(retryDb, queued.action.id, queued.production.revision);
 const path = hostedActionPath(ACCOUNT, queued.action.id);
 const claimed = await retryDb.get<Record<string, unknown>>(path);
 if (claimed === null || typeof claimed.payload !== "object" || claimed.payload === null) throw new Error("claimed gate missing");
 const retryWire = createGeminiWireFake({ answer: () => ({ classification: "none", confidence: 1, explanation: "No text." }) });
 const retryProvider = studioModelPortOf(retryWire.fetch);
 const wireRevisionPath = studioArtifactRevisionPath(ACCOUNT, ADDRESS.productionId, study.revision.artifactId, 1);
 const wireRevision = await retryDb.get(wireRevisionPath);
 if (wireRevision === null) throw new Error("wire fixture revision missing");
 let rejectWire = true;
 const retryModel: StudioModelPort = { ...retryProvider, async send(call, options) {
  if (rejectWire) {
   rejectWire = false;
   await retryDb.transaction(async (tx) => tx.delete(wireRevisionPath));
  }
  return retryProvider.send(call, options);
 } };
 const retryMeasure = studioMeasurePortOf({ db: retryDb, release, offers: () => catalog.entries, media, worker: { measure: never("worker") }, model: { port: retryModel, keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog }, clock, maxClockSkewMs: 0 });
 const state = await loadStudioBindingState(retryDb, ADDRESS, release);
 const node = STUDIO_DEPENDENCY_GRAPH().evidence.find((item) => item.instrument === instrument && item.unitKind === "intent" && item.gate === "plan");
 if (node === undefined) throw new Error("judged node missing");
 const subjects = entry.subject(state, INTENT_UNIT);
 if ("unavailable" in subjects || subjects.subjects[0] === undefined) throw new Error("judged subject missing");
 const expanded = expandStudioMediaOperation(entry, subjects.subjects[0], { checks, judge });
 if (expanded === null || expanded[0] === undefined) throw new Error("judged request missing");
 const measurement = { ...expanded[0], scope: { address: ADDRESS, claim: { lease, expectedRevision: queued.production.revision }, node, fence: await studioCommitFence(retryDb, ADDRESS), step: "fixture" } };
 await retryDb.transaction(async (tx) => tx.set(path, { ...claimed, payload: { ...claimed.payload as object, shotAcceptance: { ...origin, journal: { ...origin.journal, tokenId: "ced4d344-7e8b-40dc-8974-c9fe49eb12e1" } } } }));
 await expect(retryMeasure.measure(measurement)).rejects.toThrow("the accepted Shot list origin is unavailable");
 await retryDb.transaction(async (tx) => tx.set(path, claimed));
 expect(await retryMeasure.measure(measurement)).toHaveProperty("unavailable");
 expect(rejectWire).toBe(false);
 expect(retryWire.generations).toHaveLength(0);
 const budgetId = studioCallBudgetId("stage_call", pending.callId);
 const firstBudget = await readStudioCallBudget(retryDb, ADDRESS, budgetId);
 const firstAdmission = firstBudget?.shotSlotCharges?.[0]?.admissions[0];
 if (firstAdmission === undefined) throw new Error("first judged admission missing");
 expect(await retryDb.get<ProviderOperation>(hostedOperationPath(ACCOUNT, firstAdmission.operationId))).toMatchObject({ state: "not_submitted", actualMicros: 0, accounting: { basis: "proven_not_submitted" } });
 await retryDb.transaction(async (tx) => tx.set(wireRevisionPath, wireRevision));
 const interruptedDb = MemoryStateDatabase.fromDocuments(retryDb.exportDocuments());
 const interruptedWire = createGeminiWireFake({ answer: () => ({ classification: "none", confidence: 1, explanation: "No text." }) });
 const interrupted: StateDatabase = {
  get: interruptedDb.get.bind(interruptedDb), listActions: interruptedDb.listActions.bind(interruptedDb),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => interruptedDb.transaction((tx) => body({
   get: tx.get.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
   create(path, value) { if (path.endsWith("/studioJudgedRead/current")) throw new Error("interrupted judged record"); tx.create(path, value); },
  })),
 };
 const interruptedMeasure = studioMeasurePortOf({ db: interrupted, release, offers: () => catalog.entries, media, worker: { measure: never("worker") }, model: { port: studioModelPortOf(interruptedWire.fetch), keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog }, clock, maxClockSkewMs: 0 });
 {
  await expect(interruptedMeasure.measure(measurement)).rejects.toThrow("interrupted judged record");
  const interruptedBudget = await readStudioCallBudget(interruptedDb, ADDRESS, budgetId);
  const interruptedAdmission = interruptedBudget?.shotSlotCharges?.[0]?.admissions[1];
  if (!interruptedAdmission) throw new Error("interrupted operation missing");
  const interruptedOp = await interruptedDb.get<ProviderOperation>(hostedOperationPath(ACCOUNT, interruptedAdmission.operationId));
  expect(interruptedOp).toMatchObject({ state: "result_ready", actualMicros: null, accounting: { basis: "pending" } });
  expect(await interruptedDb.get(`${hostedOperationPath(ACCOUNT, interruptedAdmission.operationId)}/studioJudgedRead/current`)).toBeNull();
 }
 const firstRead = await retryMeasure.measure(measurement);
 expect(firstRead).toHaveProperty("checks");
 const retried = await readStudioCallBudget(retryDb, ADDRESS, budgetId);
 expect(retried?.shotSlotCharges?.[0]?.admissions).toHaveLength(2);
 const admissions = retried!.shotSlotCharges![0]!.admissions;
 expect(admissions.map((admission) => admission.step)).toEqual([firstAdmission.step, firstAdmission.step]);
 expect(admissions[1]!.operationId).not.toBe(firstAdmission.operationId);
 expect(await retryDb.get<ProviderOperation>(hostedOperationPath(ACCOUNT, admissions[1]!.operationId))).toMatchObject({ state: "settled" });
 expect(retried!.committedMicros).toBeGreaterThan(firstBudget!.committedMicros);
 expect(retryWire.generations).toHaveLength(1);
 const replayedRead = await retryMeasure.measure(measurement);
 expect((await readStudioCallBudget(retryDb, ADDRESS, budgetId))?.shotSlotCharges?.[0]?.admissions).toHaveLength(2);
 expect(replayedRead).toEqual(firstRead);
 expect(retryWire.generations).toHaveLength(1);
 const missingReplayDb = MemoryStateDatabase.fromDocuments(retryDb.exportDocuments());
 await missingReplayDb.transaction(async (tx) => tx.delete(`${hostedOperationPath(ACCOUNT, admissions[1]!.operationId)}/studioJudgedRead/current`));
 const missingReplayMeasure = studioMeasurePortOf({ db: missingReplayDb, release, offers: () => catalog.entries, media, worker: { measure: never("worker") }, model: { port: retryProvider, keys: async () => GEMINI_FAKE_API_KEY, catalog: () => catalog }, clock, maxClockSkewMs: 0 });
 const missingReplay = await missingReplayMeasure.measure(measurement);
 {
  expect(missingReplay).toMatchObject({ unavailable: expect.stringContaining("inconclusive") });
  expect(retryWire.generations).toHaveLength(1);
 }
 // A new worker must consume the saved first verdict and send only the second slot.
 const retryRepository = new ProductionRepository(retryDb, ACCOUNT, { clock, maxClockSkewMs: 0 });
 await retryRepository.release(ADDRESS.productionId, queued.production.revision, lease);
 const resumedLease = await claimAction(retryDb, queued.action.id, queued.production.revision);
 const finished = await runStudioGate(retryDb, ADDRESS, resumedLease, queued.production.revision, { ...rt, measure: retryMeasure, shotAcceptance: origin, expectedEpoch: null });
 expect(finished.action.result).toMatchObject({ result: "pass" });
 expect(JSON.stringify(finished.action.result)).toContain(admissions[1]!.operationId);
 expect(retryWire.generations).toHaveLength(2);
 expect((await readStudioShotAcceptance(retryDb, ADDRESS, candidate.candidateId))?.readSlotsComplete).toBe(true);
 const retryRuntime = { ...rt, db: retryDb, measure: retryMeasure, media: { ...rt.media, store: { ...rt.media.store,
  put: async (target: { readonly accountId: string; readonly productionId: string; readonly unitId: string; readonly operation: string }, bytes: Uint8Array, mediaType: string, guard?: ArtifactWriteGuard) => {
   const stored = await createOwnedArtifactStore({ accountId: target.accountId, source: { productionId: target.productionId, unitId: target.unitId, operation: target.operation }, state: retryDb, store: artifactMemory, ...(guard === undefined ? {} : { guard }) }).put(bytes, mediaType);
   return { digest: stored.digest, bytes: stored.bytes, mediaType: stored.mediaType, durationSeconds: null };
  },
 } } };
 expect(await deliverStudioJournalAct(retryRuntime, ADDRESS, accepted.token, null)).toBe("delivered");
 expect((await readStudioShotAcceptance(retryDb, ADDRESS, candidate.candidateId))?.state).toBe("recorded");
 expect(retryWire.generations).toHaveLength(2);
 acceptedBudgetId = studioCallBudgetId("stage_call", pending.callId);
const delivered = await deliverStudioJournalAct(rt, ADDRESS, accepted.token, null);
expect(delivered).toBe("delivered");
const charged = await readStudioCallBudget(world.db, ADDRESS, acceptedBudgetId);
expect(debitsAtSend).toHaveLength(2);
expect(debitsAtSend.every(({ committed, ownDebit }) => committed > 0 && ownDebit)).toBe(true);
expect(wire.generations).toHaveLength(2);
expect(charged?.committedMicros).toBeGreaterThan(0);
expect(charged?.shotSlotCharges).toHaveLength(2);
expect(charged?.shotSlotCharges?.map((charge) => charge.admissions.length)).toEqual([1, 1]);
expect((await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId))?.state).toBe("recorded");
expect((await readStageCalls(world.db, ADDRESS, "shot-plan")).filter((call) => call.id === pending.callId)).toHaveLength(1);
const recorded = await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId);
if (recorded === null) throw new Error("accepted shot record disappeared");
expect(recorded.readSlotsComplete).toBe(true);
expect(studioShotAcceptanceDigest(recorded)).toBe(studioShotAcceptanceDigest(pending));
expect(studioShotAcceptanceDigest({ ...pending, offerDigest: `sha256:${"1".repeat(64)}` })).not.toBe(studioShotAcceptanceDigest(pending));
expect(studioShotAcceptanceDigest({ ...pending, slots: pending.slots?.slice(1) })).not.toBe(studioShotAcceptanceDigest(pending));
expect(studioShotAcceptanceDigest({ ...pending, slots: pending.slots?.map((slot) => slot.kind === "gate_instrument" ? { ...slot, bindingDigest: `sha256:${"2".repeat(64)}` } : slot) })).not.toBe(studioShotAcceptanceDigest(pending));
const acceptancePath = studioShotAcceptancePath(ADDRESS, candidate.candidateId);
const readOps = await Promise.all((charged?.shotSlotCharges ?? []).map((charge) => world.db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, charge.admissions[0]!.operationId))));
const admitted = readOps.map((op) => { if (op === null) throw new Error("admitted operation disappeared"); return op; });
expect(admitted).toHaveLength(2);
const op1 = admitted[0]!;
const op2 = admitted[1]!;
const parentOf = (op: ProviderOperation): string => { if (op.parentActionId === undefined) throw new Error("operation has no action"); return op.parentActionId; };
const action1 = await world.db.get<Record<string, unknown>>(hostedActionPath(ACCOUNT, parentOf(op1)));
const recordPath = (op: ProviderOperation) => `${hostedOperationPath(ACCOUNT, op.id)}/studioJudgedRead/current`;
const record1 = await world.db.get<Record<string, unknown>>(recordPath(op1));
const record2 = await world.db.get<Record<string, unknown>>(recordPath(op2));
if (record1 === null || record2 === null) throw new Error("settled reads must retain their judged records");
if (action1 === null) throw new Error("first read action disappeared");
const foreignActionId = `${parentOf(op1)}-foreign`;
const firstCharge = charged?.shotSlotCharges?.find((charge) => charge.admissions.some((admission) => admission.operationId === op1.id));
const firstSlot = pending.slots?.find((slot) => slot.kind === "gate_instrument" && studioShotAcceptedWorkIdentity(slot) === firstCharge?.slotId);
if (!charged || !firstCharge || !firstSlot || firstSlot.kind !== "gate_instrument") throw new Error("first accepted read slot missing");
const foreignStep = studioShotInstrumentStep(foreignActionId, firstSlot);
const foreignOp = { ...op1, parentActionId: foreignActionId, logicalStepId: foreignStep };
const foreignBudget = { ...charged, shotSlotCharges: charged.shotSlotCharges?.map((charge) => charge.slotId !== firstCharge.slotId ? charge : {
 ...charge, admissions: charge.admissions.map((admission) => admission.operationId !== op1.id ? admission : { ...admission, step: foreignStep }),
}) };
const reset = async (fixture: { readonly op1: ProviderOperation; readonly op2: ProviderOperation; readonly action1: Record<string, unknown> }) => {
 await world.db.transaction(async (tx) => {
  tx.set(acceptancePath, { ...recorded, state: "pending", readSlotsComplete: false });
  tx.set(hostedOperationPath(ACCOUNT, fixture.op1.id), fixture.op1);
  tx.set(hostedOperationPath(ACCOUNT, fixture.op2.id), fixture.op2);
  tx.set(studioCallBudgetPath(ADDRESS, charged.budgetId), charged);
  tx.delete(hostedActionPath(ACCOUNT, foreignActionId));
  tx.set(hostedActionPath(ACCOUNT, parentOf(fixture.op1)), fixture.action1);
  tx.set(recordPath(op1), record1);
  tx.set(recordPath(op2), record2);
 });
};
const settle = (op: ProviderOperation) => world.db.transaction(async (tx) => { const write = await markStudioShotReadSlotsSettled(tx, ADDRESS, op); write(); });
const marker = async () => (await readStudioShotAcceptance(world.db, ADDRESS, candidate.candidateId))?.readSlotsComplete;
const actionPayload = action1.payload as Record<string, unknown>;
const otherShot = { ...action1, id: foreignActionId, payload: { ...actionPayload, shotAcceptance: { ...(actionPayload.shotAcceptance as Record<string, unknown>), candidateId: `cand_${"f".repeat(32)}` } } };
// Positive control: with both reads intact, settling the last read sets the marker.
await reset({ op1, op2, action1 }); await settle(op2); expect(await marker()).toBe(true);
// One read missing: the first read has not settled.
await reset({ op1: { ...op1, state: "result_ready" }, op2, action1 }); await settle(op2); expect(await marker()).toBe(false);
// One read failed: the first read was never submitted.
await reset({ op1: { ...op1, state: "not_submitted" }, op2, action1 }); await settle(op2); expect(await marker()).toBe(false);
// Stale or other-shot read: the first read's action is bound to another candidate.
await reset({ op1, op2, action1 });
await world.db.transaction(async (tx) => {
 tx.set(hostedActionPath(ACCOUNT, foreignActionId), otherShot);
 tx.set(hostedOperationPath(ACCOUNT, op1.id), foreignOp);
 tx.set(recordPath(op1), { ...record1, actionId: foreignActionId, logicalStepId: foreignStep });
 tx.set(studioCallBudgetPath(ADDRESS, charged.budgetId), foreignBudget);
});
await settle(op2); expect(await marker()).toBe(false);
 await reset({ op1, op2, action1 });
 await world.db.transaction(async (tx) => tx.delete(recordPath(op1)));
 await settle(op2); expect(await marker()).toBe(false);
 await reset({ op1, op2, action1 });
 const firstChecks = record1.checks;
 if (!Array.isArray(firstChecks)) throw new Error("first judged checks missing");
 await world.db.transaction(async (tx) => tx.set(recordPath(op1), { ...record1, usable: false,
  checks: firstChecks.map((check: Record<string, unknown>) => ({ ...check, result: "held", reasons: ["inconclusive"] })) }));
 expect(await readStudioJudgedRead(world.db, ADDRESS, op1, firstSlot)).toMatchObject({ usable: false });
 await settle(op2); expect(await marker()).toBe(false);
 await reset({ op1: { ...op1, accounting: { schema: 1, basis: "owner_write_off" }, actualMicros: op1.maximumMicros }, op2, action1 });
 await settle(op2); expect(await marker()).toBe(false);
 await reset({ op1, op2, action1 });
 await world.db.transaction(async (tx) => tx.set(recordPath(op1), { ...record1, actionId: "foreign-action" }));
 await settle(op2); expect(await marker()).toBe(false);
// Owner write-off first: the first read settled without a result, so the second read's settle must not count it.
await reset({ op1: { ...op1, state: "settled", resultDigest: null, costEvidenceDigest: studioDigest("owner write-off"), actualMicros: op1.maximumMicros }, op2, action1 }); await settle(op2); expect(await marker()).toBe(false);
// Replay: settling the same reads again after the marker is set changes nothing.
await reset({ op1, op2, action1 }); await settle(op2); await settle(op2); await settle(op1); expect(await marker()).toBe(true);
await world.db.transaction(async (tx) => { tx.set(acceptancePath, recorded); });
}, 30_000);
