import type { ChangeOperation, ChangeRefusal } from "../../../../../core/src/studio/change-proposal.ts";
import type { StudioCommission } from "../../../../../core/src/studio/commission.ts";
import type { Deliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import type { Json } from "../../production-state.ts";

/** Current production facts used by document rules. */
export interface StudioChangeReads {
 readonly commission: StudioCommission | null;
 readonly brief: { readonly form: string; readonly story: string; readonly container: string } | null;
 readonly deliverables?: Deliverables | null;
 readonly medium: "picture" | "audio" | null;
 readonly beatIds: ReadonlySet<string>;
 readonly scriptLineIds: ReadonlySet<string>;
 readonly referenceIds: ReadonlySet<string>;
 readonly shotCanonKeys: ReadonlySet<string>;
 readonly shotOrder?: readonly string[] | null;
 /** The current recording plan, read with the other production facts and fenced at acceptance. */
 readonly recordingPlan?: Json | null;
}

export interface StudioChangeRuleInput {
 readonly before: Json | null;
 readonly after: Json;
 readonly operations: readonly ChangeOperation[];
 readonly origin: "change_request" | "agent_proposal";
 readonly reads: StudioChangeReads;
}

export interface StudioChangeRules {
 readonly identities: readonly { readonly array: string; readonly key: string }[];
 readonly operationRestrictions?: Readonly<Record<string, readonly ChangeOperation["op"][]>>;
 check?(input: StudioChangeRuleInput): ChangeRefusal | null;
}

export const EMPTY_RULES: StudioChangeRules = { identities: [] };
