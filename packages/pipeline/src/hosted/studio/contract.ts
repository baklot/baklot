import { createHash } from "node:crypto";
import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ArtifactType, EngineGate, EngineStation, UnitKind } from "../../../../core/src/studio/common.ts";
import type { StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { BacklotRunState } from "../../run.ts";
import { hostedProductionPath, type AccountId, type Json } from "../production-state.ts";
import type { HistoryHead } from "../state-history.ts";
import { canonicalStateJson, type JsonValueRef, type StateScope } from "../state-values.ts";
import type { WorkflowBinding, WorkflowEvidence } from "../workflow-graph.ts";
import {
  STUDIO_ADMISSION,
  STUDIO_ARTIFACT_INDEX_FORMAT,
  STUDIO_GATE_ACTION_FORMAT,
  STUDIO_HEAD_FORMAT,
  STUDIO_RUN_FORMAT,
  STUDIO_STATE_FORMAT,
} from "./kind.ts";

/** The production's `state` for a studio-v1 production. Commission writes it; every later transition updates it. */
export type StudioProductionState = {
  readonly hostedAdmission: typeof STUDIO_ADMISSION;
  readonly stateFormat: typeof STUDIO_STATE_FORMAT;
  readonly policyVersion: number;
  readonly engine: null | { readonly planRevision: number; readonly planDigest: string };
};

/** The controller head at `<production>/controller/current`. The fence for start, re-plan and finish. */
export type StudioControllerHead = HistoryHead & {
  readonly format: typeof STUDIO_HEAD_FORMAT;
  readonly accountId: string;
  readonly productionId: string;
  readonly productionRevision: number;
  readonly planRevision: number;
  readonly planDigest: string;
  readonly runRef: JsonValueRef;
  readonly held: null | { readonly code: string; readonly detail: string };
};

/** A studio run value, stored as the content of `<production>/stateValues/studio-run-<hex>`. */
export type StudioRunValue = {
  readonly format: typeof STUDIO_RUN_FORMAT;
  readonly run: BacklotRunState;
  readonly evidence: WorkflowEvidence[];
};

/** The artifact index at `<production>/artifactIndex/<type>`: the current revision and digest of every artifact of a type. */
export type StudioArtifactIndex = {
  readonly format: typeof STUDIO_ARTIFACT_INDEX_FORMAT;
  readonly type: ArtifactType;
  readonly entries: Readonly<Record<string, { readonly revision: number; readonly digest: string }>>;
};

/** The payload of a studio gate action. The action id binds the gate to one binding and authority (L16). */
export type StudioGateActionPayload = {
  readonly format: typeof STUDIO_GATE_ACTION_FORMAT;
  readonly unitId: string;
  readonly unitKind: UnitKind;
  readonly gate: EngineGate;
  readonly authority: "instrument" | "agent";
  readonly binding: WorkflowBinding;
  readonly planRevision: number;
  readonly planDigest: string;
};

/** The outcome an instrument or agent reports for one gate action. */
export type StudioGateOutcome = {
  readonly result: "pass" | "fail" | "env_blocked";
  readonly evidenceId: string;
  readonly instrumentAvailable: boolean;
  readonly detail: string;
};

/** The current revision of one artifact, as the binding reads it. `content` is null for media. */
export type StudioArtifactSnapshot = {
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly revision: number;
  readonly digest: string;
  readonly content: Json | null;
  readonly inputDigest: string | null;
};

/** One shot's compiled contract: the authored contract plus its inherited pointers (L5). */
export type StudioCompiledShotContract = {
  readonly shotId: string;
  readonly digest: string;
  readonly content: Json;
};

/** A failure from the compile. `artifactId` is absent when the failure is not about one document. */
export type StudioCompileFailure = {
  artifactId?: string;
  field: string;
  reason: string;
};

/** The compiled plan the engine executes against, or every reason it does not compile. */
export type StudioPlanResolution =
  | { readonly ok: true; readonly digest: string; readonly plan: ProductionPlanV3 }
  | { readonly ok: false; readonly failures: readonly StudioCompileFailure[] };

/**
 * Everything a binding reads, resolved against current revisions. Keys: the artifact id for `artifacts`; the shot id
 * for `shotContracts`.
 */
export interface StudioBindingState {
  readonly productionId: string;
  readonly artifacts: ReadonlyMap<string, StudioArtifactSnapshot>;
  readonly policy: StudioPolicySnapshot;
  /** The gate release the process runs (L20). Null when the process supplies none; then no gate binds. */
  readonly release: StudioGateRelease | null;
  readonly plan: StudioPlanResolution;
  readonly shotContracts: ReadonlyMap<string, StudioCompiledShotContract | { readonly unavailable: string }>;
}

/** A unit the studio runs: its kind, id and the parameters its selectors substitute. */
export type StudioUnitRef = {
  readonly kind: UnitKind;
  readonly id: string;
  readonly params: Readonly<Record<string, string>>;
};

export const INTENT_UNIT: StudioUnitRef = { kind: "intent", id: "intent", params: {} };

/** One resolved selector: its entries sorted by id. An empty list means the artifact is absent. */
export type StudioResolution = {
  readonly selector: string;
  readonly entries: readonly { readonly id: string; readonly digest: string }[];
};

export type StudioGateBindingResult =
  | { readonly ok: true; readonly binding: WorkflowBinding; readonly resolutions: readonly StudioResolution[] }
  | { readonly ok: false; readonly reasons: readonly string[] };

/** The engine station each unit kind executes at. */
export const UNIT_KIND_STATION: Record<UnitKind, EngineStation> = {
  intent: "intent",
  shot: "produce",
  audio: "produce",
  passage: "produce",
  bridge: "produce",
  cut: "produce",
  deliver: "deliver",
};

/** The document types the compile reads for plan v3, in no particular order. */
export const STUDIO_COMPILED_CONTRACT_TYPES: readonly ArtifactType[] = [
  "brief",
  "cast",
  "constraints",
  "deliverables",
  "canon",
  "references",
  "beats",
  "script",
  "voice-direction",
  "claims",
  "direction-book",
  "shot-contract",
  "transition",
  "passage",
];

/** The document types the compile cannot run without (L9). Every other compiled type is optional. */
export const STUDIO_REQUIRED_COMPILE_TYPES: readonly ArtifactType[] = ["brief", "constraints", "cast", "canon"];

/** The pointers a compiled shot contract inherits from other documents (L5). */
export const SHOT_CONTRACT_INHERITS: Readonly<Partial<Record<ArtifactType, readonly string[]>>> = {
  "direction-book": ["/shotDefaults"],
  constraints: ["/timebase/aspect", "/timebase/resolution", "/timebase/fps", "/prohibitions"],
};

/**
 * The digest of every document revision, compiled view, resolution, binding input and plan.
 * It takes unknown because a validated plan or document is typed by its mirror, not as Json;
 * canonicalStateJson refuses any value that is not canonical JSON.
 */
export function studioDigest(value: unknown): string {
  return `sha256:${createHash("sha256").update(canonicalStateJson(value), "utf8").digest("hex")}`;
}

const pad20 = (value: number): string => String(value).padStart(20, "0");
const base64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

export function studioProductionScope(accountId: AccountId, productionId: string): StateScope {
  return { kind: "production", accountId, productionId };
}

export function studioHeadPath(accountId: AccountId, productionId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/controller/current`;
}

export function studioPolicyPath(accountId: AccountId, productionId: string, version: number): string {
  return `${hostedProductionPath(accountId, productionId)}/policy/${pad20(version)}`;
}

export function studioArtifactPointerPath(accountId: AccountId, productionId: string, artifactId: string): string {
  return `${hostedProductionPath(accountId, productionId)}/artifacts/${base64url(artifactId)}`;
}

export function studioArtifactRevisionPath(accountId: AccountId, productionId: string, artifactId: string, revision: number): string {
  return `${studioArtifactPointerPath(accountId, productionId, artifactId)}/revisions/${pad20(revision)}`;
}

export function studioArtifactIndexPath(accountId: AccountId, productionId: string, type: ArtifactType): string {
  return `${hostedProductionPath(accountId, productionId)}/artifactIndex/${type}`;
}
