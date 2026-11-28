import { changeOperationSchema, type ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import { artifactTypeSchema, type ArtifactType, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { studioAgentTaskForMedium } from "../../../../core/src/studio/agent-task.ts";
import { studioAgentContextSchema, type StudioAgentContext, type StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { Json } from "../production-state.ts";
import { canonicalStateJson } from "../state-values.ts";
import { validateAgentAnswer } from "./agent-answers.ts";
import { isStudioAgentReadMaterialKind, loadAgentBaseDocuments, studioAgentStageScope } from "./agent-context.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { readStudioCommission } from "./commission-store.ts";
import type { StudioAgentOutput } from "./agent-ports.ts";
import { readAgentWork } from "./agent-records.ts";
import { loadStageBindingSource } from "./stage-calls.ts";
import { applyOperations, loadStudioChangeReads, refuseOperations, validateStudioChangeDocument } from "./change.ts";
import { studioChangeRules } from "./change-rules/index.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { loadStudioTechniqueRegistry } from "./techniques.ts";
import { STUDIO_STAGE_MODULES } from "./stages/index.ts";

export type StudioAgentValidation<T> =
  | { readonly valid: true; readonly value: T }
  | { readonly valid: false; readonly failures: readonly { readonly field: string; readonly reason: string }[] };

type Made = NonNullable<StudioAgentOutput["made"]>;
type Generation = NonNullable<StudioAgentOutput["generation"]>;
type Read = NonNullable<StudioAgentOutput["read"]>;
type Answers = StudioAgentOutput["answers"];
type WireOperation = { op: ChangeOperation["op"]; path: string; from: string | null; before: Json; value: Json };
type MadeWire = { documents: { artifactId: string; operations: WireOperation[] }[]; expectedEffects: string[]; answers: { noteId: string; body: string }[] };
type GenerationWire = Generation & { answers: { noteId: string; body: string }[] };
type ReadWire = Read;
const MAX_DOCUMENT = 262_144;

function invalid(field: string, reason: string): StudioAgentValidation<never> { return { valid: false, failures: [{ field, reason }] }; }
function validManifest(context: StudioAgentContext): boolean {
  return studioAgentContextSchema.safeParse(context).success && context.digest === studioDigest(context.items);
}
function matches(id: string, pattern: string): boolean {
  const parts = id.split("/"), expected = pattern.split("/");
  return parts.length === expected.length && expected.every((part, index) => part === "*" || part === parts[index]);
}
function cleanText(value: string): string { return value.replace(/[\u2013\u2014]/g, ", "); }
function cleanValue(value: Json): Json {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(cleanValue);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cleanValue(child)]));
  return value;
}
function answerFailure(work: StudioAgentWorkRecord, answers: readonly { readonly noteId: string; readonly body: string }[], checkedStage = false): StudioAgentValidation<never> | null {
  const wanted = work.kind === "revise" ? work.noteIds : [];
  if (new Set(wanted).size !== wanted.length || (!checkedStage && answers.length !== wanted.length) || new Set(answers.map((item) => item.noteId)).size !== answers.length || (!checkedStage && answers.some((item) => !wanted.includes(item.noteId)))) {
    return invalid("answers", checkedStage ? "answer a note at most once" : "answer each work note exactly once and no other note");
  }
  if (answers.some((answer) => [...cleanText(answer.body)].length > 600)) return invalid("answers", "an answer exceeds the limit after text normalization");
  return null;
}
function cleanAnswers(answers: readonly { readonly noteId: string; readonly body: string }[]): Answers {
  return answers.map(({ noteId, body }) => ({ noteId, body: cleanText(body) }));
}
function contextFailure(work: StudioAgentWorkRecord, context: StudioAgentContext): StudioAgentValidation<never> | null {
  if (!validManifest(context)) return invalid("context", "the context manifest or its digest is invalid");
  if (!context.items.some((item) => item.kind === "stage" && item.id === work.stageId)) return invalid("context", "the context does not name the work stage");
  for (const id of work.noteIds) if (!context.items.some((item) => item.kind === "note" && item.id === id)) return invalid("context", `note ${id} was not in the material`);
  return null;
}

