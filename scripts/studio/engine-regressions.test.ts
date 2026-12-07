import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { readTimelineEnvelope, type DecoderRequest } from "../../packages/bridge/inspection-worker/decode.ts";
import { validateStudioMediaControls } from "../../packages/core/src/studio/media-controls.ts";
import { readPins } from "./check-tool-versions.ts";
import { floorAtRef } from "./gate-release.ts";
import { STUDIO_APP_DEPS_PARITY, STUDIO_INTENDED_DIFFERENCES } from "../../apps/studio/server/composition.ts";

const repo = join(import.meta.dir, "../..");

describe("engine regressions", () => {
 test("timeline archive envelope returns an operation represented in DecoderRequest", async () => {
  const request: DecoderRequest = { operation: "inspect_timeline_archive", sourceDigest: `sha256:${"0".repeat(64)}` };
  const bytes = Buffer.from(JSON.stringify(request));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(bytes.length);
  const envelope = await readTimelineEnvelope(Readable.from([prefix, bytes, Buffer.from("archive")]));
  expect(envelope.request.operation).toBe("inspect_timeline_archive");
  const chunks: Buffer[] = []; for await (const chunk of envelope.source) chunks.push(Buffer.from(chunk));
  expect(Buffer.concat(chunks).toString()).toBe("archive");
 });
 test("media control validator rejects the schema's invalid decider fixture", () => {
  const value = JSON.parse(readFileSync(join(repo, "contracts/studio/media-controls/invalid-decider.json"), "utf8"));
  expect(validateStudioMediaControls(value).valid).toBe(false);
 });
 test("tool pins use optional pack Blender scripts", () => {
  const pack = mkdtempSync(join(tmpdir(), "render-pack-"));
  try {
   expect(readPins(repo, pack).pins.scripts).toEqual({});
   const dir = join(pack, "checks/render/blender"); mkdirSync(dir, { recursive: true });
   const source = "print('synthetic')\n"; writeFileSync(join(dir, "sample.py"), source);
   expect(readPins(repo, pack).pins.scripts).toEqual({ "blender/sample.py": `sha256:${createHash("sha256").update(source).digest("hex")}` });
  } finally { rmSync(pack, { recursive: true, force: true }); }
 });
 test("bootstrap reads a legacy media set from the trusted base", () => {
  const fixture = readFileSync(join(repo, "contracts/studio/media-controls/valid-measurement.json"), "utf8");
  const item = JSON.parse(fixture); const name = `${item.instrument}.${item.medium}.json`;
  const path = `old-controls/media/${name}`;
  const git = (args: readonly string[]) => {
   if (args[0] === "rev-parse") return "a".repeat(40);
   if (args[0] === "ls-tree" && args.includes("-r")) return args.at(-1) === "old-controls/media" ? `${path}\0` : "";
   if (args[0] === "ls-tree") return "";
   if (args[0] === "show" && args[1]?.endsWith(`:${path}`)) return fixture;
   throw new Error(`unexpected git call ${args.join(" ")}`);
  };
  expect(floorAtRef("base", git, "old-controls/media").media?.[`${item.instrument}.${item.medium}`]).toBeDefined();
  expect(() => floorAtRef("base", git)).toThrow("base has no media sets");
 });
 test("configured delivery can be present in the deployed composition", () => {
  expect(["both", "optional"]).toContain(STUDIO_APP_DEPS_PARITY.delivery.kind);
  expect(STUDIO_INTENDED_DIFFERENCES.find((entry) => entry.id === "delivery-immediate")?.reason).not.toContain("D6");
 });
});
