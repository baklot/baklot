/**
 * The Checks screens' read shapes (L-G 11.2). The server builds these (control-views.ts) and the web client renders them; both
 * import the types from here, so the web never imports from the server. Every sentence the screens print is made by the server,
 * so the client holds no words of its own beyond labels of buttons it draws.
 */
import type { ControlMedium, WorkflowStatus } from "../../../../core/src/studio/common.ts";

/** The four groups of the list, in the order they are drawn. */
export type StudioChecksGroupName = "Documents" | "Stills" | "Picture" | "Sound";

/** What a row's word says. The stamp's status is the row's `status`. */
export type StudioChecksWord = "Waiting for you" | "Failed" | "Not started" | "In progress" | "Accepted" | "Sent back" | "Not needed" | "Decides now";

export interface StudioChecksRow {
 readonly instrument: string;
 readonly medium: ControlMedium;
 /** The instrument's row name, such as `Checked with ffprobe`. */
 readonly name: string;
 /** The check's own words for what it looks at, one line. */
 readonly sentence: string;
 readonly status: WorkflowStatus;
 readonly word: StudioChecksWord;
 /** The one line under the stamp, for example `Waiting for you: 12 good and 12 bad examples, every one as expected.` */
 readonly line: string;
 /** `/account/checks/:instrument/:medium`, or null for a row that has no set to open. */
 readonly href: string | null;
}

/** One file the examples name. The page hashes picked files and sends only those that are `wanted` and missing. */
export interface StudioChecksFileRef {
 readonly sha256: string;
 readonly mediaType: string;
 readonly bytes: number;
 readonly present: boolean;
}

export interface StudioChecksView {
 readonly title: "Checks";
 readonly lead: string;
 readonly add: { readonly label: "Add example files"; readonly hint: string };
 readonly groups: readonly { readonly name: StudioChecksGroupName; readonly rows: readonly StudioChecksRow[] }[];
 /** Every file any set names, once each, with whether the studio holds it. */
 readonly files: readonly StudioChecksFileRef[];
 /** A line saying how many named files are stored, for the status line under the action. */
 readonly filesLine: string;
 /** Binds the reads this view was made from. */
 readonly viewDigest: string;
}

/** One file of an example, with the address the page shows or plays it from when the studio holds it. */
export interface StudioCheckExampleMedia {
 readonly role: string;
 readonly sha256: string;
 readonly mediaType: string;
 readonly bytes: number;
 readonly present: boolean;
 /** `/api/studio/checks/files/sha256/<hex>`, or null while the file is not stored. */
 readonly url: string | null;
}

export interface StudioCheckExampleView {
 readonly id: string;
 readonly label: string;
 readonly expect: "pass" | "not_pass";
 readonly subject: "still" | "take" | "voice-take" | "score-take" | "sound" | "mix" | "bundle";
 readonly media: readonly StudioCheckExampleMedia[];
 /** `Why: "..."` for a failing example, else null. */
 readonly whyLine: string | null;
 /** `Decided by Jason Waldrip on 12 November 2026.` or `Decided by the assistant on ...` */
 readonly decidedLine: string;
 /** `Made by a tool from {label}: {what}.`, `Cut from {label}: {what}.`, or null for a recorded or converted example. */
 readonly madeLine: string | null;
 /** What the last run found, or null before any run. */
 readonly result: null | {
  readonly outcome: "passed" | "failed" | "could_not_run";
  /** `The check passed it.`, `The check failed it: {reason words}` or `The check could not run on it: {reason}` */
  readonly line: string;
  readonly asExpected: boolean;
  /** `As expected.` or `Not as expected.` */
  readonly expectedLine: string;
 };
}

/** An example whose bytes are not found: shown, never replaced. */
export interface StudioCheckAbsentView {
 readonly label: string;
 readonly line: string;
}

export interface StudioCheckSetView {
 readonly instrument: string;
 readonly medium: ControlMedium;
 /** The row group the set sits in, for the page's `Checks · Stills` line. */
 readonly group: StudioChecksGroupName;
 readonly name: string;
 /** `What it checks: {sentence}` */
 readonly checksLine: string;
 readonly kind: "measurement" | "read";
 readonly status: WorkflowStatus;
 readonly word: StudioChecksWord;
 readonly line: string;
 readonly question: "Are these the right examples for this check?";
 readonly good: readonly StudioCheckExampleView[];
 readonly bad: readonly StudioCheckExampleView[];
 readonly absent: readonly StudioCheckAbsentView[];
 readonly actions: {
  /** Runs a measured set through the inspection worker, or a read through the model (after its quote). */
  readonly run: { readonly label: string; readonly enabled: boolean; readonly disabledLine: string | null };
  /** Present only for a read set: the model, its provider and the quote the button must show. */
  readonly judge: null | {
   readonly model: string;
   readonly provider: string;
   readonly label: string;
   /** `About $0.42 at listed prices, on your Gemini key.` */
   readonly costLine: string;
   readonly enabled: boolean;
   readonly disabledLine: string | null;
   /** The confirmer's own productions the read may be spent against, newest first. Empty disables the action with a line. */
   readonly productions: readonly { readonly id: string; readonly title: string }[];
  };
  readonly accept: { readonly label: "Accept these examples"; readonly enabled: boolean; readonly disabledLine: string | null; readonly needsPasskey: boolean };
  readonly sendBack: { readonly label: "Send back"; readonly noteLabel: "What should change?"; readonly noteHint: "Say which example is wrong and why." };
 };
 /** The latest call, as its sentence, or null. */
 readonly callLine: string | null;
 readonly details: {
  readonly manifestDigest: string;
  /** `{model or "Inspection worker"}, {date}: {n} examples` or `Not run yet.` */
  readonly runLine: string;
  readonly commands: readonly string[];
  /** One line per example: its label, then where the record of it is. */
  readonly records: readonly string[];
 };
 /** Binds this view for the run and call routes (`view_changed` when the studio moved on). */
 readonly viewDigest: string;
}

/** `POST /api/studio/checks/:instrument/:medium/runs` */
export interface StudioCheckRunRequest {
 readonly viewDigest: string;
 /** True runs the set's read on the quoted model; false or absent runs the measured set. */
 readonly judge?: boolean;
 /** Required with `judge: true`: the production whose budget and cap the read is spent against (the checks address has no budget of its own). */
 readonly productionId?: string;
}

/** `POST /api/studio/checks/:instrument/:medium/calls/prepare` */
export interface StudioCheckPrepareRequest {
 readonly viewDigest: string;
 readonly call: "accept" | "send_back";
 readonly note: string | null;
}
