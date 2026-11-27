/**
 * Which editorial stage modules register the rendered inputs their gates check for currency. The controller reads this record
 * instead of importing the stage modules: a technique reads a production view through the controller, and a technique's
 * implementation digest covers the controller's import closure, which must not reach the stage modules (their defaults import
 * the release that digest is part of). stages/index.ts binds the registry it validates, and the record reads that same object,
 * so a module registered later is seen at once.
 */
export interface StudioRenderedInputStages {
  readonly cut: { readonly requiresRenderedGateInputs?: boolean };
  readonly qc: { readonly requiresRenderedGateInputs?: boolean };
}

let bound: StudioRenderedInputStages | null = null;

export function bindStudioRenderedInputStages(stages: StudioRenderedInputStages): void {
  bound = stages;
}

/** Throws when no registry is bound: a gate that cannot see the registry must not be judged as if no stage asked for the inputs. */
export function studioStageRequiresRenderedGateInputs(stage: "cut" | "qc"): boolean {
  if (bound === null) throw new Error("the stage registry is not bound");
  return bound[stage].requiresRenderedGateInputs === true;
}
