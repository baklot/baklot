import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildStudioBundle, STUDIO_ENTRY, STUDIO_PROVENANCE_FILE, type StudioProvenance } from "../build.ts";

const BUILD_TIMEOUT_MS = 120_000;

let work = "";
let first = "";
let second = "";
let firstProvenance: StudioProvenance;
let secondProvenance: StudioProvenance;

beforeAll(async () => {
  work = await mkdtemp(path.join(os.tmpdir(), "studio-build-"));
  first = path.join(work, "a");
  second = path.join(work, "b");
  firstProvenance = await buildStudioBundle({ outDir: first });
  secondProvenance = await buildStudioBundle({ outDir: second });
}, BUILD_TIMEOUT_MS);

afterAll(async () => {
  await rm(work, { recursive: true, force: true });
});

async function outputsOf(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"))
    .sort();
}

describe("studio client build", () => {
  test("two builds of the same sources are byte-identical, with the same provenance", async () => {
    const names = await outputsOf(first);
    expect(await outputsOf(second)).toEqual(names);
    for (const name of names) {
      const a = await readFile(path.join(first, name));
      const b = await readFile(path.join(second, name));
      expect({ name, same: Buffer.compare(a, b) === 0 }).toEqual({ name, same: true });
    }
    expect(secondProvenance).toEqual(firstProvenance);
  }, BUILD_TIMEOUT_MS);

  test("provenance names every output file's sha256, the source tree digest, the Bun version and the entry", async () => {
    const recorded = JSON.parse(await readFile(path.join(first, STUDIO_PROVENANCE_FILE), "utf8")) as StudioProvenance;
    expect(recorded.format).toBe("studio-bundle-provenance-v1");
    expect(recorded.entry).toBe(STUDIO_ENTRY);
    expect(recorded.bunVersion).toBe(Bun.version);
    expect(recorded.sourceTreeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const outputs = (await outputsOf(first)).filter((name) => name !== STUDIO_PROVENANCE_FILE);
    expect(recorded.files.map((file) => file.path)).toEqual(outputs);
    for (const file of recorded.files) {
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(await readFile(path.join(first, file.path))).digest("hex")}`;
      expect({ path: file.path, sha256: file.sha256 }).toEqual({ path: file.path, sha256: digest });
    }
  }, BUILD_TIMEOUT_MS);

  test("no output file has an inline script or a remote URL", async () => {
    const shell = await readFile(path.join(first, "index.html"), "utf8");
    expect(/<script(?![^>]*\bsrc=)[^>]*>/i.test(shell)).toBe(false);
    expect(/<style[\s>]/i.test(shell)).toBe(false);
    for (const name of await outputsOf(first)) {
      if (name === STUDIO_PROVENANCE_FILE || name.endsWith(".woff2")) continue;
      const text = await readFile(path.join(first, name), "utf8");
      // The SVG namespace identifier names a namespace; it loads nothing. Any other address is a remote reference.
      const loads = text.replaceAll("http://www.w3.org/2000/svg", "");
      expect({ name, remote: /https?:\/\//.test(loads) }).toEqual({ name, remote: false });
      expect({ name, bundlesEngine: text.includes("hostedAccounts") || text.includes("studioProductions") }).toEqual({ name, bundlesEngine: false });
    }
  }, BUILD_TIMEOUT_MS);
});
