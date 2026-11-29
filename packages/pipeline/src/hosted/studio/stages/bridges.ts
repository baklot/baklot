import { studioNothingMade, type StudioBlock } from "../stage-view.ts";
import { STUDIO_BRIDGE_HELD_LINE } from "../joins/bridges.ts";
import { studioJoinLine, studioJoinsOf, studioPassageLine } from "../joins/joins.ts";
import { genericStage, type StudioStageModule } from "./generic.ts";

/**
 * Transitions (L-IJ 3.2). The page lists every join in plain words, plan order: how the picture hands over, the sound across it, any
 * neighbour with too little footage to spare, and why. A passage is listed under Passages. A generated bridge is listed as held, and a
 * read says why the studio does not make one. The animatic player with a loop on each join is not drawn here: it needs the review
 * source's join windows, which no stage draws yet, so the generic review source stands.
 */
export const stage: StudioStageModule = {
  ...genericStage,
  async made(ctx) {
    if (ctx.madeBy === null || !ctx.binding.plan.ok) return studioNothingMade();
    const plan = ctx.binding.plan.plan;
    const { joins, replaced } = studioJoinsOf(plan, ctx.binding.artifacts);
    if (joins.length === 0 && plan.passages.length === 0) return studioNothingMade();
    const blocks: StudioBlock[] = [];
    if (joins.length > 0) blocks.push({ type: "list", items: joins.map((join) => studioJoinLine(join, plan)) });
    if (replaced.length > 0) blocks.push({ type: "read", text: `A contract transition replaces the working join${replaced.length === 1 ? "" : "s"} ${replaced.map((item) => item.id).join(", ")}.` });
    if (plan.passages.length > 0) blocks.push({ type: "heading", text: "Passages" }, { type: "list", items: plan.passages.map((passage) => studioPassageLine(passage)) });
    if (plan.transitions.some((transition) => transition.method === "generated_bridge") || plan.passages.some((passage) => passage.construction === "bridged")) {
      blocks.push({ type: "read", text: STUDIO_BRIDGE_HELD_LINE });
    }
    return { kind: "document", madeBy: ctx.madeBy, blocks };
  },
};
