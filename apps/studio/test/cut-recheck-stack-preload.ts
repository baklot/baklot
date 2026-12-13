import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFixturePack } from "../proof/fixture-pack/index.ts";
import { fixtureRelease } from "../proof/fixture-pack/data.ts";

// Loaded only in the dedicated child test process. The default pack and its registry are not changed.
const fixture = createFixturePack({ starterPlanChecks: true, proofInstruments: true });
process.once("exit", fixture.cleanup);
const json = (name: string) => JSON.parse(readFileSync(join(fixture.root, name), "utf8"));
// The fixture generator chooses this temporary pack path at runtime.
const { pack } = await import(join(fixture.root, "index.ts"));
const manifest = json("pack.json");
const evidence = json("content/evidence.json");
evidence.nodes = evidence.nodes.map((entry: { node: { instrument: string } }) => entry.node.instrument === "fixture-cut-lock"
  ? { ...entry, node: { ...entry.node, instrument: "edit-validity-buildtimeline" } } : entry);
const names = ["builds", "handles", "placed"] as const;
const result = () => ({
  instrument: "edit-validity-buildtimeline",
  result: "pass" as const,
  checks: names.map((check) => ({ instrument: "edit-validity-buildtimeline", check, result: "pass" as const, reasons: [] })),
});
const instrument = {
  name: "Built from the edit", labels: { builds: "Builds", handles: "Footage to spare", placed: "Every shot accepted" },
  stages: { builds: ["cut-review"], handles: ["continuity"], placed: ["cut-review"] },
  controlsFile: "fixture-cut-lock.json", input: "state", run: result, runControl: result,
};
mock.module(resolve(import.meta.dir, "../../../packages/pipeline/src/hosted/studio/pack-link.ts"), () => ({
  packManifest: { ...manifest, instruments: { ...manifest.instruments, "edit-validity-buildtimeline": { module: "index.ts" } } },
  packRelease: fixtureRelease(evidence), packEvidence: evidence, packRoot: () => fixture.root,
  packCode: { ...pack, instruments: { ...pack.instruments, "edit-validity-buildtimeline": instrument } },
}));
