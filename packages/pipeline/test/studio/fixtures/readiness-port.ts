import type { StudioAgentReadiness, StudioAgentReadinessPort } from "../../../src/hosted/studio/agent-ports.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/contract.ts";

/**
 * The fixed readiness port for hand-built test runtimes. It answers with the outcome it is given (ready by default). It
 * reads no keys, caps, catalog or provider facts, so a test that uses it asserts nothing about models. A test that asserts
 * real readiness outcomes uses providersAgentReadiness (packages/pipeline/src/hosted/studio/agent-readiness.ts) instead.
 */
export function fixedAgentReadiness(outcome: StudioAgentReadiness = { state: "ready" }): StudioAgentReadinessPort {
  return async () => outcome;
}

/** A hand-built runtime with the fixed readiness port supplied. Every test-built StudioRuntime literal is built with it. */
export function runtimeWithFixedReadiness(runtime: Omit<StudioRuntime, "agentReadiness">): StudioRuntime {
  return { ...runtime, agentReadiness: fixedAgentReadiness() };
}

/** The same runtime with the given readiness port in place of the one it carries. */
export function withAgentReadiness(runtime: StudioRuntime, port: StudioAgentReadinessPort): StudioRuntime {
  return { ...runtime, agentReadiness: port };
}
