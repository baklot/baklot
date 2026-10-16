import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const workerTest = "packages/assembly/test/network-guard-worker.test.tsx";
const packageDirectories = [
  "packages/benchmark",
  "packages/bridge",
  "packages/canon",
  "packages/cli",
  "packages/episodic",
  "packages/feature-proof",
  "packages/pipeline",
  "packages/providers",
] as const;

async function runTestScript(cwd: string, args: string[]) {
  const child = Bun.spawn({
    cmd: [process.execPath, "run", "test", ...args],
    cwd,
    env: { ...process.env, BACKLOT_TEST_LIVE: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output: `${stdout}${stderr}`, exitCode };
}

async function runRunner(cwd: string) {
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "run",
      join(repositoryRoot, "scripts/run-deterministic-tests.ts"),
    ],
    cwd,
    env: { ...process.env, BACKLOT_TEST_LIVE: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { output: `${stdout}${stderr}`, exitCode };
}

test("deterministic runner keeps the TSX fetch guard when BACKLOT_TEST_LIVE is inherited", async () => {
  const result = await runTestScript(repositoryRoot, [workerTest]);

  expect(result.output).toContain("1 pass");
  expect(result.exitCode).toBe(0);
});

test("every package test script preserves cwd and deterministic guard behavior", async () => {
  const fixtureDirectory = mkdtempSync(join(tmpdir(), "backlot-test-runner-"));
  const fixturePath = join(fixtureDirectory, "runner-fixture.test.tsx");

  try {
    for (const packageDirectory of packageDirectories) {
      const packageCwd = join(repositoryRoot, packageDirectory);
      const selectedName = `selected ${packageDirectory}`;
      const sentinel = `sentinel ${packageDirectory}`;
      const targetUrl = "https://example.invalid/";
      const relativeFixturePath = relative(packageCwd, fixturePath);

      writeFileSync(
        fixturePath,
        `import { expect, test } from "bun:test";

test(${JSON.stringify(selectedName)}, () => {
  expect(process.cwd()).toBe(${JSON.stringify(packageCwd)});
  expect(process.env.BACKLOT_TEST_LIVE).toBeUndefined();
  expect(() => fetch(${JSON.stringify(targetUrl)})).toThrow(${JSON.stringify(
          `Network access prohibited in deterministic test suite: fetch('${targetUrl}')`
        )});
});

test(${JSON.stringify(sentinel)}, () => {
  throw new Error(${JSON.stringify(sentinel)});
});
`
      );

      const selected = await runTestScript(packageCwd, [
        relativeFixturePath,
        "--test-name-pattern",
        selectedName,
      ]);
      expect(selected.output).toContain("1 pass");
      expect(selected.exitCode).toBe(0);

      const failed = await runTestScript(packageCwd, [
        relativeFixturePath,
        "--test-name-pattern",
        sentinel,
      ]);
      expect(failed.output).toContain(sentinel);
      expect(failed.exitCode).toBe(1);
    }
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});

test("runner discovers normal TSX tests without selecting live tests", async () => {
  const fixtureDirectory = mkdtempSync(join(tmpdir(), "backlot-runner-discovery-"));
  const markerPath = join(fixtureDirectory, "normal-ran");
  const liveMarkerPath = join(fixtureDirectory, "live-ran");
  const targetUrl = "https://example.invalid/";
  const guardMessage = `Network access prohibited in deterministic test suite: fetch('${targetUrl}')`;
  const expectedCwd = realpathSync(fixtureDirectory);

  try {
    writeFileSync(
      join(fixtureDirectory, "normal.test.tsx"),
      `import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";

test("normal TSX guard test", () => {
  expect(process.cwd()).toBe(${JSON.stringify(expectedCwd)});
  expect(process.env.BACKLOT_TEST_LIVE).toBeUndefined();
  expect(() => fetch(${JSON.stringify(targetUrl)})).toThrow(${JSON.stringify(guardMessage)});
  writeFileSync(${JSON.stringify(markerPath)}, "ran");
});
`
    );
    writeFileSync(
      join(fixtureDirectory, "must-not-run.live.test.ts"),
      `import { test } from "bun:test";
import { writeFileSync } from "node:fs";

test("live sentinel", () => {
  writeFileSync(${JSON.stringify(liveMarkerPath)}, "ran");
  throw new Error("live sentinel executed");
});
`
    );

    const result = await runRunner(fixtureDirectory);

    expect(result.output).toContain("1 pass");
    expect(result.exitCode).toBe(0);
    expect(existsSync(markerPath)).toBe(true);
    expect(existsSync(liveMarkerPath)).toBe(false);
  } finally {
    rmSync(fixtureDirectory, { recursive: true, force: true });
  }
});
