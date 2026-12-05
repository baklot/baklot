import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { packRoot } from "../../src/hosted/studio/pack-link.ts";
import {
 ENGINE_PACK_API,
 StudioPackInvalidError,
 StudioPackNotLinkedError,
 validateStudioGatePack,
 type StudioGatePack,
} from "../../src/hosted/studio/pack/api.ts";
import { loadStudioGatePack } from "../../src/hosted/studio/pack/load.ts";

const hash = (digit: string) => `sha256:${digit.repeat(64)}`;

function fixture(): StudioGatePack {
 return {
  manifest: { schemaVersion: 1, id: "fixture-pack", version: "1.0.0", engineApi: ENGINE_PACK_API, runtime: ["**/*"] },
  release: {
   gate: {
    schemaVersion: 1,
    graphSha256: "a".repeat(64),
    instruments: { example: { implementationDigest: hash("b"), controls: { document: hash("c") } } },
   },
   techniqueImplementationDigests: { example: hash("d") },
  },
  code: {
   instruments: {
    example: {
     name: "Example", labels: { present: "Present" }, controlsFile: "example.json", input: "state",
     run: () => ({ instrument: "example", result: "held", checks: [] }),
     runControl: () => ({ instrument: "example", result: "held", checks: [] }),
    },
   },
  },
 };
}

describe("studio gate pack seam", () => {
 test("the unlinked candidate refuses both data access and a pack root", () => {
  expect(() => loadStudioGatePack()).toThrow(StudioPackNotLinkedError);
  expect(() => packRoot()).toThrow("studio pack is not linked");
 });

 test("the existing registry and release modules refuse an unlinked pack", () => {
  for (const path of [
   "../../src/hosted/studio/instruments/index.ts",
   "../../src/hosted/studio/release-data.ts",
  ]) {
   const child = Bun.spawnSync({ cmd: [process.execPath, fileURLToPath(new URL(path, import.meta.url))], stdout: "pipe", stderr: "pipe" });
   expect(child.exitCode).not.toBe(0);
   expect(child.stderr.toString()).toContain("StudioPackNotLinkedError");
   expect(child.stderr.toString()).toContain("studio pack is not linked");
  }
 });

 test("accepts a selected pack without changing its registry or release identities", () => {
  const pack = fixture();
  const selected = validateStudioGatePack(pack, "fixture-pack");
  expect(selected).toBe(pack);
  expect(selected.code.instruments).toBe(pack.code.instruments);
  expect(selected.release.gate).toBe(pack.release.gate);
 });

 test("refuses an incompatible API and a different expected identity", () => {
  const pack = fixture();
  expect(() => validateStudioGatePack({ ...pack, manifest: { ...pack.manifest, engineApi: 2 } })).toThrow("engine API 2 is incompatible with 1");
  expect(() => validateStudioGatePack(pack, "another-pack")).toThrow("expected pack another-pack, linked fixture-pack");
  expect(() => validateStudioGatePack({ ...pack, manifest: { ...pack.manifest, runtime: null } })).toThrow(StudioPackInvalidError);
 });

 test("refuses missing and malformed release data and unpinned instruments", () => {
  const pack = fixture();
  expect(() => validateStudioGatePack({ ...pack, release: null })).toThrow("release is missing");
  expect(() => validateStudioGatePack({ ...pack, release: { ...pack.release, gate: {} } })).toThrow("gate release is invalid");
  expect(() => validateStudioGatePack({ ...pack, release: { ...pack.release, techniqueImplementationDigests: undefined } })).toThrow("technique implementation digests are missing");
  expect(() => validateStudioGatePack({ ...pack, release: { ...pack.release, techniqueImplementationDigests: { example: "bad" } } })).toThrow("technique example has an invalid implementation digest");
  expect(() => validateStudioGatePack({ ...pack, release: { ...pack.release, gate: { ...pack.release.gate, instruments: { example: { implementationDigest: null, controls: {} } } } } })).toThrow("instrument example has no implementation digest");
  expect(() => validateStudioGatePack({ ...pack, code: {} })).toThrow("instrument registry is missing");
  const entry = pack.code.instruments.example!;
  expect(() => validateStudioGatePack({ ...pack, code: { instruments: { example: { ...entry, input: "unsupported" } } } })).toThrow("document instrument example is invalid");
  expect(() => validateStudioGatePack({ ...pack, code: { instruments: { example: { ...entry, labels: { present: false } } } } })).toThrow("instrument example is invalid");
 });

 test("preserves the existing error for an unmetered media judge", () => {
  const pack = fixture();
  const instrument = {
   kind: "media", name: "Example", labels: { present: "Present" }, judged: ["present"],
   subject: () => ({ unavailable: "no subject" }), operation: async () => ({ unavailable: "no measurement" }),
  };
  const unmetered = { ...pack, code: { instruments: { example: instrument } } };
  expect(() => validateStudioGatePack(unmetered)).toThrow("media instrument example has unmetered judged checks");
  expect(() => validateStudioGatePack({ ...pack, code: { instruments: { example: { ...instrument, meter: "gate-instrument" } } } })).not.toThrow();
 });

 test("existing registry and release imports use the same linked pack", () => {
  const link = new URL("../../src/hosted/studio/pack-link.ts", import.meta.url).href;
  const index = new URL("../../src/hosted/studio/instruments/index.ts", import.meta.url).href;
  const release = new URL("../../src/hosted/studio/release-data.ts", import.meta.url).href;
  const program = `
   import { mock } from "bun:test";
   import { strict as assert } from "node:assert";
   const instrument = {
    name: "Example", labels: { present: "Present" }, stages: { present: ["edit"] }, controlsFile: "example.json", input: "state",
    run: () => ({ instrument: "example", result: "held", checks: [] }),
    runControl: () => ({ instrument: "example", result: "held", checks: [] }),
   };
   const instruments = { example: instrument };
   const gate = { schemaVersion: 1, graphSha256: "a".repeat(64), instruments: { example: { implementationDigest: "sha256:" + "b".repeat(64), controls: { document: "sha256:" + "c".repeat(64) } } } };
   const techniques = { example: "sha256:" + "d".repeat(64) };
   mock.module(${JSON.stringify(link)}, () => ({
    packManifest: { schemaVersion: 1, id: "fixture-pack", version: "1.0.0", engineApi: 1, runtime: ["**/*"] },
    packRelease: { gate, techniqueImplementationDigests: techniques },
    packCode: { instruments },
    packRoot: () => "/fixture",
   }));
   // Imports must occur after replacing the static link in this isolated module-loading test.
   const registry = await import(${JSON.stringify(index)});
   const release = await import(${JSON.stringify(release)});
   assert.equal(registry.STUDIO_INSTRUMENTS, instruments);
   assert.equal(release.STUDIO_GATE_RELEASE, gate);
   assert.equal(release.STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS, techniques);
   assert.deepEqual(structuredClone(release.STUDIO_GATE_RELEASE), gate);
   const stage = { id: "edit", evidence: { selectors: [] } };
   const node = { station: "draft", instrument: "example" };
   assert.equal(registry.studioCheckOnStage(stage, [node], "plan", "example", "present"), true);
   assert.equal(registry.studioCheckOnStage(stage, [node], "plan", "example", "other"), false);
   assert.equal(registry.studioInstrumentOnStage(stage, node), true);
   assert.equal(registry.STUDIO_INSTRUMENTS.example.runControl({}).result, "held");
  `;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], stdout: "pipe", stderr: "pipe" });
  expect({ code: child.exitCode, stderr: child.stderr.toString() }).toEqual({ code: 0, stderr: "" });
 });
});
