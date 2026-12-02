import { validateDestinations } from "../../../../../core/src/studio/documents/destinations.ts";
import { validateDeliverables } from "../../../../../core/src/studio/documents/deliverables.ts";
import { readStudioReleasedFiles, readStudioDeliveryLinkItems } from "../delivery/links.ts";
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
  const owner = ctx.person.accountId === ctx.address.accountId;
  const released = release === null ? null : await readStudioReleasedFiles(ctx.rt.db, ctx.address, release.manifest);
  const linkable = owner && release !== null && ctx.rt.delivery?.signer != null;
  const files = (released ?? []).map((file) => ({ key: file.key, label: file.label, format: file.format, size: `${file.bytes.toLocaleString("en-US")} bytes`, digest: file.digest, linkable }));
  const line = state.state === "none" ? "Nothing is released yet. Links can be made once Release is accepted."
   : state.state === "voided" ? "The last release no longer holds: what it released has changed. Release it again to make new links."
   : `Released by ${await principalName(ctx.rt.db, ctx.person, state.read.by, ctx.reads.agentGrants)}, ${studioDayMonth(state.read.at, ctx.timeZone)}.`;
  const links = owner ? await readStudioDeliveryLinkItems(ctx.rt.db, ctx.address, { fileKeys: null, kind: "release", now: (ctx.rt.clock ?? Date.now)(), timeZone: ctx.timeZone }) : [];
  const why = !owner ? "Only the owner of this production can get a link to these files."
   : release === null ? line
   : ctx.rt.delivery?.signer == null ? "The studio cannot make links here, so no file has Get a link." : null;
  return { tools: [], files: [], delivery: { release: { current: release !== null, line }, files, links, owner, timeline: null, again: null, exportable: false, note: null, why } };
 },
};
