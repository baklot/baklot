import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const testConfig = resolve(repositoryRoot, "scripts/deterministic-test.bunfig.toml");
const config = Bun.TOML.parse(await Bun.file(testConfig).text());
if (!config.test || typeof config.test !== "object" || !("pathIgnorePatterns" in config.test) || !Array.isArray(config.test.pathIgnorePatterns) || !config.test.pathIgnorePatterns.every((item: unknown) => typeof item === "string")) throw new Error("Invalid deterministic test ignore patterns");
const configuredIgnores: string[] = config.test.pathIgnorePatterns;
const starterTests = ["packages/pipeline/test/studio/starter-empty-catalog.test.ts", "packages/pipeline/test/studio/pack-seam.test.ts"];
const isStarterTest = (arg: string) => starterTests.some((path) => arg.endsWith(path));
const deterministicTestEnvironment = { ...process.env };
delete deterministicTestEnvironment["BACKLOT_TEST_LIVE"];
const args = Bun.argv.slice(2);
const selectedStarter = args.filter(isStarterTest);
const explicitFiles = args.some((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg));
const useStarter = process.env["BACKLOT_TEST_STARTER"] === "1";
const shard = args.find((arg) => arg.startsWith("--shard="));

async function run(testArgs: string[], starter: boolean): Promise<number> {
 const env = { ...deterministicTestEnvironment };
 if (starter) env["BACKLOT_TEST_STARTER"] = "1";
 const test = Bun.spawn({
  cmd: [process.execPath, "test", `--config=${testConfig}`,
   "--preload", resolve(repositoryRoot, "packages/core/test/setup.ts"),
   "--preload", resolve(repositoryRoot, "packages/core/test/fixture-pack-preload.ts"), ...testArgs],
  cwd: process.cwd(), stdin: "inherit", stdout: "inherit", stderr: "inherit", env,
 });
 return test.exited;
}

if (useStarter) process.exit(await run(args, true));
const mainArgs = args.filter((arg) => !isStarterTest(arg));
const runMain = selectedStarter.length === 0 || mainArgs.some((arg) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(arg));
let result = 0;
if (runMain) result = await run(resolve(process.cwd()) === repositoryRoot ? [...mainArgs, ...starterTests.map((path) => `--path-ignore-patterns=${path}`), ...configuredIgnores.map((path) => `--path-ignore-patterns=${path}`)] : mainArgs, false);
if (selectedStarter.length || (!explicitFiles && resolve(process.cwd()) === repositoryRoot && (!shard || shard.startsWith("--shard=1/")))) {
 const options = args.filter((arg, index) => (arg.startsWith("--") || ["--timeout", "--parallel", "--test-name-pattern", "-t"].includes(args[index - 1] ?? "")) && !arg.startsWith("--shard=") && !arg.startsWith("--path-ignore-patterns="));
 const starterResult = await run([...options, ...(selectedStarter.length ? selectedStarter : starterTests)], true);
 if (starterResult !== 0) result = starterResult;
}
process.exit(result);