export async function validateAgentMade(rt: StudioRuntime, address: StudioAddress, work: StudioAgentWorkRecord, answer: unknown, context: StudioAgentContext): Promise<StudioAgentValidation<{ readonly made: Made; readonly answers: Answers }>> {
  const wire = validateAgentAnswer("agent_made", answer);
  if (!wire.valid) return wire;
  const supplied = wire.value as MadeWire;
  const manifestFailure = contextFailure(work, context);
  if (manifestFailure) return manifestFailure;
  const candidateCheck = STUDIO_STAGE_MODULES[work.stageId].checkCandidate;
  const notesFailure = answerFailure(work, supplied.answers, candidateCheck !== undefined);
  if (notesFailure) return notesFailure;
  if (supplied.expectedEffects.some((effect) => [...cleanText(effect)].length > 300)) return invalid("expectedEffects", "an effect exceeds the limit after text normalization");
  if (work.productionId !== address.productionId || (work.kind !== "make" && work.kind !== "revise")) return invalid("work", "not document work in this production");
  const stored = await readAgentWork(rt.db, address, work.workId);
  if (!stored || stored.productionId !== work.productionId || stored.stageId !== work.stageId || stored.role !== work.role || stored.kind !== work.kind || stored.attempt !== work.attempt || stored.inputBindingDigest !== work.inputBindingDigest || canonicalStateJson(stored.bases) !== canonicalStateJson(work.bases) || canonicalStateJson(stored.from) !== canonicalStateJson(work.from) || canonicalStateJson(stored.subject) !== canonicalStateJson(work.subject) || canonicalStateJson(stored.startedBy) !== canonicalStateJson(work.startedBy) || stored.notesStageId !== work.notesStageId || canonicalStateJson(stored.noteIds) !== canonicalStateJson(work.noteIds) || (stored.context !== null && canonicalStateJson(stored.context) !== canonicalStateJson(context))) return invalid("work", "work does not belong to this account and production");
  const tasks = loadStudioAgentTasks();
  const [source, commission] = await Promise.all([loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address)]);
  const scope = studioAgentStageScope(source, (await source.productionView()).state, commission);
  const targetTask = studioAgentTaskForMedium(tasks[work.stageId], scope.medium);
  const task = work.kind === "make" ? targetTask.make : studioAgentTaskForMedium(tasks[work.notesStageId ?? work.stageId], scope.medium).revise;
  if (!task || task.returns !== "document" || task.role !== work.role || (work.kind === "revise" && "at" in task && (task.at ?? (work.notesStageId ?? work.stageId)) !== work.stageId)) return invalid("work", "the task does not make documents for this stage");
  const stage = effectiveStageDefinition(loadStudioStageRegistry(), work.stageId, scope).definition;
  const targets = targetTask.make?.targets ?? stage.artifacts.patterns;
  if (work.kind === "make" && targets.some((pattern) => !supplied.documents.some((document) => matches(document.artifactId, pattern)))) return invalid("documents", "the make must provide every target");
  const bases = await loadAgentBaseDocuments(rt, address, work, source);
  for (const base of bases) if (!context.items.some((item) => item.kind === "base" && item.id === base.artifactId && item.digest === base.digest)) return invalid("context", `base ${base.artifactId} was not in the material`);
  const reads = await loadStudioChangeReads(rt.db, address);
  const seen = new Set<string>();
  const documents: { artifactId: string; operations: ChangeOperation[] }[] = [];
  for (const [index, document] of supplied.documents.entries()) {
    const field = `documents.${index}`;
    if (seen.has(document.artifactId)) return invalid(`${field}.artifactId`, "duplicate artifact");
    seen.add(document.artifactId);
    if (!targets.some((pattern) => matches(document.artifactId, pattern)) || !stage.artifacts.patterns.some((pattern) => matches(document.artifactId, pattern))) return invalid(`${field}.artifactId`, "artifact is not a target of this stage");
    const parsedType = artifactTypeSchema.safeParse(document.artifactId.split("/", 1)[0]);
    if (!parsedType.success) return invalid(`${field}.artifactId`, "unknown artifact type");
    const type: ArtifactType = parsedType.data;
    const base = bases.find((item) => item.artifactId === document.artifactId);
    if (base && base.type !== type) return invalid(field, "the base has a different artifact type");
    if (!base && source.snapshots.some((item) => item.artifactId === document.artifactId)) return invalid(field, "an existing target is missing from the work bases");
    const operations: ChangeOperation[] = [];
    for (const [opIndex, operation] of document.operations.entries()) {
      // Wire validation above must succeed before nullable from is removed.
      const { from, ...rest } = operation;
      const normalized = { ...rest, value: cleanValue(rest.value), ...(from === null ? {} : { from }) };
      const parsed = changeOperationSchema.safeParse(normalized);
      if (!parsed.success) return invalid(`${field}.operations.${opIndex}`, parsed.error.issues.map((issue) => issue.message).join("; "));
      operations.push(parsed.data);
    }
    if (operations.length === 0) return invalid(`${field}.operations`, "a document needs an operation");
    const scope = work.kind === "revise" && stage.change?.artifactType === type ? stage.change : null;
    if (scope !== null) {
      if (!base) return invalid(field, "a scoped revision needs its base");
      const restrictions = studioChangeRules(type)?.operationRestrictions;
      const refusal = refuseOperations({ ...scope, stageId: work.stageId, ...(restrictions === undefined ? {} : { operationRestrictions: restrictions }) }, operations, base.content, reads, "agent_proposal");
      if (refusal) return invalid(refusal.pointer ?? `${field}.operations`, refusal.detail);
      let after: Json;
      try { after = applyOperations(base.content, operations); }
      catch (error) { return invalid(`${field}.operations`, error instanceof Error ? error.message : "operations do not apply"); }
      if (Buffer.byteLength(canonicalStateJson(after), "utf8") > MAX_DOCUMENT) return invalid(field, "the resulting document exceeds 262144 bytes");
    } else {
      const operation = operations[0];
      if (operations.length !== 1 || !operation || operation.op !== "set" || operation.path !== "" || operation.from !== undefined || operation.value === undefined) return invalid(`${field}.operations`, "a whole document requires one root set");
      const after = operation.value as Json;
      if (Buffer.byteLength(canonicalStateJson(after), "utf8") > MAX_DOCUMENT) return invalid(field, "the resulting document exceeds 262144 bytes");
      const refusal = validateStudioChangeDocument(type, { before: base?.content ?? null, after, operations, origin: "agent_proposal", reads });
      if (refusal) return invalid(refusal.pointer ?? field, refusal.detail);
    }
    documents.push({ artifactId: document.artifactId, operations });
  }
  if (candidateCheck !== undefined) {
    const candidateDocuments = documents.map((document) => {
      const base = bases.find((item) => item.artifactId === document.artifactId);
      const first = document.operations[0];
      const content = document.operations.length === 1 && first?.op === "set" && first.path === "" && first.value !== undefined
        ? first.value as Json : applyOperations(base?.content ?? null, document.operations);
      return { artifactId: document.artifactId, content };
    });
    const codes = await candidateCheck(rt, address, {
      work, base: bases.map((base) => ({ artifactId: base.artifactId, revision: base.revision ?? 0, digest: base.digest, content: base.content })),
      documents: candidateDocuments, answers: cleanAnswers(supplied.answers),
    });
    if (codes.length > 0) return { valid: false, failures: codes.map((reason) => ({ field: "candidate", reason })) };
  }
  documents.sort((a, b) => targets.findIndex((pattern) => matches(a.artifactId, pattern)) - targets.findIndex((pattern) => matches(b.artifactId, pattern)));
  return { valid: true, value: { made: { documents, expectedEffects: supplied.expectedEffects.map(cleanText) }, answers: cleanAnswers(supplied.answers) } };
}

