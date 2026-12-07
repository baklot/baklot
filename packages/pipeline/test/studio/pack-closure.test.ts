import { expect, test } from "bun:test";
import { importClosure } from "../../src/hosted/studio/pack/closure.ts";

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

test("rejects relative imports escaping the pack root", () => {
 const read = () => Buffer.from('import "../../outside.ts";');
 expect(() => importClosure("pack:checks/entry.ts", read)).toThrow("import escapes pack root");
});
