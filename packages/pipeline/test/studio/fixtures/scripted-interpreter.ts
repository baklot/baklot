/**
 * The scripted change interpreter (Phase D, slice B7): a test double for the StudioChangeInterpreter port. Each test
 * supplies the answer; no model is called and nothing is spent. The literal-replace grammar of decision L58 survives here
 * as test code only, in `literalReplace`, which turns `Replace "<old>" with "<new>"` into the answer that grammar gives.
 */
import type { ChangeOperation } from "../../../../core/src/studio/change-proposal.ts";
import type { Json } from "../../../src/hosted/production-state.ts";
import { studioDigest, type StudioChangeContext, type StudioChangeInterpreter, type StudioInterpretation, type StudioPerson } from "../../../src/hosted/studio/contract.ts";
import type { ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";

export type ScriptedCall = {
 readonly address: { readonly accountId: string; readonly productionId: string };
 readonly stationId: string;
 readonly person: StudioPerson;
 readonly request: ChangeRequest;
 readonly context: StudioChangeContext;
};

export type ScriptedResponder = (call: ScriptedCall, index: number) => StudioInterpretation | Promise<StudioInterpretation>;

export type ScriptedInterpreter = StudioChangeInterpreter & { readonly calls: ScriptedCall[] };

/** An interpreter whose answer each call is the responder's, in order. Every call is recorded with what it was given. */
export function scriptedInterpreter(respond: ScriptedResponder, options: { readonly id?: string; readonly contextLimitBytes?: number } = {}): ScriptedInterpreter {
 const calls: ScriptedCall[] = [];
 return {
  id: options.id ?? "scripted",
  contextLimitBytes: options.contextLimitBytes ?? 65_536,
  quote: async () => ({ kind: "held", reason: "quote_unavailable", detail: "not priced by this fixture" }),
  calls,
  async interpret(input) {
   calls.push(input);
   return respond(input, calls.length - 1);
  },
 };
}

/** The model the scripted answers name. The interpreter, not the server, supplies these identities (L82). */
export const SCRIPTED_MODEL = { provider: "scripted", model: "scripted-v1" } as const;
const PARAMETERS = studioDigest({ grammar: "scripted-v1" });

export type AnswerFields = {
 readonly status?: "proposed" | "needs_clarification" | "refused";
 readonly operations?: readonly ChangeOperation[];
 readonly clarification?: { readonly question: string; readonly readings: readonly { readonly id: string; readonly summary: string; readonly operations: readonly ChangeOperation[] }[] };
 readonly refusal?: { readonly code: string; readonly detail: string };
 readonly operationIds?: readonly string[];
};

/** A typed proposal answer, with the interpreter's own identity filled in. */
export function answer(fields: AnswerFields, text = "scripted prompt"): StudioInterpretation {
 const status = fields.status ?? "proposed";
 const proposal: Record<string, unknown> = {
  status,
  operations: fields.operations ?? [],
  expectedEffects: ["scripted change"],
  confidence: "high",
  interpreter: { ...SCRIPTED_MODEL, parametersDigest: PARAMETERS, promptDigest: studioDigest(text) },
 };
 if (fields.clarification !== undefined) proposal.clarification = fields.clarification;
 if (fields.refusal !== undefined) proposal.refusal = fields.refusal;
 return { kind: "proposal", proposal, operationIds: fields.operationIds ?? [] };
}

/** An answer that is prose, not a proposal. Validation 1 refuses it. */
export function prose(text = "I would change the line."): StudioInterpretation {
 return { kind: "proposal", proposal: text, operationIds: [] };
}

/* The literal-replace grammar (decision L58), as test code. */

type StringField = { readonly path: string; readonly value: string };

function stringFieldsOf(content: Json): StringField[] {
 const fields: StringField[] = [];
 if (content === null || typeof content !== "object" || Array.isArray(content)) return fields;
 const scenes = content.scenes;
 if (Array.isArray(scenes)) {
  scenes.forEach((scene, index) => {
   if (scene === null || typeof scene !== "object" || Array.isArray(scene)) return;
   for (const name of ["heading", "argumentPurpose"]) {
    const value = scene[name];
    if (typeof value === "string") fields.push({ path: `/scenes/${index}/${name}`, value });
   }
  });
 }
 const lines = content.lines;
 if (Array.isArray(lines)) {
  lines.forEach((line, index) => {
   if (line === null || typeof line !== "object" || Array.isArray(line)) return;
   const value = line.text;
   if (typeof value === "string") fields.push({ path: `/lines/${index}/text`, value });
  });
 }
 return fields;
}

/** The text with its nth exact occurrence of `from` replaced by `to`. */
function replaceNth(text: string, from: string, to: string, nth: number): string {
 let at = -1;
 for (let seen = 0; seen <= nth; seen += 1) at = text.indexOf(from, at + 1);
 return text.slice(0, at) + to + text.slice(at + from.length);
}

function occurrencesOf(text: string, from: string): number {
 return text.split(from).length - 1;
}

const REPLACE = /^\s*Replace\s+["\u201C\u201D]([^"\u201C\u201D]+)["\u201C\u201D]\s+with\s+["\u201C\u201D]([^"\u201C\u201D]+)["\u201C\u201D]\s*$/;

/**
 * The fixture's answer to `Replace "<old>" with "<new>"` on a document. One occurrence: one `set` with `before` and `value`.
 * Two or more: needs_clarification with one reading per occurrence. None, or any other text: refused, unsupported.
 */
export function literalReplace(text: string, content: Json): StudioInterpretation {
 const match = REPLACE.exec(text);
 if (match === null) return answer({ status: "refused", refusal: { code: "unsupported", detail: "the request is not a literal replacement" } }, text);
 const [, from, to] = match;
 const occurrences: { readonly path: string; readonly nth: number; readonly before: string; readonly after: string }[] = [];
 for (const field of stringFieldsOf(content)) {
  const count = occurrencesOf(field.value, from ?? "");
  for (let nth = 0; nth < count; nth += 1) occurrences.push({ path: field.path, nth, before: field.value, after: replaceNth(field.value, from ?? "", to ?? "", nth) });
 }
 if (occurrences.length === 0) return answer({ status: "refused", refusal: { code: "unsupported", detail: `no occurrence of "${from}"` } }, text);
 const operationFor = (occurrence: (typeof occurrences)[number]): ChangeOperation => ({ op: "set", path: occurrence.path, before: occurrence.before, value: occurrence.after });
 if (occurrences.length === 1) return answer({ operations: [operationFor(occurrences[0]!)] }, text);
 return answer(
  {
   status: "needs_clarification",
   clarification: {
    question: `Which occurrence of "${from}" should change?`,
    readings: occurrences.map((occurrence, index) => ({ id: `r${index + 1}`, summary: `${occurrence.path}`, operations: [operationFor(occurrence)] })),
   },
  },
  text,
 );
}
