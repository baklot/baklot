/**
 * The workspace pages that say where a production stands (L-K 4.5): Production settings and the three Checkpoints. Both are
 * read-only views over records the studio already keeps: nothing here writes. The owner and a delegate read them; every
 * other member is refused as for a page that does not exist.
 */
import { validateBrief } from "../../../../core/src/studio/documents/brief.ts";
import { loadStudioStageRegistry, type StudioStageScope } from "./stage-registry.ts";
import { hostedProductionPath, type Production, type StateDatabase } from "../production-state.ts";
import type { StationView } from "../workflow-graph.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { StudioAccessRefused, assertStudioAccessCurrent, type StudioAccess } from "./access.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { readStudioCommission } from "./commission-store.ts";
import type { StudioRuntime } from "./contract.ts";
import { readStudioWorkflow } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { importedSourceWords, readImportedSettingsSource } from "./imported.ts";
import { isImportedState } from "./imported-kind.ts";
import { readStudioPlacement, studioNearestContinuity, type StudioPlacementView } from "./projects.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readScopedStudioFrame, type StudioOwnerAgentGrants } from "./scope.ts";
import {
  readStudioProductionSpend, studioMoney, studioStageReasonLine,
  studioEditorialLockWords,
  type StageLink, type StageStamp, type StudioSpendView, type StudioStageViewOptions,
} from "./stage-view.ts";
import { readStudioTitle } from "./views.ts";

export const STUDIO_CHECKPOINTS = ["intent", "produce", "deliver"] as const;
export type StudioCheckpointId = (typeof STUDIO_CHECKPOINTS)[number];

/** The phases each checkpoint covers, in the order the rail lists them (the mock's `stages.json` `.workspace.engine`). */
const CHECKPOINT_PHASES: Readonly<Record<StudioCheckpointId, readonly string[]>> = {
  intent: ["commission", "concept", "world", "structure", "script", "direction"],
  produce: ["production", "editorial"],
  deliver: ["finishing", "delivery"],
};

const PASSED_LINES: Readonly<Record<StudioCheckpointId, string>> = {
  intent: "Passed: script locked, storyboard and animatic accepted.",
  produce: "Passed: picture locked and the film assembled.",
  deliver: "Passed: released and delivered.",
};

const IMPORTED_CHECKPOINT_LINE = "Imported productions have no checkpoints. Nothing here can advance.";

export function isStudioCheckpoint(value: string): value is StudioCheckpointId {
  return (STUDIO_CHECKPOINTS as readonly string[]).includes(value);
}

export interface StudioProductionSettingsView {
  readonly productionId: string;
  readonly title: string;
  /** Title, Form, Story, Series and Episode, with the labels the page prints. */
  readonly rows: readonly (readonly [string, string])[];
  /** What the production has spent and may spend. Null for a delegate: spend is the owner's to read, as on the frame. */
  readonly spend: StudioSpendView | null;
  /** `$x.xx left` while a limit is set. Null with no limit, for a delegate and for an import. */
  readonly leftLine: string | null;
  /** True for the owner of a studio production: the limit is changed on Spending limits. */
  readonly limitsLink: boolean;
  readonly imported: {
    readonly sourceWords: string; readonly importedAt: string; readonly source: string; readonly sourceDigest: string;
    readonly importId: string; readonly recordedAs: string | null; readonly costs: readonly (readonly [string, string])[];
  } | null;
}

export interface StudioCheckpointView {
  readonly productionId: string;
  readonly title: string;
  readonly checkpoint: StudioCheckpointId;
  readonly heading: string;
  readonly stamp: StageStamp;
  readonly word: string;
  readonly line: string;
  readonly stages: readonly (StageLink & { readonly stamp: StageStamp; readonly word: string })[];
}

/** The owner and a delegate read the workspace pages. Any other member, and anyone who is not one, is refused. */
export function assertWorkspaceReader(access: StudioAccess): void {
  if (access.viewer.kind === "member" && access.viewer.role !== "delegate") throw new StudioAccessRefused();
}

/** The production the access names: a studio production or an import, and a read of anything else refuses as a miss. */
export async function readStudioProductionKind(db: StateDatabase, address: StudioAddress): Promise<"studio" | "imported"> {
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || production.id !== address.productionId) throw new StudioAccessRefused();
  return isImportedState(production.state) ? "imported" : "studio";
}

