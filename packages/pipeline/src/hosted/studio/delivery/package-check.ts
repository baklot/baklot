import { DELIVER_UNIT, studioDigest } from "../contract.ts";
import type { StudioProductionView } from "../controller.ts";

/** The latest deciding instrument result for the live package binding must pass. */
export function studioPackageCheckPassed(view: Pick<StudioProductionView, "run" | "evaluation">): boolean {
  const unit = view.evaluation?.units.find((candidate) => candidate.unit.id === DELIVER_UNIT.id);
  const checks = (view.run?.evidence ?? []).filter((evidence) => {
    if (evidence.unitId !== DELIVER_UNIT.id || evidence.gate !== "package" || evidence.authority !== "instrument" || evidence.decides === false || unit === undefined) return false;
    const groups = unit.instrumentBindings["package"];
    const aggregate = unit.bindings["package"];
    const live = evidence.cost === undefined
      ? groups?.judged === undefined && aggregate !== undefined && studioDigest(aggregate) === studioDigest(evidence.binding)
        ? aggregate : groups?.judged === undefined ? unit.authorityBindings["package"]?.instrument : undefined
      : groups?.[evidence.cost];
    return live !== undefined && studioDigest(evidence.binding) === studioDigest(live);
  });
  return checks.at(-1)?.result === "pass";
}
