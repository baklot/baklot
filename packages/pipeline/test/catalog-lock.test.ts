import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { LOCK_GENERATOR, renderCatalogLock } from "../../../scripts/catalog/lock.ts";

/** scripts/catalog/lock.ts: the lock a pack owner runs against their own catalog. */

const repoRoot = resolve(import.meta.dir, "../../..");
const lockTool = join(repoRoot, "scripts/catalog/lock.ts");
const scratch: string[] = [];

/** A copy of a pack's catalog folder, so a test can change it. */
function copyOf(pack: string): string {
  const root = mkdtempSync(join(import.meta.dir, ".catalog-lock-"));
  scratch.push(root);
  cpSync(join(repoRoot, "packs", pack, "catalog"), join(root, "catalog"), { recursive: true });
  return root;
}

afterEach(() => {
  for (const root of scratch.splice(0)) rmSync(root, { recursive: true, force: true });
});

function run(packDir: string, ...args: string[]): { status: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([process.execPath, lockTool, packDir, ...args], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

describe("catalog:lock", () => {
  test.each(["house", "starter"])("--check is green on the committed %s catalog", (pack) => {
    const result = run(join(repoRoot, "packs", pack), "--check");
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
  });

  test("the lock records the tool that wrote it, the schemas, the inputs and each catalog file", () => {
    const lock = JSON.parse(renderCatalogLock(join(repoRoot, "packs/starter"))) as Record<string, Record<string, string> | string | number>;
    expect(lock.generator).toBe(LOCK_GENERATOR);
    expect(Object.keys(lock.schemas as object)).toEqual(["contracts/catalog/catalog-file.schema.json", "contracts/catalog/entry.schema.json"]);
    expect(Object.keys(lock.inputs as object)).toEqual(["sources/README.md"]);
    expect(Object.keys(lock.files as object)).toEqual(["catalog/sampleImage.json", "catalog/sampleVoice.json"]);
  });

  test("a changed catalog file or input makes --check name the lock, and writing the lock repairs it", () => {
    const root = copyOf("starter");
    const lockPath = join(root, "catalog", "catalog-lock.json");
    expect(run(root, "--check").status).toBe(0);

    writeFileSync(join(root, "catalog", "sources", "README.md"), `${readFileSync(join(root, "catalog", "sources", "README.md"), "utf8")}\nOne more line.\n`);
    const stale = run(root, "--check");
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("differs:");
    expect(stale.stderr).toContain("catalog-lock.json");

    expect(run(root).status).toBe(0);
    expect(run(root, "--check").status).toBe(0);
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { inputs: Record<string, string> };
    expect(lock.inputs["sources/README.md"]).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  test("a catalog whose entry revision does not recompute is refused, and no lock is written", () => {
    const root = copyOf("starter");
    const lockPath = join(root, "catalog", "catalog-lock.json");
    const before = readFileSync(lockPath, "utf8");
    const file = join(root, "catalog", "catalog", "sampleVoice.json");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace('"sample-voice-1"', '"sample-voice-2"'));
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("revision does not recompute");
    expect(readFileSync(lockPath, "utf8")).toBe(before);
  });

  test("a folder with no catalog files, or no input besides them, is refused", () => {
    const empty = mkdtempSync(join(import.meta.dir, ".catalog-lock-"));
    scratch.push(empty);
    expect(run(empty).stderr).toContain("does not exist");

    const root = copyOf("starter");
    rmSync(join(root, "catalog", "sources"), { recursive: true });
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("holds no input besides its catalog files");
  });

  test("a stray name the lock cannot pin is refused", () => {
    const root = copyOf("starter");
    writeFileSync(join(root, "catalog", "sources", "a b.txt"), "x");
    const result = run(root);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("has a name the lock cannot pin");
  });

  test("bad arguments print the usage", () => {
    const result = Bun.spawnSync([process.execPath, lockTool], { cwd: repoRoot, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain("usage: bun scripts/catalog/lock.ts <pack-dir> [--check]");
  });
});
