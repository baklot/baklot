import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { writePackLink } from "../../../scripts/pack/link.ts";
import { hostedContentDigest } from "../src/hosted/intent.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const sourceRoot = join(repoRoot, "packs/house/catalog");
const modulePath = resolve(import.meta.dir, "../src/hosted/provider-catalog.ts");
const linkPath = resolve(import.meta.dir, "../src/hosted/studio/pack-link.ts");
const prefix = "catalog/";
/** The catalog the generated module held before it was deleted: its revision and a digest of JSON.stringify({ revision, entries }). */
const PREVIOUS_REVISION = "sha256:dd04feb623f9928e83e720b7217cfe0c12b9b5e745666dd94c92ada49fac6164";
const PREVIOUS_CATALOG_SHA256 = "2d685840a8b0dfed380dab004734a8e3c64056889664f44b9d5d4929a2ef0238";

type Lock = { catalogRevision: string; schemas: Record<string, string>; files: Record<string, string> };

function fixture(): string {
  const root = mkdtempSync(join(import.meta.dir, ".provider-catalog-"));
  const catalog = join(root, "catalog", "catalog");
  mkdirSync(catalog, { recursive: true });
  copyFileSync(join(sourceRoot, "catalog-lock.json"), join(root, "catalog", "catalog-lock.json"));
  for (const name of readdirSync(join(sourceRoot, "catalog"))) {
    if (name.endsWith(".json")) copyFileSync(join(sourceRoot, "catalog", name), join(catalog, name));
  }
  return root;
}

