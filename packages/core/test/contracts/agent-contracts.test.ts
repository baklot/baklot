import { describe, expect, test } from "bun:test";
import { AGENT_RULES_SCHEMA_SHA256, validateStudioAgentRules } from "../../src/studio/agent-rules.ts";
import { AGENT_CHARTER_SCHEMA_SHA256, validateStudioAgentCharter } from "../../src/studio/agent-charter.ts";
import { AGENT_TASK_SCHEMA_SHA256, studioAgentItemPatterns, validateStudioAgentTask, validateStudioAgentTaskForStage } from "../../src/studio/agent-task.ts";
import { AGENT_EXECUTOR_SCHEMA_SHA256, validateStudioAgentExecutor } from "../../src/studio/agent-executor.ts";
import {
  AGENT_CANDIDATE_SCHEMA_SHA256, AGENT_READ_SCHEMA_SHA256, AGENT_WORK_SCHEMA_SHA256,
  studioAgentCandidateDefValidators, studioAgentReadDefValidators, studioAgentReadSchema, studioAgentReadSlot, studioAgentWorkDefValidators,
  validateStudioAgentCandidate, validateStudioAgentRead, validateStudioAgentWorkRecord,
} from "../../src/studio/agent-work.ts";
import { validateStudioStageDefinition } from "../../src/studio/stage.ts";
import { readHouseContent } from "../house-pack.ts";
import { readJson, validatorFor, type Mirror } from "./harness.ts";
import { runMirrorAgreement, zodMirror } from "./mirror-agreement.ts";

const taskMirror: Mirror = (value) => {
  const parsed = validateStudioAgentTask(value);
  if (!parsed.valid) return parsed;
  const stage = validateStudioStageDefinition(readJson(`contracts/studio/stages/${parsed.value.stage}.json`));
  if (!stage.valid) throw new Error(`invalid stage ${parsed.value.stage}: ${JSON.stringify(stage.failures)}`);
  return validateStudioAgentTaskForStage(value, stage.value);
};

