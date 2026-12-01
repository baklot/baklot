import type { StudioStageDecisionHandler } from "./stage-calls.ts";

/**
 * The decision handlers a member (an invited approver or screener) may prepare and record through. Every other handler, Release
 * and Package included, is the owner's alone, and so is every escalation choice: the front door refuses a member before the
 * handler runs.
 */
export const STUDIO_MEMBER_DECISION_HANDLERS: ReadonlySet<StudioStageDecisionHandler["id"]> = new Set(["greenlight", "screening", "still", "escalation", "cut-lock"]);
