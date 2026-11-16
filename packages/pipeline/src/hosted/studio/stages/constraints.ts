import { validateConstraints } from "../../../../../core/src/studio/documents/constraints.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioStageContext, StudioStageModule } from "./generic.ts";

function contentOf(ctx: StudioStageContext) {
 return ctx.primary?.content;
}

const RIGHTS_WORDS = {
 likeness: "Likeness",
 voice: "Voice",
 consent: "Consent",
 source_licence: "Source licence",
 music_licence: "Music licence",
} as const;

function seconds(value: number, rate: number): string {
 return (value / rate).toFixed(1).replace(/\.0$/, "");
}

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = contentOf(ctx);
  if (content === undefined || ctx.madeBy === null) return { kind: "nothing" };
  const constraints = validateConstraints(content);
  if (!constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  const { timebase, prohibitions, rightsRequirements } = constraints.value;
  const rate = timebase.kind === "picture" ? timebase.fps : timebase.sampleRate;
  const min = timebase.kind === "picture" ? timebase.envelope.minFrames : timebase.envelope.minSamples;
  const max = timebase.kind === "picture" ? timebase.envelope.maxFrames : timebase.envelope.maxSamples;
  const rows: [string, string][] = [
   timebase.kind === "picture"
    ? ["Picture", `${timebase.aspect}, ${timebase.resolution.width} by ${timebase.resolution.height} at ${timebase.fps} frames a second`]
    : ["Sound", `${timebase.sampleRate} samples a second`],
   ["Length", min === max ? `Exactly ${seconds(min, rate)} seconds` : `${seconds(min, rate)} to ${seconds(max, rate)} seconds`],
  ];
  for (const prohibition of prohibitions) rows.push(["Never", prohibition.detail]);
  for (const requirement of rightsRequirements) {
   const scope = requirement.scope === "shot" ? ", per shot" : requirement.scope === "cue" ? ", per line" : "";
   rows.push(["Rights", `${RIGHTS_WORDS[requirement.kind]} for ${requirement.subject}${scope}`]);
  }
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "rows", rows }] };
 },
};
