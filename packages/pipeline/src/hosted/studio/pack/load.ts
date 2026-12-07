import { packCode, packManifest, packRelease, packRoot } from "../pack-link.ts";
import { StudioPackNotLinkedError, validateStudioPack, type StudioPack } from "./api.ts";
import { join } from "node:path";

export function studioGateControlsDir(): string {
 return join(packRoot(), "controls", "gate");
}

let loaded: StudioPack | undefined;

/** Resolve the static link once. No registry or release is supplied when a pack has not been linked. */
export function loadStudioPack(): StudioPack {
 if (loaded !== undefined) return loaded;
 if (packManifest === null || packRelease === null || packCode === null) throw new StudioPackNotLinkedError();
 loaded = validateStudioPack({ manifest: packManifest, release: packRelease, code: packCode }, undefined, packRoot());
 return loaded;
}
