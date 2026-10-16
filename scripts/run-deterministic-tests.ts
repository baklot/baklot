import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const preload = resolve(repositoryRoot, "packages/core/test/setup.ts");

const deterministicTestEnvironment = { ...process.env };
delete deterministicTestEnvironment["BACKLOT_TEST_LIVE"];

const test = Bun.spawn({
  cmd: [
    process.execPath,
    "test",
    `--config=${resolve(repositoryRoot, "bunfig.toml")}`,
    "--preload",
    preload,
    ...Bun.argv.slice(2),
  ],
  cwd: process.cwd(),
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
  env: deterministicTestEnvironment,
});

process.exit(await test.exited);
