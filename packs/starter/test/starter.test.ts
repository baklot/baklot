import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateBrief } from "@baklot/core/src/studio/documents/brief.ts";
import { STUDIO_AGENT_ROLE_IDS, validateStudioAgentRoles } from "@baklot/core/src/studio/agent-roles.ts";
import { validateStudioAgentRules } from "@baklot/core/src/studio/agent-rules.ts";
import { validateStudioAgentCharter } from "@baklot/core/src/studio/agent-charter.ts";
import { validateStudioPack } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { renderPackLink, writePackLink } from "../../../scripts/pack/link.ts";
import { checkPlan, planSchemaInstrument } from "../checks/plan-schema.ts";
import { implementationDigest, renderRelease } from "../release.ts";
import { pack } from "../index.ts";
import manifest from "../pack.json";
import release from "../release.json";
import controls from "../controls/basic-plan-schema.json";
import brief from "../content/starter/brief.json";
import roles from "../content/agent-roles.json";
import rules from "../content/agent-rules.json";

const here = dirname(fileURLToPath(import.meta.url));
const starter = resolve(here, "..");
const repo = resolve(starter, "../..");
const scratch: string[] = [];
function temporary(): string {
 const dir = mkdtempSync(join(here, ".starter-test-"));
 scratch.push(dir);
 return dir;
}
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("starter pack seam", () => {
 test("validates the neutral brief and the real instrument registry", () => {
  expect(validateBrief(brief).valid).toBe(true);
  expect(validateStudioPack({ manifest, release, code: pack }, "starter", starter).code.instruments).toBe(pack.instruments);
 });

 test("provides valid neutral rules and all engine role charters", () => {
  expect(validateStudioAgentRules(rules).valid).toBe(true);
  expect(validateStudioAgentRoles(roles).valid).toBe(true);
  expect(Object.keys(roles.roles).sort()).toEqual([...STUDIO_AGENT_ROLE_IDS].sort());
  for (const role of STUDIO_AGENT_ROLE_IDS) {
   const charter = JSON.parse(readFileSync(join(starter, `content/agent-charters/${role}.json`), "utf8"));
   expect(validateStudioAgentCharter(charter, role).valid).toBe(true);
   expect(validateStudioAgentCharter(charter, "another-role").valid).toBe(false);
  }
 });

 test("runs real plan validation for valid, malformed and unavailable inputs", () => {
  const valid = controls.controls[0]!.input;
  expect(checkPlan(valid.medium, valid.plan).result).toBe("pass");
  const picture = {
   schemaVersion: 3, title: "Harbor at dawn", brief: "A fictional harbor scene.",
   canonVersion: `sha256:${"0".repeat(64)}`, aspectRatio: "16:9", resolution: { width: 1920, height: 1080 },
   fps: 24, durationEnvelope: { minFrames: 24, maxFrames: 24 }, cast: [], narration: [],
   prohibitions: [], contractDocuments: [], deliverables: [], transitions: [], passages: [],
   shots: [{
    id: "opening", sceneId: "harbor", ordinal: 0, narrativePurpose: "Establish the setting",
    prompt: "A fictional harbor at dawn", targetFrames: 24, handleFrames: 0,
    requiredVisible: [], canonRefs: [], requiredDepartments: [], waivedDepartments: [], permittedSubstitutions: [],
    narrationCueId: null, stillSource: "generated", performance: { source: { kind: "generated" }, characters: { kind: "none" }, audio: { mode: "none" } },
    requirements: { capabilities: [], startFrame: "required", durationSeconds: 1, audioMode: "none" },
   }],
  };
  expect(checkPlan("picture", picture).result).toBe("pass");
  expect(planSchemaInstrument.run({ plan: { ok: true, plan: picture } } as never, { isProven: () => false }).result).toBe("pass");
  expect(planSchemaInstrument.run({ medium: "audio", audioPlan: { ok: true, plan: valid.plan } } as never, { isProven: () => false }).result).toBe("pass");
  expect(checkPlan("audio", { ...valid.plan, sampleRate: 0 }).result).toBe("fail");
  expect(checkPlan("picture", {}).result).toBe("fail");
  expect(checkPlan("unknown", valid.plan).result).toBe("fail");
  const unavailable = planSchemaInstrument.run({ medium: "audio", audioPlan: null } as never, { isProven: () => false });
  expect(unavailable.result).toBe("held");
  expect(unavailable.checks[0]?.reasons).toContain("compiled plan is unavailable");
 });

 test("generates a portable link and loads it through the actual seam and control runner", () => {
  const dir = temporary();
  const name = join(dir, "pack #1");
  symlinkSync(starter, name, "dir");
  const link = join(dir, "link.ts");
  writePackLink(name, link);
  const rendered = readFileSync(link, "utf8");
  expect(rendered).not.toContain(repo);
  expect(rendered).toContain("pack #1/pack.json");
  expect(rendered).toContain("pack%20%231/");
  expect(rendered.indexOf("packManifest")).toBeLessThan(rendered.indexOf("packRoot"));
  expect(rendered.indexOf("packRoot")).toBeLessThan(rendered.indexOf("packCode"));
  const linkUrl = pathToFileURL(link).href;
  const seamUrl = pathToFileURL(join(repo, "packages/pipeline/src/hosted/studio/pack-link.ts")).href;
  const runnerUrl = pathToFileURL(join(repo, "packages/pipeline/src/hosted/studio/instruments/controls.ts")).href;
  const instructionsUrl = pathToFileURL(join(repo, "packages/pipeline/src/hosted/studio/agent-instructions.ts")).href;
  const program = `
   import { mock } from "bun:test";
   import { strict as assert } from "node:assert";
   import { readFileSync } from "node:fs";
   import { resolve } from "node:path";
   // The link is generated at runtime, and the runner must load after its seam is mocked.
   const link = await import(${JSON.stringify(linkUrl)});
   assert.equal(resolve(link.packRoot()), ${JSON.stringify(name)});
   mock.module(${JSON.stringify(seamUrl)}, () => link);
   const { runDocumentControls } = await import(${JSON.stringify(runnerUrl)});
   const json = JSON.parse(readFileSync(${JSON.stringify(join(starter, "controls/basic-plan-schema.json"))}, "utf8"));
   const run = (data) => runDocumentControls([{ file: "basic-plan-schema.json", json: data }], { isProven: () => false });
   assert.equal(run(json).met, true);
   const bad = structuredClone(json);
   bad.controls[1].input.plan = structuredClone(bad.controls[0].input.plan);
   assert.equal(run(bad).met, false);
   assert.equal(runDocumentControls([], { isProven: () => false }).met, false);
   const { readStudioAgentInstructions } = await import(${JSON.stringify(instructionsUrl)});
   const instructions = readStudioAgentInstructions(${JSON.stringify(join(starter, "content"))});
   assert.equal(Object.keys(instructions.charters).length, 17);
  `;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], stdout: "pipe", stderr: "pipe" });
  expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
 });

 test("initializes manifest and root before evaluating a cyclic pack entry", () => {
  const dir = temporary();
  const fixture = join(dir, "cycle");
  mkdirSync(fixture);
  for (const name of ["pack.json", "release.json"]) copyFileSync(join(starter, name), join(fixture, name));
  mkdirSync(join(fixture, "content"));
  mkdirSync(join(fixture, "controls"));
  mkdirSync(join(fixture, "checks"));
  copyFileSync(join(starter, "checks/plan-schema.ts"), join(fixture, "checks/plan-schema.ts"));
  copyFileSync(join(starter, "content/evidence.json"), join(fixture, "content/evidence.json"));
  writeFileSync(join(fixture, "index.ts"), [
   'import { packManifest, packRoot } from "../link.ts";',
   'export const pack = { instruments: {}, rootAtLoad: packRoot(), idAtLoad: packManifest.id };',
  ].join("\n"));
  const out = join(dir, "link.ts");
  writePackLink(fixture, out);
  const program = `
   import { strict as assert } from "node:assert";
   import { resolve } from "node:path";
   // The generated module is deliberately chosen at runtime to exercise the cycle.
   const link = await import(${JSON.stringify(pathToFileURL(out).href)});
   assert.equal(resolve(link.packCode.rootAtLoad), ${JSON.stringify(fixture)});
   assert.equal(link.packCode.idAtLoad, "starter");
  `;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], stdout: "pipe", stderr: "pipe" });
  expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
 });

 test("runs the link CLI and rejects invalid arguments without rewriting its output", () => {
  const out = join(temporary(), "link.ts");
  const command = [process.execPath, join(repo, "scripts/pack/link.ts"), starter, "--output", out];
  const good = Bun.spawnSync({ cmd: command, stdout: "pipe", stderr: "pipe" });
  expect({ status: good.exitCode, error: good.stderr.toString() }).toEqual({ status: 0, error: "" });
  const generated = readFileSync(out, "utf8");
  const bad = Bun.spawnSync({ cmd: [process.execPath, command[1]!, starter, "--unknown", out], stdout: "pipe", stderr: "pipe" });
  expect(bad.exitCode).toBe(1);
  expect(bad.stderr.toString()).toContain("usage:");
  expect(readFileSync(out, "utf8")).toBe(generated);
 });

 test("refuses missing files, invalid JSON and incompatible API without overwriting output", () => {
  const dir = temporary();
  const fixture = join(dir, "fixture");
  mkdirSync(fixture);
  for (const name of ["pack.json", "release.json", "index.ts"]) copyFileSync(join(starter, name), join(fixture, name));
  mkdirSync(join(fixture, "content"));
  mkdirSync(join(fixture, "controls"));
  mkdirSync(join(fixture, "checks"));
  copyFileSync(join(starter, "checks/plan-schema.ts"), join(fixture, "checks/plan-schema.ts"));
  copyFileSync(join(starter, "content/evidence.json"), join(fixture, "content/evidence.json"));
  const out = join(dir, "out.ts");
  writeFileSync(out, "unchanged");
  expect(() => writePackLink(join(dir, "missing"), out)).toThrow();
  writeFileSync(join(fixture, "pack.json"), "{");
  expect(() => writePackLink(fixture, out)).toThrow();
  writeFileSync(join(fixture, "pack.json"), JSON.stringify({ ...manifest, engineApi: 2 }));
  expect(() => writePackLink(fixture, out)).toThrow("engine API 2 is incompatible");
  writeFileSync(join(fixture, "pack.json"), JSON.stringify(manifest));
  writeFileSync(join(fixture, "release.json"), "{}");
  expect(() => writePackLink(fixture, out)).toThrow("gate release is invalid");
  expect(readFileSync(out, "utf8")).toBe("unchanged");
  expect(() => renderPackLink(starter, join(starter, "index.ts"))).toThrow("cannot replace the pack entry");
  copyFileSync(join(starter, "release.json"), join(fixture, "release.json"));
  rmSync(join(fixture, "content/evidence.json"));
  expect(() => writePackLink(fixture, out)).toThrow("evidence.json");
  copyFileSync(join(starter, "content/evidence.json"), join(fixture, "content/evidence.json"));
  rmSync(join(fixture, "controls"), { recursive: true });
  expect(() => writePackLink(fixture, out)).toThrow("controls");
  mkdirSync(join(fixture, "controls"));
  writeFileSync(join(fixture, "content/evidence.json"), JSON.stringify({ schemaVersion: 1, baseSha256: "0".repeat(64), nodes: [] }));
  expect(() => writePackLink(fixture, out)).toThrow("invalid studio graph evidence");
  expect(readFileSync(out, "utf8")).toBe("unchanged");
 });

 test("pins real source closure and rejects changed or ineffective controls", () => {
  expect(renderRelease()).toBe(readFileSync(join(starter, "release.json"), "utf8"));
  const changedSource = join(repo, "packages/core/src/production-plan-v3.ts");
  let readChanged = false;
  const mutated = implementationDigest((path) => {
   const bytes = readFileSync(path);
   if (path === changedSource) { readChanged = true; return Buffer.concat([bytes, Buffer.from("\n// changed\n")]); }
   return bytes;
  });
  expect(readChanged).toBe(true);
  expect(mutated).not.toBe(release.gate.instruments["basic-plan-schema"].implementationDigest);
  expect(() => renderRelease((path) => {
   const bytes = readFileSync(path);
   return path === join(repo, "contracts/studio-dependency-graph.json") ? Buffer.concat([bytes, Buffer.from(" ")]) : bytes;
  })).toThrow("engine dependency graph does not match its embedded pin");
  const controlPath = join(starter, "controls/basic-plan-schema.json");
  expect(() => renderRelease((path) => {
   if (path !== controlPath) return readFileSync(path);
   const broken = structuredClone(controls);
   broken.controls[1]!.input.plan = structuredClone(broken.controls[0]!.input.plan) as never;
   return Buffer.from(JSON.stringify(broken));
  })).toThrow("did not produce its expected failure");
  expect(() => renderRelease((path) => {
   if (path !== controlPath) return readFileSync(path);
   return Buffer.from(JSON.stringify({ ...controls, unexpected: true }));
  })).toThrow("invalid plan schema controls");
 });
});
