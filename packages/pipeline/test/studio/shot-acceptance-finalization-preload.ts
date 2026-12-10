import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFixturePack } from "../../../../apps/studio/proof/fixture-pack/index.ts";

// This proof pack retains the starter's real plan check while excluding unavailable house-only checks.
const fixture = createFixturePack({ starterPlanChecks: true });
process.once("exit", fixture.cleanup);
const json = (name: string) => JSON.parse(readFileSync(join(fixture.root, name), "utf8"));
const { pack } = await import(join(fixture.root, "index.ts"));
mock.module(resolve(import.meta.dir, "../../src/hosted/studio/pack-link.ts"), () => ({
 packManifest: json("pack.json"), packRelease: json("release.json"), packEvidence: json("content/evidence.json"),
 packRoot: () => fixture.root, packCode: pack,
}));
