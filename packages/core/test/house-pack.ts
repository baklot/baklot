import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { composeStudioGraph } from "../../pipeline/src/hosted/studio/pack/graph-compose.ts";

/**
 * Where the house pack's control sets, content and instrument evidence live, for tests that read them without linking a pack.
 * The engine reads the linked pack's own directories; a test that must run with or without a link reads these.
 */
const REPOSITORY = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export const HOUSE_PACK = resolve(REPOSITORY, "packs/house");

/** A path under packs/house/controls/. */
export function houseControlsPath(...parts: string[]): string {
  return resolve(HOUSE_PACK, "controls", ...parts);
}

/** A path under packs/house/content/. */
export function houseContentPath(...parts: string[]): string {
  return resolve(HOUSE_PACK, "content", ...parts);
}

/** The parsed JSON file under packs/house/content/. */
export function readHouseContent(...parts: string[]): unknown {
  return JSON.parse(readFileSync(houseContentPath(...parts), "utf8"));
}

/**
 * The graph the engine runs under the house pack: contracts/studio-dependency-graph.json joined to
 * packs/house/content/evidence.json. The base is read from the file, not from the engine's typed constant, so a test that
 * reads it still reads the contract. A fresh copy on every call, so a test may mutate what it gets.
 */
export function composedHouseGraph(): unknown {
  const bytes = readFileSync(resolve(REPOSITORY, "contracts/studio-dependency-graph.json"));
  const base = JSON.parse(bytes.toString("utf8"));
  return composeStudioGraph(readHouseContent("evidence.json"), base, createHash("sha256").update(bytes).digest("hex")).graph;
}
