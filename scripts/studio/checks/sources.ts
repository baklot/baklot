import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { mediaControlsSchema, type StudioMediaControls } from "../../../packages/core/src/studio/media-controls.ts";
import { buildGateRelease, repoInput, REPO_ROOT } from "../gate-release.ts";
import { packRoot } from "../../../packages/pipeline/src/hosted/studio/pack-link.ts";

export const CANDIDATES_DIR = resolve(packRoot(), "controls/candidates");
export const EXAMPLES_DIR = resolve(REPO_ROOT, ".backlot/studio-checks");

export type CheckSet = {
 readonly manifest: StudioMediaControls;
 readonly armed: boolean;
 readonly checks: readonly string[];
};

/** Load validated candidate sets and only those media sets bound to a valid confirmation. */
export function loadCheckSets(candidatesDir = CANDIDATES_DIR): CheckSet[] {
 const input = repoInput();
 const release = buildGateRelease(input);
 const sets: CheckSet[] = [];
 for (const item of input.mediaControls) {
  const manifest = mediaControlsSchema.parse(JSON.parse(Buffer.from(item.bytes).toString("utf8")));
  const arming = release.instruments[manifest.instrument]?.armed?.[manifest.medium];
  if (arming !== undefined) sets.push({ manifest, armed: true, checks: arming.checks });
 }
 if (existsSync(candidatesDir)) {
  for (const name of readdirSync(candidatesDir).filter((item) => item.endsWith(".json")).sort()) {
   const manifest = mediaControlsSchema.parse(JSON.parse(readFileSync(join(candidatesDir, name), "utf8")));
   if (name !== `${manifest.instrument}.${manifest.medium}.json`) throw new Error(`candidate filename does not match manifest: ${name}`);
   sets.push({ manifest, armed: false, checks: [...new Set(manifest.controls.map((control) => control.check))].sort() });
  }
 }
 return sets;
}
