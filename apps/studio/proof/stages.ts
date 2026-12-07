import type { Page } from "playwright";
import type { StudioHomeView, StudioProductionFrameView, StudioStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "../../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { packEvidence } from "../../../packages/pipeline/src/hosted/studio/pack-link.ts";

const packPlanInstruments = new Set(packEvidence!.nodes.filter(({ node }) => node.gate === "plan").map(({ node }) => node.instrument));
const INSTRUMENTS = [...new Set(STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.gate === "plan" && packPlanInstruments.has(node.instrument)).map((node) => node.instrument))];
const PLAN_INSTRUMENTS: ReadonlySet<string> = new Set(INSTRUMENTS);

type ProofTool = StudioStageView["tools"][number];
export type ProofStage = StudioStageView;

/** The same authenticated read that supplies the person's stage page. */
export async function stageJson<T>(page: Page, target: string): Promise<T> {
  return page.evaluate(async (path) => {
    const response = await fetch(path, { headers: { accept: "application/json" }, credentials: "same-origin" });
    if (!response.ok) throw new Error(`${path}: http ${response.status}`);
    return response.json();
  }, target) as Promise<T>;
}

export interface PlanProof {
  readonly revision: number;
  readonly instruments: string;
  readonly review: ProofStage;
}

/** Read every stage's plan evidence, keeping skipped checks separate from passes. */
export async function readPlanProof(page: Page, productionId: string): Promise<PlanProof> {
  const root = `/api/studio/productions/${encodeURIComponent(productionId)}`;
  const frame = await stageJson<StudioProductionFrameView>(page, root);
  const groups = new Map<string, ProofTool[]>();
  const revisions = new Set<number>();
  const evidenceRows: string[] = [];
  const home = await stageJson<StudioHomeView>(page, "/api/studio/home");
  const form = home.items.find((item) => item.productionId === productionId)?.form;
  if (typeof form !== "string" || form === "") throw new Error("the production has no form");
  let review: ProofStage | undefined;
  for (const entry of frame.phases.flatMap((phase) => phase.stages)) {
    const view = await stageJson<ProofStage>(page, `${root}/stages/${encodeURIComponent(entry.id)}`);
    if (entry.id === "script-review") review = view;
    for (const tool of view.tools) {
      const record = tool.detail.record;
      if (record === undefined) throw new Error(`${entry.id} tool has no evidence record`);
      if (typeof record.instrument !== "string") throw new Error(`${entry.id} has invalid instrument evidence`);
      if (!PLAN_INSTRUMENTS.has(record.instrument)) continue;
      if (record.planRevision === null || !Number.isSafeInteger(record.planRevision) || record.planRevision < 1) throw new Error(`${entry.id} has invalid plan evidence`);
      revisions.add(record.planRevision);
      evidenceRows.push(`${entry.id}/${record.instrument}/${record.check ?? "skipped"}: ${record.planRevision}`);
      const group = groups.get(record.instrument) ?? [];
      group.push(tool);
      groups.set(record.instrument, group);
    }
  }
  if (revisions.size !== 1 || review === undefined) throw new Error(`plan evidence names ${revisions.size} revisions or lacks Script review: ${evidenceRows.join(", ")}`);
  const lines = INSTRUMENTS.map((instrument) => {
    const rows = groups.get(instrument) ?? [];
    if (rows.length === 0) throw new Error(`the plan has no ${instrument} evidence`);
    const skipped = rows.filter((row) => row.detail.record.notRequiredFor !== null);
    if (skipped.length !== 0) {
      if (skipped.length !== rows.length || skipped[0]?.detail.record.notRequiredFor !== form || skipped.some((row) => row.detail.record.notRequiredFor !== form || row.detail.record.check !== null || row.status !== "pending" || row.value !== "Not required for this form. Not counted as passed.")) throw new Error(`${instrument} has inconsistent skipped evidence`);
      return `${instrument} not required for ${form}`;
    }
    if (rows.some((row) => row.status !== "passed" || typeof row.detail.record.check !== "string")) throw new Error(`${instrument} has a non-passing check: ${JSON.stringify(rows)}`);
    return `${instrument} passed`;
  });
  return { revision: [...revisions][0]!, instruments: lines.join(", "), review };
}

/** After acceptance, the Script stage names the decision that made its current revision. */
export function acceptedRevision(stage: ProofStage, proposalId: string): { readonly revision: number; readonly origin: string } {
  const current = stage.versions[0];
  if (stage.version === null || current === undefined || current.version !== stage.version || current.origin !== "change_request" || current.proposalId !== proposalId || current.by !== "you") {
    throw new Error("the Script stage does not name the accepted change and its author");
  }
  return { revision: stage.version, origin: current.origin };
}

/** The connected proof agent's recorded, nondeciding read is visible on Script review. */
export function assertPassingPlanReview(plan: PlanProof): void {
  if (!plan.review.agents.some((read) => read.status === "pending" && read.detail.decides === false && read.waiting === null && read.read.startsWith("No concerns.") && read.detail.client === "backlot-studio-path-proof-agent")) {
    throw new Error("Script review does not show the proof agent's recorded nondeciding read");
  }
}
