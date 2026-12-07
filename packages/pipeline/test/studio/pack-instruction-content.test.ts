import { describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { studioAgentRoleIdSchema } from "../../../core/src/studio/agent-charter.ts";
import { creativeStationSchema } from "../../../core/src/studio/common.ts";
import { STUDIO_GUARANTEE_IDS } from "../../../core/src/studio/guarantees.ts";
import { writePackLink } from "../../../../scripts/pack/link.ts";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const starter = join(repo, "packs/starter");
const moduleUrl = (path: string) => pathToFileURL(join(repo, path)).href;
const seamUrl = moduleUrl("packages/pipeline/src/hosted/studio/pack-link.ts");
const stageUrl = moduleUrl("packages/pipeline/src/hosted/studio/stage-registry.ts");
const toolsUrl = moduleUrl("packages/pipeline/src/hosted/studio/tools.ts");
const instructionsUrl = moduleUrl("packages/pipeline/src/hosted/studio/agent-instructions.ts");
const techniquesUrl = moduleUrl("packages/pipeline/src/hosted/studio/techniques.ts");

function syntheticPack(directory: string, marker: string): string {
  const pack = join(directory, `pack #${marker}`);
  const content = join(pack, "content");
  mkdirSync(join(content, "agent-charters"), { recursive: true });
  mkdirSync(join(content, "agent-tasks"));
  mkdirSync(join(content, "techniques"));
  for (const file of ["pack.json", "release.json"]) copyFileSync(join(starter, file), join(pack, file));
  writeFileSync(join(pack, "index.ts"), "export const pack = { instruments: {} };\n");
  mkdirSync(join(pack, "controls"));
  copyFileSync(join(starter, "content/evidence.json"), join(content, "evidence.json"));
  mkdirSync(join(pack, "checks"));
  copyFileSync(join(starter, "checks/plan-schema.ts"), join(pack, "checks/plan-schema.ts"));
  const json = (path: string, value: unknown) => writeFileSync(join(content, path), JSON.stringify(value));
  json("agent-rules.json", { schemaVersion: 1, rules: [`Rule ${marker}.`] });
  json("agent-roles.json", {
    schemaVersion: 1,
    roles: Object.fromEntries(studioAgentRoleIdSchema.options.map((role) => [role, { label: role, does: "Synthetic role." }])),
  });
  for (const role of studioAgentRoleIdSchema.options) {
    json(`agent-charters/${role}.json`, { schemaVersion: 1, role, charter: [`Charter ${marker} for ${role}.`] });
  }
  for (const stage of creativeStationSchema.options) {
    const make = stage === "pages" ? {
      role: "story-editor", returns: "document", targets: ["script"], task: `Task ${marker}.`, maxOutputTokens: 1024, enabled: true, gate: false,
    } : null;
    const reads = stage === "pages" ? [{
      role: "story-editor", medium: "text", task: `Read ${marker}.`, maxOutputTokens: 1024, enabled: true, gate: false,
    }] : [];
    json(`agent-tasks/${stage}.json`, {
      schemaVersion: 1, stage, make, revise: null, reads,
      ...(make ? { media: { audio: { make: { ...make, task: `Audio ${marker}.` }, revise: null, reads } } } : {}),
    });
  }
  const guarantees = Object.fromEntries(STUDIO_GUARANTEE_IDS.map((id) => [id, { says: `Guarantee ${marker}: ${id}`, check: "Synthetic check." }]));
  guarantees["operation-exact"] = { ...guarantees["operation-exact"], checkedBy: { kind: "agent", role: "brand" } } as typeof guarantees[string];
  json("guarantees.json", { schemaVersion: 1, guarantees });
  json("techniques/synthetic.json", {
    schemaVersion: 1, id: "synthetic", name: `Technique ${marker}`, sentence: "Synthetic technique.", kind: "with_model",
    steps: [{ does: "Make an example.", tool: null, command: null, operationClass: "still-edit", person: false }],
    guarantees: [{ id: "operation-exact", checkedBy: { kind: "agent", role: "brand" } }],
    inputs: [], stages: ["pages"], neverFor: [], owner: "l-agents", implementation: null,
  });
  return pack;
}

function runFixture(directory: string, marker: string): { text: string; digest: string } {
  const pack = syntheticPack(directory, marker);
  const link = join(directory, `link-${marker}.ts`);
  writePackLink(pack, link);
  const program = `
    import { mock } from "bun:test";
    import { strict as assert } from "node:assert";
    import { readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    const content = ${JSON.stringify(join(pack, "content"))};
    // Load the generated link at runtime before importing the consumers that use its mock.
    const link = await import(${JSON.stringify(pathToFileURL(link).href)});
    assert.equal(realpathSync(link.packRoot()), realpathSync(${JSON.stringify(pack)}));
    mock.module(${JSON.stringify(seamUrl)}, () => link);
    const stages = ${JSON.stringify(creativeStationSchema.options)};
    const byId = Object.fromEntries(stages.map((id) => [id, {
      id, maker: id === "pages" ? { kind: "agent", role: "story-editor" } : { kind: "person" },
      artifacts: id === "pages" ? { patterns: ["script"], primary: "script" } : { patterns: [], primary: null },
      readers: id === "pages" ? ["story-editor"] : [],
    }]));
    const stageRegistry = { byId };
    mock.module(${JSON.stringify(stageUrl)}, () => ({
      loadStudioStageRegistry: () => stageRegistry,
      effectiveStageDefinition: (registry, id) => ({ definition: registry.byId[id], notApplicable: null }),
    }));
    const tools = { tools: [], commands: [], byId: {}, commandsById: {} };
    mock.module(${JSON.stringify(toolsUrl)}, () => ({ loadStudioToolRegistry: () => tools }));
    const instructions = await import(${JSON.stringify(instructionsUrl)});
    const techniques = await import(${JSON.stringify(techniquesUrl)});
    const missing = (path, action, part) => {
      const bytes = readFileSync(path);
      unlinkSync(path);
      assert.throws(action, (error) => error.message.includes(part));
      writeFileSync(path, bytes);
    };
    missing(join(content, "agent-rules.json"), instructions.loadStudioAgentInstructions, "agent-rules.json");
    missing(join(content, "agent-charters/producer.json"), instructions.loadStudioAgentInstructions, "missing charter file");
    const loaded = instructions.loadStudioAgentInstructions();
    assert.deepEqual(loaded.rules.rules, [${JSON.stringify(`Rule ${marker}.`)}]);
    assert.equal(instructions.loadStudioAgentInstructions(), loaded);
    missing(join(content, "agent-tasks/pages.json"), instructions.loadStudioAgentTasks, "missing task file");
    const tasks = instructions.loadStudioAgentTasks();
    assert.equal(Object.keys(tasks).length, stages.length);
    assert.equal(instructions.loadStudioAgentTasks(), tasks);
    const work = { stageId: "pages", role: "story-editor", kind: "make", notesStageId: null };
    const selected = instructions.instructionsFor(work);
    assert.equal(selected.text, ${JSON.stringify(`Rule ${marker}.\n\nCharter ${marker} for story-editor.\n\nTask ${marker}.`)});
    assert.equal(instructions.instructionsFor(work, { medium: "audio" }).task, ${JSON.stringify(`Audio ${marker}.`)});
    const read = { ...work, kind: "read" };
    assert.throws(() => instructions.instructionsFor(read), (error) => error.code === "subject_maker_unknown");
    assert.throws(() => instructions.instructionsFor(read, { subjectMaker: { kind: "agent", role: "story-editor" } }), (error) => error.code === "self_read");
    assert.equal(instructions.instructionsFor(read, { subjectMaker: { kind: "person" } }).task, ${JSON.stringify(`Read ${marker}.`)});
    const roles = join(content, "agent-roles.json");
    missing(roles, techniques.loadStudioTechniqueRegistry, "agent-roles.json");
    const savedRoles = readFileSync(roles);
    const noBrand = JSON.parse(savedRoles.toString());
    delete noBrand.roles.brand;
    writeFileSync(roles, JSON.stringify(noBrand));
    assert.throws(techniques.loadStudioTechniqueRegistry, /unknown role brand/);
    writeFileSync(roles, savedRoles);
    const techniqueDir = join(content, "techniques");
    renameSync(techniqueDir, techniqueDir + "-absent");
    assert.throws(techniques.loadStudioTechniqueRegistry, (error) => error.message.includes(techniqueDir));
    renameSync(techniqueDir + "-absent", techniqueDir);
    missing(join(content, "guarantees.json"), techniques.loadStudioTechniqueRegistry, "guarantees.json");
    const techniqueFile = join(techniqueDir, "synthetic.json");
    const savedTechnique = readFileSync(techniqueFile);
    const mismatch = JSON.parse(savedTechnique.toString());
    mismatch.id = "wrong-id";
    writeFileSync(techniqueFile, JSON.stringify(mismatch));
    assert.throws(techniques.loadStudioTechniqueRegistry, /technique id does not match its file/);
    mismatch.id = "synthetic";
    mismatch.guarantees[0].checkedBy = { kind: "instrument", id: "another-check" };
    writeFileSync(techniqueFile, JSON.stringify(mismatch));
    assert.throws(techniques.loadStudioTechniqueRegistry, /checker disagrees with the vocabulary/);
    writeFileSync(techniqueFile, savedTechnique);
    const registry = techniques.loadStudioTechniqueRegistry();
    assert.equal(registry.byId.synthetic.name, ${JSON.stringify(`Technique ${marker}`)});
    assert.equal(registry.guarantees.guarantees["operation-exact"].says, ${JSON.stringify(`Guarantee ${marker}: operation-exact`)});
    assert.equal(techniques.loadStudioTechniqueRegistry(), registry);
    console.log(JSON.stringify({ text: selected.text, digest: selected.digest }));
  `;
  const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], cwd: repo, stdout: "pipe", stderr: "pipe" });
  expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
  return JSON.parse(child.stdout.toString()) as { text: string; digest: string };
}

