import { validateProductionPlanV3 } from "@baklot/core/src/production-plan-v3.ts";
import { assemblyEditJudge } from "@baklot/pipeline/src/hosted/studio/instruments/edit-validity-judge.ts";
import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";

export const hooks: StudioPackCode["hooks"] = {
 planPreflight: (plan) => {
  const validation = validateProductionPlanV3(plan);
  const result = validation.valid ? "pass" : "fail";
  const instrument = "plan-preflight";
  return { instrument, result, checks: [{ instrument, check: "valid", result, reasons: validation.failures.map(({ field, reason }) => `${field}: ${reason}`) }] };
 },
 editValidityJudge: assemblyEditJudge,
 joinSoundTiming: {
  toleranceFrames: 1,
  check: (input) => {
   const reasons: string[] = [];
   let missing = false;
   for (const join of input.joins) {
    if ((join.relation === "j_cut" && join.after === null) || (join.relation === "l_cut" && join.before === null) || join.unmeasured?.includes("after")) missing = true;
    if ((join.relation === "none" || join.relation === "continuous_bed") && join.after && join.after.start < join.at - input.tolerance) reasons.push(`gate_failed: timing: starts_early: Incoming sound starts before the cut`);
    if (join.relation === "j_cut" && join.after) {
     const lead = join.at - join.after.start;
     if (lead <= 0 || Math.abs(lead - join.overlap) > input.tolerance) reasons.push(`gate_failed: timing: j_cut_missing: Incoming sound does not match the overlap`);
    }
    if (join.relation === "l_cut" && join.before) {
     const tail = join.before.end - join.at;
     if (tail <= 0 || Math.abs(tail - join.overlap) > input.tolerance) reasons.push(`gate_failed: timing: l_cut_missing: Outgoing sound does not match the overlap`);
    }
    if (join.relation === "continuous_bed") {
     if (input.bed === null) missing = true;
     else if (!input.bed.some((bed) => bed.start <= join.at && bed.end > join.at)) reasons.push(`gate_failed: timing: bed_missing: No bed spans the cut`);
    }
   }
   const result = reasons.length ? "fail" : missing ? "held" : "pass";
   const instrument = "join-sound-timing";
   return { instrument, result, checks: [{ instrument, check: "timing", result, reasons: missing && !reasons.length ? ["binding_unavailable: sound timing is not measured"] : reasons }] };
  },
 },
};
