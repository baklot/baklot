import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ENGINE_DECODER_OPERATIONS, ENGINE_PACK_API, ENGINE_REFERENCED_TECHNIQUES, validateStudioPack, type StudioPack } from "../../src/hosted/studio/pack/api.ts";

const root = mkdtempSync(join(tmpdir(), "pack-seam-"));
const dir = join(root, "content/techniques");
mkdirSync(dir, { recursive: true });
for (const id of ENGINE_REFERENCED_TECHNIQUES) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, implementation: null }));
mkdirSync(join(root, "content/pipeline"), { recursive: true });
for (const id of ["film", "audio"]) writeFileSync(join(root, "content/pipeline", `${id}.json`), JSON.stringify({
 id, description: "Example", defaultRubricPack: "example", scaleGuidance: { spot: "shot", episode: "scene", feature: "sequence" },
 stations: ["intent", "produce", "deliver"].map((slug) => ({ slug, label: slug, description: "Example", kills: "risk", lockedArtifact: "output", inputs: [], workers: ["make", "challenge", "resolve"], reviewers: [], gates: ["check"] })),
}));
writeFileSync(join(root, "example.ts"), "export {};\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const hash = (digit: string) => `sha256:${digit.repeat(64)}`;
function fixture(): StudioPack {
 return {
  manifest: { schemaVersion: 1, id: "fixture-pack", version: "1", engineApi: ENGINE_PACK_API, runtime: ["**/*"], instruments: { example: { module: "example.ts" } } },
  release: { gate: { schemaVersion: 1, graphSha256: "a".repeat(64), instruments: { example: { implementationDigest: hash("b"), controls: { document: hash("c") } } } }, techniqueImplementationDigests: {} },
  code: {
   instruments: { example: { name: "Example", labels: {}, controlsFile: "example.json", input: "state", run: () => ({ instrument: "example", result: "held", checks: [] }), runControl: () => ({ instrument: "example", result: "held", checks: [] }) } },
   techniques: {}, hooks: { planPreflight: () => ({ instrument: "plan", result: "held", checks: [] }), editValidityJudge: () => ({ unsupported: null, builds: [], handles: [], placed: [], unbuilt: false }), joinSoundTiming: { check: () => ({ instrument: "join", result: "held", checks: [] }), toleranceFrames: 1 } },
   inspection: {}, inspectionSkips: {}, decoder: {}, render: {}, review: { rubric: null, semanticGate: null },
   providerData: { records: {}, categories: [], affiliates: {}, oxen: [], text: { candidates: [], sources: {} } },
  },
 };
}

describe("studio pack seam", () => {
 test("refuses missing and invalid pipeline specifications", () => {
  const path = join(root, "content/pipeline/film.json");
  const valid = readFileSync(path);
  try {
   rmSync(path);
   expect(() => validateStudioPack(fixture(), undefined, root)).toThrow("pipeline film is missing or invalid");
   writeFileSync(path, "{}");
   expect(() => validateStudioPack(fixture(), undefined, root)).toThrow("pipeline film is invalid");
  } finally { writeFileSync(path, valid); }
 });
 test("validates the pack and refuses an incompatible engine", () => {
  const pack = fixture();
  expect(validateStudioPack(pack, "fixture-pack", root)).toBe(pack);
  expect(() => validateStudioPack({ ...pack, manifest: { ...pack.manifest, engineApi: 2 } }, undefined, root)).toThrow("engine API 2");
  expect(() => validateStudioPack({ ...pack, manifest: { ...pack.manifest, instruments: { example: { module: "missing.ts" } } } }, undefined, root)).toThrow("instrument example entry missing.ts is unavailable");
 });
 test("validates every declared worker path", () => {
  const pack = fixture();
  const withWorkers = (worker: unknown, workers: unknown) => ({
   ...pack, manifest: { ...pack.manifest, instruments: { example: { module: "example.ts", worker, workers } } },
  });
  expect(() => validateStudioPack(withWorkers("example.ts", ["example.ts"]), undefined, root)).not.toThrow();
  for (const path of ["/outside.ts", "../outside.ts", "nested/../outside.ts", "missing.ts"]) {
   expect(() => validateStudioPack(withWorkers(undefined, [path]), undefined, root)).toThrow("instrument example entry");
   expect(() => validateStudioPack(withWorkers(path, []), undefined, root)).toThrow("instrument example entry");
  }
  expect(() => validateStudioPack(withWorkers(undefined, ["example.ts", 42]), undefined, root)).toThrow("declaration is invalid");
 });
 test("refuses invalid pack provider facts", () => {
  const pack = fixture();
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, providerData: { ...pack.code.providerData, records: { test: {} } } } }, undefined, root)).toThrow("provider records are invalid");
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, providerData: { ...pack.code.providerData, oxen: [{ id: "test", minSeconds: 5, maxSeconds: 1, resolutions: null, seedParameter: false, costPerSecond: 1, costPerSecondByResolution: null }] } } }, undefined, root)).toThrow("provider model facts are invalid");
 });
 test("refuses malformed releases, identities and instruments", () => {
  const pack = fixture();
  expect(() => validateStudioPack(pack, "another", root)).toThrow("expected pack another");
  expect(() => validateStudioPack({ ...pack, release: null }, undefined, root)).toThrow("release is missing");
  expect(() => validateStudioPack({ ...pack, release: { ...pack.release, gate: {} } }, undefined, root)).toThrow("gate release is invalid");
  expect(() => validateStudioPack({ ...pack, release: { ...pack.release, techniqueImplementationDigests: { bad: "bad" } } }, undefined, root)).toThrow("invalid implementation digest");
  expect(() => validateStudioPack({ ...pack, code: {} }, undefined, root)).toThrow("instrument registry is missing");
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, instruments: {} } }, undefined, root)).toThrow("instrument example has no registry entry");
  const entry = pack.code.instruments.example!;
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, instruments: { example: { ...entry, input: "unsupported" } } } }, undefined, root)).toThrow("document instrument example is invalid");
  const media = { kind: "media", name: "Example", labels: {}, judged: ["present"], subject: () => ({ unavailable: "missing" }), operation: async () => ({ unavailable: "missing" }) };
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, instruments: { example: media } } }, undefined, root)).toThrow("unmetered judged checks");
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, instruments: { example: { ...media, meter: "gate-instrument" } } } }, undefined, root)).not.toThrow();
 });
 test("refuses a missing referenced descriptor", () => {
  const id = ENGINE_REFERENCED_TECHNIQUES[0]!;
  const path = join(dir, `${id}.json`);
  rmSync(path);
  try { expect(() => validateStudioPack(fixture(), undefined, root)).toThrow(`technique descriptor ${id} is missing`); }
  finally { writeFileSync(path, JSON.stringify({ id, implementation: null })); }
 });
 test("refuses a non-callable hook and unregistered implementation", () => {
  const pack = fixture();
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, hooks: { ...pack.code.hooks, planPreflight: 1 } } }, undefined, root)).toThrow("hook planPreflight is not callable");
  const id = ENGINE_REFERENCED_TECHNIQUES[0]!;
  const path = join(dir, `${id}.json`);
  writeFileSync(path, JSON.stringify({ id, implementation: { module: "a", export: "run" } }));
  try { expect(() => validateStudioPack(pack, undefined, root)).toThrow(`technique ${id} implementation is not callable`); }
  finally { writeFileSync(path, JSON.stringify({ id, implementation: null })); }
 });
 test("refuses escaping render scripts and accepts pinned scripts", () => {
  const pack = fixture();
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, render: { run: { scripts: ["../outside.py"] } } } }, undefined, root)).toThrow("outside checks/render/");
  const render = join(root, "checks/render"); mkdirSync(render, { recursive: true });
  const bytes = "print(1)\n"; writeFileSync(join(render, "run.py"), bytes);
  writeFileSync(join(render, "scripts.sha256"), `${createHash("sha256").update(bytes).digest("hex")}  run.py\n`);
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, render: { run: { scripts: ["run.py"] } } } }, undefined, root)).not.toThrow();
  for (const field of ["prepare", "command", "finish", "values", "validateRefusal"]) {
   expect(() => validateStudioPack({ ...pack, code: { ...pack.code, render: { run: { scripts: [], [field]: 1 } } } }, undefined, root)).toThrow(`${field} is not callable`);
  }
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, render: { run: { scripts: [], measuredRefusal: { report: "report", output: "output" } } } } }, undefined, root)).toThrow("measured refusal is invalid");
 });
 test("refuses non-callable operations and decoder collisions", () => {
  const pack = fixture();
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, inspection: { x: 1 } } }, undefined, root)).toThrow("inspection operation x is not callable");
  expect(ENGINE_DECODER_OPERATIONS).toHaveLength(13);
  for (const name of ENGINE_DECODER_OPERATIONS) {
   expect(() => validateStudioPack({ ...pack, code: { ...pack.code, decoder: { [name]: async () => null } } }, undefined, root)).toThrow(`decoder operation ${name} collides`);
  }
  expect(() => validateStudioPack({ ...pack, code: { ...pack.code, decoder: { inspect_timeline_archive: async () => null } } }, undefined, root)).not.toThrow();
 });
});

