import { readdirSync, readFileSync } from "node:fs";
import type { OracleShotElement } from "./oracle.ts";

// Read the contracts independently of the registry whose readers the oracle checks.
const directory = new URL("../../../../../contracts/studio/shot-elements/", import.meta.url);
export const shotElements: readonly OracleShotElement[] = readdirSync(directory)
  .filter((file) => file.endsWith(".json"))
  .sort()
  .map((file) => JSON.parse(readFileSync(new URL(file, directory), "utf8")));
