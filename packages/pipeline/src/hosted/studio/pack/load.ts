import { packCode, packManifest, packRelease } from "../pack-link.ts";
import { StudioPackNotLinkedError, validateStudioGatePack, type StudioGatePack } from "./api.ts";

let loaded: StudioGatePack | undefined;

/** Resolve the static link once. No registry or release is supplied when a pack has not been linked. */
export function loadStudioGatePack(): StudioGatePack {
 if (loaded !== undefined) return loaded;
 if (packManifest === null || packRelease === null || packCode === null) throw new StudioPackNotLinkedError();
 loaded = validateStudioGatePack({ manifest: packManifest, release: packRelease, code: packCode });
 return loaded;
}