test("loads a pack whose instruments import graph consumers in either order", () => {
 const repo = resolve(import.meta.dir, "../../../..");
 const studio = join(repo, "packages/pipeline/src/hosted/studio");
 const starter = join(repo, "packs/starter");
 const instrument = join(root, "instrument.ts");
 const consumers = [...new Bun.Glob("**/*.ts").scanSync(studio)]
  .filter((file) => /from\s+["'][^"']*dependency-graph\.ts["']/.test(readFileSync(join(studio, file), "utf8")));
 consumers.push("dependency-graph.ts");
 expect(consumers).toContain("audio/consent.ts");
 const link = `export { default as packManifest } from ${JSON.stringify(join(starter, "pack.json"))};
export { default as packRelease } from ${JSON.stringify(join(starter, "release.json"))};
export { default as packEvidence } from ${JSON.stringify(join(starter, "content/evidence.json"))};
export { pack as packCode } from ${JSON.stringify(instrument)};
export function packRoot() { return ${JSON.stringify(starter)}; }`;
 for (const consumer of consumers) {
  const module = join(studio, consumer);
  writeFileSync(instrument, `import ${JSON.stringify(module)};
export { pack } from ${JSON.stringify(join(starter, "index.ts"))};`);
  for (const first of [module, join(studio, "pack/load.ts")]) {
   // Install the link before importing either side of the intentionally cyclic module graph.
   const script = `Bun.plugin({ name: "synthetic-pack", setup(build) {
    build.onLoad({ filter: /pack-link\\.ts$/ }, () => ({ contents: ${JSON.stringify(link)}, loader: "ts" }));
   } });
   await import(${JSON.stringify(first)});
   const { loadStudioPack } = await import(${JSON.stringify(join(studio, "pack/load.ts"))});
   if (!loadStudioPack().code.instruments["basic-plan-schema"]) throw new Error("instrument missing");`;
   const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: repo, stdout: "pipe", stderr: "pipe" });
   if (result.exitCode !== 0) throw new Error(`${consumer}, first ${first}: ${result.stderr.toString()}`);
  }
 }
}, 120_000);

