/**
 * The measure port: the one way a media instrument reaches the measurement workers. Types only.
 * The process builds a port over the store the files are read from, either production media or the checks bucket.
 * The engine never imports a worker.
 */
import type { ControlMedium } from "../../../../../../core/src/studio/common.ts";
import type { StudioCheckJudge } from "../../../../../../core/src/studio/gate-release.ts";
import type { Json } from "../../../production-state.ts";
import type { StudioAddress, StudioCommitFence } from "../../controller-core.ts";
import type { StudioInstrumentMeasured, StudioInstrumentOutcome, StudioInputRef } from "../../contract.ts";
import type { StudioGenerationClaim } from "../../generation-claim.ts";
import type { StudioEvidenceNode } from "../../dependency-graph.ts";
import type { MeasureFile } from "./wire.ts";

export interface MeasureLocalFile extends MeasureFile {
 readonly path: string;
 readonly name: string;
}
export interface MeasureToolResult {
 readonly tool: { readonly id: string; readonly version: string };
 readonly argv: readonly string[];
 readonly stdout: Buffer;
 readonly stderr: Buffer;
 readonly exitCode: number;
 readonly outputs: Readonly<Record<string, string>>;
 readonly runtime?: { readonly interpreter: string; readonly python: string; readonly cv2: string };
 readonly line: string;
}
export interface MeasureTool {
 (tool: string, command: string, params: Readonly<Record<string, string | number>>): Promise<MeasureToolResult>;
 bind(file: { readonly name: string; readonly path: string; readonly digest: string; readonly mediaType: string }): void;
}
export interface MeasureContext {
 readonly operation: string;
 readonly input: unknown;
 readonly checks: readonly string[];
 readonly documents: readonly string[];
 readonly files: readonly MeasureLocalFile[];
 file(role: string): MeasureLocalFile;
 readonly directory: string;
 readonly tool: MeasureTool;
 readonly ranAt: string;
 readonly models: "sandbox" | "local";
}
export interface MeasureSkip { readonly check: string; readonly skipped: string }
export type MeasureOperation = (context: MeasureContext) => Promise<readonly (StudioMeasuredCheck | MeasureSkip)[] | { readonly unavailable: string }>;
export type SkipRule = { readonly reason: string; readonly applies: (input: unknown) => boolean };

/**
 * The artifact revision a file is. The binding state knows which artifact and revision a digest belongs to, and holds no media type
 * or duration for it, so a subject names the revision and the port that reads the store adds what the store holds (see citedInput).
 */
export type StudioMeasureRef = Pick<StudioInputRef, "artifactId" | "revision">;

/** One file a measurement reads. */
export type StudioMeasureFile = {
 /** The file's part in the operation, such as take, still, from, to, bridge, mix or master. */
 readonly role: string;
 /** A media revision or control example digest. The port reads the bytes by it and the worker verifies them. */
 readonly digest: string;
 /** The artifact and revision for a production file, or the example's label for a control file. */
 readonly label: string;
 /** The stored artifact revision the digest belongs to. A model read cites it; a control example has none, and a file with none is never shown to a model. */
 readonly ref?: StudioMeasureRef;
};

/** One measurement of one instrument: its files, expectation and control medium. */
export type StudioMediaSubject = {
 readonly medium: ControlMedium;
 readonly files: readonly StudioMeasureFile[];
 /** What the instrument measures against, or a control example's input. */
 readonly input: Json;
 /** The documents input was read from, by artifact and revision; empty for a control example. */
 readonly documents: readonly string[];
};

/**
 * Subjects for a unit, or why it cannot be measured. An empty list says the unit gives the check nothing to measure, so the check
 * does not apply to it. An input the check needs and the unit lacks is `unavailable`, never an empty list. An instrument whose
 * empty list means this declares it (StudioMediaInstrumentEntry.emptyMeansNotApplicable); any other holds a required check.
 */
export type StudioMediaSubjects = { readonly subjects: readonly StudioMediaSubject[] } | { readonly unavailable: string };

/** One measured check. The loop marks whether it decides. */
export type StudioMeasuredCheck = {
 readonly check: string;
 readonly result: StudioInstrumentOutcome;
 readonly reasons: readonly string[];
 readonly measured: StudioInstrumentMeasured;
};

/** Every requested check the subject has, or why none could be measured. */
export type StudioMeasured = { readonly checks: readonly StudioMeasuredCheck[] } | { readonly unavailable: string };

/**
 * What a measurement runs under. The address is the production whose grants the files are read through. A paid read is
 * admitted under the claim of the gate action that runs the instrument, as a `gate-instrument` operation (#279); the step
 * names that read and is the same on every retry of the action, so a retry finds its one operation and never opens another.
 * The node names the instrument, the station that requests the read and the media its confirmation covers; the fence is the
 * state the gate's binding was read from. A paid read refuses to send when its confirmation, the node's judge or the fence
 * moved, so a request that lacks any of these is never paid for.
 */
export type StudioMeasureScope = {
 readonly address: StudioAddress;
 readonly claim?: StudioGenerationClaim | undefined;
 readonly node?: StudioEvidenceNode | undefined;
 readonly fence?: StudioCommitFence | undefined;
 readonly step: string;
};

/** The one operation class a model read runs as. */
export type StudioMeasureMeter = "gate-instrument";

export type StudioMeasureRequest = {
 /** The worker operation dispatched by the inspection worker. */
 readonly operation: string;
 readonly subject: StudioMediaSubject;
 /** Check ids to run. A check the subject does not have is not reported. */
 readonly checks: readonly string[];
 /** The model for a listed model-step check, or null when none is listed. */
 readonly judge: StudioCheckJudge | null;
 /** Set on every request that carries a judge: the read is metered as this class or it is refused. */
 readonly meter?: StudioMeasureMeter | undefined;
 /** Where the measurement runs. A control run has none. */
 readonly scope?: StudioMeasureScope | undefined;
};

export interface StudioMeasurePort {
 /**
  * The longest one measurement may run, in milliseconds: the port stops it there. A gate action that runs a media instrument is
  * claimed for its lease plus this, because the result commits under the lease that claimed the action. Absent: the lease alone bounds it.
  */
 readonly deadlineMs?: number;
 /** Reads and verifies files by digest, runs the operation, and returns its checks or why it could not run. */
 measure(request: StudioMeasureRequest): Promise<StudioMeasured>;
}

/** What a media instrument runs with for one subject. */
export type StudioMediaRun = {
 readonly measure: StudioMeasurePort;
 readonly checks: readonly string[];
 readonly judge: StudioCheckJudge | null;
 /** Present when a gate action runs the instrument. */
 readonly scope?: StudioMeasureScope | undefined;
};

/** Measures one subject and returns checks in the instrument's own vocabulary. */
export type StudioMediaOperation = (subject: StudioMediaSubject, run: StudioMediaRun) => Promise<StudioMeasured>;
