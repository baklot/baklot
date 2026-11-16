import { validateConstraints } from "../../../../../core/src/studio/documents/constraints.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import type { StudioStageModule } from "./generic.ts";

function pauseLine(number: number, frames: number, fps: number | null): string {
 if (fps === null) return `Pause after line ${number}: ${frames} ${frames === 1 ? "frame" : "frames"}.`;
 const rate = BigInt(fps);
 const hundredths = (BigInt(frames) * 200n + rate) / (2n * rate);
 const seconds = Number(hundredths) / 100;
 return `Pause after line ${number}: ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

export const stage: StudioStageModule = {
 async made({ rt, address, primary, madeBy }) {
  if (primary === null || madeBy === null) return { kind: "nothing" };
  const script = validateScript(primary.content);
  if (!script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  const artifact = script.value.lines.some((line) => line.hold !== undefined)
   ? await readStudioArtifact(rt.db, { ...address, artifactId: "constraints" }) : null;
  const constraints = artifact === null ? null : validateConstraints(artifact.content);
  if (constraints !== null && !constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  const fps = constraints?.valid && constraints.value.timebase.kind === "picture" ? constraints.value.timebase.fps : null;
  const positions = new Map(script.value.lines.map((line, index) => [line.id, index + 1] as const));
  return {
   kind: "document",
   madeBy,
   blocks: [{
    type: "page",
    note: primary.revision.proposalId === undefined ? primary.revision.summary : `Proposal ${primary.revision.proposalId}`,
    scenes: script.value.scenes.map((scene) => ({
     id: scene.id,
     heading: scene.heading,
     purpose: scene.argumentPurpose,
     lines: script.value.lines.filter((line) => scene.beatIds.includes(line.beatId)).map((line) => ({
      id: line.id, beatId: line.beatId, text: line.text,
      hold: line.hold === undefined ? null : {
       frames: line.hold.frames, intent: line.hold.intent,
       line: pauseLine(positions.get(line.id)!, line.hold.frames, fps),
      },
     })),
    })),
   }],
  };
 },
};
