import { OPERATION_CLASSES, type ServiceCapability } from "../../../../core/src/operation-classes.ts";
import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { StudioTool } from "../../../../core/src/studio/tool.ts";
import type { StateDatabase } from "../production-state.ts";
import { readStudioCheckArming } from "./control-standing.ts";
import { STUDIO_DEPENDENCY_GRAPH, STUDIO_DEPENDENCY_GRAPH_SHA256, type StudioEvidenceNode } from "./dependency-graph.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { loadStudioStageRegistry, type StudioStageRegistry } from "./stage-registry.ts";
import type { StudioLineLink } from "./stage-view.ts";
import { loadStudioTechniqueRegistry, studioGuaranteeStatus, type StudioTechniqueControls, type StudioTechniqueRegistry } from "./techniques.ts";

export interface StudioToolLink { readonly name: string; readonly path: string }
export interface StudioToolLine { readonly line: string; readonly links: readonly StudioLineLink[] }
export interface StudioToolListItem extends StudioToolLink {
  readonly does: string;
  readonly meta: string;
  readonly used: string;
}
export interface StudioTechniqueListItem extends StudioToolLink {
  readonly sentence: string;
  readonly tag: string;
}
export interface StudioToolsView {
  readonly title: string;
  readonly lead: string;
  readonly tools: readonly StudioToolListItem[];
  readonly techniquesTitle: string;
  readonly techniquesLead: string;
  readonly techniques: readonly StudioTechniqueListItem[];
}
export interface StudioToolView {
  readonly title: string;
  readonly lead: string;
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly usedForTitle: string;
  readonly usedFor: readonly string[];
  readonly neverForTitle: string;
  readonly neverFor: readonly string[];
  readonly howItRunsTitle: string;
  readonly howItRuns: string | null;
  readonly commandsTitle: string;
  readonly commands: readonly { readonly command: string; readonly does: string }[];
  readonly stagesTitle: string;
  readonly stages: readonly string[];
  readonly techniquesTitle: string;
  readonly techniques: readonly StudioToolLink[];
  readonly detail: { readonly licence: string | null };
}
export interface StudioTechniqueView {
  readonly title: string;
  readonly lead: string;
  readonly tag: string;
  readonly availability: string | null;
  readonly stepsTitle: string;
  readonly steps: readonly StudioToolLine[];
  readonly guaranteesTitle: string;
  readonly guarantees: readonly { readonly says: string; readonly check: StudioToolLine; readonly state: "guaranteed" | "pending"; readonly notice: string | null }[];
  readonly stagesTitle: string;
  readonly stages: readonly string[];
  readonly neverForTitle: string;
  readonly neverFor: readonly string[];
}
export interface StudioToolViewOptions {
  readonly registry?: StudioTechniqueRegistry;
  readonly stages?: StudioStageRegistry;
  readonly controls?: StudioTechniqueControls;
}

const PENDING = "Its controls are not confirmed yet, so a person is the check.";
const CATEGORY: Readonly<Record<ServiceCapability, string>> = {
  image: "Images", image_edit: "Images", video: "Video", video_edit: "Video", mesh: "3D models",
  speech: "Audio", music: "Music", sound_effect: "Audio", lip_sync: "Video", review: "Language models",
  vision: "Language models", video_understanding: "Language models", speech_recognition: "Audio", text: "Language models",
};
const toolLink = (tool: StudioTool): StudioToolLink => ({ name: tool.name, path: `/tools/${encodeURIComponent(tool.id)}` });
const techniqueLink = (technique: StudioTechniqueRegistry["techniques"][number]): StudioToolLink => ({ name: technique.name, path: `/techniques/${encodeURIComponent(technique.id)}` });
const tag = (kind: "tools_only" | "with_model"): string => kind === "tools_only" ? "Tools only" : "Tools and a model";

