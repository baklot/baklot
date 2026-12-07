export { default as packManifest } from "../../../../../packs/starter/pack.json";
export { default as packRelease } from "../../../../../packs/starter/release.json";
export { default as packEvidence } from "../../../../../packs/starter/content/evidence.json";
import { fileURLToPath } from "node:url";
export function packRoot(): string { return fileURLToPath(new URL("../../../../../packs/starter/", import.meta.url)); }
export { pack as packCode } from "../../../../../packs/starter/index.ts";
