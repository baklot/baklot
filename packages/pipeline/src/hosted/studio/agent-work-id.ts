import { createHash } from "node:crypto";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";

/** Deterministic identity for a validated agent-work proposal. */
export function studioAgentWorkId(productionId: string, stageId: CreativeStation, kind: StudioAgentWorkRecord["kind"], role: StudioAgentWorkRecord["role"], digest: string, attempt: number): string {
  return `work_${createHash("sha256").update(JSON.stringify([productionId, stageId, kind, role, digest, attempt])).digest("hex")}`;
}
