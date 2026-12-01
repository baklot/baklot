import { stage as pages } from "../../stages/pages.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { studioConsentHeldLine } from "../consent.ts";
import { readStudioTranscripts } from "../transcripts.ts";

export const stage: StudioStageModule = {
  ...pages,
  async made(ctx) {
    const [base, transcripts] = await Promise.all([pages.made(ctx), readStudioTranscripts(ctx.rt.db, ctx.address, ctx.rt.clock)]);
    if (transcripts.length === 0) return base;
    const blocks = transcripts.flatMap((transcript) => [
      { type: "heading" as const, text: `As it was spoken: ${transcript.recordingId}` },
      { type: "read" as const, text: "withheld" in transcript ? studioConsentHeldLine(transcript.withheld) : transcript.text },
    ]);
    if (base.kind === "document" || base.kind === "table" || base.kind === "checks" || base.kind === "player") {
      return { ...base, blocks: [...base.blocks, ...blocks] };
    }
    return { kind: "document", madeBy: ctx.madeBy, blocks };
  },
};