export function validateAgentGeneration(work: StudioAgentWorkRecord, answer: unknown, context: StudioAgentContext, medium: StudioMedium = "picture"): StudioAgentValidation<{ readonly generation: Generation; readonly answers: Answers }> {
  const wire = validateAgentAnswer("agent_generation", answer);
  if (!wire.valid) return wire;
  const value = wire.value as GenerationWire;
  const manifestFailure = contextFailure(work, context);
  if (manifestFailure) return manifestFailure;
  const notesFailure = answerFailure(work, value.answers);
  if (notesFailure) return notesFailure;
  if ([...cleanText(value.steeringNote)].length > 500) return invalid("steeringNote", "the note exceeds the limit after text normalization");
  if (value.requirements.some((item) => [...cleanText(item.reason)].length > 300)) return invalid("requirements", "a reason exceeds the limit after text normalization");
  if (work.kind !== "revise") return invalid("work", "generation requests revise existing work");
  const task = studioAgentTaskForMedium(loadStudioAgentTasks()[work.notesStageId ?? work.stageId], medium).revise;
  if (!task || task.returns !== "generation_request" || task.role !== work.role || (task.at ?? (work.notesStageId ?? work.stageId)) !== work.stageId) return invalid("work", "the task does not request generation for this stage");
  if (!context.items.some((item) => item.kind === "unit" && item.id === value.unit)) return invalid("unit", "the unit was not listed in the material");
  for (const [index, requirement] of value.requirements.entries()) {
    if (!Object.hasOwn(loadStudioTechniqueRegistry().guarantees.guarantees, requirement.guarantee)) return invalid(`requirements.${index}.guarantee`, "the guarantee is not registered");
  }
  return { valid: true, value: { generation: { unit: value.unit, steeringNote: cleanText(value.steeringNote), requirements: value.requirements.map(({ guarantee, reason }) => ({ guarantee, reason: cleanText(reason) })) }, answers: cleanAnswers(value.answers) } };
}