/** The form, story, medium and placement the production's stages are read under, as its frame reads them. */
export async function readStudioWorkspaceScope(db: StateDatabase, address: StudioAddress): Promise<{
  readonly scope: StudioStageScope; readonly placement: StudioPlacementView | null;
}> {
  const [commission, brief, placement] = await Promise.all([
    readStudioCommission(db, address), readStudioArtifact(db, { ...address, artifactId: "brief" }), readStudioPlacement(db, address),
  ]);
  let content = null;
  if (brief?.content !== undefined && brief.content !== null) {
    const checked = validateBrief(brief.content);
    if (!checked.valid) throw new StateValueIntegrityError("the production brief is invalid");
    content = checked.value;
  }
  return {
    scope: { medium: commission?.medium ?? "picture", form: commission?.form ?? content?.form ?? null, story: commission?.story ?? content?.story ?? null, seriesId: placement?.seriesId ?? null },
    placement,
  };
}

/** The number of the episode a series production is, from its series-state record. Null outside a series. */
async function episodeNumberOf(db: StateDatabase, address: StudioAddress, placement: StudioPlacementView | null): Promise<number | null> {
  if (placement === null || placement.seriesId === null) return null;
  const record = await readStudioArtifact(db, { ...address, artifactId: "series-state" });
  const state = record?.content;
  if (state === null || state === undefined || typeof state !== "object" || Array.isArray(state)) return null;
  const fields = state as Record<string, unknown>;
  const number = fields["episodeNumber"];
  return fields["scope"] === "episode" && fields["seriesId"] === placement.seriesId && typeof number === "number" && Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Production settings: the production's own facts as the studio keeps them, with what it has spent. Nothing on it is set by hand. */
export async function readStudioProductionSettings(db: StateDatabase, access: StudioAccess): Promise<StudioProductionSettingsView> {
  assertWorkspaceReader(access);
  const { address } = access;
  await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  const registry = loadStudioStageRegistry();
  const owner = access.viewer.kind === "owner";
  if ((await readStudioProductionKind(db, address)) === "imported") {
    const { state, title, spend } = await readImportedSettingsSource(db, address);
    const source = state.import.source;
    const rows: (readonly [string, string])[] = [
      ["Title", title],
      ["Form", state.form === null ? "Not set" : registry.frame.formWords[state.form]],
      ["Story", state.story === null ? "Not set" : registry.frame.storyWords[state.story]],
      ["Series", "None"],
      ["Episode", "None"],
    ];
    await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
    return {
      productionId: address.productionId, title, rows, spend, leftLine: null, limitsLink: false,
      imported: {
        sourceWords: importedSourceWords(state), importedAt: state.import.importedAt,
        source: source.kind === "repository" ? `${source.path} at ${source.revision}` : `${source.sourceKind} ${source.sourceId}, export ${source.exportId}`,
        sourceDigest: state.import.sourceDigest, importId: state.import.importId, recordedAs: state.recordedAs,
        costs: state.import.costs.map((cost): readonly [string, string] => [cost.where, studioMoney(cost.micros)]),
      },
    };
  }
  const [title, read, spend] = await Promise.all([
    readStudioTitle(db, address), readStudioWorkspaceScope(db, address), owner ? readStudioProductionSpend(db, address) : Promise.resolve(null),
  ]);
  if (title === null) throw new StateValueIntegrityError("the production has no title record");
  const continuity = read.placement === null ? null : studioNearestContinuity(read.placement.chain);
  const episode = await episodeNumberOf(db, address, read.placement);
  const { form, story } = read.scope;
  const rows: (readonly [string, string])[] = [
    ["Title", title],
    ["Form", form === null ? "Not set" : registry.frame.formWords[form]],
    ["Story", story === null ? "Not set" : registry.frame.storyWords[story]],
    ["Series", continuity?.title ?? "None"],
    ["Episode", episode === null ? "None" : String(episode)],
  ];
  await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  return {
    productionId: address.productionId, title, rows, spend,
    leftLine: spend === null || spend.leftMicros === null ? null : `${studioMoney(spend.leftMicros)} left`,
    limitsLink: owner, imported: null,
  };
}

type CheckpointStage = StageLink & { readonly stamp: StageStamp; readonly word: string };

/** A stage with one of these words has not begun. The lock words are an editorial stage waiting for the cut to stop changing. */
const NOT_BEGUN: Readonly<Record<string, true>> = { "Not started": true, "Not needed": true, [studioEditorialLockWords("picture").word]: true, [studioEditorialLockWords("audio").word]: true };

/**
 * A checkpoint's status, the first row that holds: its station passed, failed or is held; a stage of its phases has started;
 * otherwise it has not. An import has no checkpoint and never reaches this.
 */
export function studioCheckpointStatus(checkpoint: StudioCheckpointId, station: StationView | null, stages: readonly CheckpointStage[]): { readonly stamp: StageStamp; readonly word: string; readonly line: string } {
  if (station?.status === "passed") return { stamp: "passed", word: "Passed", line: PASSED_LINES[checkpoint] };
  if (station?.status === "failed") return { stamp: "failed", word: "Failed", line: "A check did not pass." };
  // A station the engine holds with no unit at all is an empty downstream station still waiting on its predecessor: that is not a
  // hold, and a produce or deliver checkpoint on a new production reads Not started. Any other held station is Held, whether a unit
  // of it is held (its reason) or its units all passed and the station itself is not yet locked (no reason to give).
  if (station?.status === "held" && station.units.length > 0) {
    const held = station.units.find((unit) => unit.status === "held");
    return { stamp: "held", word: "Held", line: held === undefined ? "" : studioStageReasonLine(held.reason) };
  }
  if (stages.some((stage) => NOT_BEGUN[stage.word] !== true)) {
    // The stage the production opens on, among these phases: the one waiting for a person, else the first not yet passed.
    const opens = stages.find((stage) => stage.stamp === "waiting_human") ?? stages.find((stage) => stage.stamp !== "passed" && stage.word !== "Not needed");
    // The mock's line names the stage in lower case ("In progress: cut review."): the label's first letter only.
    return { stamp: "pending", word: "In progress", line: opens === undefined ? "In progress." : `In progress: ${opens.label.charAt(0).toLowerCase()}${opens.label.slice(1)}.` };
  }
  return { stamp: "pending", word: "Not started", line: "Not started." };
}

/**
 * A delegate's checkpoint status, from the rows the delegate is shown and nothing else. The engine's station verdict is the whole
 * production's, and a review the delegate was not named for is masked in their rows, so a verdict taken from the station could
 * disclose it (a rejection of a masked review fails the station). Here a failed or held row decides, a checkpoint whose every row
 * is passed or not needed has passed, and anything else is read from how far the rows have got.
 */
export function studioScopedCheckpointStatus(checkpoint: StudioCheckpointId, stages: readonly CheckpointStage[]): { readonly stamp: StageStamp; readonly word: string; readonly line: string } {
  if (stages.some((stage) => stage.stamp === "failed")) return { stamp: "failed", word: "Failed", line: "A check did not pass." };
  if (stages.some((stage) => stage.stamp === "held")) return { stamp: "held", word: "Held", line: "" };
  const needed = stages.filter((stage) => stage.word !== "Not needed");
  if (needed.length > 0 && needed.every((stage) => stage.stamp === "passed")) return { stamp: "passed", word: "Passed", line: PASSED_LINES[checkpoint] };
  return studioCheckpointStatus(checkpoint, null, stages);
}

/** A checkpoint: where the engine's station stands and the stages of its phases, for the owner and a delegate. */
export async function readStudioCheckpoint(rt: StudioRuntime, access: StudioAccess, checkpoint: StudioCheckpointId, options: StudioStageViewOptions, ownerAgentGrants: StudioOwnerAgentGrants): Promise<StudioCheckpointView> {
  assertWorkspaceReader(access);
  const { address } = access;
  const { db } = rt;
  await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  const heading = `Checkpoint: ${checkpoint}`;
  if ((await readStudioProductionKind(db, address)) === "imported") {
    const { title } = await readImportedSettingsSource(db, address);
    await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
    return { productionId: address.productionId, title, checkpoint, heading, stamp: "pending", word: "Not started", line: IMPORTED_CHECKPOINT_LINE, stages: [] };
  }
  // The stages are the caller's own: a delegate reads the scoped frame, so a stage its review version does not name them for is Held
  // here as it is everywhere else, and an acceptance or failure the frame conceals stays concealed.
  const [frame, workflow] = await Promise.all([
    readScopedStudioFrame(rt, access, options, ownerAgentGrants),
    readStudioWorkflow(db, address, { release: rt.release ?? STUDIO_GATE_RELEASE() }),
  ]);
  const phases = new Set(CHECKPOINT_PHASES[checkpoint]);
  const stages = frame.phases.filter((phase) => phases.has(phase.id)).flatMap((phase) => phase.stages)
    .map(({ id, label, stamp, word }) => ({ id, label, stamp, word }));
  const station = workflow.graph?.stations.find((candidate) => candidate.id === checkpoint) ?? null;
  await db.transaction((tx) => assertStudioAccessCurrent(tx, access));
  return { productionId: address.productionId, title: frame.title, checkpoint, heading, ...(access.viewer.kind === "member" ? studioScopedCheckpointStatus(checkpoint, stages) : studioCheckpointStatus(checkpoint, station, stages)), stages };
}
