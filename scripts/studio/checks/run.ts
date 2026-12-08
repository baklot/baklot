import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { Json } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_INSTRUMENTS } from "../../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { workerMeasurePort } from "../../../packages/pipeline/test/studio/fixtures/worker-measure-port.ts";
import { EXAMPLES_DIR, loadCheckSets, type CheckSet } from "./sources.ts";

export type CheckRunResult = { readonly failed: number; readonly lines: readonly string[] };

/** Run the actual instrument and decoder; candidate disagreements are reported but do not arm a check. */
export async function runControlSets(sets: readonly CheckSet[], dir: string, injectedPort?: StudioMeasurePort): Promise<CheckRunResult> {
 const lines: string[] = [];
 let failed = 0;
 const files = new Map<string, { bytes: number; mediaType: string }>();
 for (const { manifest } of sets) for (const control of manifest.controls) for (const file of control.subject.media) {
  const existing = files.get(file.sha256);
  if (existing !== undefined && (existing.bytes !== file.bytes || existing.mediaType !== file.mediaType)) throw new Error(`conflicting file declaration: ${file.sha256}`);
  files.set(file.sha256, { bytes: file.bytes, mediaType: file.mediaType });
 }
 const port = injectedPort ?? workerMeasurePort((digest) => {
  const file = files.get(digest);
  if (file === undefined) throw new Error(`unnamed example ${digest}`);
  const bytes = readFileSync(join(dir, digest.slice("sha256:".length)));
  if (bytes.length !== file.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) throw new Error(`example integrity mismatch: ${digest}`);
  return { bytes, mediaType: file.mediaType };
 });
 for (const set of sets) {
  const { manifest } = set;
  const label = `${manifest.instrument}.${manifest.medium}`;
  const entry = STUDIO_INSTRUMENTS()[manifest.instrument];
  if (manifest.kind === "read" || entry?.kind !== "media") {
   lines.push(`${label}: read requires its confirmed model; not run`);
   continue;
  }
  let tested = 0;
  let wrong = 0;
  for (const control of manifest.controls) {
   if (!set.checks.includes(control.check) || entry.judged.includes(control.check)) continue;
   tested++;
   try {
    const outcome = await entry.operation({
     medium: manifest.medium,
     files: control.subject.media.map((file) => ({ role: file.role, digest: file.sha256, label: `${control.label}: ${file.role}` })),
     input: control.input as Json, documents: [],
    }, { measure: port, checks: [control.check], judge: null });
    if ("unavailable" in outcome) throw new Error(outcome.unavailable);
    const check = outcome.checks.find((item) => item.check === control.check);
    const expected = control.expect === "pass" ? ["pass", []] : ["fail", [control.reason]];
    const actual = check === undefined ? null : [check.result, check.reasons];
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
   } catch (error) {
    wrong++;
    lines.push(`${label} ${control.id}: ${error instanceof Error ? error.message : String(error)}`);
   }
  }
  if (set.armed && wrong > 0) failed += wrong;
  lines.push(`${label}: ${tested} measured, ${wrong} wrong${set.armed ? " (armed)" : " (candidate)"}`);
 }
 return { failed, lines };
}

/** Print the worker's findings and set the same exit status used by the command. */
export async function executeControlSets(sets: readonly CheckSet[], dir: string): Promise<void> {
 const result = await runControlSets(sets, dir);
 for (const line of result.lines) console.log(line);
 if (result.failed > 0) process.exitCode = 1;
}

if (import.meta.main) {
 try {
  const { values } = parseArgs({ args: process.argv.slice(2), options: {
   armed: { type: "boolean" }, dir: { type: "string" }, "no-bytes": { type: "boolean" },
  } });
  if (!values.armed) throw new Error("pass --armed to run confirmed sets and report candidates");
  const sets = loadCheckSets();
  if (!sets.some((set) => set.armed)) console.log("no armed sets");
  if (values["no-bytes"]) {
   console.log("confirmation bindings validated; bytes are re-run after merge");
  } else {
   await executeControlSets(sets, resolve(values.dir ?? EXAMPLES_DIR));
  }
 } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
 }
}
