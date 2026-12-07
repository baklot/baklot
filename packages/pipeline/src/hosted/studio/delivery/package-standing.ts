import { DELIVER_UNIT } from "../contract.ts";
import type { StudioProductionView } from "../controller.ts";
import { studioAuthorityDecides, studioAuthorityUnarmed, studioInstrumentCost, studioSubjectMedia } from "../control-standing.ts";
import type { StudioEvidenceNode } from "../dependency-graph.ts";
import { studioEvidenceNodes } from "../graph.ts";
import { STUDIO_INSTRUMENTS } from "../instruments/index.ts";
import { studioPackageCheckPassed } from "./package-check.ts";

/** The package instrument groups which are applicable, deciding and armed in this view. */
export function studioPackageDecidingGroups(view: StudioProductionView): readonly ("free" | "judged")[] {
 const { state } = view;
 const brief = state.artifacts.get("brief")?.content;
 const form = brief !== null && brief !== undefined && typeof brief === "object" && !Array.isArray(brief) ? brief.form : null;
 const nodes = studioEvidenceNodes(state).filter((node) => node.unitKind === DELIVER_UNIT.kind && node.gate === "package"
  && node.authority === "instrument" && (typeof form !== "string" || node.requiredFor === undefined || (node.requiredFor as readonly string[]).includes(form)));
 const mediaOf = (node: StudioEvidenceNode) => {
  const entry = STUDIO_INSTRUMENTS()[node.instrument];
  if (entry !== undefined && entry.kind === "media") {
   try { return studioSubjectMedia({ state, unit: DELIVER_UNIT, node, subjects: entry.subject(state, DELIVER_UNIT) }); }
   catch { return null; }
  }
  return studioSubjectMedia({ state, unit: DELIVER_UNIT, node });
 };
 return (["free", "judged"] as const).filter((cost) => {
  const group = nodes.filter((node) => studioInstrumentCost({ node, state, unit: DELIVER_UNIT, release: state.release, registry: STUDIO_INSTRUMENTS() }) === cost);
  if (group.length === 0) return false;
  const standing = { nodes: group, release: state.release, confirmed: view.checkCalls, catalog: view.checkCatalog, mediaOf, registry: STUDIO_INSTRUMENTS() };
  return studioAuthorityDecides(standing) && !studioAuthorityUnarmed(standing);
 });
}

/** A passing package result must come from an instrument group which can decide now. */
export function studioPackageCheckWithStanding(view: StudioProductionView): boolean {
 if (view.run === null || !studioPackageCheckPassed(view)) return false;
 const deciding = studioPackageDecidingGroups(view);
 const evidence = view.run.evidence.filter((item) => deciding.includes(item.cost ?? "free"));
 return studioPackageCheckPassed({ ...view, run: { ...view.run, evidence } });
}