test("referenced technique list follows engine references", () => {
 const repo = resolve(import.meta.dir, "../../../..");
 const read = (path: string) => readFileSync(join(repo, path), "utf8");
 const files = [
  ...[...new Bun.Glob("packages/*/src/**/*.{ts,tsx}").scanSync(repo)],
  ...[...new Bun.Glob("apps/studio/{server,web}/**/*.{ts,tsx}").scanSync(repo)],
 ];
 const found = new Set<string>();
 for (const file of files) {
  const source = read(file);
  for (const match of source.matchAll(/technique(?:\.id|Id)?\s*(?:===|!==|:)\s*["']([a-z][a-z0-9-]+)["']/g)) {
   if (match[1] !== "string") found.add(match[1]!);
  }
 }
 const schema = read("packages/core/src/studio/technique.ts");
 const kindLine = schema.split("\n").find((line) => line.includes("studioTechniqueAskKindSchema"))!;
 for (const match of kindLine.matchAll(/"(turntable|(?:grade-with-a-filter|fit-music-to-picture|time-cut-to-narration))"/g)) found.add(match[1]!);
 const loop = read("packages/pipeline/src/hosted/studio/editorial/loop.ts").match(/unitId:\s*`technique\/([a-z0-9-]+)\//);
 if (loop) found.add(loop[1]!);
 expect([...found].sort()).toEqual([...ENGINE_REFERENCED_TECHNIQUES].sort());
});
