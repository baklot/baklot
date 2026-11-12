/**
 * The literal-replace scenario for the text wire fakes (studio-application phase D, slice IN1). The studio path asks an
 * interpreter for `Replace "<old>" with "<new>"` on a script line. The OpenAI and Gemini fakes answer that request here,
 * so the path can run the interpreter against a fake. Nothing here is a vendor model output: the answer is authored by
 * these rules and is listed as unproven in each recordings file.
 *
 * The user message a fake reads must be JSON of this shape (the change context of contract.ts, StudioChangeContext):
 *   { "request": { "text": "<the instruction>" }, "context": { "items": [ { "kind": "editable", "id": "<pointer>", "digest": "...", "value": "<string>" } ] } }
 * Only items with kind "editable" and a string value are searched. The item id is used as the JSON Pointer of the set.
 */

/** The context item kind whose string value a literal replace may change. */
export const EDITABLE_CONTEXT_KIND = "editable";

/** One edit to a string field, the shape of a `set` change operation (packages/core/src/studio/change-proposal.ts). */
export interface ScenarioOperation {
  readonly op: "set";
  readonly path: string;
  readonly before: string;
  readonly value: string;
}

/** One reading of an ambiguous request: a short id, a summary and the edits it would make. */
export interface ScenarioReading {
  readonly id: string;
  readonly summary: string;
  readonly operations: readonly ScenarioOperation[];
}

/** The model part of a change proposal: the fields the interpreter validates, before the server fills ids and target. */
export interface ScenarioAnswer {
  readonly status: "proposed" | "needs_clarification" | "refused";
  readonly operations: readonly ScenarioOperation[];
  readonly expectedEffects: readonly string[];
  readonly clarification?: { readonly question: string; readonly readings: readonly ScenarioReading[] };
  readonly refusal?: { readonly code: "unsupported"; readonly detail: string };
  readonly confidence: "low" | "medium" | "high";
}

/** Answers the user message a fake received. `null` means the fake found no user message in the request. */
export type TextAnswer = (userMessage: string | null) => ScenarioAnswer;

const LITERAL_REPLACE = /^Replace "([^"]+)" with "([^"]*)"(?: on a script line)?\.?$/;

interface Occurrence {
  readonly id: string;
  readonly value: string;
  readonly at: number;
}

interface ChangeInput {
  readonly instruction: string;
  readonly editable: readonly { readonly id: string; readonly value: string }[];
}

/**
 * The studio path's scenario. One occurrence of the old text in the editable strings gives one `set`. Two give
 * `needs_clarification` with one reading per occurrence. Anything else, including an unreadable request, gives a
 * refusal with code `unsupported`.
 */
export function literalReplaceAnswer(userMessage: string | null): ScenarioAnswer {
  const input = readChangeInput(userMessage);
  if (input === null) return refused("the request is not a readable change request");
  const match = LITERAL_REPLACE.exec(input.instruction.trim());
  const oldText = match?.[1];
  const newText = match?.[2];
  if (oldText === undefined || newText === undefined) return refused('only Replace "<old>" with "<new>" on a script line is supported');

  const occurrences = occurrencesOf(input.editable, oldText);
  const [first] = occurrences;
  if (occurrences.length === 1 && first !== undefined) {
    return {
      status: "proposed",
      operations: [setFor(first, oldText, newText)],
      expectedEffects: [`Replaces "${oldText}" with "${newText}" in ${first.id}.`],
      confidence: "high",
    };
  }
  if (occurrences.length === 2) {
    return {
      status: "needs_clarification",
      operations: [],
      expectedEffects: [],
      clarification: {
        question: `Which "${oldText}" should change?`,
        readings: occurrences.map((occurrence, index) => ({
          id: `occurrence-${index + 1}`,
          summary: `The occurrence in ${occurrence.id} at character ${occurrence.at}.`,
          operations: [setFor(occurrence, oldText, newText)],
        })),
      },
      confidence: "medium",
    };
  }
  return refused(`"${oldText}" occurs ${occurrences.length} times in the editable text; one or two occurrences are supported`);
}

/** The text of the last user message of an OpenAI Responses body, or null when there is none. */
export function openAIUserMessage(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const input = body["input"];
  if (typeof input === "string") return input;
  if (!Array.isArray(input)) return null;
  return userText(input);
}

/** The text of the last user content of a Gemini generateContent body, or null when there is none. */
export function geminiUserMessage(body: unknown): string | null {
  if (!isRecord(body)) return null;
  const contents = body["contents"];
  if (!Array.isArray(contents)) return null;
  return userText(contents);
}

function userText(messages: readonly unknown[]): string | null {
  const last = [...messages].reverse().find((message) => isRecord(message) && message["role"] === "user");
  if (!isRecord(last)) return null;
  const content = last["content"] ?? last["parts"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const texts = content.flatMap((part) => (isRecord(part) && typeof part["text"] === "string" ? [part["text"]] : []));
  return texts.length > 0 ? texts.join("\n") : null;
}

function readChangeInput(text: string | null): ChangeInput | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const request = parsed["request"];
  const context = parsed["context"];
  if (!isRecord(request) || typeof request["text"] !== "string") return null;
  if (!isRecord(context) || !Array.isArray(context["items"])) return null;
  const editable = context["items"].flatMap((item) => {
    if (!isRecord(item) || item["kind"] !== EDITABLE_CONTEXT_KIND) return [];
    const id = item["id"];
    const value = item["value"];
    return typeof id === "string" && typeof value === "string" ? [{ id, value }] : [];
  });
  return { instruction: request["text"], editable };
}

function occurrencesOf(items: ChangeInput["editable"], oldText: string): Occurrence[] {
  const found: Occurrence[] = [];
  for (const item of items) {
    let at = item.value.indexOf(oldText);
    while (at !== -1) {
      found.push({ id: item.id, value: item.value, at });
      at = item.value.indexOf(oldText, at + oldText.length);
    }
  }
  return found;
}

function setFor(occurrence: Occurrence, oldText: string, newText: string): ScenarioOperation {
  const replaced = occurrence.value.slice(0, occurrence.at) + newText + occurrence.value.slice(occurrence.at + oldText.length);
  return { op: "set", path: occurrence.id, before: occurrence.value, value: replaced };
}

function refused(detail: string): ScenarioAnswer {
  return { status: "refused", operations: [], expectedEffects: [], refusal: { code: "unsupported", detail }, confidence: "high" };
}

/**
 * The one JSON object guard of the text wire fakes. Every field a fake reads is then checked with typeof or Array.isArray
 * at its use, so the guard proves only that the value is an object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
