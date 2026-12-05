import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { isStudioCheckConfirmer } from "../../../core/src/studio/check-confirmers.ts";
import { STUDIO_DEPENDENCY_GRAPH_BASE, STUDIO_DEPENDENCY_GRAPH_BASE_SHA256 } from "../../src/hosted/studio/dependency-graph-base.ts";
import { StudioPackInvalidError } from "../../src/hosted/studio/pack/api.ts";
import { studioPackControlsDir } from "../../src/hosted/studio/pack/controls.ts";
import { composeStudioGraph, StudioGraphEvidenceError, studioGraphSha256 } from "../../src/hosted/studio/pack/graph-compose.ts";

// Nothing here imports the pack link, so these run with or without a pack linked.
const REPO = join(import.meta.dir, "../../../..");
const read = (path: string): unknown => JSON.parse(readFileSync(join(REPO, path), "utf8"));
const houseEvidence = (): { schemaVersion: 1; baseSha256: string; nodes: { afterBase: number; node: Record<string, unknown> }[] } => structuredClone(read("packs/house/content/evidence.json")) as never;
const scratch: string[] = [];
const temporary = (): string => { const dir = mkdtempSync(join(tmpdir(), "pack-graph-")); scratch.push(dir); return dir; };
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("the graph the engine builds from its base and a pack's evidence", () => {
 test("the house evidence composed onto the base is the graph the house pack runs", () => {
  const composed = composeStudioGraph(houseEvidence());
  // The graph file this was proved equal to, before the split, was removed once the pack carried the evidence alone.
  expect(composed.graph.evidence).toHaveLength(49);
  expect(composed.sha256).toBe("1dcaaa85406d22dedb331d7de304d9119b7be6d6a061900cfaf7893042f15047");
  expect(composed.sha256).toBe(studioGraphSha256(composed.graph));
  // The base alone carries no instrument node, and composing leaves it untouched.
  expect(STUDIO_DEPENDENCY_GRAPH_BASE.evidence.every((node) => (node.authority as string) !== "instrument")).toBe(true);
  expect(STUDIO_DEPENDENCY_GRAPH_BASE.evidence).toHaveLength(13);
 });

 test("the starter evidence composes, and its graph differs from the house graph", () => {
  const starter = composeStudioGraph(read("packs/starter/content/evidence.json"));
  expect(starter.graph.evidence.filter((node) => node.authority === "instrument").map((node) => node.instrument)).toEqual(["basic-plan-schema"]);
  expect(starter.sha256).not.toBe(composeStudioGraph(houseEvidence()).sha256);
  expect(starter.sha256).toBe(((read("packs/starter/release.json") as { gate: { graphSha256: string } }).gate.graphSha256));
 });

 test("a pack that supplies no evidence is refused", () => {
  for (const value of [null, undefined]) expect(() => composeStudioGraph(value)).toThrow("the pack supplies no evidence");
  expect(() => composeStudioGraph(null)).toThrow(StudioGraphEvidenceError);
 });

 test("evidence written for another base graph is refused", () => {
  const evidence = { ...houseEvidence(), baseSha256: "0".repeat(64) };
  expect(() => composeStudioGraph(evidence)).toThrow(`written for base graph ${"0".repeat(64)}, but the engine's base graph is ${STUDIO_DEPENDENCY_GRAPH_BASE_SHA256}`);
 });

 test("malformed evidence is refused whole, naming the field", () => {
  expect(() => composeStudioGraph({})).toThrow("schemaVersion");
  expect(() => composeStudioGraph({ ...houseEvidence(), extra: true })).toThrow(StudioGraphEvidenceError);
  const wrongAuthority = houseEvidence();
  wrongAuthority.nodes[0]!.node.authority = "human";
  expect(() => composeStudioGraph(wrongAuthority)).toThrow("nodes.0.node.authority");
  const wrongGate = houseEvidence();
  wrongGate.nodes[1]!.node.gate = "not-a-gate";
  expect(() => composeStudioGraph(wrongGate)).toThrow("nodes.1.node.gate");
  const noMedia = houseEvidence();
  noMedia.nodes[2]!.node.media = [];
  expect(() => composeStudioGraph(noMedia)).toThrow("nodes.2.node.media");
  const extraKey = houseEvidence();
  extraKey.nodes[3]!.node.invented = 1;
  expect(() => composeStudioGraph(extraKey)).toThrow("nodes.3.node");
 });

 test("a duplicated node, a placement past the base, and out-of-order placement are refused", () => {
  const duplicate = houseEvidence();
  duplicate.nodes.push({ afterBase: duplicate.nodes.at(-1)!.afterBase, node: { ...duplicate.nodes[0]!.node } });
  expect(() => composeStudioGraph(duplicate)).toThrow("is declared twice");
  const past = houseEvidence();
  past.nodes.at(-1)!.afterBase = 14;
  expect(() => composeStudioGraph(past)).toThrow("is past the 13 base nodes");
  const unordered = houseEvidence();
  unordered.nodes.reverse();
  expect(() => composeStudioGraph(unordered)).toThrow("is out of order");
 });

 test("a node whose input names no artifact type or projection of the base is refused", () => {
  const evidence = houseEvidence();
  evidence.nodes[0]!.node.inputs = [{ selector: "not-an-artifact/{id}", edge: "binds" }];
  expect(() => composeStudioGraph(evidence)).toThrow("input not-an-artifact/{id} names no artifact type or projection of the base graph");
 });

 test("one instrument lists one set of media across its nodes", () => {
  const evidence = houseEvidence();
  const [first] = evidence.nodes.filter(({ node }) => (node.media as string[]).length === 1 && node.media![0 as never] === "document");
  evidence.nodes.push({ afterBase: evidence.nodes.at(-1)!.afterBase, node: { ...first!.node, station: "package", gate: "package", unit: "elsewhere", media: ["audio"] } });
  expect(() => composeStudioGraph(evidence)).toThrow("lists media audio, an earlier node lists document");
 });

 test("a base graph that carries an instrument node is refused", () => {
  const withInstrument = { ...STUDIO_DEPENDENCY_GRAPH_BASE, evidence: [...STUDIO_DEPENDENCY_GRAPH_BASE.evidence, houseEvidence().nodes[0]!.node] } as never;
  expect(() => composeStudioGraph(houseEvidence(), withInstrument)).toThrow("the base graph carries instrument node");
 });
});

