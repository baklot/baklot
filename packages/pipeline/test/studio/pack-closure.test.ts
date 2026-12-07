import { expect, test } from "bun:test";
import { ENGINE_SHARED_WORKER_FILES, importClosure, instrumentClosure } from "../../src/hosted/studio/pack/closure.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";

test("tracks pack and engine imports and detects changed dependency bytes", () => {
 const sources: Record<string, string> = {
  "pack:checks/entry.ts": 'import "./helper.ts"; import "@baklot/core/src/check.ts";',
  "pack:checks/helper.ts": 'export const value = 1;',
  "engine:packages/core/src/check.ts": 'export const check = true;',
 };
 const read = (name: string) => {
  const source = sources[name];
  if (source === undefined) throw new Error(`missing ${name}`);
  return Buffer.from(source);
 };
 const before = importClosure("pack:checks/entry.ts", read);
 expect(Object.keys(before).sort()).toEqual(Object.keys(sources).sort());
 sources["pack:checks/helper.ts"] = 'export const value = 2;';
 const after = importClosure("pack:checks/entry.ts", read);
 expect(after["pack:checks/helper.ts"]).not.toBe(before["pack:checks/helper.ts"]);
 expect(after["engine:packages/core/src/check.ts"]).toBe(before["engine:packages/core/src/check.ts"]);
});

test("a pack index may import its generated release without making its digest self-referential", () => {
 const sources: Record<string, string> = {
  "pack:checks/entry.ts": 'import "../index.ts"; import "@baklot/pipeline/src/hosted/studio/graph.ts";',
  "pack:index.ts": 'import "./release.json"; export const instrument = 1;',
  "pack:release.json": '{"digest":"old"}',
  "engine:packages/pipeline/src/hosted/studio/graph.ts": 'import "./pack-link.ts";',
  "engine:packages/pipeline/src/hosted/studio/pack-link.ts": 'export const packRoot = "checkout-a";',
 };
 const read = (name: string) => {
  if (!Object.hasOwn(sources, name)) throw new Error(`unexpected source ${name}`);
  return Buffer.from(sources[name]!);
 };
 const before = importClosure("pack:checks/entry.ts", read);
 expect(before["pack:index.ts"]).toBeDefined();
 expect(before["pack:release.json"]).toBeUndefined();
 expect(before["engine:packages/pipeline/src/hosted/studio/pack-link.ts"]).toBeUndefined();
 sources["pack:release.json"] = JSON.stringify({ digest: studioDigest(before) });
 sources["engine:packages/pipeline/src/hosted/studio/pack-link.ts"] = "a different checkout";
 const regenerated = importClosure("pack:checks/entry.ts", read);
 expect(regenerated).toEqual(before);
 expect(JSON.stringify({ digest: studioDigest(regenerated) })).toBe(sources["pack:release.json"]!);
 sources["pack:index.ts"] += "\nexport const changed = true;";
 expect(importClosure("pack:checks/entry.ts", read)["pack:index.ts"]).not.toBe(before["pack:index.ts"]);
});

test("rejects relative imports escaping the pack root", () => {
 const read = () => Buffer.from('import "../../outside.ts";');
 expect(() => importClosure("pack:checks/entry.ts", read)).toThrow("import escapes pack root");
});

test("instrument digests follow shared modules, individual workers, contracts, and registry bytes", () => {
 const sources: Record<string, string> = {
  "pack:checks/shared.ts": 'import "./instruments/index.ts";',
  "pack:checks/other.ts": "export {};",
  "pack:checks/instruments/index.ts": 'import "../unrelated.ts";',
  "pack:workers/one.ts": 'import "./helper.ts";',
  "pack:workers/two.ts": "export {};",
  "pack:workers/helper.ts": "export {};",
  "engine:packages/pipeline/src/hosted/studio/instruments/index.ts": "",
  "engine:packages/pipeline/src/hosted/studio/instruments/controls.ts": "",
 };
 for (const file of ENGINE_SHARED_WORKER_FILES) sources[`engine:${file}`] = "";
 const declarations = {
  worker: { module: "checks/shared.ts", worker: "workers/one.ts", workers: ["workers/two.ts"] },
  shared: { module: "checks/shared.ts" },
  other: { module: "checks/other.ts" },
 };
 const read = (path: string) => {
  if (!Object.hasOwn(sources, path)) throw new Error(`missing ${path}`);
  return Buffer.from(sources[path]!);
 };
 const digests = () => Object.fromEntries(Object.entries(declarations).map(([id, decl]) => [id, studioDigest(instrumentClosure(decl, read))]));
 const changes = (path: string) => {
  const before = digests();
  sources[path] += " ";
  const after = digests();
  return Object.keys(before).filter((id) => before[id] !== after[id]).sort();
 };
 expect(changes("pack:workers/helper.ts")).toEqual(["worker"]);
 expect(changes("pack:workers/two.ts")).toEqual(["worker"]);
 expect(changes("engine:packages/bridge/inspection-worker/decode.ts")).toEqual(["worker"]);
 expect(changes("engine:contracts/studio/tools/ffmpeg.json")).toEqual(["worker"]);
 expect(changes("pack:checks/shared.ts")).toEqual(["shared", "worker"]);
 expect(changes("pack:checks/instruments/index.ts")).toEqual(["other", "shared", "worker"]);
});
