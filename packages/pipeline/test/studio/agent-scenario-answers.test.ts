import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { AGENT_MADE_SCHEMA, AGENT_READ_SCHEMA, validateAgentAnswer } from "../../src/hosted/studio/agent-answers.ts";
import { validateAudience } from "../../../core/src/studio/documents/audience.ts";
import { agentWorkAnswer } from "../../../providers/test/wire-fakes/agent-scenarios.ts";

/**
 * The agent answers the text fakes give are checked against the answer schemas the studio asks the model to follow: the JSON
 * schema the transport compiles (model-call.ts) and the validator that reads the answer afterwards. A fake whose answer the
 * studio refuses would stop every lane that relies on it, so the fakes' answers are pinned to both.
 */
const digest = (letter: string): string => `sha256:${letter.repeat(64)}`;
const message = (kind: string, items: unknown[], stageId = "pages"): string => JSON.stringify({ work: { kind, stageId }, material: { items, digest: digest("0") } });
const compile = (schema: object) => new Ajv2020({ strict: false, allErrors: false }).compile(schema);

const revise = message("revise", [
  { kind: "base", id: "script", digest: digest("b"), value: { revision: 2, content: { lines: [{ id: "L1", text: "One." }, { id: "L2", text: "Two." }] } } },
  { kind: "note", id: "note-1", digest: digest("c"), value: { noteId: "note-1", body: "Plainer.", anchor: { kind: "lines", fromLineId: "L2", toLineId: "L2" } } },
]);

describe("agent scenario answers follow the answer schemas", () => {
  test("a revise answer satisfies the made schema and its validator", () => {
    const answer = agentWorkAnswer(revise);
    expect(compile(AGENT_MADE_SCHEMA)(answer)).toBe(true);
    expect(validateAgentAnswer("agent_made", answer).valid).toBe(true);
  });

  test("a read answer satisfies the read schema and its validator", () => {
    const answer = agentWorkAnswer(message("read", [{ kind: "subject", id: "pages@3", digest: digest("a"), value: {} }]));
    expect(compile(AGENT_READ_SCHEMA)(answer)).toBe(true);
    expect(validateAgentAnswer("agent_read", answer).valid).toBe(true);
  });

  test("a make answer satisfies the made schema, its validator and the audience document schema", () => {
    const answer = agentWorkAnswer(message("make", [{ kind: "stage", id: "audience", digest: digest("a"), value: {} }], "audience")) as { documents: { artifactId: string; operations: { value: unknown }[] }[] };
    expect(compile(AGENT_MADE_SCHEMA)(answer)).toBe(true);
    expect(validateAgentAnswer("agent_made", answer).valid).toBe(true);
    expect(answer.documents.map((document) => document.artifactId)).toEqual(["audience"]);
    expect(validateAudience(answer.documents[0]!.operations[0]!.value).valid).toBe(true);
  });

  test("an operation with no `from` key is refused by both checks", () => {
    const answer = agentWorkAnswer(revise) as { documents: { operations: Record<string, unknown>[] }[] };
    const { from: _from, ...withoutFrom } = answer.documents[0]!.operations[0]!;
    const broken = { ...answer, documents: [{ ...answer.documents[0]!, operations: [withoutFrom] }] };
    const validate = compile(AGENT_MADE_SCHEMA);
    expect(validate(broken)).toBe(false);
    expect(validate.errors?.[0]?.keyword).toBe("required");
    expect(validateAgentAnswer("agent_made", broken).valid).toBe(false);
  });
});