/** A release arms nothing unless each required medium's confirmation is present and matches it. */
export async function readStudioTechniqueControls(db: StateDatabase, release: StudioGateRelease = STUDIO_GATE_RELEASE()): Promise<StudioTechniqueControls> {
  if (release.graphSha256 !== STUDIO_DEPENDENCY_GRAPH_SHA256()) {
    return { isRegistered: (id) => Object.hasOwn(STUDIO_INSTRUMENTS(), id), isArmed: () => false };
  }
  const confirmed = new Set<string>();
  for (const [id, instrument] of Object.entries(STUDIO_INSTRUMENTS())) {
    const entry = release.instruments[id];
    if (!entry || entry.implementationDigest === null) continue;
    const media = [...new Set(STUDIO_DEPENDENCY_GRAPH().evidence.filter((node) => node.instrument === id).flatMap((node) => node.media))];
    if (media.length === 0) continue;
    let complete = true;
    for (const medium of media) {
      const armed = entry.armed?.[medium];
      const manifestDigest = entry.controls[medium];
      if (!armed || !manifestDigest || Object.keys(instrument.labels).some((check) => !armed.checks.includes(check))) {
        complete = false;
        break;
      }
      const path = `studioChecks/${id}~${medium}/calls/${Buffer.from(armed.confirmation.callId).toString("base64url")}`;
      const value = await db.get<unknown>(path);
      if (value === null || typeof value !== "object" || Array.isArray(value)) { complete = false; break; }
      const record = value as Record<string, unknown>;
      const actor = record.actor;
      if (record.format !== "studio-check-call-v1" || record.call !== "accept" || record.callId !== armed.confirmation.callId
        || record.instrument !== id || record.medium !== medium || record.manifestDigest !== manifestDigest
        || record.recordDigest !== armed.confirmation.recordDigest || typeof record.runId !== "string" || typeof record.runDigest !== "string"
        || !Array.isArray(record.checks) || record.checks.length !== armed.checks.length
        || record.checks.some((check, index) => check !== armed.checks[index])
        || actor === null || typeof actor !== "object" || Array.isArray(actor)
        || Reflect.get(actor, "kind") !== "person" || typeof Reflect.get(actor, "accountId") !== "string") {
        complete = false;
        break;
      }
      const at = typeof record.at === "number" ? record.at : typeof record.at === "string" ? Date.parse(record.at) : NaN;
      const node = (STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[]).find((item) => item.instrument === id && item.media.includes(medium));
      // The Accept must still be the one the release arms: its run is the current verified run (control-standing.ts).
      const arming = node === undefined || !Number.isFinite(new Date(at).getTime()) ? null : await readStudioCheckArming(db, { node, medium, release });
      if (arming === null) { complete = false; break; }
    }
    if (complete) confirmed.add(id);
  }
  return {
    isRegistered: (id) => Object.hasOwn(STUDIO_INSTRUMENTS(), id),
    isArmed: (id) => confirmed.has(id),
  };
}

