import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { loadStudioPack } from "./pack/load.ts";

const release = loadStudioPack().release;

export const STUDIO_GATE_RELEASE: StudioGateRelease = release.gate;
export const STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS: Readonly<Record<string, string>> = release.techniqueImplementationDigests;
