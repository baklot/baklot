import { validateBeats } from "../../../../../core/src/studio/documents/beats.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { rt, address, madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const beats = validateBeats(content);
  if (!beats.valid) throw new StateValueIntegrityError("the beats do not match their document schema");
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "script" });
  const script = artifact === null ? null : validateScript(artifact.content);
  if (script !== null && !script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  const firstLines = new Map<string, string>();
  if (script?.valid) for (const line of script.value.lines) {
   if (!firstLines.has(line.beatId)) firstLines.set(line.beatId, line.text);
  }
  return {
   kind: "document", madeBy,
   blocks: [{ type: "beats", beats: [...beats.value.beats].sort((a, b) => a.order - b.order).map((beat) => ({
    id: beat.id, order: beat.order, purpose: beat.purpose, line: firstLines.get(beat.id) ?? null,
   })) }],
  };
 },
};
