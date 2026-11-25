import { escalationDecision } from "../production-handlers.ts";
import { genericStage, type StudioStageModule } from "./generic.ts";

/** Shot review decides one shot's escalation, or the round of takes, on its own handler. Everything else is the generic stage. */
export const stage: StudioStageModule = { ...genericStage, decision: escalationDecision };
