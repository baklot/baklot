import { validateCast } from "../../../../../core/src/studio/documents/cast.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateVoiceDirection } from "../../../../../core/src/studio/documents/voice-direction.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { rt, address, madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const direction = validateVoiceDirection(content);
  if (!direction.valid) throw new StateValueIntegrityError("the voice direction does not match its document schema");
  const [scriptArtifact, castArtifact] = await Promise.all([
   readStudioArtifact(rt.db, { ...address, artifactId: "script" }),
   readStudioArtifact(rt.db, { ...address, artifactId: "cast" }),
  ]);
  const script = scriptArtifact === null ? null : validateScript(scriptArtifact.content);
  const cast = castArtifact === null ? null : validateCast(castArtifact.content);
  if (script !== null && !script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  if (cast !== null && !cast.valid) throw new StateValueIntegrityError("the cast does not match its document schema");
  const positions = new Map(script?.valid ? script.value.lines.map((line, index) => [line.id, index + 1] as const) : []);
  const members = cast?.valid ? cast.value.members : [];
  const speakers = members.filter((member) => member.role !== "product");
  const names = new Map(members.map((member) => [member.id, member.name] as const));
  const rows: [string, string][] = [];
  for (const line of [...direction.value.lines].sort((a, b) =>
   (positions.get(a.lineId) ?? Number.MAX_SAFE_INTEGER) - (positions.get(b.lineId) ?? Number.MAX_SAFE_INTEGER))) {
   const parts = [line.delivery, line.pauses === undefined ? undefined : `Pauses: ${line.pauses}`]
    .filter((part): part is string => part !== undefined);
   if (parts.length === 0) continue;
   const name = names.get(line.speakerId);
   const number = positions.get(line.lineId);
   rows.push([number === undefined ? "Line not found" : `Line ${number}`,
    `${speakers.length > 1 && name !== undefined ? `${name}: ` : ""}${parts.join(" ")}`]);
  }
  return { kind: "document", madeBy, blocks: [{ type: "rows", rows }] };
 },
};
