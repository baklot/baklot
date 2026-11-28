// Runs the deterministic suite on the test files scripts/ci-affected.ts selected, passed in BACKLOT_SELECTED_TESTS as
// space-separated repository paths. An empty list runs nothing, and says so: bun test with no file arguments would run all of it.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const selected = process.env["BACKLOT_SELECTED_TESTS"];
if (selected === undefined) {
  console.error("BACKLOT_SELECTED_TESTS is not set: this runner runs only the files the affected-only scope selected. Use `bun run test` for the whole suite.");
  process.exit(2);
}
const files = selected.split(/\s+/).filter((file) => file !== "");
if (files.length === 0) {
  console.log("selected tests: none. No test reads a changed file.");
  process.exit(0);
}
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
console.log(`selected tests: ${files.length}`);
for (const file of files) console.log(`  ${file}`);
// bun test treats a bare argument as a filter on the path; ./ makes it a path.
const run = Bun.spawn({
  // Flags given to this script (the workflow passes --shard=1/1, so the run prints the evidence line the shard proofs read) come before the files.
  cmd: [process.execPath, "run", resolve(repositoryRoot, "scripts/run-deterministic-tests.ts"), "--timeout", "75000", "--parallel=1", ...process.argv.slice(2), ...files.map((file) => `./${file}`)],
  cwd: process.cwd(),
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
  env: process.env,
});
process.exit(await run.exited);
