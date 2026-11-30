import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StageId } from "./stage-view.ts";

/** In their own file because the starts line, which the front door imports, names them and must not import the spend engine. */
export interface StudioCeilingItem {
 readonly stageId: StageId;
 readonly operationClass: OperationClass;
 readonly quantity: number;
 readonly attempts: number;
 readonly subject?: string;
}
export interface StudioPricedItem {
 readonly stageId: StageId;
 readonly operationClass: OperationClass;
 readonly subject: string | null;
 readonly quantity: number;
 readonly attempts: number;
 readonly state: "priced" | "held" | "connected";
 readonly maximumMicros: number | null;
}
export interface StudioAllowanceEntry {
 readonly operationClass: OperationClass;
 readonly operations: number;
 readonly used: number;
}
export type StudioCostCeiling =
 | { readonly kind: "priced"; readonly maximumMicros: number; readonly withinLimits: boolean }
 | { readonly kind: "connected" }
 | { readonly kind: "held"; readonly reason: StatusReasonCode };
