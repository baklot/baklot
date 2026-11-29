/**
 * The agent-work scenario for the text wire fakes (W2-AGENTS, slice R2). A hosted agent call sends one JSON text part,
 * `{ "work": { "kind": "make" | "revise" | "read", "stageId": "<stage>" }, "material": { "items": [...], "digest": "..." } }`
 * (packages/pipeline/src/hosted/studio/agent-context.ts). This answers that work with the answer schema the work asks for,
 * built only from the material it was given. Nothing here is a vendor model output: each answer is authored by these
 * rules and is named as unproven in each recordings file.
 *
 * A request that is not agent work returns null, so the literal-replace scenario answers it.
 */
import { isRecord, literalReplaceAnswer } from "./text-scenarios.ts";

/** One item of the work's context manifest, as the agent context writes it. */
export interface AgentMaterialItem {
  readonly kind: string;
  readonly id: string;
  readonly digest: string;
  readonly value: unknown;
}

/** A parsed agent work message: the kind of work, its stage and the material it is bound to. */
export interface AgentWorkMessage {
  readonly kind: "make" | "revise" | "read";
  readonly stageId: string;
  readonly items: readonly AgentMaterialItem[];
}

/** The text a fake answers a read with. Fake-authored; the recordings file names it as unproven. */
export const AGENT_SCENARIO_READ_TEXT = "The script holds together from setup to ending. Each beat has one purpose and the order holds.";
/** The body the fake answers each note with on a revise. Fake-authored. */
export const AGENT_SCENARIO_ANSWER_TEXT = "Changed the line you pointed to. Nothing else in the script moved.";
/** The effect line the fake reports for a revise. Fake-authored. */
export const AGENT_SCENARIO_EFFECT = "Changes the one line the note names.";
/** The effect line the fake reports for a make. Fake-authored. */
export const AGENT_SCENARIO_MAKE_EFFECT = "Records who the episode is for, where they watch and what they should feel.";
/**
 * The document the fake answers a hosted make with, by stage: the cheapest real stage whose make the hosted executor runs, the
 * audience (the producer's make, read from the brief alone). Each is the one root `set` of a document that satisfies the stage's
 * own document schema (core/src/studio/documents/audience.ts). Fake-authored: nothing here is a model's output, and a stage with
 * no entry here has no make answer.
 */
export const AGENT_SCENARIO_MAKE_DOCUMENTS: Readonly<Record<string, { readonly artifactId: string; readonly document: unknown }>> = {
  audience: {
    artifactId: "audience",
    document: {
      schemaVersion: 1,
      viewer: "A homeowner weighing a battery for the garage, watching on a phone between jobs.",
      setting: "At home in the evening, with the app open and a quote in the other hand.",
      experience: "Leaves sure what the card promises and what it does not.",
    },
  },
};

const KINDS: Readonly<Record<string, true>> = { make: true, revise: true, read: true };

/** Reads an agent work message, or null when the text is not one. */
export function parseAgentWork(text: string | null): AgentWorkMessage | null {
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed["work"]) || !isRecord(parsed["material"])) return null;
  const work = parsed["work"];
  const kind = work["kind"];
  const stageId = work["stageId"];
  const rawItems = parsed["material"]["items"];
  if (typeof kind !== "string" || KINDS[kind] !== true || typeof stageId !== "string" || !Array.isArray(rawItems)) return null;
  const items: AgentMaterialItem[] = [];
  for (const item of rawItems) {
    if (!isRecord(item) || typeof item["kind"] !== "string" || typeof item["id"] !== "string" || typeof item["digest"] !== "string") return null;
    items.push({ kind: item["kind"], id: item["id"], digest: item["digest"], value: item["value"] });
  }
  return { kind: kind as AgentWorkMessage["kind"], stageId, items };
}

/**
 * The text field the fake changes: the one under the object whose `id` is the anchored line when the document has one,
 * or else the first `text` string in the document. A JSON pointer names it; null means the document has no text.
 */
export function textPointerOf(content: unknown, lineId: string | null): { readonly path: string; readonly value: string } | null {
  const found: { path: string; value: string; line: string | null }[] = [];
  const walk = (node: unknown, path: string, line: string | null): void => {
    if (Array.isArray(node)) {
      node.forEach((child, index) => walk(child, `${path}/${index}`, line));
      return;
    }
    if (!isRecord(node)) return;
    const own = typeof node["id"] === "string" ? node["id"] : line;
    if (typeof node["text"] === "string") found.push({ path: `${path}/text`, value: node["text"], line: own });
    for (const [key, child] of Object.entries(node)) {
      if (child !== null && typeof child === "object") walk(child, `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`, own);
    }
  };
  walk(content, "", null);
  const anchored = lineId === null ? undefined : found.find((entry) => entry.line === lineId);
  const chosen = anchored ?? found[0];
  return chosen === undefined ? null : { path: chosen.path, value: chosen.value };
}

/** The line a note is anchored to, when its anchor names one: `{ kind: "lines", fromLineId }`. */
function anchoredLineOf(note: AgentMaterialItem): string | null {
  if (!isRecord(note.value) || !isRecord(note.value["anchor"])) return null;
  const from = note.value["anchor"]["fromLineId"];
  return typeof from === "string" ? from : null;
}

/**
 * The agent answer for one piece of agent work, or null when the request is not agent work. A read cites the first
 * item of its material. A revise changes the text the first note is anchored to in each base document, and answers
 * every note once. A make is answered only for a stage in AGENT_SCENARIO_MAKE_DOCUMENTS, with that stage's whole document as one
 * root `set`; any other make is not answered here.
 */
export function agentWorkAnswer(text: string | null): unknown | null {
  const work = parseAgentWork(text);
  if (work === null) return null;
  if (work.kind === "read") {
    const first = work.items[0];
    if (first === undefined) return { outcome: "inconclusive", text: "The material had nothing to read.", evidence: [] };
    return { outcome: "no_concerns", text: AGENT_SCENARIO_READ_TEXT, evidence: [{ id: first.id, digest: first.digest }] };
  }
  if (work.kind === "revise") {
    const notes = work.items.filter((item) => item.kind === "note");
    const lineId = notes.length > 0 ? anchoredLineOf(notes[0]!) : null;
    const documents = work.items.filter((item) => item.kind === "base").flatMap((base) => {
      if (!isRecord(base.value)) return [];
      const pointer = textPointerOf(base.value["content"], lineId);
      if (pointer === null) return [];
      return [{ artifactId: base.id, operations: [{ op: "set", path: pointer.path, from: null, before: pointer.value, value: `${pointer.value} (revised)` }] }];
    });
    return {
      documents,
      expectedEffects: documents.length === 0 ? [] : [AGENT_SCENARIO_EFFECT],
      answers: notes.map((note) => ({ noteId: note.id, body: AGENT_SCENARIO_ANSWER_TEXT })),
    };
  }
  const made = AGENT_SCENARIO_MAKE_DOCUMENTS[work.stageId];
  if (work.kind === "make" && made !== undefined) {
    return { documents: [{ artifactId: made.artifactId, operations: [{ op: "set", path: "", from: null, before: null, value: made.document }] }], expectedEffects: [AGENT_SCENARIO_MAKE_EFFECT], answers: [] };
  }
  return null;
}

/**
 * The default answer of the text fakes: agent work first, then the literal-replace scenario for everything else. The
 * fakes JSON-encode whatever this returns, so the return type covers both answer schemas.
 */
export function defaultTextAnswer(userMessage: string | null): unknown {
  const agent = agentWorkAnswer(userMessage);
  return agent ?? literalReplaceAnswer(userMessage);
}
