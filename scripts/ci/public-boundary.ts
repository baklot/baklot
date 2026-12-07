import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

// This checker must name the forbidden roots to enforce the boundary. Ignore only itself.
const ignored: Record<string, true> = { "scripts/ci/public-boundary.ts": true };
const forbidden = /(?:^|[^\w.-])(?:packs\/(?!starter(?:\/|[^\w.-]|$))|ops\/|infra\/|site\/|private\/|manifests\/)[\w./*{}-]*/g;
const tracked = spawnSync("git", ["ls-files", "-z"], { encoding: "utf8" });
if (tracked.status !== 0) throw new Error(`git ls-files failed: ${tracked.stderr}`);
let failures = 0;
for (const path of tracked.stdout.split("\0").filter(Boolean)) {
  if (/^(?:packs\/(?!starter\/)|ops\/|infra\/|site\/|private\/|manifests\/)/.test(path)) {
    console.error(`forbidden tracked path: ${path}`);
    failures++;
  }
  if (ignored[path] || !existsSync(path) || !/\.(?:[cm]?[jt]sx?|py|sh)$/.test(path)) continue;
  const lines = readFileSync(path, "utf8").split("\n");
  for (const [index, line] of lines.entries()) {
    for (const match of line.matchAll(forbidden)) {
      console.error(`${path}:${index + 1}: forbidden reference: ${match[0].trim()}`);
      failures++;
    }
  }
}
// The link module may be absent in a partial tree; still report the path violations.
try {
  const { renderPackLink } = await import("../pack/link.ts");
  const output = resolve("packages/pipeline/src/hosted/studio/pack-link.ts");
  if (renderPackLink("packs/starter", output) !== readFileSync(output, "utf8")) {
    console.error("committed pack link differs from starter link");
    failures++;
  }
} catch (error) {
  console.error(`starter pack link failed: ${error instanceof Error ? error.message : String(error)}`);
  failures++;
}
if (failures) {
  console.error(`BOUNDARY FAILED: ${failures} violation(s)`);
  process.exitCode = 1;
} else console.log("BOUNDARY OK");