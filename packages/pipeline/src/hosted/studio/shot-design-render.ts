import { validateShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { canonicalStateJson } from "../state-values.ts";
import type { StudioBindingState } from "./contract.ts";
import { loadStudioShotElementRegistry } from "./shot-element-registry.ts";

export type StudioPictureReader = "board-study" | "shot-still" | "take";
export interface StudioPictureDesignElement { readonly element: string; readonly fields: unknown }
export type StudioPictureDesign = { readonly ok: true; readonly elements: readonly StudioPictureDesignElement[] } | { readonly ok: false; readonly reason: string };

function pointerValue(value: unknown, pointer: string): unknown {
 let current = value;
 for (const raw of pointer.slice(1).split("/")) {
  const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
  if (current === null || typeof current !== "object" || !Object.hasOwn(current, key)) return null;
  current = (current as Record<string, unknown>)[key];
 }
 return current ?? null;
}

/** Exactly the fields declared for this reader, excluding reasons and other editorial copy. */
export function studioPictureDesign(state: StudioBindingState, shotId: string, reader: StudioPictureReader): StudioPictureDesign {
 const artifactId = `shot-contract/${shotId}`;
 const checked = validateShotContract(state.artifacts.get(artifactId)?.content);
 if (!checked.valid) return { ok: false, reason: `${artifactId} has no valid shot contract` };
 const registry = loadStudioShotElementRegistry();
 const elements: StudioPictureDesignElement[] = [];
 for (const choice of checked.value.design?.elements ?? []) {
  const element = registry.byId[choice.element];
  if (element === undefined) return { ok: false, reason: `${artifactId} names unknown element ${choice.element}` };
  const bindings = element.binds.filter((binding) => binding.reader === reader);
  if (bindings.length === 0) continue;
  const data = element.data.kind === "params" ? choice.params ?? null
   : element.data.kind === "contract" ? Object.fromEntries(element.data.pointers.map((pointer) => [pointer, pointerValue(checked.value, pointer)])) : null;
  const fields = [...new Set(bindings.flatMap((binding) => binding.fields))];
  const selected = fields.includes("*") ? data : Object.fromEntries(fields.map((pointer) => [pointer, pointerValue(data, pointer)]));
  elements.push({ element: element.id, fields: selected });
 }
 elements.sort((a, b) => a.element.localeCompare(b.element));
 return { ok: true, elements };
}

/** Keep old prompt bytes exactly when no design contributes to the requested picture. */
export function studioPictureDesignPrompt(prompt: string, elements: readonly StudioPictureDesignElement[]): string {
 return elements.length === 0 ? prompt : `${prompt}\n\nShot design: ${canonicalStateJson(elements)}`;
}