function usingFixture(run: (root: string) => void): void {
  const root = fixture();
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readLock(root: string): Lock {
  return JSON.parse(readFileSync(join(root, "catalog", "catalog-lock.json"), "utf8")) as Lock;
}

function writeLock(root: string, lock: Lock): void {
  writeFileSync(join(root, "catalog", "catalog-lock.json"), JSON.stringify(lock));
}

function pin(root: string, name: string, lock: Lock): void {
  const bytes = readFileSync(join(root, "catalog", "catalog", name));
  lock.files[`${prefix}${name}`] = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

// The child installs a pack-link mock before importing the loader, so each test gets a fresh module cache.
function runLoader(root: string, body: string, unlinked = false, generatedLink?: string): { status: number; stdout: string; stderr: string } {
  const script = `
    import { mock } from "bun:test";
    import { copyFileSync } from "node:fs";
    import { StudioPackNotLinkedError } from ${JSON.stringify(resolve(import.meta.dir, "../src/hosted/studio/pack/api.ts"))};
    ${generatedLink !== undefined
      ? `const generated = await import(${JSON.stringify(generatedLink)});
         mock.module(${JSON.stringify(linkPath)}, () => generated);`
      : unlinked
        ? `mock.module(${JSON.stringify(linkPath)}, () => ({ packRoot: () => { throw new StudioPackNotLinkedError(); } }));`
        : `mock.module(${JSON.stringify(linkPath)}, () => ({ packRoot: () => ${JSON.stringify(root)} }));`}
    const catalog = await import(${JSON.stringify(modulePath)});
    ${body}
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { status: result.exitCode, stdout: result.stdout.toString().trim(), stderr: result.stderr.toString() };
}

const load = "catalog.loadProviderCatalog();";

describe("pack catalog loader", () => {
  test("loads the linked pack from another working directory and matches the previous catalog", () => usingFixture((root) => {
    const result = runLoader(root, `
      import { createHash } from "node:crypto";
      const current = catalog.loadProviderCatalog();
      console.log(JSON.stringify({
        digest: createHash("sha256").update(JSON.stringify({ revision: current.revision, entries: current.entries })).digest("hex"),
        revision: current.revision,
        memoized: current === catalog.loadProviderCatalog(),
        known: current.entry("kie", "kling-3.0/video")?.model,
        missing: current.entry("kie", "missing-model") ?? null,
        unit: catalog.unitPrice("kie", "credit"),
        noUnit: catalog.unitPrice("fal", "credit") ?? null,
      }));
    `);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const actual = JSON.parse(result.stdout) as Record<string, unknown>;
    const kie = JSON.parse(readFileSync(join(root, "catalog", "catalog", "kie.json"), "utf8"));
    expect(actual).toEqual({
      digest: PREVIOUS_CATALOG_SHA256,
      revision: PREVIOUS_REVISION,
      memoized: true,
      known: "kling-3.0/video",
      missing: null,
      unit: { amountMicroUsd: kie.units.credit.value.amountMicroUsd, unit: kie.units.credit.value.unit, source: kie.units.credit.source },
      noUnit: null,
    });
  }));

  test("the starter pack's own catalog is empty, loads and verifies against its lock, and offers nothing", () => {
    const starter = join(repoRoot, "packs/starter");
    const result = runLoader(starter, `
      import { OPERATION_CLASS_IDS } from ${JSON.stringify(resolve(import.meta.dir, "../../core/src/operation-classes.ts"))};
      const current = catalog.loadProviderCatalog();
      console.log(JSON.stringify({
        revision: current.revision,
        entries: current.entries.length,
        models: current.entries.map((entry) => entry.provider + "/" + entry.model),
        offered: OPERATION_CLASS_IDS.filter((operationClass) => current.forClass(operationClass).length > 0),
        sample: current.entry("sampleImage", "sample-image-1") ?? current.entry("sampleVoice", "sample-voice-1") ?? null,
        unit: catalog.unitPrice("sampleImage", "credit") ?? null,
      }));
    `);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const lock = JSON.parse(readFileSync(join(starter, "catalog", "catalog-lock.json"), "utf8")) as Lock;
    expect(lock.files).toEqual({});
    expect(readdirSync(join(starter, "catalog", "catalog")).filter((name) => name.endsWith(".json"))).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual({
      revision: lock.catalogRevision,
      entries: 0,
      models: [],
      offered: [],
      sample: null,
      unit: null,
    });
  });

  test("an empty catalog still refuses an unpinned file, and a missing catalog folder is an error", () => {
    const starter = join(repoRoot, "packs/starter");
    const copy = mkdtempSync(join(import.meta.dir, ".provider-catalog-"));
    try {
      cpSync(join(starter, "catalog"), join(copy, "catalog"), { recursive: true });
      copyFileSync(join(repoRoot, "contracts/catalog/catalog-file/valid-kie-unknown-only.json"), join(copy, "catalog", "catalog", "kie.json"));
      const unpinned = runLoader(copy, load);
      expect(unpinned.status).not.toBe(0);
      expect(unpinned.stderr).toContain("kie.json is not pinned in the catalog lock");
      unlinkSync(join(copy, "catalog", "catalog", "kie.json"));
      rmSync(join(copy, "catalog", "catalog"), { recursive: true });
      const missing = runLoader(copy, load);
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain(join(copy, "catalog", "catalog"));
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  test("loads catalog files through a generated pack root with URL-escaped characters", () => usingFixture((root) => {
    const selected = join(root, "selected pack #1");
    mkdirSync(selected);
    renameSync(join(root, "catalog"), join(selected, "catalog"));
    const manifest = JSON.parse(readFileSync(join(repoRoot, "packs/starter/pack.json"), "utf8"));
    manifest.runtime.push("catalog/**");
    writeFileSync(join(selected, "pack.json"), JSON.stringify(manifest));
    copyFileSync(join(repoRoot, "packs/starter/release.json"), join(selected, "release.json"));
    writeFileSync(join(selected, "index.ts"), `export { pack } from ${JSON.stringify(join(repoRoot, "packs/starter/index.ts"))};\n`);
    mkdirSync(join(selected, "content"));
    mkdirSync(join(selected, "controls"));
    copyFileSync(join(repoRoot, "packs/starter/content/evidence.json"), join(selected, "content", "evidence.json"));
    const generatedDir = join(root, "generated");
    mkdirSync(generatedDir);
    const generatedLink = join(generatedDir, "pack-link.ts");
    writePackLink(selected, generatedLink);
    const result = runLoader(root, `
      console.log(JSON.stringify({ root: generated.packRoot(), revision: catalog.loadProviderCatalog().revision }));
    `, false, generatedLink);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ root: `${selected}/`, revision: readLock(selected).catalogRevision });
  }));

  test("uses the selected pack instead of the old generated catalog", () => usingFixture((root) => {
    const lock = readLock(root);
    const directory = join(root, "catalog", "catalog");
    for (const name of readdirSync(directory)) if (name !== "fal.json") unlinkSync(join(directory, name));
    const file = JSON.parse(readFileSync(join(directory, "fal.json"), "utf8"));
    lock.files = { [`${prefix}fal.json`]: lock.files[`${prefix}fal.json`]! };
    lock.catalogRevision = hostedContentDigest({
      schemaVersion: 1,
      entries: file.entries.map((entry: { provider: string; model: string; revision: string }) => ({
        provider: entry.provider, model: entry.model, revision: entry.revision,
      })),
    });
    writeLock(root, lock);
    const result = runLoader(root, `
      const current = catalog.loadProviderCatalog();
      console.log(JSON.stringify({ revision: current.revision, providers: [...new Set(current.entries.map((entry) => entry.provider))], kie: catalog.unitPrice("kie", "credit") ?? null }));
    `);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ revision: lock.catalogRevision, providers: ["fal"], kie: null });
  }));

  test("an unlinked pack is refused without reading the old catalog", () => usingFixture((root) => {
    const result = runLoader(root, load, true);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not linked");
  }));

  test("a missing lock and missing catalog directory name their paths", () => usingFixture((root) => {
    const lockPath = join(root, "catalog", "catalog-lock.json");
    unlinkSync(lockPath);
    const missingLock = runLoader(root, load);
    expect(missingLock.status).not.toBe(0);
    expect(missingLock.stderr).toContain(lockPath);
    copyFileSync(join(sourceRoot, "catalog-lock.json"), lockPath);
    const directory = join(root, "catalog", "catalog");
    rmSync(directory, { recursive: true });
    const missingDirectory = runLoader(root, load);
    expect(missingDirectory.status).not.toBe(0);
    expect(missingDirectory.stderr).toContain(directory);
  }));

  test("missing pinned and unexpected catalog files are refused", () => usingFixture((root) => {
    const directory = join(root, "catalog", "catalog");
    unlinkSync(join(directory, "kie.json"));
    const missing = runLoader(root, load);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain("kie.json is missing from the catalog");
    copyFileSync(join(sourceRoot, "catalog", "kie.json"), join(directory, "other.json"));
    const unpinned = runLoader(root, load);
    expect(unpinned.status).not.toBe(0);
    expect(unpinned.stderr).toContain("other.json is not pinned in the catalog lock");
  }));

  test("unit prices are unavailable if any catalog bytes fail their lock pin", () => usingFixture((root) => {
    const file = join(root, "catalog", "catalog", "kie.json");
    writeFileSync(file, `${readFileSync(file, "utf8")} `);
    const result = runLoader(root, 'catalog.unitPrice("kie", "credit");');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("kie.json digest");
    expect(result.stderr).toContain("does not equal the declared");
  }));

  test("a pinned but malformed JSON file is refused", () => usingFixture((root) => {
    const lock = readLock(root);
    writeFileSync(join(root, "catalog", "catalog", "kie.json"), "{");
    pin(root, "kie.json", lock);
    writeLock(root, lock);
    const result = runLoader(root, load);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid JSON in");
    expect(result.stderr).toContain("kie.json");
  }));

  test("a pinned entry with an invalid revision is refused by the catalog verifier", () => usingFixture((root) => {
    const path = join(root, "catalog", "catalog", "kie.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    file.entries[0].name = "changed test name";
    writeFileSync(path, JSON.stringify(file));
    const lock = readLock(root);
    pin(root, "kie.json", lock);
    writeLock(root, lock);
    const result = runLoader(root, load);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("revision does not recompute");
  }));

  test("a wrong catalog revision and noncanonical lock paths are refused", () => usingFixture((root) => {
    const lock = readLock(root);
    lock.catalogRevision = `sha256:${"0".repeat(64)}`;
    writeLock(root, lock);
    const mismatch = runLoader(root, load);
    expect(mismatch.status).not.toBe(0);
    expect(mismatch.stderr).toContain("catalog revision");
    expect(mismatch.stderr).toContain("does not equal the declared");
    lock.files["packs/house/catalog/catalog/kie.json"] = lock.files[`${prefix}kie.json`]!;
    delete lock.files[`${prefix}kie.json`];
    writeLock(root, lock);
    const wrongPath = runLoader(root, load);
    expect(wrongPath.status).not.toBe(0);
    expect(wrongPath.stderr).toContain("packs/house/catalog/catalog/kie.json is not a catalog file path in the lock");
  }));

  test("the lock must satisfy the current lock schema", () => usingFixture((root) => {
    const lock = readLock(root);
    lock.schemas = {};
    writeLock(root, lock);
    const result = runLoader(root, load);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fails the catalog lock mirror");
  }));

  test("a failed read is not cached", () => usingFixture((root) => {
    const path = join(root, "catalog", "catalog", "kie.json");
    unlinkSync(path);
    const result = runLoader(root, `
      let failed = false;
      try { catalog.loadProviderCatalog(); } catch { failed = true; }
      copyFileSync(${JSON.stringify(join(sourceRoot, "catalog", "kie.json"))}, ${JSON.stringify(path)});
      console.log(JSON.stringify({ failed, loaded: catalog.loadProviderCatalog().entry("kie", "kling-3.0/video")?.model }));
    `);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ failed: true, loaded: "kling-3.0/video" });
  }));
});
