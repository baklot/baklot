/**
 * The document-controls runner (Phase D slice B4, decision L53). A control file judges one document instrument: each
 * control is one committed input and the expectation it must meet, `pass` or `not_pass` with the reason a `not_pass`
 * must produce. The runner is pure: the caller reads the files and passes them in as parsed JSON, so this module reads no
 * file and calls nothing. It runs every file it is given and records each control's outcome, so one failing control
 * does not hide the others.
 */
import { z } from "zod";
import type { StudioDocumentInstrumentEntry, StudioInstrumentDeps, StudioInstrumentRegistry } from "./index.ts";
import { STUDIO_INSTRUMENTS } from "./index.ts";

const LOCAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const INSTRUMENT_ID = /^[a-z][a-z0-9-]*$/;
const NON_BLANK = /\S/;

const provenanceSchema = z
 .object({
  class: z.enum(["converted", "authored-from-facts", "upgraded", "synthetic"]),
  sources: z.array(z.string().regex(NON_BLANK)).min(1),
 })
 .strict();

const controlSchema = z
 .object({
  id: z.string().regex(LOCAL_ID),
  label: z.string().regex(NON_BLANK),
  expect: z.enum(["pass", "not_pass"]),
  reason: z.string().regex(NON_BLANK).optional(),
  input: z.record(z.string(), z.unknown()),
  provenance: provenanceSchema,
 })
 .strict()
 .refine((control) => control.expect === "pass" || control.reason !== undefined, { message: "a not_pass control names the reason it must produce" });

/** A control manifest, in the shape of contracts/studio/document-controls.schema.json (B0). */
export const documentControlsSchema = z
 .object({
  schemaVersion: z.literal(1),
  instrument: z.string().regex(INSTRUMENT_ID),
  medium: z.literal("document"),
  controls: z.array(controlSchema).min(1),
 })
 .strict();

export type DocumentControlFile = z.infer<typeof documentControlsSchema>;

/** One control file as the caller read it: the path it came from, and its parsed JSON. */
export type ControlFileInput = { readonly file: string; readonly json: unknown };

export type ControlOutcome = {
 readonly id: string;
 readonly met: boolean;
 readonly detail: string;
};

export type ControlFileOutcome = {
 readonly file: string;
 readonly instrument: string | null;
 readonly met: boolean;
 readonly problems: readonly string[];
 readonly controls: readonly ControlOutcome[];
};

export type DocumentControlsOutcome = {
 readonly met: boolean;
 readonly files: readonly ControlFileOutcome[];
};

/**
 * Runs every control file through its instrument. A file is met when it validates, names a registered instrument under
 * the file name the registry gives, and every control meets its expectation. A registered instrument with no file fails
 * as a file of its own. A control whose instrument throws is a miss, and the run continues.
 */
export function runDocumentControls(files: readonly ControlFileInput[], deps: StudioInstrumentDeps, registry: StudioInstrumentRegistry = STUDIO_INSTRUMENTS()): DocumentControlsOutcome {
 const outcomes: ControlFileOutcome[] = files.map((item) => runControlFile(item, deps, registry));
 const covered = new Set(outcomes.map((outcome) => outcome.instrument).filter((id): id is string => id !== null));
 for (const [id, entry] of Object.entries(registry)) {
  if (entry.kind === "media" || covered.has(id)) continue;
  const file = `controls/${entry.controlsFile}`;
  outcomes.push({ file, instrument: id, met: false, problems: [`no control file for ${id}: ${file} is missing`], controls: [] });
 }
 return { met: outcomes.every((outcome) => outcome.met), files: outcomes };
}

function runControlFile(item: ControlFileInput, deps: StudioInstrumentDeps, registry: StudioInstrumentRegistry): ControlFileOutcome {
 const parsed = documentControlsSchema.safeParse(item.json);
 if (!parsed.success) {
  const problems = parsed.error.issues.map((issue) => `${issue.path.join(".") || "file"}: ${issue.message}`);
  return { file: item.file, instrument: null, met: false, problems: [`the file does not validate: ${problems.join("; ")}`], controls: [] };
 }
 const name = item.file.slice(item.file.lastIndexOf("/") + 1);
 const manifest = parsed.data;
 const problems: string[] = [];
 const entry = Object.hasOwn(registry, manifest.instrument) ? registry[manifest.instrument] : undefined;
 if (entry === undefined) {
  problems.push(`instrument ${manifest.instrument} is not in STUDIO_INSTRUMENTS()`);
 } else if (entry.kind === "media") {
  problems.push(`instrument ${manifest.instrument} is not a document instrument`);
 } else if (name !== entry.controlsFile) {
  problems.push(`the file is ${name}, but ${manifest.instrument} reads ${entry.controlsFile}`);
 }
 const seen = new Set<string>();
 for (const control of manifest.controls) {
  if (seen.has(control.id)) problems.push(`control id ${control.id} appears twice`);
  seen.add(control.id);
 }
 const controls = manifest.controls.map((control): ControlOutcome => {
  if (entry === undefined || entry.kind === "media") return { id: control.id, met: false, detail: `no document instrument ${manifest.instrument} to run` };
  return judge(control, entry, deps);
 });
 return {
  file: item.file,
  instrument: manifest.instrument,
  met: problems.length === 0 && controls.every((control) => control.met),
  problems,
  controls,
 };
}

function judge(control: DocumentControlFile["controls"][number], entry: StudioDocumentInstrumentEntry, deps: StudioInstrumentDeps): ControlOutcome {
 let result;
 try {
  result = entry.runControl(control.input, deps);
 } catch (error) {
  return { id: control.id, met: false, detail: `the instrument threw: ${error instanceof Error ? error.message : String(error)}` };
 }
 if (control.expect === "pass") {
  return { id: control.id, met: result.result === "pass", detail: `expected pass; got ${result.result}` };
 }
 const reason = control.reason ?? "";
 const reasons = result.checks.flatMap((check) => check.reasons);
 const named = reasons.some((text) => text.includes(reason));
 return {
  id: control.id,
  met: result.result !== "pass" && named,
  detail: `expected not_pass with "${reason}"; got ${result.result}${named ? "" : ", reason not produced"}`,
 };
}
