import { validateConstraints } from "../../../../../core/src/studio/documents/constraints.ts";
import { validateScript } from "../../../../../core/src/studio/documents/script.ts";
import { validateShotContract } from "../../../../../core/src/studio/documents/shot-contract.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { readStudioCommission } from "../commission-store.ts";
import { checkShotDesign, loadStudioShotElementRegistry, studioShotElementOffer } from "../shot-elements.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async checkCandidate(rt, address, { work, documents }) {
  const shots = documents.filter((document) => document.artifactId.startsWith("shot-contract/"));
  if (shots.length === 0) return [];
  const parsed = shots.map((document) => validateShotContract(document.content));
  if (parsed.some((item) => !item.valid)) return ["A shot contract does not match its schema."];
  const material = work.context?.items.find((item) => item.kind === "elements" && item.id === "shot-design");
  if (!material) return parsed.some((item) => item.valid && item.value.design !== undefined) ? ["The shot design offer was not in the candidate's material."] : [];
  const offer = await studioShotElementOffer(rt, address);
  if (material.digest !== offer.digest) return ["The shot design offer changed; read the current offer again."];
  const constraintsArtifact = await readStudioArtifact(rt.db, { ...address, artifactId: "constraints" });
  const constraints = constraintsArtifact?.content == null ? null : validateConstraints(constraintsArtifact.content);
  if (constraints !== null && !constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  const registry = loadStudioShotElementRegistry();
  return parsed.flatMap((item) => item.valid ? checkShotDesign(item.value, registry, offer, constraints?.valid ? constraints.value.prohibitions : []).map((failure) => `${failure.field}: ${failure.line}`) : []);
 },
 async makerAvailability({ rt, address }) {
  const commission = await readStudioCommission(rt.db, address);
  if (commission !== null) return commission.medium === "audio" ? "not_built" : null;
  const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "constraints" });
  if (artifact?.content == null) return null;
  const constraints = validateConstraints(artifact.content);
  if (!constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  return constraints.value.timebase.kind === "audio" ? "not_built" : null;
 },
 async made({ rt, address, artifacts, madeBy }) {
  if (artifacts.length === 0 || madeBy === null) return studioNothingMade();
  const [scriptArtifact, constraintsArtifact] = await Promise.all([
   readStudioArtifact(rt.db, { ...address, artifactId: "script" }),
   readStudioArtifact(rt.db, { ...address, artifactId: "constraints" }),
  ]);
  const script = scriptArtifact?.content == null ? null : validateScript(scriptArtifact.content);
  const constraints = constraintsArtifact?.content == null ? null : validateConstraints(constraintsArtifact.content);
  if (script !== null && !script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
  if (constraints !== null && !constraints.valid) throw new StateValueIntegrityError("the constraints do not match their document schema");
  const lines = script?.valid ? script.value.lines : [];
  const fps = constraints?.valid && constraints.value.timebase.kind === "picture" ? constraints.value.timebase.fps : null;
  const shots = artifacts.map(({ content }) => {
   const checked = validateShotContract(content);
   if (!checked.valid) throw new StateValueIntegrityError("a shot contract does not match its document schema");
   return checked.value;
  }).sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
  return {
   kind: "table", madeBy,
   blocks: [{
    type: "shots",
    rows: shots.map((shot) => {
     const range = shot.narration;
     const startBoundary = range?.start;
     const endBoundary = range?.end;
     const start = startBoundary === undefined || typeof startBoundary === "string" ? 0 : lines.findIndex((line) => line.beatId === startBoundary.beatId);
     const end = endBoundary === undefined || typeof endBoundary === "string" ? lines.length - 1 : lines.findLastIndex((line) => line.beatId === endBoundary.beatId);
     const narration = range === undefined || start < 0 || end < start ? [] : lines.slice(start, end + 1);
     return {
      shot: shot.id, scene: shot.sceneId, line: narration.map((line) => line.id).join(", "),
      seconds: fps === null ? "" : (shot.targetFrames / fps).toFixed(1), shows: shot.subjectAction ?? "",
     };
    }),
   }],
  };
 },
};