function usage(tool: StudioTool): string {
  const n = tool.stages.length;
  if (n === 0) return tool.sharedLibrary ? "Used in the shared library" : "Not used on a stage yet";
  return `Used on ${n} ${n === 1 ? "stage" : "stages"}${tool.sharedLibrary ? " and the shared library" : ""}`;
}
function metadata(tool: StudioTool): string {
  const where = tool.runsOn.includes("studio") && tool.runsOn.length === 1 ? "Inside the studio" : "On the studio's servers";
  return [where, tool.versionWords, ...(tool.kind !== "built_in" && tool.licence !== null ? [tool.licence.words] : [])].join(" · ");
}
function stageWords(ids: readonly (CreativeStation | "shared-library")[], stages: StudioStageRegistry): string[] {
  return ids.map((id) => id === "shared-library" ? "the shared library" : stages.byId[id].label);
}
function toolStages(tool: StudioTool, stages: StudioStageRegistry): string[] {
  return [...stageWords(tool.stages, stages), ...(tool.sharedLibrary ? ["the shared library"] : [])];
}
function commercial(tool: StudioTool): string {
  const value = tool.commercialUse;
  if (value.value === "allowed" || (value.value === "conditional" && value.met)) return "Allowed";
  if (value.value === "prohibited") return "Not allowed";
  return `Not confirmed. ${value.condition}`;
}
function sourceLine(tool: StudioTool): string | null {
  const source = tool.licence?.source;
  if (!source) return null;
  const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${source.read}T00:00:00Z`));
  return `Licence: ${source.url}, read ${date}.`;
}
/** The tools a line names exactly once, in the order the line names them: the order the page draws the anchors in. */
function linksIn(line: string, registry: StudioTechniqueRegistry): StudioLineLink[] {
  return registry.tools.tools.flatMap((tool) => {
    const first = line.indexOf(tool.name);
    return first >= 0 && first === line.lastIndexOf(tool.name) ? [{ at: first, link: { text: tool.name, path: toolLink(tool).path } }] : [];
  }).sort((a, b) => a.at - b.at).map((entry) => entry.link);
}

/** Registry values are captured once by the route factory, not read from disk per request. */
export function studioToolsView(registry: StudioTechniqueRegistry = loadStudioTechniqueRegistry()): StudioToolsView {
  return {
    title: "Tools",
    lead: "The software the studio runs on its own servers. When a tool can do the job, the studio uses it before any model.",
    tools: registry.tools.tools.map((tool) => ({ ...toolLink(tool), does: tool.does, meta: metadata(tool), used: usage(tool) })),
    techniquesTitle: "Techniques",
    techniquesLead: "Named ways of making a thing, chaining tools and models. Each says what it guarantees and how that is checked.",
    techniques: registry.techniques.map((technique) => ({ ...techniqueLink(technique), sentence: technique.sentence, tag: tag(technique.kind) })),
  };
}

export function studioToolView(id: string, options: StudioToolViewOptions = {}): StudioToolView | null {
  const registry = options.registry ?? loadStudioTechniqueRegistry();
  const tool = Object.hasOwn(registry.tools.byId, id) ? registry.tools.byId[id] : undefined;
  if (!tool) return null;
  const stages = options.stages ?? loadStudioStageRegistry();
  return {
    title: tool.name, lead: tool.does,
    facts: [
      { label: "Runs on", value: tool.runsOnWords },
      { label: "Version", value: tool.versionWords },
      ...(tool.licence === null ? [] : [{ label: "Licence", value: tool.licence.words }]),
      { label: "Commercial work", value: commercial(tool) },
    ],
    usedForTitle: "What the studio uses it for", usedFor: tool.usedFor,
    neverForTitle: "What it is never used for", neverFor: tool.neverFor,
    howItRunsTitle: "How it runs", howItRuns: tool.howItRuns,
    commandsTitle: "What the studio runs",
    commands: registry.tools.commands.filter((command) => command.tool === id).map((command) => ({
      command: command.argv.map((arg) => typeof arg === "string" ? arg : `<${arg.param}>`).join(" "), does: command.does,
    })),
    stagesTitle: "Stages that use it", stages: toolStages(tool, stages),
    techniquesTitle: "Techniques that use it",
    techniques: registry.techniques.filter((technique) => technique.steps.some((step) => step.tool === id)
      || technique.guarantees.some((guarantee) => (guarantee.checkedBy.kind === "measurement" && guarantee.checkedBy.tool === id)
        || registry.guarantees.guarantees[guarantee.id].check.includes(tool.name))).map(techniqueLink),
    detail: { licence: sourceLine(tool) },
  };
}

export function studioTechniqueView(id: string, options: StudioToolViewOptions = {}): StudioTechniqueView | null {
  const registry = options.registry ?? loadStudioTechniqueRegistry();
  const technique = Object.hasOwn(registry.byId, id) ? registry.byId[id] : undefined;
  if (!technique) return null;
  const stages = options.stages ?? loadStudioStageRegistry();
  const controls = options.controls ?? { isRegistered: () => false, isArmed: () => false };
  return {
    title: technique.name, lead: technique.sentence, tag: tag(technique.kind),
    availability: technique.implementation === null ? technique.id === "compose-the-intro" ? "This technique waits for the assembly service." : "The studio cannot use this technique yet." : null,
    stepsTitle: "How it works",
    steps: technique.steps.map((step) => {
      if (step.person) return { line: "You decide.", links: [] };
      let line = step.does;
      if (step.operationClass !== null && !/\([^)]*\)\s*$/.test(line)) {
        const labels = [...new Set(OPERATION_CLASSES[step.operationClass].serviceCapabilities.map((capability) => CATEGORY[capability]))];
        line += ` (${labels.join(" or ")})`;
      }
      const tool = step.tool === null ? undefined : registry.tools.byId[step.tool];
      if (tool && !line.includes(tool.name)) line += ` (${tool.name})`;
      return { line, links: linksIn(line, registry) };
    }),
    guaranteesTitle: "What it guarantees",
    guarantees: technique.guarantees.map((guarantee) => {
      const words = registry.guarantees.guarantees[guarantee.id];
      const line = `Checked by: ${words.check}${/[.!?]$/.test(words.check) ? "" : "."}`;
      const state = studioGuaranteeStatus(guarantee.id, guarantee.checkedBy, controls, registry.guarantees);
      return { says: words.says, check: { line, links: linksIn(line, registry) }, state, notice: state === "pending" ? PENDING : null };
    }),
    stagesTitle: "Where the studio uses it", stages: stageWords(technique.stages, stages),
    neverForTitle: "Never used for", neverFor: technique.neverFor,
  };
}
