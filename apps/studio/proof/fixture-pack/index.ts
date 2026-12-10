import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { hostedContentDigest } from "../../../../packages/pipeline/src/hosted/intent.ts";
import { writePackLink } from "../../../../scripts/pack/link.ts";
import { audioCatalogFiles, fixtureEvidence, fixtureManifest, fixtureRelease, geminiCatalogFile, mediaCatalogFiles, proofInstruments, textCatalogFile } from "./data.ts";
import starterEvidence from "../../../../packs/starter/content/evidence.json";

function copyTree(source: string, destination: string): void {
 mkdirSync(destination, { recursive: true });
 for (const entry of readdirSync(source, { withFileTypes: true })) {
  const from = join(source, entry.name), to = join(destination, entry.name);
  if (entry.isDirectory()) copyTree(from, to);
  else if (entry.isFile()) writeFileSync(to, readFileSync(from));
 }
}

/** Build the synthetic pack without changing the repository's selected pack. */
export function createFixturePack(options: { starterPlanChecks?: boolean; judgedGroup?: boolean; proofInstruments?: boolean } = {}): { root: string; cleanup: () => void } {
 const repo = resolve(import.meta.dir, "../../../..");
 const temporary = mkdtempSync(join(tmpdir(), "studio-fixture-pack-"));
 try {
  const pack = join(temporary, "pack");
  copyTree(resolve(repo, "packs/starter"), pack);
  const manifest = options.proofInstruments ? { ...fixtureManifest, instruments: { ...fixtureManifest.instruments, ...Object.fromEntries(Object.keys(proofInstruments).map((id) => [id, { module: "index.ts" }])) } } : fixtureManifest;
  writeFileSync(join(pack, "pack.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const starterPlanInstruments = new Set(starterEvidence.nodes.filter(({ node }) => node.gate === "plan").map(({ node }) => node.instrument));
  const selectedEvidence = options.starterPlanChecks
   ? { ...fixtureEvidence, nodes: fixtureEvidence.nodes.filter(({ node }) => node.gate !== "plan" || starterPlanInstruments.has(node.instrument)) }
   : fixtureEvidence;
  const evidence = options.judgedGroup ? { ...selectedEvidence, nodes: [...selectedEvidence.nodes, {
   afterBase: 0, node: { station: "shot-plan", unitKind: "intent", unit: "intent", gate: "plan", instrument: "still-forbidden-text",
    authority: "instrument" as const, decides: "required" as const, media: ["image"], inputs: [{ selector: "production-plan", edge: "binds" }] },
  }] } : selectedEvidence;
  writeFileSync(join(pack, "content/evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
  // t2-s1: give the synthetic sound-only production its editorial makers.
  for (const stage of ["mix", "titles-captions"]) {
   const path = join(pack, "content/agent-tasks", `${stage}.json`);
   const task = JSON.parse(readFileSync(path, "utf8"));
   task.media = { ...task.media, audio: { make: task.make, revise: task.revise, reads: task.reads } };
   writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`);
  }
  // t2-s1: the fixture exercises revision and a gate-enabled review, not house task policy.
  for (const stage of ["pages", "script-review"]) {
   const path = join(pack, "content/agent-tasks", `${stage}.json`);
   const task = JSON.parse(readFileSync(path, "utf8"));
   if (stage === "pages") task.revise = { role: task.make.role, returns: "document", at: null, task: "Revise the synthetic script.", maxOutputTokens: 2048, enabled: true };
   else task.make = { ...task.make, gate: true };
   writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`);
  }
  // t2-s1: exercise editorial send-back for picture and sound.
  {
   const path = join(pack, "content/agent-tasks/cut.json");
   const task = JSON.parse(readFileSync(path, "utf8"));
   const revise = { role: task.make.role, returns: "document", at: null, task: "Revise the synthetic cut.", maxOutputTokens: 2048, enabled: true };
   task.revise = revise;
   task.media.audio.revise = revise;
   writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`);
  }
  // t2-w4: exercise transitions revision with synthetic editorial work.
  {
   const path = join(pack, "content/agent-tasks/bridges.json");
   const task = JSON.parse(readFileSync(path, "utf8"));
   task.revise = { role: task.make.role, returns: "document", at: null, task: "Revise the synthetic transitions.", maxOutputTokens: 2048, enabled: true };
   task.media.audio.revise = { role: task.media.audio.make.role, returns: "document", at: null, task: "Revise the synthetic audio transitions.", maxOutputTokens: 2048, enabled: true };
   writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`);
  }
  // t2-z2: provide a synthetic brief revision for send-back behavior.
  {
   const path = join(pack, "content/agent-tasks/brief.json");
   const task = JSON.parse(readFileSync(path, "utf8"));
   task.revise = { role: task.make.role, returns: "document", at: null, task: "Revise the synthetic brief.", maxOutputTokens: 2048, enabled: true };
   writeFileSync(path, `${JSON.stringify(task, null, 2)}\n`);
  }
  writeFileSync(join(pack, "release.json"), `${JSON.stringify(fixtureRelease(evidence), null, 2)}\n`);
  const files = { "catalog/openai.json": textCatalogFile(), "catalog/gemini.json": geminiCatalogFile(), ...mediaCatalogFiles(), ...audioCatalogFiles() };
  const folder = join(pack, "catalog/catalog");
  mkdirSync(folder, { recursive: true });
  const pins: Record<string, string> = {};
  const entries: { provider: string; model: string; revision: string }[] = [];
  for (const [name, value] of Object.entries(files)) {
   const bytes = `${JSON.stringify(value, null, 2)}\n`;
   writeFileSync(join(pack, "catalog", name), bytes);
   pins[name] = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
   entries.push(...value.entries.map(({ provider, model, revision }) => ({ provider, model, revision })));
  }
  entries.sort((a, b) => a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : a.model < b.model ? -1 : a.model > b.model ? 1 : 0);
  const lockPath = join(pack, "catalog/catalog-lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.catalogRevision = hostedContentDigest({ schemaVersion: 1, entries });
  lock.files = pins;
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  const judgedImport = options.judgedGroup ? `import { judgedGroupInstrument } from ${JSON.stringify(resolve(repo, "packages/pipeline/test/studio/fixtures/judged-group-instrument.ts"))};\n` : "";
  const judgedOverride = options.judgedGroup ? ', "still-forbidden-text": judgedGroupInstrument' : "";
  const proofImport = options.proofInstruments ? ", proofInstruments" : "";
  const proofOverride = options.proofInstruments ? ", ...proofInstruments" : "";
  writeFileSync(join(pack, "index.ts"), `import { pack as starter } from ${JSON.stringify(resolve(repo, "packs/starter/index.ts"))};\nimport { providerData, renderData, fixtureInstruments, inspectionSkips${proofImport} } from ${JSON.stringify(resolve(import.meta.dir, "data.ts"))};\n${judgedImport}export const pack = { ...starter, providerData, instruments: { ...starter.instruments, ...fixtureInstruments${judgedOverride}${proofOverride} }, inspectionSkips: { ...starter.inspectionSkips, ...inspectionSkips }, render: { ...starter.render, ...renderData } };\n`);
  return { root: pack, cleanup: () => rmSync(temporary, { recursive: true, force: true }) };
 } catch (error) {
  rmSync(temporary, { recursive: true, force: true });
  throw error;
 }
}

/** Install an isolated fake-only pack link for a subprocess; always invoke the returned cleanup. */
export function installFixturePack(): () => void {
 const link = resolve(import.meta.dir, "../../../../packages/pipeline/src/hosted/studio/pack-link.ts");
 const original = readFileSync(link);
 const fixture = createFixturePack({ starterPlanChecks: true, proofInstruments: true });
 try {
  writePackLink(fixture.root, link);
  return () => { writeFileSync(link, original); fixture.cleanup(); };
 } catch (error) {
  fixture.cleanup();
  throw error;
 }
}
