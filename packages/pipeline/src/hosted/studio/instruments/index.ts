import type { IsProvenPredicate } from "../../../../../core/src/measurability.ts";
import type { CatalogEntry } from "../../../../../core/src/provider-catalog-entry.ts";
import type { ArtifactType, ControlMedium, CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { StudioStageDefinition } from "../../../../../core/src/studio/stage.ts";
import type { StudioAnimaticEvidence } from "../animatic-measurement.ts";
import type { StudioBindingState, StudioInstrumentResult, StudioUnitRef } from "../contract.ts";
import type { StudioEvidenceNode } from "../dependency-graph.ts";
import type { EditJudge } from "../edit-judge.ts";
import { loadStudioPack } from "../pack/load.ts";
import type { StudioJudgedRead } from "./media/judged.ts";
import type { StudioMeasureMeter, StudioMediaExpansion, StudioMediaOperation, StudioMediaSubjects } from "./media/port.ts";

export { assertStudioInstrumentsMetered } from "../pack/api.ts";

/** Services supplied by the process running an instrument. */
export type StudioInstrumentDeps = {
 readonly isProven: IsProvenPredicate;
 readonly catalog?: readonly CatalogEntry[] | undefined;
 readonly animaticEvidence?: StudioAnimaticEvidence | undefined;
 readonly editJudge?: EditJudge | undefined;
};

export type StudioInstrumentInputKind = "plan" | "bundle" | "plan+canon" | "state" | "series";

export type StudioInstrumentCommon = {
 readonly name: string;
 readonly labels: Readonly<Record<string, string>>;
 readonly stages?: Readonly<Record<string, readonly CreativeStation[]>>;
 readonly requiredArtifacts?: readonly ArtifactType[];
};

/** A document instrument and its control input. */
export type StudioDocumentInstrumentEntry = StudioInstrumentCommon & {
 readonly kind?: "document";
 readonly controlsFile: string;
 readonly input: StudioInstrumentInputKind;
 readonly run: (state: StudioBindingState, deps: StudioInstrumentDeps) => StudioInstrumentResult;
 readonly runControl: (input: unknown, deps: StudioInstrumentDeps) => StudioInstrumentResult;
};

/** A media instrument measured through the process's measure port. */
export type StudioMediaInstrumentEntry = StudioInstrumentCommon & {
 readonly kind: "media";
 readonly judged: readonly string[];
 readonly meter?: StudioMeasureMeter;
 readonly reads?: Readonly<Partial<Record<ControlMedium, StudioJudgedRead>>>;
 readonly emptyMeansNotApplicable?: true;
 readonly subject: (state: StudioBindingState, unit: StudioUnitRef) => StudioMediaSubjects;
 /** When present, this deterministic request expansion is used by both pricing and execution. */
 readonly expand?: StudioMediaExpansion;
 readonly operation: StudioMediaOperation;
};

export type StudioInstrumentEntry = StudioDocumentInstrumentEntry | StudioMediaInstrumentEntry;
export type StudioInstrumentRegistry = Readonly<Record<string, StudioInstrumentEntry>>;

/** Resolve the linked pack's instrument registry when it is needed. */
export function STUDIO_INSTRUMENTS(): StudioInstrumentRegistry { return loadStudioPack().code.instruments; }

/** The same selection governs the tools a stage shows and the checks its binding includes. */
export function studioCheckOnStage(stage: StudioStageDefinition, nodes: readonly StudioEvidenceNode[], gate: string, instrument: string, check: string, stationOf: (station: string) => string | null = (station) => station): boolean {
 if (stage.evidence.selectors.some((selector) => selector.authority === "instrument" && selector.gate === gate
  && (selector.instrument === undefined || selector.instrument === instrument))) return true;
 const owners = nodes.filter((node) => node.instrument === instrument);
 if (owners.length === 0) return false;
 const placement = STUDIO_INSTRUMENTS()[instrument]?.stages?.[check];
 return placement === undefined ? owners.some((node) => stationOf(node.station) === stage.id) : placement.some((id) => stationOf(id) === stage.id);
}

export function studioInstrumentOnStage(stage: StudioStageDefinition, node: StudioEvidenceNode, stationOf: (station: string) => string | null = (station) => station): boolean {
 return stationOf(node.station) === stage.id || Object.values(STUDIO_INSTRUMENTS()[node.instrument]?.stages ?? {}).some((stages) => stages.some((id) => stationOf(id) === stage.id));
}
