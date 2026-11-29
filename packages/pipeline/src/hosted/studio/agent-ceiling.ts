import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import type { StudioCostCeiling } from "./ceiling-types.ts";
import { studioClassCeiling } from "./spend.ts";

/*
 * These ceilings live apart from agent-availability.ts on purpose. The stage view imports that module, so everything it imports is in
 * the front door's import closure, and front-door.test.ts keeps that closure free of the media generation files. spend.ts reaches
 * them (unverified-write-off.ts, media-jobs.ts, generation.ts), so no module the stage view imports may import spend.ts.
 */

/** The work a ceiling is asked for: a stage and what the studio does there. */
export interface StudioAgentWorkInput {
  readonly stageId: CreativeStation;
  readonly kind: "make" | "revise" | "read";
}

/**
 * What the studio may spend on one piece of work it runs, whatever the account's executor choice says now. Work the studio has
 * claimed keeps sending if the owner switches to the connected assistant afterwards, so the bound on that spend comes from here
 * and never from the current choice. It is one operation of the work's class with its attempt limit, through the same ceiling
 * admission holds it to (spend.ts).
 */
export function studioHostedWorkCeiling(rt: StudioRuntime, address: StudioAddress, input: StudioAgentWorkInput): Promise<StudioCostCeiling> {
  const operationClass = input.kind === "read" ? "model-review" : "agent-authoring";
  return studioClassCeiling(rt, address, [{ stageId: input.stageId, operationClass, quantity: 1, attempts: AGENT_WORK_ATTEMPT_LIMIT }]);
}

/**
 * The most a hosted agent call may spend before it is sent, as a person is shown it. The connected assistant's work costs the
 * studio nothing, so its ceiling is `connected`. Otherwise it is the studio's own bound, so the "at most" a person reads is the
 * bound admission enforces.
 */
export async function studioAgentWorkCeiling(rt: StudioRuntime, address: StudioAddress, input: StudioAgentWorkInput): Promise<StudioCostCeiling> {
  const choice = await readAgentExecutor(rt.db, address.accountId);
  if (choice.choice === "assistant") return { kind: "connected" };
  return studioHostedWorkCeiling(rt, address, input);
}