describe("the controls a pack carries", () => {
 test("a pack with no controls directory is refused, not read as empty", () => {
  const root = temporary();
  expect(() => studioPackControlsDir(root)).toThrow(StudioPackInvalidError);
  expect(() => studioPackControlsDir(root)).toThrow(`the pack has no controls directory at ${join(root, "controls")}`);
  writeFileSync(join(root, "controls"), "a file is not a directory");
  expect(() => studioPackControlsDir(root)).toThrow("the pack has no controls directory");
 });

 test("a pack with a controls directory resolves to it", () => {
  const root = temporary();
  mkdirSync(join(root, "controls"));
  expect(studioPackControlsDir(root)).toBe(join(root, "controls"));
 });

 test("the starter lists no confirmer and carries the control file its instrument reads", () => {
  const dir = studioPackControlsDir(join(REPO, "packs/starter"));
  const confirmers = JSON.parse(readFileSync(join(dir, "confirmers.json"), "utf8"));
  expect(confirmers).toEqual({ schemaVersion: 1, confirmers: [] });
  expect(isStudioCheckConfirmer(confirmers, "anyone@example.test")).toBe(false);
  expect(readdirSync(dir).sort()).toEqual(["basic-plan-schema.json", "confirmers.json"]);
 });

 

 // The release digests of the committed sets were taken over these bytes. The originals under manifests/studio-controls were
 // removed once the pack was their only home; this pins what the pack carries: 96 files, listed as path and sha256.
 test("the house controls are the committed control sets, byte for byte", () => {
  const root = join(REPO, "packs/house/controls");
  const listing = readdirSync(root, { recursive: true, withFileTypes: true })
   .filter((entry) => entry.isFile())
   .map((entry) => join(entry.parentPath, entry.name))
   .map((path) => `${relative(root, path)}\t${createHash("sha256").update(readFileSync(path)).digest("hex")}\n`)
   .sort();
  expect(listing).toHaveLength(96);
  expect(createHash("sha256").update(listing.join("")).digest("hex")).toBe("8df779ed482161b17ae17724d8eae1876cf100da3150c235b09ea115e591e554");
 });
});

describe("the graph module over a linked pack", () => {
 const link = new URL("../../src/hosted/studio/pack-link.ts", import.meta.url).href;
 const graph = new URL("../../src/hosted/studio/dependency-graph.ts", import.meta.url).href;
 const run = (evidence: unknown, assertions: string) => {
  const program = `
   import { mock } from "bun:test";
   import { strict as assert } from "node:assert";
   mock.module(${JSON.stringify(link)}, () => ({ packEvidence: ${JSON.stringify(evidence)}, packRoot: () => "/fixture" }));
   ${assertions}
  `;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], stdout: "pipe", stderr: "pipe" });
  return { status: child.exitCode, error: child.stderr.toString() };
 };
 const importFails = (expected: string): string => `
  await assert.rejects(import(${JSON.stringify(graph)}), (error) => { assert.match(String(error), new RegExp(${JSON.stringify(expected)})); return true; });
 `;

 test("the process refuses to load the graph when the link supplies no evidence, or evidence for another base", () => {
  expect(run(null, importFails("studio pack is not linked"))).toEqual({ status: 0, error: "" });
  expect(run({ schemaVersion: 1, baseSha256: "0".repeat(64), nodes: [] }, importFails("invalid studio graph evidence"))).toEqual({ status: 0, error: "" });
  expect(run({ schemaVersion: 1, baseSha256: STUDIO_DEPENDENCY_GRAPH_BASE_SHA256, nodes: [{ afterBase: 0, node: { station: "nowhere" } }] }, importFails("invalid studio graph evidence"))).toEqual({ status: 0, error: "" });
 });

 test("with evidence that fits, the graph and its pin are the composition of the base and that evidence", () => {
  const evidence = read("packs/starter/content/evidence.json");
  const composed = composeStudioGraph(evidence);
  const assertions = `
   const module = await import(${JSON.stringify(graph)});
   assert.equal(module.STUDIO_DEPENDENCY_GRAPH_SHA256, ${JSON.stringify(composed.sha256)});
   assert.deepEqual(module.STUDIO_DEPENDENCY_GRAPH.evidence.map((node) => node.instrument).includes("basic-plan-schema"), true);
   assert.equal(module.STUDIO_DEPENDENCY_GRAPH.evidence.length, ${composed.graph.evidence.length});
  `;
  expect(run(evidence, assertions)).toEqual({ status: 0, error: "" });
 });
});
