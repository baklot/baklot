import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildStudioBundle } from "../build.ts";

let built: Promise<string> | undefined;

/**
 * The client bundle, built once per test process into a temporary directory. The suite never reads apps/studio/dist,
 * so it runs whether or not studio:build has been run: both build the same sources to the same bytes.
 */
export function testBundleDirectory(): Promise<string> {
  built ??= (async () => {
    const directory = path.join(await mkdtemp(path.join(tmpdir(), "studio-bundle-")), "dist");
    await buildStudioBundle({ outDir: directory });
    return directory;
  })();
  return built;
}