describe("instruction and technique pack content", () => {
  test("uses the linked pack, validates its files and refuses missing content", () => {
    const directory = mkdtempSync(join(tmpdir(), "pack-content-"));
    try {
      const one = runFixture(directory, "one");
      const two = runFixture(directory, "two");
      expect(one.text).not.toBe(two.text);
      expect(one.digest).not.toBe(two.digest);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("an unlinked pack cannot fall back to the contracts directory", () => {
    const program = `
      import { mock } from "bun:test";
      import { strict as assert } from "node:assert";
      mock.module(${JSON.stringify(stageUrl)}, () => ({ loadStudioStageRegistry: () => ({}), effectiveStageDefinition: () => ({}) }));
      mock.module(${JSON.stringify(toolsUrl)}, () => ({ loadStudioToolRegistry: () => ({}) }));
      mock.module(${JSON.stringify(seamUrl)}, () => ({ packRoot: () => { throw new Error("studio pack is not linked"); } }));
      // The loaders must import after their dependencies are mocked.
      const instructions = await import(${JSON.stringify(instructionsUrl)});
      const techniques = await import(${JSON.stringify(techniquesUrl)});
      for (const load of [instructions.loadStudioAgentInstructions, instructions.loadStudioAgentTasks, techniques.loadStudioTechniqueRegistry]) {
        assert.throws(load, /studio pack is not linked/);
      }
    `;
    const child = Bun.spawnSync({ cmd: [process.execPath, "-e", program], cwd: repo, env: { ...process.env, BACKLOT_TEST_STARTER: "1" }, stdout: "pipe", stderr: "pipe" });
    expect({ status: child.exitCode, error: child.stderr.toString() }).toEqual({ status: 0, error: "" });
  });
});
