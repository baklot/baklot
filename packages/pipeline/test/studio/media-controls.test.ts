import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { mediaControlsSchema, type StudioMediaControl, type StudioMediaControls } from "../../../core/src/studio/media-controls.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../src/hosted/studio/dependency-graph.ts";
import { STUDIO_INSTRUMENTS, type StudioMediaInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import type { StudioMediaSubject } from "../../src/hosted/studio/instruments/media/port.ts";
import { workerMeasurePort } from "./fixtures/worker-measure-port.ts";

/**
 * The media checks against their own examples (W2-MEASURE). Every example of every manifest under
 * manifests/studio-controls/media/ runs through its instrument's registry operation and the real inspection worker: a known good
 * example passes its check, and a known bad one fails it with the reason the manifest names. A check with only one kind of
 * example proves nothing, so each check a tool measures must have both. The manifests and files are made by the scripts that
 * name themselves in each example's provenance. The release generator carries a set's digest only when it is whole
 * (gate-release-generate.test.ts); this file is what runs the examples.
 *
 * The two checks that read speech (`words` and `lines`) run the calibrated recogniser, which needs the speech models of the
 * host's cache: `~/.cache/whisper-models/ggml-large-v3-turbo-q5_0.bin`, `~/.cache/whisper/ggml-silero-v5.1.2.bin` and the two
 * whisper executables. Where they are missing those examples are skipped, not passed.
 */

const ROOT = resolve(import.meta.dir, "../../../..");
const MEDIA = join(ROOT, "manifests/studio-controls/media");
const FILES = join(MEDIA, "files");
const SPEECH_CHECKS: readonly string[] = ["words", "lines"];
const hasSpeechModels = existsSync(join(homedir(), ".cache/whisper-models/ggml-large-v3-turbo-q5_0.bin")) && existsSync(join(homedir(), ".cache/whisper/ggml-silero-v5.1.2.bin"))
 && Bun.which("whisper-cli") !== null && Bun.which("whisper-vad-speech-segments") !== null;

type Loaded = { readonly file: string; readonly manifest: StudioMediaControls };

const MEDIA_ENTRIES: readonly (readonly [string, StudioMediaInstrumentEntry])[] = Object.entries(STUDIO_INSTRUMENTS)
 .flatMap(([id, entry]) => entry.kind === "media" ? [[id, entry] as const] : []);

function load(): Loaded[] {
 return readdirSync(MEDIA).filter((name) => name.endsWith(".json")).sort().map((file) => ({ file, manifest: mediaControlsSchema.parse(JSON.parse(readFileSync(join(MEDIA, file), "utf8"))) }));
}

const MANIFESTS = load();
const hex = (digest: string): string => digest.slice("sha256:".length);
const entryOf = (manifest: StudioMediaControls): StudioMediaInstrumentEntry => {
 const found = MEDIA_ENTRIES.find(([id]) => id === manifest.instrument);
 if (found === undefined) throw new Error(`${manifest.instrument} is not a registered media instrument`);
 return found[1];
};
const fileOf = (digest: string): { readonly bytes: Buffer; readonly mediaType: string } => {
 for (const { manifest } of MANIFESTS) {
  for (const control of manifest.controls) {
   const media = control.subject.media.find((item) => item.sha256 === digest);
   if (media !== undefined) return { bytes: readFileSync(join(FILES, hex(digest))), mediaType: media.mediaType };
  }
 }
 throw new Error(`no manifest names ${digest}`);
};
const port = workerMeasurePort(fileOf);

function subjectOf(manifest: StudioMediaControls, control: StudioMediaControl): StudioMediaSubject {
 return {
  medium: manifest.medium,
  files: control.subject.media.map((item) => ({ role: item.role, digest: item.sha256, label: `${control.label}: ${item.role}` })),
  input: control.input as Json, documents: [],
 };
}

/** The checks a manifest of this kind covers: what a tool measures for a measurement set, what a model reads for a read set. */
const coveredBy = (entry: StudioMediaInstrumentEntry, manifest: StudioMediaControls): string[] =>
 Object.keys(entry.labels).filter((check) => entry.judged.includes(check) === (manifest.kind === "read"));

const NO_SET_YET: ReadonlySet<string> = new Set(["passage-join-instruments", "bridge-continuity-composite"]);

describe("the media manifests", () => {
 test("every media instrument that has a check a tool measures has a set for each medium its graph nodes list, and nothing else is here", () => {
  const nodes = (STUDIO_DEPENDENCY_GRAPH.evidence as unknown as readonly StudioEvidenceNode[]).filter((node) => node.authority === "instrument");
  const expected = new Set<string>();
  for (const [id, entry] of MEDIA_ENTRIES) {
   // A set judges the checks a tool measures; an instrument whose every check a model reads has none.
   if (Object.keys(entry.labels).every((check) => entry.judged.includes(check))) continue;
   // The join checks have no recorded failure to build a set from (the record's real cuts are off the repository), so they carry no set: the passage checks only advise, and the bridge composite stays required and unarmed, which holds the bridge.
   if (NO_SET_YET.has(id)) continue;
   for (const node of nodes.filter((item) => item.instrument === id)) for (const medium of node.media) expected.add(`${id}.${medium}`);
  }
  expect(MANIFESTS.map(({ manifest }) => `${manifest.instrument}.${manifest.medium}`).sort()).toEqual([...expected].sort());
  for (const { file, manifest } of MANIFESTS) expect(file).toBe(`${manifest.instrument}.${manifest.medium}.json`);
 });

 test("every file a manifest names is present, is its digest and its size, and no file is left unnamed", () => {
  const named = new Set<string>();
  for (const { manifest } of MANIFESTS) {
   for (const control of manifest.controls) {
    for (const media of control.subject.media) {
     const path = join(FILES, hex(media.sha256));
     expect(existsSync(path), media.sha256).toBe(true);
     const bytes = readFileSync(path);
     expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(media.sha256);
     expect(bytes.length).toBe(media.bytes);
     named.add(hex(media.sha256));
    }
   }
  }
  expect(readdirSync(FILES).filter((name) => !named.has(name))).toEqual([]);
 });

 test("every check a tool measures has at least one example it must pass and one it must fail, and the failing one names its reason", () => {
  for (const { manifest } of MANIFESTS) {
   const entry = entryOf(manifest);
   const covered = coveredBy(entry, manifest);
   expect(covered.length, manifest.instrument).toBeGreaterThan(0);
   for (const check of covered) {
    const own = manifest.controls.filter((control) => control.check === check);
    expect(own.some((control) => control.expect === "pass"), `${manifest.instrument} ${manifest.medium} ${check} has no known good example`).toBe(true);
    expect(own.some((control) => control.expect === "not_pass"), `${manifest.instrument} ${manifest.medium} ${check} has no known bad example`).toBe(true);
   }
   expect(manifest.controls.every((control) => covered.includes(control.check)), `${manifest.instrument} has an example for a check it does not cover`).toBe(true);
   expect(manifest.controls.filter((control) => control.expect === "not_pass").every((control) => /^[a-z][a-z0-9_]*$/.test(control.reason ?? ""))).toBe(true);
  }
 });

 test("every example says how it was made: a tool and its command, or how a real file was converted", () => {
  for (const { manifest } of MANIFESTS) {
   for (const control of manifest.controls) {
    const { provenance } = control;
    expect(["made", "converted"], control.id).toContain(provenance.class);
    expect((provenance.command ?? provenance.how ?? "").length, control.id).toBeGreaterThan(0);
   }
  }
 });

 test("example ids are unique within a set", () => {
  for (const { manifest } of MANIFESTS) expect(new Set(manifest.controls.map((control) => control.id)).size, manifest.instrument).toBe(manifest.controls.length);
 });
});

for (const { manifest } of MANIFESTS) {
 describe(`${manifest.instrument} on ${manifest.medium} examples`, () => {
  for (const control of manifest.controls) {
   const speech = SPEECH_CHECKS.includes(control.check);
   test.skipIf(speech && !hasSpeechModels)(`${control.check}: ${control.id} ${control.expect === "pass" ? "passes" : `fails as ${control.reason}`}`, async () => {
    const entry = entryOf(manifest);
    const measured = await entry.operation(subjectOf(manifest, control), { measure: port, checks: [control.check], judge: null });
    if ("unavailable" in measured) throw new Error(`the worker could not measure ${control.id}: ${measured.unavailable}`);
    const result = measured.checks.find((check) => check.check === control.check);
    expect(result, `${control.id} produced no ${control.check} check`).toBeDefined();
    expect([result!.result, result!.reasons]).toEqual(control.expect === "pass" ? ["pass", []] : ["fail", [control.reason!]]);
    // Details record what ran: a command and a tool, never a model's read. A check answered from the request alone, as talk-over is from the plan, ran no tool.
    expect(result!.measured.command.length > 0 || result!.measured.tool === "none").toBe(true);
    expect(result!.measured.read).toBeNull();
   }, speech ? 240_000 : 90_000);
  }
 });
}
