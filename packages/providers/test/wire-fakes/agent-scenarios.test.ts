import { describe, expect, test } from "bun:test";
import { AGENT_SCENARIO_ANSWER_TEXT, agentWorkAnswer, textPointerOf } from "./agent-scenarios.ts";

const message = (kind: string, stageId: string, items: unknown[]): string =>
  JSON.stringify({ work: { kind, stageId }, material: { items, digest: "sha256:0" } });

describe("agent scenario fake", () => {
  test("a read cites the first item of its material", () => {
    const answer = agentWorkAnswer(message("read", "script-review", [{ kind: "subject", id: "pages@3", digest: "sha256:a", value: {} }]));
    expect(answer).toEqual({ outcome: "no_concerns", text: expect.any(String), evidence: [{ id: "pages@3", digest: "sha256:a" }] });
  });

  test("a revise changes the text its note is anchored to and answers the note once", () => {
    const items = [
      { kind: "base", id: "script-1", digest: "sha256:b", value: { revision: 2, content: { lines: [{ id: "L1", text: "One." }, { id: "L2", text: "Two." }] } } },
      { kind: "note", id: "note-1", digest: "sha256:c", value: { noteId: "note-1", body: "Plainer.", anchor: { kind: "lines", fromLineId: "L2", toLineId: "L2" }, author: "you" } },
    ];
    const answer = agentWorkAnswer(message("revise", "pages", items)) as {
      documents: { artifactId: string; operations: { op: string; path: string; from: null; before: string; value: string }[] }[];
      answers: { noteId: string; body: string }[];
    };
    expect(answer.documents).toEqual([{ artifactId: "script-1", operations: [{ op: "set", path: "/lines/1/text", from: null, before: "Two.", value: "Two. (revised)" }] }]);
    expect(answer.answers).toEqual([{ noteId: "note-1", body: AGENT_SCENARIO_ANSWER_TEXT }]);
  });

  test("a note with no anchor changes the first text of the document", () => {
    const pointer = textPointerOf({ lines: [{ id: "L1", text: "One." }, { id: "L2", text: "Two." }] }, null);
    expect(pointer).toEqual({ path: "/lines/0/text", value: "One." });
  });

  test("a make of the audience is answered with one root set of the whole document, and a make of a stage with no entry is not answered", () => {
    const answer = agentWorkAnswer(message("make", "audience", [{ kind: "stage", id: "audience", digest: "sha256:a", value: {} }])) as { documents: { artifactId: string; operations: { op: string; path: string }[] }[]; expectedEffects: string[]; answers: unknown[] };
    expect(answer.documents.map((document) => [document.artifactId, document.operations.map((operation) => `${operation.op} ${JSON.stringify(operation.path)}`)])).toEqual([["audience", ['set ""']]]);
    expect(answer.expectedEffects).toHaveLength(1);
    expect(answer.answers).toEqual([]);
    expect(agentWorkAnswer(message("make", "treatment", []))).toBeNull();
  });

  test("a request that is not agent work is not answered here", () => {
    expect(agentWorkAnswer('Replace "a" with "b" on a script line.')).toBeNull();
    expect(agentWorkAnswer(JSON.stringify({ work: { kind: "publish", stageId: "pages" }, material: { items: [] } }))).toBeNull();
  });
});
