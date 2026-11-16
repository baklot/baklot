import type { Json } from "../../../src/hosted/production-state.ts";
import { STUDIO_STARTER } from "../../../src/hosted/studio/starter.ts";

/** The starter's compile inputs after its series and production canon layers are merged. */
export function starterEffectiveContent(artifactId: string, content: Json): Json {
 if (artifactId !== "canon") return content;
 const canon = STUDIO_STARTER.series.canon;
 if (canon === null || typeof canon !== "object" || Array.isArray(canon)) throw new Error("invalid starter series canon");
 return { ...canon, scope: "production" };
}
