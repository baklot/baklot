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

/** The Checks budget judge reads are spent from: the ceiling the confirmer set, and what it has spent. Money is integer micro-USD. */
export interface StudioChecksBudget {
 /** Whether the confirmer has set a Checks budget. */
 readonly set: boolean;
 /** The ceiling in micro-USD, or null while unset. */
 readonly limitMicros: number | null;
 /** `Checks budget: $10.00.` once set, else `Checks has no budget set. Set a Checks budget to run a judge read.` */
 readonly ceilingLine: string;
 /** `$2.50 spent, $7.50 left.` once set, else null. */
 readonly spentLine: string | null;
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
 /** The Checks budget the judge reads are spent from. */
 readonly budget: StudioChecksBudget;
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
 /** `Checks budget: $10.00, $7.50 left.` while a budget is set and not spent, else null. `disabledLine` says why the read cannot run. */
 readonly budgetLine: string | null;
  };
  readonly accept: { readonly label: "Accept these examples"; readonly enabled: boolean; readonly disabledLine: string | null; readonly needsPasskey: boolean };
  readonly sendBack: { readonly label: "Send back"; readonly noteLabel: "What should change?"; readonly noteHint: "Say which example is wrong and why." };
 };
 /** The latest call, as its sentence, or null. */
 readonly callLine: string | null;
 /**
  * Which checks of the instrument decide because this set is armed, and which still need a person, for a set that is armed in the
  * running release (promoted). Null while the set arms nothing: then no check of it decides on this set's acceptance.
  */
 readonly coverage: null | {
  readonly armed: readonly { readonly id: string; readonly label: string }[];
  readonly needsPerson: readonly { readonly id: string; readonly label: string }[];
  /** `A person is the check here for: Steady camera, Text in the picture.` Null when every check is armed. */
  readonly needsPersonLine: string | null;
 };
 /**
  * Whether this set can be armed as it stands, told before the person accepts. A set that drops a check the committed set covers
  * (contracts/studio/coverage-floor.json) cannot be promoted: accepting it records approval and does not arm it.
  */
 readonly promotion: {
  readonly promotable: boolean;
  readonly missing: readonly { readonly id: string; readonly label: string }[];
  /** `This set cannot be armed as it stands: ...`, or null when promotable. */
  readonly line: string | null;
 };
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
}

/** `POST /api/studio/checks/:instrument/:medium/calls/prepare` */
export interface StudioCheckPrepareRequest {
 readonly viewDigest: string;
 readonly call: "accept" | "send_back";
 readonly note: string | null;
}

/** `POST /api/studio/checks/budget/options`: the ceiling for Checks judge reads. The page converts dollars (up to six decimals) to integer micro-USD. */
export interface StudioChecksBudgetRequest {
 readonly checksBudgetMicros: number;
}

/** The answer to `POST /api/studio/checks/budget/options`: the passkey challenge the confirmer signs. */
export interface StudioChecksBudgetOptions {
 readonly challengeId: string;
 readonly webAuthnChallenge: string;
 readonly expiresAt: number;
}

/** `POST /api/studio/checks/budget`: the passkey-signed challenge and its response. */
export interface StudioChecksBudgetRecordRequest {
 readonly challengeId: string;
 readonly response: unknown;
}

/** The answer to `POST /api/studio/checks/budget`: the owner act that set the ceiling, as the limits form answers. */
export interface StudioChecksBudgetRecord {
 readonly kind: "set_checks_budget";
 readonly at: number;
 readonly after: unknown;
}

/** A judge read refused for the Checks budget. Its `line` is the sentence to show; `code` names which of the two it is. */
export type StudioChecksBudgetRefusal = "checks_budget_unset" | "checks_budget_spent";