export function validateAgentRead(work: StudioAgentWorkRecord, answer: unknown, context: StudioAgentContext, medium: StudioMedium = "picture"): StudioAgentValidation<{ readonly read: Read; readonly answers: Answers }> {
  const wire = validateAgentAnswer("agent_read", answer);
  if (!wire.valid) return wire;
  const value = wire.value as ReadWire;
  const manifestFailure = contextFailure(work, context);
  if (manifestFailure) return manifestFailure;
  if ([...cleanText(value.text)].length > 2000) return invalid("text", "the read exceeds the limit after text normalization");
  const task = studioAgentTaskForMedium(loadStudioAgentTasks()[work.stageId], medium);
  const isRead = work.kind === "read"
    ? task.reads.some((read) => read.role === work.role) || (work.subject?.kind === "gate" && task.make?.returns === "read" && task.make.gate && task.make.role === work.role)
    : work.kind === "make" && task.make?.returns === "read" && task.make.role === work.role;
  if (!isRead || work.subject === null) return invalid("work", "the task has no bound subject for this read");
  if (!context.items.some((item) => isStudioAgentReadMaterialKind(item.kind))) return invalid("context", "the read subject was not in the material");
  for (const [index, evidence] of value.evidence.entries()) {
    if (!context.items.some((item) => item.id === evidence.id && item.digest === evidence.digest)) return invalid(`evidence.${index}`, "the cited id and digest were not in the material");
  }
  return { valid: true, value: { read: { outcome: value.outcome, text: cleanText(value.text), evidence: value.evidence }, answers: [] } };
}
