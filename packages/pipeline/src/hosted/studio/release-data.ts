import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { loadStudioPack } from "./pack/load.ts";

export function STUDIO_GATE_RELEASE(): StudioGateRelease { return loadStudioPack().release.gate; }
export function STUDIO_TECHNIQUE_IMPLEMENTATION_DIGESTS(): Readonly<Record<string, string>> { return loadStudioPack().release.techniqueImplementationDigests; }
