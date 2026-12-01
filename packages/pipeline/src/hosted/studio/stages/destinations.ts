import { validateDestinations } from "../../../../../core/src/studio/documents/destinations.ts";
import { validateDeliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import { validateCurrentDeliveryManifest } from "../../../../../core/src/studio/documents/delivery-manifest.ts";
import { validateMasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { readStudioReleaseState } from "../delivery/release.ts";
import { principalName, studioDayMonth, studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || ctx.madeBy === null) return studioNothingMade();
  const parsed = validateDestinations(content);
  if (!parsed.valid) throw new StateValueIntegrityError("the destinations do not match their document schema");
  const deliverables = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "deliverables" });
  const outputs = validateDeliverables(deliverables?.content);
  if (!outputs.valid) throw new StateValueIntegrityError("the destinations need valid deliverables");
  const ids = [...new Set(Object.values(parsed.value.destinations).flatMap((destination) => destination.deliverables))];
  const specs = new Map(await Promise.all(ids.map(async (id) => [id, validateMasterSpec((await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: `master-spec/${id}` }))?.content)] as const)));
  const items = Object.keys(parsed.value.destinations).sort().map((key) => {
   const destination = parsed.value.destinations[key]!;
   const forms = destination.deliverables.map((id) => {
    const output = outputs.value.outputs[`master/${id}`];
    if (!output) throw new StateValueIntegrityError("a destination names a missing deliverable");
    if (output.kind === "sound") return "the soundtrack alone";
    const spec = specs.get(id);
    return spec?.valid && spec.value.kind === "picture" && spec.value.captionFormat === "webvtt" ? "picture and sound with captions" : "picture and sound";
   });
   return `${destination.name}: ${forms.join("; ")}`;
  });
  return { kind: "document", madeBy: ctx.madeBy, blocks: [{ type: "list", items }, { type: "read", text: "The studio does not publish to these places. Once the film is released, get a link to each file below and upload it there yourself." }] };
 },
 async details(ctx) {
  const state = await readStudioReleaseState(ctx.rt.db, ctx.address);
  const release = state.state === "current" ? state.read : null;
  const record = release ? await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "delivery-manifest", revision: release.manifest.revision }) : null;
  const manifest = validateCurrentDeliveryManifest(record?.content);
  const entries = !release || !manifest.valid ? [] : await Promise.all(Object.entries(manifest.value.outputs).map(async ([id, output]) => {
   const specification = validateMasterSpec((await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: output.specification.artifactId, revision: output.specification.revision }))?.content);
   if (output.kind === "sound" && (!specification.valid || specification.value.kind !== "sound")) throw new StateValueIntegrityError("the released sound specification is missing");
   const format = output.kind === "picture" ? `MP4 (H.264, AAC), ${output.raster.width} by ${output.raster.height}` : specification.valid && specification.value.kind === "sound" ? { m4a: "M4A (AAC)", mp3: "MP3", wav: "WAV" }[specification.value.container] : "";
   const main = { key: output.master.artifactId, label: `The ${id} master`, format, size: `${output.master.byteCount.toLocaleString("en-US")} bytes`, digest: output.master.digest, linkable: false };
   const sidecars = output.kind === "picture" ? [["Captions for the", output.captions]] as const : [["The transcript of the", output.transcript], ["Chapters for the", output.chapters]] as const;
   return [main, ...sidecars.flatMap(([label, file]) => file === null ? [] : [{ key: file.name, label: `${label} ${id} master`, format: file.mediaType === "text/vtt" ? "WebVTT" : "Podcast chapters (JSON)", size: `${file.byteCount.toLocaleString("en-US")} bytes`, digest: file.digest, linkable: false }])];
  }));
  const files = entries.flat();
  if (release && manifest.valid) files.push({ key: manifest.value.handoff.name, label: "The handoff", format: "OpenTimelineIO with its media (.otioz)", size: `${manifest.value.handoff.byteCount.toLocaleString("en-US")} bytes`, digest: manifest.value.handoff.digest, linkable: false });
  const line = state.state === "none" ? "Nothing is released yet. Links can be made once Release is accepted."
   : state.state === "voided" ? "The last release no longer holds: what it released has changed. Release it again to make new links."
   : `Released by ${await principalName(ctx.rt.db, ctx.person, state.read.by, ctx.reads.agentGrants)}, ${studioDayMonth(state.read.at, ctx.timeZone)}.`;
  return { tools: [], files: [], delivery: { release: { current: release !== null, line }, files, links: [], owner: ctx.person.accountId === ctx.address.accountId, timeline: null, again: null, exportable: false, note: null } };
 },
};
