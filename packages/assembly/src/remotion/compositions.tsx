import React from "react";
import { TITLE_IDENT_DEFINITION } from "./title-ident/TitleIdent.tsx";
import type { RemotionCompositionProps } from "./types.ts";

export interface ComposedShotDefinition<Props extends RemotionCompositionProps = RemotionCompositionProps> {
  readonly id: string;
  readonly component: React.ComponentType<Props>;
  /** Throws with a useful reason when props do not satisfy this composition's contract. */
  readonly validateProps: (props: RemotionCompositionProps) => void;
}

const definitions = new Map<string, ComposedShotDefinition>();

export function registerComposedShotComposition<Props extends RemotionCompositionProps>(
  definition: ComposedShotDefinition<Props>,
): void {
  if (!definition.id.trim()) throw new Error("Composed-shot composition id must not be empty");
  if (definitions.has(definition.id)) {
    throw new Error(`Composed-shot composition '${definition.id}' is registered more than once`);
  }
  definitions.set(definition.id, definition as ComposedShotDefinition);
}

export function getComposedShotComposition(id: string): ComposedShotDefinition | undefined {
  return definitions.get(id);
}

export function assertPlainCompositionProps(value: unknown): asserts value is RemotionCompositionProps {
  if (!value || Array.isArray(value) || typeof value !== "object") {
    throw new Error("props must be an object");
  }
  const seen = new Set<object>();
  const visit = (current: unknown, at: string): void => {
    if (current === null || typeof current === "boolean" || typeof current === "string") return;
    if (typeof current === "number") {
      if (Number.isFinite(current)) return;
      throw new Error(`${at} must be a finite number`);
    }
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${at}[${index}]`));
      return;
    }
    if (typeof current === "object") {
      if (seen.has(current)) throw new Error(`${at} must not contain a cycle`);
      seen.add(current);
      for (const [key, item] of Object.entries(current as Record<string, unknown>)) {
        visit(item, `${at}.${key}`);
      }
      seen.delete(current);
      return;
    }
    throw new Error(`${at} must be plain JSON`);
  };
  visit(value, "props");
}

export function validateComposedShot(
  shotId: string,
  compositionId: string,
  props: unknown,
): RemotionCompositionProps {
  const definition = getComposedShotComposition(compositionId);
  if (!definition) {
    throw new Error(`Composed shot '${shotId}' names unknown composition '${compositionId}'`);
  }
  try {
    assertPlainCompositionProps(props);
    definition.validateProps(props);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Composed shot '${shotId}' has invalid props for '${compositionId}': ${detail}`);
  }
  return props;
}

// Built in: any piece made for a client may open or close on its ident. Its module imports only
// this file's types, so it registers here, after the registry exists, and no import cycle forms.
registerComposedShotComposition(TITLE_IDENT_DEFINITION);
