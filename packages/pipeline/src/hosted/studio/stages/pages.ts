import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made({ primary, madeBy }) {
  if (primary === null || madeBy === null) return studioNothingMade();
  const script = validateScript(primary.content);
  if (!script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  return {
   kind: "document",
   madeBy,
   blocks: [{
    type: "page",
    artifactId: primary.revision.artifactId,
    revision: primary.revision.revision,
    note: primary.revision.proposalId === undefined ? primary.revision.summary : `Proposal ${primary.revision.proposalId}`,
    scenes: script.value.scenes.map((scene) => ({
     id: scene.id,
     heading: scene.heading,
     purpose: scene.argumentPurpose,
     lines: script.value.lines.flatMap((line, index) => scene.beatIds.includes(line.beatId) ? [{
      id: line.id, beatId: line.beatId, text: line.text, path: `/lines/${index}/text`,
      hold: line.hold === undefined ? null : { frames: line.hold.frames, intent: line.hold.intent },
     }] : []),
    })),
   }],
  };
 },
};