runMirrorAgreement("contracts/studio/agent-rules.schema.json", zodMirror(validateStudioAgentRules), AGENT_RULES_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-charter.schema.json", zodMirror(validateStudioAgentCharter), AGENT_CHARTER_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-task.schema.json", taskMirror, AGENT_TASK_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-executor.schema.json", zodMirror(validateStudioAgentExecutor), AGENT_EXECUTOR_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-work.schema.json", zodMirror(validateStudioAgentWorkRecord, studioAgentWorkDefValidators), AGENT_WORK_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-candidate.schema.json", zodMirror(validateStudioAgentCandidate, studioAgentCandidateDefValidators), AGENT_CANDIDATE_SCHEMA_SHA256);
runMirrorAgreement("contracts/studio/agent-read.schema.json", zodMirror(validateStudioAgentRead, studioAgentReadDefValidators), AGENT_READ_SCHEMA_SHA256);

describe("agent contract context", () => {
  test("work may carry the budget it draws on, and that budget is not empty", () => {
    const validate = validatorFor("https://backlot.local/contracts/studio/agent-work.schema.json");
    const budgeted = readJson("contracts/studio/agent-work/valid-budgeted.json") as Record<string, unknown>;
    expect(typeof budgeted.budgetId).toBe("string");
    expect(validate(budgeted)).toBe(true);
    expect(validateStudioAgentWorkRecord(budgeted).valid).toBe(true);
    for (const value of [{ ...budgeted, budgetId: "" }, { ...budgeted, budgetId: 3 }]) {
      expect(validate(value)).toBe(false);
      expect(validateStudioAgentWorkRecord(value).valid).toBe(false);
    }
  });

  test("approval work requires a person and a matching released hold", () => {
    const validate = validatorFor("https://backlot.local/contracts/studio/agent-work.schema.json");
    const legacy = readJson("contracts/studio/agent-work/valid-queued.json") as Record<string, unknown>;
    const hold = "11111111-1111-4111-8111-111111111111";
    const other = "22222222-2222-4222-8222-222222222222";
    const startedBy = { ...(legacy.startedBy as Record<string, unknown>), kind: "approval", id: hold };
    const approved = { ...legacy, startedBy, authorizedEpoch: hold, releaseHoldId: hold };
    for (const value of [legacy, approved]) {
      expect(validate(value)).toBe(true);
      expect(validateStudioAgentWorkRecord(value).valid).toBe(true);
    }
    const { authorizedEpoch: _epoch, ...missingEpoch } = approved;
    const { releaseHoldId: _release, ...missingRelease } = approved;
    const invalid = [
      { value: missingEpoch, path: "", keyword: "required" },
      { value: missingRelease, path: "", keyword: "required" },
      { value: { ...approved, authorizedEpoch: null }, path: "/authorizedEpoch", keyword: "type" },
      { value: { ...approved, startedBy: { ...startedBy, id: "not-a-hold" } }, path: "/startedBy/id", keyword: "pattern" },
      { value: { ...approved, startedBy: { ...startedBy, person: { kind: "agent", clientId: "fixture", onBehalfOf: "account_example" } } }, path: "/startedBy/person/kind", keyword: "const" },
    ];
    for (const { value, path, keyword } of invalid) {
      expect(validate(value)).toBe(false);
      expect(validate.errors?.some((error) => error.instancePath === path && error.keyword === keyword)).toBe(true);
      expect(validateStudioAgentWorkRecord(value).valid).toBe(false);
    }
    // JSON Schema cannot compare sibling values; the runtime mirror enforces those equalities.
    for (const value of [{ ...approved, authorizedEpoch: other }, { ...approved, releaseHoldId: other }]) {
      expect(validate(value)).toBe(true);
      expect(validateStudioAgentWorkRecord(value).valid).toBe(false);
    }
  });

  test("a charter's role must match its filename", () => {
    const value = readJson("contracts/studio/agent-charter/valid-charter.json");
    expect(validateStudioAgentCharter(value, "story-editor").valid).toBe(true);
    const wrong = validateStudioAgentCharter(value, "producer");
    expect(wrong.valid).toBe(false);
    if (!wrong.valid) expect(wrong.failures.map((f) => f.field)).toEqual(["role"]);
  });

  test("the audio task arm matches the schema and rejects malformed overrides", () => {
    const validate = validatorFor("https://backlot.local/contracts/studio/agent-task.schema.json");
    const parsed = validateStudioAgentTask(readHouseContent("agent-tasks", "shot-plan.json"));
    if (!parsed.valid || !parsed.value.media?.audio.make) throw new Error("invalid audio task fixture");
    const task = parsed.value;
    const audio = task.media!.audio;
    expect(validate(task)).toBe(true);
    const { reads: _reads, ...withoutReads } = audio;
    const invalid = [
      { ...task, media: {} },
      { ...task, media: { audio: withoutReads } },
      { ...task, media: { audio: { ...audio, unexpected: true } } },
      { ...task, media: { audio: { ...audio, make: { ...audio.make!, maxOutputTokens: 0 } } } },
      { ...task, media: { audio: { ...audio, reads: [{ ...audio.reads[0]!, gate: true, subjects: "primary" }] } } },
    ];
    for (const value of invalid) {
      expect(validate(value)).toBe(false);
      expect(validateStudioAgentTask(value).valid).toBe(false);
    }
  });

  test("a task cannot be checked against a different stage", () => {
    const task = readJson("contracts/studio/agent-task/valid-pages.json");
    const stage = validateStudioStageDefinition(readJson("contracts/studio/stages/audience.json"));
    if (!stage.valid) throw new Error("invalid audience stage");
    const result = validateStudioAgentTaskForStage(task, stage.value);
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.failures.some((failure) => failure.field === "stage")).toBe(true);
  });

  test("an enabled audience document task is accepted once its validator is registered", () => {
    const source = readJson("contracts/studio/agent-task/invalid-unvalidated-document.json") as { make: Record<string, unknown> };
    const task = { ...source, stage: "audience", make: { ...source.make, role: "producer", targets: ["audience"] }, reads: [] };
    const stage = validateStudioStageDefinition(readJson("contracts/studio/stages/audience.json"));
    if (!stage.valid) throw new Error("invalid audience stage");
    expect(validateStudioAgentTaskForStage(task, stage.value).valid).toBe(true);
  });

  test("a routed revision validates the destination task's targets, not every stage artifact", () => {
    const parsed = validateStudioAgentTask(readJson("contracts/studio/agent-task/valid-pages.json"));
    const pages = validateStudioStageDefinition(readJson("contracts/studio/stages/pages.json"));
    const cut = validateStudioStageDefinition(readJson("contracts/studio/stages/cut.json"));
    if (!parsed.valid || !pages.valid || !cut.valid || !parsed.value.revise || !parsed.value.make) throw new Error("invalid task or stage fixture");
    const routed = { ...parsed.value, revise: { ...parsed.value.revise, at: "cut" as const } };
    const target = { ...parsed.value, stage: "cut" as const, make: { ...parsed.value.make, role: "editor" as const, targets: ["timeline"] }, revise: null, reads: [] };
    expect(validateStudioAgentTaskForStage(routed, pages.value, { cut: cut.value }, { cut: target }).valid).toBe(true);
    const missing = validateStudioAgentTaskForStage(routed, pages.value, { cut: cut.value });
    expect(missing.valid).toBe(false);
    if (!missing.valid) expect(missing.failures.some((failure) => failure.field === "revise.at")).toBe(true);
    const unvalidated = { ...target, make: { ...target.make, targets: ["cut-proxy"] } };
    const rejected = validateStudioAgentTaskForStage(routed, pages.value, { cut: cut.value }, { cut: unvalidated });
    expect(rejected.valid).toBe(false);
    if (!rejected.valid) expect(rejected.failures.some((failure) => failure.field === "revise.at")).toBe(true);
  });

  test("explicit subjects require a primary while an omitted selector preserves the existing rule", () => {
    const task = validateStudioAgentTask(readJson("contracts/studio/agent-task/valid-primary-read.json"));
    const stage = validateStudioStageDefinition(readJson("contracts/studio/stages/pages.json"));
    if (!task.valid || !stage.valid) throw new Error("invalid primary-read fixture");
    const withoutPrimary = { ...stage.value, artifacts: { ...stage.value.artifacts, primary: null } };
    for (const subjects of ["primary", "items"] as const) {
      const selected = { ...task.value, reads: task.value.reads.map((read) => ({ ...read, subjects })) };
      const result = validateStudioAgentTaskForStage(selected, withoutPrimary);
      expect(result.valid).toBe(false);
      if (!result.valid) expect(result.failures.map((failure) => failure.field)).toContain("reads[0].subjects");
    }
    const existing = { ...task.value, reads: task.value.reads.map(({ subjects: _subjects, ...read }) => read) };
    expect(validateStudioAgentTaskForStage(existing, withoutPrimary).valid).toBe(true);
    expect(validateStudioAgentTaskForStage(task.value, stage.value).valid).toBe(true);
  });

  test("item patterns cannot select the primary through a wildcard", () => {
    const task = validateStudioAgentTask(readJson("contracts/studio/agent-task/valid-primary-read.json"));
    const stage = validateStudioStageDefinition(readJson("contracts/studio/stages/pages.json"));
    if (!task.valid || !stage.valid) throw new Error("invalid primary-read fixture");
    const items = { ...task.value, reads: task.value.reads.map((read) => ({ ...read, subjects: "items" as const })) };
    const primaryOnly = { ...stage.value, artifacts: { primary: "reel/takes", patterns: ["reel/takes", "reel/*"] } };
    expect(studioAgentItemPatterns(primaryOnly)).toEqual([]);
    expect(validateStudioAgentTaskForStage(items, primaryOnly).valid).toBe(false);
    const withItems = { ...primaryOnly, artifacts: { ...primaryOnly.artifacts, patterns: [...primaryOnly.artifacts.patterns, "take/*/*", "reel/*/*"] } };
    expect(studioAgentItemPatterns(withItems)).toEqual(["take/*/*", "reel/*/*"]);
    expect(validateStudioAgentTaskForStage(items, withItems).valid).toBe(true);
  });

  test("gate reads reject both explicit subject selectors", () => {
    const task = validateStudioAgentTask(readJson("contracts/studio/agent-task/valid-primary-read.json"));
    if (!task.valid) throw new Error("invalid primary-read fixture");
    for (const subjects of ["primary", "items"]) {
      const value = { ...task.value, reads: task.value.reads.map((read) => ({ ...read, gate: true, subjects })) };
      expect(validateStudioAgentTask(value).valid).toBe(false);
    }
    const gate = { ...task.value, reads: task.value.reads.map(({ subjects: _subjects, ...read }) => ({ ...read, gate: true })) };
    expect(validateStudioAgentTask(gate).valid).toBe(true);
  });

  test("bounded instructions and reads count Unicode code points", () => {
    expect(validateStudioAgentRules({ schemaVersion: 1, rules: ["\u{1D11E}".repeat(400)] }).valid).toBe(true);
    expect(validateStudioAgentRules({ schemaVersion: 1, rules: ["\u{1D11E}".repeat(401)] }).valid).toBe(false);
    const value = readJson("contracts/studio/agent-read/valid-revision.json") as Record<string, unknown>;
    expect(validateStudioAgentRead({ ...value, text: "\u{1D11E}".repeat(2000) }).valid).toBe(true);
    expect(validateStudioAgentRead({ ...value, text: "\u{1D11E}".repeat(2001) }).valid).toBe(false);
  });

  test("every read outcome maps to its gate result", () => {
    const value = readJson("contracts/studio/agent-read/valid-gate.json") as Record<string, unknown>;
    for (const [outcome, result] of [["no_concerns", "pass"], ["concern", "fail"], ["inconclusive", "env_blocked"]]) {
      const gate = { ...(value.gate as Record<string, unknown>), result };
      expect(validateStudioAgentRead({ ...value, outcome, gate }).valid).toBe(true);
      expect(validateStudioAgentRead({ ...value, outcome, gate: { ...gate, result: "wrong" } }).valid).toBe(false);
    }
  });

  test("read slots keep subject identity while revision and action currency moves", () => {
    const revision = studioAgentReadSchema.parse(readJson("contracts/studio/agent-read/valid-revision.json"));
    if (revision.subject.kind !== "revision") throw new Error("expected revision fixture");
    expect(studioAgentReadSlot({ ...revision, subject: { ...revision.subject, revision: 2, digest: `sha256:${"b".repeat(64)}` } })).toBe(studioAgentReadSlot(revision));
    expect(studioAgentReadSlot({ ...revision, subject: { ...revision.subject, artifactId: "dialogue" } })).not.toBe(studioAgentReadSlot(revision));
    expect(studioAgentReadSlot({ ...revision, role: "producer" })).not.toBe(studioAgentReadSlot(revision));
    const gate = studioAgentReadSchema.parse(readJson("contracts/studio/agent-read/valid-gate.json"));
    if (gate.subject.kind !== "gate") throw new Error("expected gate fixture");
    expect(studioAgentReadSlot({ ...gate, subject: { ...gate.subject, actionId: "action-2" } })).toBe(studioAgentReadSlot(gate));
    expect(studioAgentReadSlot({ ...gate, subject: { ...gate.subject, unitId: "other-unit" } })).not.toBe(studioAgentReadSlot(gate));
    expect(studioAgentReadSlot({ ...gate, subject: { ...gate.subject, gate: "board" } })).not.toBe(studioAgentReadSlot(gate));
    const candidate = { role: revision.role, subject: { kind: "candidate" as const, candidateId: `cand_${"a".repeat(32)}` } };
    expect(studioAgentReadSlot({ ...candidate, subject: { ...candidate.subject, candidateId: `cand_${"b".repeat(32)}` } })).not.toBe(studioAgentReadSlot(candidate));
  });
});
