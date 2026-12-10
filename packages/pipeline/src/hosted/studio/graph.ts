/**
 * The studio dependency graph evaluator. Phase C1 slice S5.
 *
 * Pure: it reads a StudioBindingState and the embedded graph (dependency-graph.ts). It never touches storage, the clock
 * or the network. Selectors use the grammar of contracts/studio-dependency-graph.schema.json:
 * `[series:]pattern[@qualifier][#[projection][(args)]]`. Placeholders (`{shotId}`) take the unit's or the artifact's
 * params. An unbound placeholder matches every current artifact of its type. An absent artifact resolves to an empty
 * list (pending), while an unavailable input (a qualifier with no record, a plan that does not compile) resolves to
 * `{unavailable}`, and an unavailable input makes every binding and input digest that reads it unavailable.
 */

import type { ArtifactRef, ControlMedium, EngineGate, StudioMedium, UnitKind } from "../../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import type { Json } from "../production-state.ts";
import {
 AUDIO_UNIT,
 CUT_UNIT,
 DELIVER_UNIT,
 INTENT_UNIT,
 studioDigest,
 studioSubjectKey,
 studioUnitOf,
 UNIT_KIND_STATION,
 type StudioArtifactSnapshot,
 type StudioBindingState,
 type StudioCompileFailure,
 type StudioGateBindingResult,
 type StudioResolution,
 type StudioSubject,
 type StudioUnitRef,
} from "./contract.ts";
import {
 STUDIO_DEPENDENCY_GRAPH,
 type StudioArtifactTypeNode,
 type StudioDependencyGraph,
 type StudioEvidenceNode,
 type StudioProjectionNode,
} from "./dependency-graph.ts";
import { studioProductionVoiceReads, studioScoreCueSpan } from "./production-audio.ts";
import { studioLipSyncInputDigest } from "./production-lipsync-binding.ts";
import type { StudioProductionView } from "./controller.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { studioPictureDesign } from "./shot-design-render.ts";
import type { WorkflowBinding } from "../workflow-graph.ts";

function GRAPH(): StudioDependencyGraph { return STUDIO_DEPENDENCY_GRAPH(); }

/** The production's medium: the commission's, read into the binding state. A state with none is a picture production. */
/**
 * The inputs a node binds for this production's medium. An input scoped to a medium moves no binding of another medium: a picture
 * production resolves none of an audio input, so adding one for audio leaves every picture digest as it was.
 */
export function studioBoundInputs(state: StudioBindingState, node: { readonly inputs: readonly { readonly selector: string; readonly edge: string; readonly requiredForMedium?: readonly StudioMedium[] }[] }): readonly { readonly selector: string }[] {
 const medium = studioProductionMedium(state);
 return node.inputs.filter((input) => input.edge === "binds" && (input.requiredForMedium === undefined || input.requiredForMedium.includes(medium)));
}

function studioProductionMedium(state: StudioBindingState): StudioMedium {
 return state.medium ?? "picture";
}

/** Evidence applicable to the production's medium; an absent restriction applies to both. */
export function studioEvidenceNodes(state: StudioBindingState, medium: StudioMedium = studioProductionMedium(state)): readonly StudioEvidenceNode[] {
 return GRAPH().evidence.filter((node) => node.requiredForMedium === undefined || node.requiredForMedium.includes(medium));
}

/** The evidence the production's medium does not require: picture-only nodes for a sound-only production, listed and never counted as passed. */
export function studioMediumExcludedNodes(state: StudioBindingState, medium: StudioMedium = studioProductionMedium(state)): readonly StudioEvidenceNode[] {
 if (medium === "picture") return [];
 return GRAPH().evidence.filter((node) => node.requiredForMedium !== undefined && !node.requiredForMedium.includes(medium));
}

type Params = Readonly<Record<string, string>>;
type Unavailable = { unavailable: string };
type Outcome = StudioResolution | Unavailable;
type Qualifier = "approved" | "accepted" | "locked";

/** The selector grammar of the graph schema's `inputs[].selector`. Placeholders are part of the grammar. */
const SELECTOR_SHAPE = /^(series:)?([a-z][a-z0-9-]*(?:\/(?:\{[A-Za-z]+\}|[a-z0-9-]+)|~\{[A-Za-z]+\})*)(?:@(approved|accepted|locked))?(?:#([a-z-]*)(?:\(([A-Za-z0-9_{},./-]*)\))?)?$/;
const PLACEHOLDER = /\{([A-Za-z]+)\}/g;
const FIRST_PLACEHOLDER = /\{([A-Za-z]+)\}/;

export interface StudioSelector {
 /** The selector as written, placeholders included. */
 readonly text: string;
 readonly series: boolean;
 /** The id pattern, placeholders included, for example `shot-still/{shotId}/{n}`. */
 readonly pattern: string;
 /** The artifact type, or the policy name, that the pattern starts with. */
 readonly type: string;
 readonly qualifier: Qualifier | undefined;
 /** The projection after `#`, empty for a bare argument list; undefined when the selector has no `#`. */
 readonly projection: string | undefined;
 /** The text inside the parentheses, placeholders included. */
 readonly args: string | undefined;
 /** The graph's projection key: `<type>#<projection>`, or the bare name when the selector has no `#`. */
 readonly projectionKey: string;
}

/** Parses one selector. Throws on a malformed selector: the graph is authored, so a malformed selector is a bug. */
export function parseStudioSelector(text: string): StudioSelector {
 const match = SELECTOR_SHAPE.exec(text);
 if (match === null) throw new Error(`malformed studio selector: ${text}`);
 const pattern = match[2] ?? "";
 const projection = match[4];
 const args = match[5];
 if (projection === "" && args === undefined) throw new Error(`studio selector names no projection after #: ${text}`);
 if (args === "") throw new Error(`studio selector has empty arguments: ${text}`);
 const type = pattern.split(/[/~]/)[0] ?? "";
 return {
  text,
  series: match[1] !== undefined,
  pattern,
  type,
  qualifier: match[3] as Qualifier | undefined,
  projection,
  args,
  projectionKey: projection === undefined ? type : `${type}#${projection}`,
 };
}

function boundValue(params: Params, name: string): string | undefined {
 return Object.hasOwn(params, name) ? params[name] : undefined;
}

function substitute(text: string, params: Params): string {
 return text.replace(PLACEHOLDER, (whole: string, name: string) => boundValue(params, name) ?? whole);
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Compiles an id pattern. Bound placeholders become literals; unbound ones capture one local id. */
function patternRegExp(pattern: string, params: Params): { regex: RegExp; names: string[] } {
 const names: string[] = [];
 let source = "^";
 let last = 0;
 for (const match of pattern.matchAll(PLACEHOLDER)) {
  const at = match.index ?? 0;
  const name = match[1] ?? "";
  source += escapeRegExp(pattern.slice(last, at));
  const value = boundValue(params, name);
  if (value === undefined) {
   names.push(name);
   source += "([^/~]+)";
  } else {
   source += escapeRegExp(value);
  }
  last = at + match[0].length;
 }
 source += `${escapeRegExp(pattern.slice(last))}$`;
 return { regex: new RegExp(source), names };
}

function artifactTypeNode(type: string): StudioArtifactTypeNode | undefined {
 return Object.hasOwn(GRAPH().artifactTypes, type) ? GRAPH().artifactTypes[type] : undefined;
}

function projectionNode(key: string): StudioProjectionNode | undefined {
 return Object.hasOwn(GRAPH().projections, key) ? GRAPH().projections[key] : undefined;
}

/** The params a local artifact id binds for the given type, or null when the id matches none of the type's patterns. */
export function matchStudioArtifactId(type: string, artifactId: string): Record<string, string> | null {
 const node = artifactTypeNode(type);
 if (node === undefined) return null;
 for (const idPattern of node.idPatterns) {
  const { regex, names } = patternRegExp(idPattern, {});
  const found = regex.exec(artifactId);
  if (found === null) continue;
  const params: Record<string, string> = {};
  names.forEach((name, index) => {
   params[name] = found[index + 1] ?? "";
  });
  return params;
 }
 return null;
}

/** The artifact type an id belongs to, with the params it binds. */
function artifactTypeOf(artifactId: string): { type: string; node: StudioArtifactTypeNode; params: Record<string, string> } | undefined {
 for (const type of Object.keys(GRAPH().artifactTypes)) {
  const node = artifactTypeNode(type);
  const params = matchStudioArtifactId(type, artifactId);
  if (node !== undefined && params !== null) return { type, node, params };
 }
 return undefined;
}

const unavailable = (reason: string): Unavailable => ({ unavailable: reason });

function sortEntries<T extends { id: string }>(entries: T[]): T[] {
 return entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

function sortResolutions(resolutions: readonly StudioResolution[]): StudioResolution[] {
 return [...resolutions].sort((a, b) => (a.selector < b.selector ? -1 : a.selector > b.selector ? 1 : 0));
}

function resolutionJson(resolution: StudioResolution): Json {
 return { selector: resolution.selector, entries: resolution.entries.map((entry) => ({ id: entry.id, digest: entry.digest })) };
}

function field(value: Json | null | undefined, key: string): Json | undefined {
 if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) return undefined;
 return Object.hasOwn(value, key) ? value[key] : undefined;
}

function items(value: Json | undefined): Json[] {
 return Array.isArray(value) ? value : [];
}

function strings(value: Json | undefined): string[] {
 return items(value).filter((item): item is string => typeof item === "string");
}

function planUnavailable(failures: readonly StudioCompileFailure[]): string {
 return `production-plan does not compile: ${failures.map((failure) => `${failure.artifactId ?? "plan"} ${failure.field}: ${failure.reason}`).join("; ")}`;
}

/** The single artifact a projection argument names. Unbound placeholders make the argument name no single artifact. */
function projectionArgument(parsed: StudioSelector, params: Params): { artifactId: string } | Unavailable {
 if (parsed.args === undefined) return unavailable(`${parsed.projectionKey} needs an argument`);
 const argument = parseStudioSelector(parsed.args);
 if (argument.series || argument.qualifier !== undefined || argument.projection !== undefined) {
  return unavailable(`${parsed.projectionKey}(${parsed.args}) takes a plain artifact id`);
 }
 const artifactId = substitute(argument.pattern, params);
 if (artifactId.includes("{")) return unavailable(`${parsed.projectionKey}(${parsed.args}) names no single artifact until its placeholders are bound`);
 return { artifactId };
}

/** cast#present(X): the cast members whose id X's performance lists as present. */
function castPresent(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 const characters = field(field(state.artifacts.get(argument.artifactId)?.content, "performance"), "characters");
 const present = new Set(field(characters, "kind") === "present" ? strings(field(characters, "ids")) : []);
 const members = items(field(state.artifacts.get("cast")?.content, "members"));
 const entries: { id: string; digest: string }[] = [];
 for (const member of members) {
  const id = field(member, "id");
  if (typeof id === "string" && present.has(id)) entries.push({ id, digest: studioDigest(member) });
 }
 return { selector: text, entries: sortEntries(entries) };
}

/** canon#refs(X): the canon entries whose key X references. An unknown key makes the resolution unavailable. */
function canonRefs(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 const keys = [...new Set(strings(field(state.artifacts.get(argument.artifactId)?.content, "canonKeys")))];
 const canonEntries = items(field(state.artifacts.get("canon")?.content, "entries"));
 const entries: { id: string; digest: string }[] = [];
 for (const key of keys) {
  const entry = canonEntries.find((candidate) => field(candidate, "key") === key);
  if (entry === undefined) return unavailable(`canon key ${key} is not in the canon document`);
  entries.push({ id: key, digest: studioDigest(entry) });
 }
 return { selector: text, entries: sortEntries(entries) };
}

/** voice-direction#cues(X): the plan's narration cues placed on X's shot. Unavailable while the plan does not compile. */
function narrationCues(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 if (!state.plan.ok) return unavailable(planUnavailable(state.plan.failures));
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 const shotId = matchStudioArtifactId("shot-contract", argument.artifactId)?.shotId;
 if (shotId === undefined) return unavailable(`voice-direction#cues names ${argument.artifactId}, which is not a shot contract`);
 const entries = state.plan.plan.narration
  .filter((cue) => cue.placement.shotId === shotId)
  .map((cue) => ({ id: cue.id, digest: studioDigest(cue) }));
 return { selector: text, entries: sortEntries(entries) };
}

/** A single line from the source document, selected by its line id rather than by the document's digest. */
function documentLine(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string, idField: string): Outcome {
 if (parsed.args === undefined) return unavailable(`${parsed.projectionKey} needs a line id`);
 const lineId = substitute(parsed.args, params);
 if (lineId.includes("{")) return unavailable(`${parsed.projectionKey}(${parsed.args}) names no single line until its placeholders are bound`);
 if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(lineId)) return unavailable(`${parsed.projectionKey} needs a valid line id`);
 const lines = items(field(state.artifacts.get(parsed.type)?.content, "lines"));
 const line = lines.find((candidate) => field(candidate, idField) === lineId);
 return { selector: text, entries: line === undefined ? [] : [{ id: lineId, digest: studioDigest(line) }] };
}

/** constraints#picture: the digest of the picture format, aspect, resolution and fps. */
function pictureFormat(state: StudioBindingState, _parsed: StudioSelector, _params: Params, text: string): Outcome {
 const constraints = state.artifacts.get("constraints");
 if (constraints === undefined) return { selector: text, entries: [] };
 const timebase = field(constraints.content, "timebase");
 const aspect = field(timebase, "aspect");
 const resolution = field(timebase, "resolution");
 const fps = field(timebase, "fps");
 if (aspect === undefined || resolution === undefined || fps === undefined) {
  return unavailable("constraints has no picture timebase (aspect, resolution and fps)");
 }
 return { selector: text, entries: [{ id: "constraints", digest: studioDigest({ aspect, resolution, fps }) }] };
}

/** One field of a document as a single entry: the document's id and the digest of the field, null when either is absent. */
function documentField(state: StudioBindingState, document: string, key: string, text: string): Outcome {
 const snapshot = state.artifacts.get(document);
 const value = snapshot === undefined ? undefined : field(snapshot.content, key);
 return { selector: text, entries: [{ id: document, digest: value === undefined ? null : studioDigest(value) }] };
}

/** The placement and normalized effective content, independent of which layer holds each entry. */
function sharedLayers(state: StudioBindingState, _parsed: StudioSelector, _params: Params, text: string): Outcome {
 const layers = state.layers;
 const placement = layers === undefined ? null : {
  productionId: layers.placement.productionId, projectId: layers.placement.projectId,
  chain: layers.placement.chain, seriesId: layers.placement.seriesId,
 };
 const documents = layers === undefined ? [] : [...layers.sources].map(([artifactId, entries]) => ({
  artifactId,
  digest: state.artifacts.get(artifactId)?.digest ?? null,
  keys: entries.some((item) => item.keys === "whole") ? "whole" : [...new Set(entries.flatMap((item) => item.keys === "whole" ? [] : item.keys))].sort(),
 })).sort((a, b) => a.artifactId.localeCompare(b.artifactId));
 return { selector: text, entries: [{ id: "shared-layers", digest: studioDigest({ placement, documents, available: layers?.sourceSnapshots !== undefined }) }] };
}

function acceptedTake(state: StudioBindingState, shotId: string): { id: string; digest: string } | Unavailable {
 const entry = state.qualified?.get("accepted")?.get(`shot/${shotId}`);
 if (entry === undefined) return unavailable(`@accepted for shot/${shotId}: no entry`);
 if ("unavailable" in entry) return unavailable(`@accepted for shot/${shotId}: ${entry.unavailable}`);
 return { id: entry.artifactId, digest: entry.digest };
}

function passageTakes(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 if (matchStudioArtifactId("passage", argument.artifactId) === null) return unavailable(`${parsed.projectionKey} needs a passage id`);
 const passage = state.artifacts.get(argument.artifactId);
 if (passage === undefined) return { selector: text, entries: [] };
 const entries: { id: string; digest: string }[] = [];
 for (const shotId of strings(field(passage.content, "segments"))) {
  const take = acceptedTake(state, shotId);
  if ("unavailable" in take) return take;
  entries.push(take);
 }
 return { selector: text, entries: sortEntries(entries) };
}

function passagePrevious(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 const shotId = matchStudioArtifactId("shot-contract", argument.artifactId)?.shotId;
 if (shotId === undefined) return unavailable(`${parsed.projectionKey} needs a shot contract`);
 const passages = [...state.artifacts.values()].filter((item) => item.type === "passage"
  && field(item.content, "construction") === "stitched" && strings(field(item.content, "segments")).includes(shotId));
 if (passages.length > 1) return unavailable(`shot ${shotId} belongs to more than one stitched passage`);
 const segments = strings(field(passages[0]?.content, "segments"));
 const position = segments.indexOf(shotId);
 if (position < 1) return { selector: text, entries: [] };
 const take = acceptedTake(state, segments[position - 1]!);
 return "unavailable" in take ? take : { selector: text, entries: [take] };
}

/**
 * The current revision of each artifact a selector's pattern matches. A gate that compares an artifact by its revision (a delivery
 * manifest records the revision of each master specification) binds the revision as well as the content, since a write can raise a
 * revision and leave the digest as it was. A revision is a number, so each entry's digest is the digest of that number.
 */
function artifactRevisions(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const resolved = resolveArtifactSelector(state, parsed, params, text);
 if ("unavailable" in resolved) return resolved;
 return { selector: text, entries: resolved.entries.map(({ id }) => ({ id, digest: studioDigest({ revision: state.artifacts.get(id)?.revision ?? null }) })) };
}

/** The current revision of the artifact the cut's locked edit decision names. */
function lockedEditRevision(state: StudioBindingState, _parsed: StudioSelector, _params: Params, text: string): Outcome {
 const locked = state.qualified?.get("locked")?.get(CUT_UNIT.id);
 if (locked === undefined) return unavailable(`${text}: the locked edit decision is not available`);
 if ("unavailable" in locked) return unavailable(`${text}: ${locked.unavailable}`);
 const current = state.artifacts.get(locked.artifactId);
 if (current === undefined) return unavailable(`${text}: ${locked.artifactId} has no current revision`);
 return { selector: text, entries: [{ id: locked.artifactId, digest: studioDigest({ revision: current.revision }) }] };
}

/**
 * production-plan#voice-lines: each line the plan voices, by id, with whether it is narration and its words. The audio technical
 * gate's voice check requires a take of each narration line and measures each take against its line's words, so the gate binds
 * these and nothing else of the plan: a shot added, or a frame count moved, leaves the entries as they were. Unavailable while the
 * plan does not compile or its lines do not read.
 */
function voiceLines(state: StudioBindingState, _parsed: StudioSelector, _params: Params, text: string): Outcome {
 // A sound-only production voices nothing itself: every voice in it is a recording, which the recording plan binds.
 if (studioProductionMedium(state) === "audio") return { selector: text, entries: [] };
 if (!state.plan.ok) return unavailable(planUnavailable(state.plan.failures));
 try {
  return { selector: text, entries: sortEntries(studioProductionVoiceReads(state.plan.plan).map((read) => ({ id: read.id, digest: studioDigest(read) }))) };
 } catch (error) {
  return unavailable(`${text}: ${error instanceof Error ? error.message : "the lines the plan voices cannot be read"}`);
 }
}

/** One named study's revision, bound independently of its bytes. */
function studyRevision(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 if (matchStudioArtifactId("board-study", argument.artifactId) === null) return unavailable(`${parsed.projectionKey} needs a board study`);
 const study = state.artifacts.get(argument.artifactId);
 return { selector: text, entries: study === undefined ? [] : [{ id: study.artifactId, digest: studioDigest({ revision: study.revision }) }] };
}

/** Reader-specific element data, shared with the picture request. */
function shotDesign(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string, reader: "board-study" | "shot-still" | "take"): Outcome {
 const argument = projectionArgument(parsed, params);
 if ("unavailable" in argument) return argument;
 const shotId = matchStudioArtifactId("shot-contract", argument.artifactId)?.shotId;
 if (shotId === undefined) return unavailable(`${parsed.projectionKey} needs a shot contract`);
 const design = studioPictureDesign(state, shotId, reader);
 if (!design.ok) return unavailable(design.reason);
 const entries = design.elements.map((item) => ({ id: `${shotId}#${item.element}`, digest: studioDigest(item) }));
 return { selector: text, entries: entries.length === 0 ? [{ id: `${shotId}#none`, digest: studioDigest(null) }] : sortEntries(entries) };
}
const PROJECTION_HANDLERS: Readonly<Record<string, (state: StudioBindingState, parsed: StudioSelector, params: Params, text: string) => Outcome>> = {
 "production-plan#shared-layers": sharedLayers,
 "cast#present": castPresent,
 "passage#takes": passageTakes,
 "board-study#revision": studyRevision,
 "shot-contract#design-for-board-study": (state, parsed, params, text) => shotDesign(state, parsed, params, text, "board-study"),
 "shot-contract#design-for-shot-still": (state, parsed, params, text) => shotDesign(state, parsed, params, text, "shot-still"),
 "shot-contract#design-for-take": (state, parsed, params, text) => shotDesign(state, parsed, params, text, "take"),
 "passage#previous": passagePrevious,
 "canon#refs": canonRefs,
 "voice-direction#cues": narrationCues,
 "script#line": (state, parsed, params, text) => documentLine(state, parsed, params, text, "id"),
 "voice-direction#line": (state, parsed, params, text) => documentLine(state, parsed, params, text, "lineId"),
 "constraints#picture": pictureFormat,
 "constraints#prohibitions": (state, _parsed, _params, text) => documentField(state, "constraints", "prohibitions", text),
 "direction-book#shot-defaults": (state, _parsed, _params, text) => documentField(state, "direction-book", "shotDefaults", text),
 "master-spec#revision": artifactRevisions,
 "edit-decision#locked-revision": lockedEditRevision,
 "production-plan#voice-lines": voiceLines,
};

/** Every artifact id of the type the selector may match: the current revisions, plus the compiled shot contracts. */
function candidateArtifactIds(state: StudioBindingState, type: string): string[] {
 const ids = new Set<string>();
 for (const [id, snapshot] of state.artifacts) {
  if (snapshot.type === type) ids.add(id);
 }
 if (type === "shot-contract") {
  for (const shotId of state.shotContracts.keys()) ids.add(`shot-contract/${shotId}`);
 }
 return [...ids].sort();
}

function selectorMatchesArtifact(type: string, pattern: string, artifactId: string): boolean {
 if (matchStudioArtifactId(type, artifactId) === null) return false;
 if (pattern === type) return true;
 return patternRegExp(pattern, {}).regex.test(artifactId);
}

/** The digest an artifact contributes to a resolution. A shot contract contributes its compiled digest (L5). */
function currentDigest(state: StudioBindingState, type: string, artifactId: string): { digest: string } | Unavailable {
 if (type === "shot-contract") {
  const shotId = matchStudioArtifactId(type, artifactId)?.shotId ?? "";
  const compiled = state.shotContracts.get(shotId);
  if (compiled === undefined) return unavailable(`${artifactId} has no compiled contract`);
  if ("unavailable" in compiled) return unavailable(`${artifactId} does not compile: ${compiled.unavailable}`);
  return { digest: compiled.digest };
 }
 const snapshot: StudioArtifactSnapshot | undefined = state.artifacts.get(artifactId);
 if (snapshot === undefined) return unavailable(`${artifactId} has no current revision`);
 return { digest: snapshot.digest };
}

/** The stored source of a resolution entry. A shot contract contributes its compiled digest (L5). */
export function studioEntrySnapshot(state: StudioBindingState, entry: { readonly id: string; readonly digest: string | null }): StudioArtifactSnapshot | undefined {
 if (entry.digest === null) return undefined;
 const stored = state.artifacts.get(entry.id);
 if (stored === undefined) return undefined;
 if (stored.digest === entry.digest) return stored;
 if (stored.type !== "shot-contract") return undefined;
 const compiled = state.shotContracts.get(matchStudioArtifactId("shot-contract", entry.id)?.shotId ?? "");
 return compiled !== undefined && !("unavailable" in compiled) && compiled.digest === entry.digest ? stored : undefined;
}

/** An artifact-sourced selector: the current revisions of the type's artifacts that its pattern matches. */
function resolveArtifactSelector(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 if (artifactTypeNode(parsed.type) === undefined) return unavailable(`${parsed.type} is not an artifact type`);
 if (parsed.type === "production-plan") {
  if (studioProductionMedium(state) === "audio") {
   if (!state.audioPlan?.ok) return unavailable(planUnavailable(state.audioPlan?.failures ?? []));
   return { selector: text, entries: [{ id: "production-plan", digest: state.audioPlan.digest }] };
  }
  if (!state.plan.ok) return unavailable(planUnavailable(state.plan.failures));
  return { selector: text, entries: [{ id: "production-plan", digest: state.plan.digest }] };
 }
 const pattern = substitute(parsed.pattern, params);
 const reasons: string[] = [];
 const entries: { id: string; digest: string }[] = [];
 for (const artifactId of candidateArtifactIds(state, parsed.type)) {
  if (!selectorMatchesArtifact(parsed.type, pattern, artifactId)) continue;
  const outcome = currentDigest(state, parsed.type, artifactId);
  if ("unavailable" in outcome) reasons.push(`${artifactId}: ${outcome.unavailable}`);
  else entries.push({ id: artifactId, digest: outcome.digest });
 }
 if (reasons.length > 0) return unavailable(reasons.join("; "));
 return { selector: text, entries: sortEntries(entries) };
}

/** The unit kinds with one unit, which a qualified selector without a placeholder names by its fixed id. */
const FIXED_UNIT_ID: Partial<Record<UnitKind, string>> = {
 intent: INTENT_UNIT.id,
 audio: AUDIO_UNIT.id,
 cut: CUT_UNIT.id,
 deliver: DELIVER_UNIT.id,
};

/**
 * A qualified selector (L20) resolves from the qualified table. The unit is named by the type's first placeholder, is the
 * kind's fixed id when the type has no placeholder, and is every unit of the kind for a bare selector of a per-shot kind.
 * Any unavailable unit makes the resolution unavailable, and each reason names the qualifier and the unit.
 */
function resolveQualified(state: StudioBindingState, parsed: StudioSelector, qualifier: Qualifier, params: Params, text: string): Outcome {
 const resolving = Object.hasOwn(GRAPH().qualifiers, qualifier) ? GRAPH().qualifiers[qualifier]?.resolvedBy.find((entry) => entry.artifactType === parsed.type) : undefined;
 if (resolving === undefined) return unavailable(`@${qualifier} of ${parsed.type}: no resolving gate`);
 const kind = resolving.unitKind as UnitKind;
 const named = FIRST_PLACEHOLDER.exec(parsed.pattern)?.[1];
 const fixed = FIXED_UNIT_ID[kind];
 let label: string;
 let units: string[];
 if (named !== undefined) {
  const value = boundValue(params, named);
  if (value === undefined) return unavailable(`@${qualifier} of ${parsed.type} names no unit: {${named}} is unbound`);
  label = `${kind}/${value}`;
  units = [label];
 } else if (fixed !== undefined) {
  label = fixed;
  units = [fixed];
 } else {
  label = `every ${kind} unit`;
  units = [...(state.qualified?.get(qualifier)?.keys() ?? [])].filter((id) => studioUnitOf(id)?.kind === kind).sort();
 }
 const byUnit = state.qualified?.get(qualifier);
 if (byUnit === undefined) return unavailable(`@${qualifier} for ${label}: the binding state holds no @${qualifier} entries`);
 const entries: { id: string; digest: string }[] = [];
 const reasons: string[] = [];
 for (const unit of units) {
  const entry = byUnit.get(unit);
  if (entry === undefined) reasons.push(`@${qualifier} for ${unit}: no entry`);
  else if ("unavailable" in entry) reasons.push(`@${qualifier} for ${unit}: ${entry.unavailable}`);
  else entries.push({ id: entry.artifactId, digest: entry.digest });
 }
 if (reasons.length > 0) return unavailable(reasons.join("; "));
 return { selector: text, entries: sortEntries(entries) };
}

/**
 * A series selector (L95) resolves against the series the production's own series-state names, never against the production's
 * artifacts. A production with no episode state has no series, so every series selector resolves to the empty list. A
 * qualifier or a projection on a series selector is unavailable. A literal id names that one artifact (series:series-state is
 * the bible alone); a pattern with a placeholder resolves like any artifact selector (series:series-state/{episodeNumber} is
 * every lock).
 */
function resolveSeriesSelector(state: StudioBindingState, parsed: StudioSelector, params: Params, text: string): Outcome {
 if (parsed.qualifier !== undefined || parsed.projection !== undefined) {
  return unavailable(`${text}: a series selector takes a plain pattern, with no qualifier or projection`);
 }
 if (state.series === undefined || state.series === null) return { selector: text, entries: [] };
 const { artifacts } = state.series;
 if (parsed.pattern.includes("{")) return resolveArtifactSelector({ ...state, artifacts }, parsed, params, text);
 const artifact = artifacts.get(parsed.pattern);
 const entries = artifact === undefined || artifact.type !== parsed.type ? [] : [{ id: artifact.artifactId, digest: artifact.digest }];
 return { selector: text, entries };
}

/**
 * Resolves one selector against the binding state. Params substitute the selector's placeholders. The result's
 * `selector` is the substituted text. A series selector resolves against the series the production's series-state names (L95).
 * A qualifier (`@approved`, `@accepted`, `@locked`) is resolved from the qualified table, and is unavailable where the table
 * holds no entry for its unit. A policy or release slot is unavailable as a resolution: studioGateBinding reads it from the
 * gate record or the release (L3, L19).
 */
export function resolveStudioSelector(
 state: StudioBindingState,
 selector: string,
 params: Readonly<Record<string, string>>,
): StudioResolution | { unavailable: string } {
 const parsed = parseStudioSelector(selector);
 const text = substitute(selector, params);
 if (parsed.series) return resolveSeriesSelector(state, parsed, params, text);
 const projection = projectionNode(parsed.projectionKey);
 if (parsed.projection !== undefined && projection === undefined) {
  return unavailable(`${parsed.projectionKey} is not a declared projection`);
 }
 if (projection !== undefined && projection.source !== "artifact" && projection.source !== "binding") {
  const home = projection.source === "policy" ? "the gate record (L3)" : "the release the process runs (L19)";
  return unavailable(`${parsed.projectionKey} is a ${projection.source} slot, which studioGateBinding reads from ${home}`);
 }
 if (parsed.qualifier !== undefined) return resolveQualified(state, parsed, parsed.qualifier, params, text);
 if (parsed.projection !== undefined) {
  const handler = Object.hasOwn(PROJECTION_HANDLERS, parsed.projectionKey) ? PROJECTION_HANDLERS[parsed.projectionKey] : undefined;
  if (handler === undefined) return unavailable(`no resolver for projection ${parsed.projectionKey}`);
  return handler(state, parsed, params, text);
 }
 return resolveArtifactSelector(state, parsed, params, text);
}

type InstrumentRelease = StudioGateRelease["instruments"][string];
type ReleaseSlots = { readonly implementationDigest: string; readonly controlDigest: string };

const NO_RELEASE = "no release value: the process supplies the release it runs";

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A bind selector whose projection is a policy or release slot. studioGateBinding reads slots, never as inputs (L21). */
function isSlot(selector: string): boolean {
 const source = projectionNode(parseStudioSelector(selector).projectionKey)?.source;
 return source === "policy" || source === "release";
}

/**
 * The release slots of a gate (L19), over its non-human evidence nodes. The implementation slot digests each instrument's
 * implementation digest, sorted by instrument. The control slot digests each judged medium of each node, sorted by
 * instrument then medium; a judged medium the release holds no digest for contributes null. An instrument the release
 * does not name makes the slots unavailable, and the reason names it.
 */
function releaseSlots(release: StudioGateRelease, nodes: readonly StudioEvidenceNode[], authority?: "instrument" | "agent" | "human", cost?: "free" | "judged"): ReleaseSlots | { readonly unavailable: string[] } {
 const judging = nodes.filter((node) => node.authority !== "human");
 const entries = new Map<string, InstrumentRelease>();
 const missing: string[] = [];
 for (const instrument of [...new Set(judging.map((node) => node.instrument))].sort(byText)) {
  const entry = Object.hasOwn(release.instruments, instrument) ? release.instruments[instrument] : undefined;
  if (entry === undefined) missing.push(instrument);
  else entries.set(instrument, entry);
 }
 if (missing.length > 0) return { unavailable: missing.map((instrument) => `release has no entry for instrument ${instrument}`) };

 const implementation = [...entries]
  .sort(([a], [b]) => byText(a, b))
  .map(([instrument, entry]) => ({ instrument, implementationDigest: entry.implementationDigest }));
 const controls = new Map<string, { instrument: string; medium: ControlMedium; controlDigest: string | null; armingDigest?: string }>();
 for (const node of judging) {
  for (const medium of node.media) {
   const key = `${node.instrument}/${medium}`;
   if (controls.has(key)) continue;
   const entry = entries.get(node.instrument);
   const arming = entry?.armed?.[medium];
   controls.set(key, {
    instrument: node.instrument, medium, controlDigest: entry?.controls[medium] ?? null,
    ...(arming === undefined ? {} : { armingDigest: studioDigest(arming) })
   });
  }
 }
 const controlSlot = [...controls.values()].sort((a, b) => byText(a.instrument, b.instrument) || byText(a.medium, b.medium));
 return authority === undefined || authority === "human"
  ? { implementationDigest: studioDigest(implementation), controlDigest: studioDigest(controlSlot) }
  : { implementationDigest: studioDigest({ authority, ...(cost === undefined ? {} : { cost }), entries: implementation }), controlDigest: studioDigest({ authority, ...(cost === undefined ? {} : { cost }), entries: controlSlot }) };
}

/**
 * The binding of one gate for one unit (02 section 8.1, L3, L4, L11, L19). The nodes are the evidence nodes of the unit kind
 * and gate, in graph order. The rubric and config come from the gate record of (UNIT_KIND_STATION[unit.kind], unit.kind,
 * gate). The implementation and control slots come from the release the process runs. Slots are not inputs: a membership
 * moves no binding, and a release moves only the slots it names.
 */
export function studioGateBinding(state: StudioBindingState, unit: StudioUnitRef, gate: EngineGate, authority?: "instrument" | "agent" | "human", group?: { readonly cost: "free" | "judged"; readonly instruments: readonly string[] }): StudioGateBindingResult {
 const nodes = studioEvidenceNodes(state).filter((node) => node.unitKind === unit.kind && node.gate === gate);
 if (nodes.length === 0) return { ok: false, reasons: [`no evidence node for ${unit.kind} gate ${gate}`] };
 const station = UNIT_KIND_STATION[unit.kind];
 const record = state.policy.gates.find((item) => item.station === station && item.unitKind === unit.kind && item.gate === gate);
 if (record === undefined) return { ok: false, reasons: [`no policy record for ${station} ${unit.kind} ${gate}`] };
 // Sound's greenlight is the plan decision. The shared evidence node also binds the picture board, which must not
 // enter the sound gate's currency: the recorded plan decision and the displayed decision then disagree.
 const audioGreenlight = studioProductionMedium(state) === "audio" && unit.kind === "intent" && gate === "greenlight";
 const audioDecision = audioGreenlight ? GRAPH().decisions.find((item) => item.stage === "plan" && item.subject === "production" && item.gate === gate) : undefined;
 if (audioGreenlight && audioDecision === undefined) return { ok: false, reasons: ["no plan decision node for the audio greenlight"] };

 const reasons = new Set<string>();
 const inputs = new Map<string, StudioResolution>();
 const firstResolutions: StudioResolution[] = [];
 for (const node of nodes) {
  const binds = studioBoundInputs(state, audioDecision !== undefined && node.authority === "human" ? audioDecision : node).map((input) => input.selector);
  const first = binds[0];
  if (first === undefined) {
   reasons.add(`${node.instrument} declares no binds input`);
   continue;
  }
  for (const raw of binds) {
   if (isSlot(raw)) continue;
   const outcome = resolveStudioSelector(state, raw, unit.params);
   if ("unavailable" in outcome) reasons.add(`${substitute(raw, unit.params)}: ${outcome.unavailable}`);
   else inputs.set(substitute(raw, unit.params), outcome);
  }
  const judged = resolveStudioSelector(state, first, unit.params);
  if ("unavailable" in judged) reasons.add(`${substitute(first, unit.params)}: ${judged.unavailable}`);
  else firstResolutions.push(judged);
 }

 const slotNodes = authority === undefined ? nodes : nodes.filter((node) => node.authority === authority && (group === undefined || group.instruments.includes(node.instrument)));
 const slots: ReleaseSlots | { readonly unavailable: string[] } = state.release === null ? { unavailable: [NO_RELEASE] } : releaseSlots(state.release, slotNodes, authority, group?.cost);
 if ("unavailable" in slots) for (const reason of slots.unavailable) reasons.add(reason);
 if (reasons.size > 0 || "unavailable" in slots) return { ok: false, reasons: [...reasons] };

 const resolutions = sortResolutions([...inputs.values()]);
 const binding: WorkflowBinding = {
  artifactDigest: studioDigest(firstResolutions.map(resolutionJson)),
  inputDigest: studioDigest(resolutions.map(resolutionJson)),
  rubricDigest: record.rubricDigest,
  configDigest: record.configDigest,
  controlDigest: slots.controlDigest,
  implementationDigest: slots.implementationDigest,
 };
 return { ok: true, binding, resolutions };
}

/**
 * The binding of one decision (L22, 02 section 8): the graph's decision node for the stage and subject, read over its
 * binding inputs with the subject's params. The rubric and config come from the policy record of the node's gate at the
 * subject's unit kind. A human decision reads no release slot, so both slot digests are the digest of the empty list.
 */
export function studioDecisionBinding(state: StudioBindingState, stage: string, subject: StudioSubject): StudioGateBindingResult {
 const node = GRAPH().decisions.find((item) => item.stage === stage && item.subject === subject.kind);
 if (node === undefined) return { ok: false, reasons: [`no decision node for stage ${stage} on ${subject.kind}`] };
 const params: Params = subject.kind === "shot" ? { shotId: subject.shotId } : {};
 const kind = subject.kind === "shot" ? "shot" : studioEvidenceNodes(state).find((item) => item.gate === node.gate)?.unitKind;
 if (kind === undefined) return { ok: false, reasons: [`no unit kind for decision gate ${node.gate}`] };
 const unitKind = kind as UnitKind;
 const station = UNIT_KIND_STATION[unitKind];
 const record = state.policy.gates.find((item) => item.station === station && item.unitKind === unitKind && item.gate === node.gate);
 if (record === undefined) return { ok: false, reasons: [`no policy record for ${station} ${unitKind} ${node.gate}`] };

 const reasons = new Set<string>();
 const inputs = new Map<string, StudioResolution>();
 const binds = studioBoundInputs(state, node).map((input) => input.selector);
 for (const raw of binds) {
  const outcome = resolveStudioSelector(state, raw, params);
  if ("unavailable" in outcome) reasons.add(`${substitute(raw, params)}: ${outcome.unavailable}`);
  else inputs.set(substitute(raw, params), outcome);
 }
 if (reasons.size > 0) return { ok: false, reasons: [...reasons] };

 const resolutions = sortResolutions([...inputs.values()]);
 const first = binds[0];
 const judged = first === undefined ? undefined : inputs.get(substitute(first, params));
 const binding: WorkflowBinding = {
  artifactDigest: studioDigest(judged === undefined ? [] : [resolutionJson(judged)]),
  inputDigest: studioDigest(resolutions.map(resolutionJson)),
  rubricDigest: record.rubricDigest,
  configDigest: record.configDigest,
  controlDigest: studioDigest([]),
  implementationDigest: studioDigest([]),
 };
 return { ok: true, binding, resolutions };
}

/**
 * The live binding a recorded human decision is judged current against: the binding it was recorded under. A round opens its
 * version on the gate the human stage decides (rounds.ts), so a decision on the board, plan or listening review is read back
 * through that same gate binding; the cut lock, the package (Release) and an escalation are recorded on the decision node's own
 * binding (rounds.ts liveRoundInputs), so they are read back through studioDecisionBinding.
 */
export function studioRecordedDecisionBinding(state: StudioBindingState, stage: string, subject: StudioSubject): StudioGateBindingResult {
 if (subject.kind === "production") {
  if (stage === "board" || stage === "plan") return studioGateBinding(state, INTENT_UNIT, "greenlight");
  if (stage === "screening") return studioGateBinding(state, INTENT_UNIT, "screening");
 }
 return studioDecisionBinding(state, stage, subject);
}

// Inputs introduced after the pre-design graph. Only an undesigned shot can use its older input identity.
const LEGACY_SHOT_INPUTS: Readonly<Record<string, readonly string[]>> = {
 "board-study": ["shot-contract#design-for-board-study(shot-contract/{shotId})"],
 "shot-still": ["board-study/{shotId}", "board-study#revision(board-study/{shotId})", "shot-contract#design-for-shot-still(shot-contract/{shotId})"],
 take: ["shot-contract#design-for-take(shot-contract/{shotId})"],
};

type StudioInputDigests = { ok: true; digest: string; legacyDigest: string | null } | { ok: false; reasons: string[] };

function artifactInputDigests(state: StudioBindingState, artifactId: string, includeLegacy: boolean): StudioInputDigests {
 const found = artifactTypeOf(artifactId);
 if (found === undefined) return { ok: false, reasons: [`no artifact type matches ${artifactId}`] };
 const reasons: string[] = [];
 const resolutions: StudioResolution[] = [];
 const removed = includeLegacy ? LEGACY_SHOT_INPUTS[found.type] : undefined;
 const legacyResolutions: StudioResolution[] | null = removed === undefined ? null : [];
 let seen = 0;
 let designIsNone = false;
 let duplicate = false;
 for (const input of found.node.inputs) {
  if (input.requiredForMedium !== undefined && !input.requiredForMedium.includes(studioProductionMedium(state))) continue;
  const outcome = resolveStudioSelector(state, input.selector, found.params);
  if ("unavailable" in outcome) {
   reasons.push(`${substitute(input.selector, found.params)}: ${outcome.unavailable}`);
   continue;
  }
  resolutions.push(outcome);
  if (removed === undefined || legacyResolutions === null) continue;
  const index = removed.indexOf(input.selector);
  if (index < 0) {
   legacyResolutions.push(outcome);
   continue;
  }
  const bit = 1 << index;
  if ((seen & bit) !== 0) duplicate = true;
  seen |= bit;
  if (input.selector.startsWith("shot-contract#design-for-")) {
   const entry = outcome.entries[0];
   designIsNone = outcome.entries.length === 1 && entry !== undefined && entry.id === `${found.params.shotId}#none`
    && entry.digest === studioDigest(null);
  }
 }
 if (reasons.length > 0) return { ok: false, reasons };
 const digest = studioDigest(sortResolutions(resolutions).map(resolutionJson));
 // A music take is bound to the measured span of its cue as well as to the plan: a replacement animatic that moves the cue moves the digest.
 const span = studioScoreCueSpan(state, artifactId);
 if (span === "held") return { ok: false, reasons: ["the music cue waits for the animatic's timing"] };
 const legacyDigest = removed !== undefined && legacyResolutions !== null && !duplicate && designIsNone && seen === (1 << removed.length) - 1
  ? studioDigest(sortResolutions(legacyResolutions).map(resolutionJson)) : null;
 return { ok: true, digest: span === null ? digest : studioDigest({ inputs: digest, cue: span }), legacyDigest };
}

/** Current inputs and, for an undesigned legacy shot, the corresponding pre-design digest. */
export function studioArtifactInputDigests(state: StudioBindingState, artifactId: string): StudioInputDigests {
 return artifactInputDigests(state, artifactId, true);
}

/** The v2 digest to record or admit for an artifact's declared inputs. */
export function studioArtifactInputDigest(
 state: StudioBindingState,
 artifactId: string,
): { ok: true; digest: string } | { ok: false; reasons: string[] } {
 const computed = artifactInputDigests(state, artifactId, false);
 return computed.ok ? { ok: true, digest: computed.digest } : computed;
}

/** Whether any of the artifact's declared graph inputs applies in this production's medium. A type with none has no input digest and no currency. */
export function studioArtifactHasGraphInputs(state: StudioBindingState, artifactId: string): boolean {
 const found = artifactTypeOf(artifactId);
 return found !== undefined && found.node.inputs.some((input) => input.requiredForMedium === undefined || input.requiredForMedium.includes(studioProductionMedium(state)));
}

/**
 * The input digest to record on a revision written from outside the graph (a person's accept of an agent proposal): the graph's digest
 * for a type that has graph inputs, and null for one that has none, which is what a revision the owner writes records for it. The
 * currency check reads a recorded digest on a type with no inputs as out of date, so none may be recorded there.
 */
export function studioRecordedInputDigest(
 state: StudioBindingState,
 artifactId: string,
): { ok: true; digest: string | null } | { ok: false; reasons: string[] } {
 if (artifactTypeOf(artifactId) !== undefined && !studioArtifactHasGraphInputs(state, artifactId)) return { ok: true, digest: null };
 return studioArtifactInputDigest(state, artifactId);
}

/**
 * Whether an artifact's recorded input digest still matches its current inputs. Only artifacts with graph inputs have
 * a currency: for any other type `current` is false and the reason says currency is not reported.
 */
/**
 * The digest a lip sync's take would be recorded under now: the graph's digest and the current revisions of the files it joined. A voice take
 * with a newer number, or a source that is not current any more, gives a digest the take was not recorded under, so the take reads out of date.
 */
function studioJoinedCurrentDigest(state: StudioBindingState, graphDigest: string, joined: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[]): { readonly digest: string | null; readonly reason?: string } {
 const now: { artifactId: string; revision: number; digest: string }[] = [];
 for (const input of joined) {
  const current = state.artifacts.get(input.artifactId);
  if (current === undefined) return { digest: null, reason: "a file this take joined is gone" };
  now.push({ artifactId: input.artifactId, revision: current.revision, digest: current.digest });
  const voice = /^voice-take\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/.exec(input.artifactId);
  if (voice !== null && state.artifacts.has(`voice-take/${voice[1]}/${Number(voice[2]) + 1}`)) return { digest: null, reason: "a newer voice take of this line exists" };
 }
 return { digest: studioLipSyncInputDigest(graphDigest, now) };
}

export function studioArtifactCurrency(
 state: StudioBindingState,
 artifactId: string,
): { artifactId: string; current: boolean; recorded: string | null; recomputed: string | null; reasons: string[] } {
 const snapshot = state.artifacts.get(artifactId);
 const recorded = snapshot?.inputDigest ?? null;
 const found = artifactTypeOf(artifactId);
 if (found === undefined) {
  return { artifactId, current: false, recorded, recomputed: null, reasons: [`no artifact type matches ${artifactId}`] };
 }
 if (!studioArtifactHasGraphInputs(state, artifactId)) {
  // A digest stored on a revision of such a type (an agent proposal accepted before accepts stopped recording one) is not a recorded input: it has nothing to be compared with.
  return { artifactId, current: false, recorded: null, recomputed: null, reasons: ["the type has no graph inputs, so currency is not reported"] };
 }
 const computed = studioArtifactInputDigests(state, artifactId);
 // A take a lip sync made is recorded under its graph inputs and the two files it joined; read as the make reads them, from what is current now.
 const joined = snapshot?.joined === undefined || !computed.ok ? null : studioJoinedCurrentDigest(state, computed.digest, snapshot.joined);
 const recomputed = joined === null ? (computed.ok ? computed.digest : null) : joined.digest;
 let legacy = computed.ok ? computed.legacyDigest : null;
 // Main did not bind stills to sketches. Keep its stills only while the current sketch still has main's input identity.
 if (legacy !== null && recorded === legacy && found.type === "shot-still") {
  const studyId = `board-study/${found.params.shotId}`;
  const study = state.artifacts.get(studyId);
  if (study?.type !== "board-study") legacy = null;
  else {
   const studyInputs = artifactInputDigests(state, studyId, true);
   if (!studyInputs.ok || studyInputs.legacyDigest === null || study.inputDigest !== studyInputs.legacyDigest) legacy = null;
  }
 }
 if (legacy !== null && snapshot?.joined !== undefined) legacy = studioJoinedCurrentDigest(state, legacy, snapshot.joined).digest;
 const current = snapshot !== undefined && computed.ok && recorded !== null && (recorded === recomputed || recorded === legacy);
 const reasons: string[] = [];
 if (snapshot === undefined) reasons.push("no current revision");
 if (!computed.ok) reasons.push(...computed.reasons);
 else if (snapshot !== undefined && recorded === null) reasons.push("no recorded input digest");
 else if (recorded !== null && !current) reasons.push(joined?.reason ?? "recorded input digest differs from the current inputs");
 return { artifactId, current, recorded, recomputed, reasons };
}

export type StudioApprovedShotStudy =
 | { readonly ok: true; readonly study: ArtifactRef }
 | { readonly ok: false; readonly reason: "board_unapproved" | "sketch_missing" | "sketch_stale" | "sketch_retired" | "sketch_text_only" | "sketch_wrong_shot" };

/** The current board's human greenlight authorizes only the exact indexed study of this shot. */
export function studioApprovedShotStudy(view: Pick<StudioProductionView, "state" | "review" | "evaluation">, shotId: string): StudioApprovedShotStudy {
 const { state, review, evaluation } = view;
 const board = state.artifacts.get("board");
 const index = board?.boardIndex;
 if (board === undefined || index === undefined || studioDigest(index) !== board.digest) return { ok: false, reason: "sketch_missing" };
 const entries = index.entries.filter((entry) => entry.shotId === shotId);
 if (entries.length !== 1) return { ok: false, reason: "sketch_missing" };
 const entry = entries[0]!;
 if (entry.textOnly) return { ok: false, reason: "sketch_text_only" };
 if (entry.study === null) return { ok: false, reason: "sketch_missing" };
 const study = entry.study;
 if (study.artifactId !== `board-study/${shotId}`) return { ok: false, reason: "sketch_wrong_shot" };
 if (index.retiredStudies.some((item) => item.study.artifactId === study.artifactId && item.study.revision === study.revision && item.study.digest === study.digest)) return { ok: false, reason: "sketch_retired" };
 const current = state.artifacts.get(study.artifactId);
 if (current === undefined) return { ok: false, reason: "sketch_missing" };
 if (current.type !== "board-study" || current.revision !== study.revision || current.digest !== study.digest || !studioArtifactCurrency(state, study.artifactId).current) return { ok: false, reason: "sketch_stale" };
 if (!studioArtifactCurrency(state, "board").current) return { ok: false, reason: "board_unapproved" };
 const intent = evaluation?.graph.stations.flatMap((station) => station.units).find((unit) => unit.id === INTENT_UNIT.id);
 if (intent?.gates.find((gate) => gate.id === "greenlight")?.status !== "passed") return { ok: false, reason: "board_unapproved" };
 const number = review.head?.current[studioSubjectKey("board", { kind: "production" })];
 const currentReview = review.versions.find((item) => item.version.version === number && item.version.stage === "board" && item.version.subject.kind === "production");
 const binding = studioRecordedDecisionBinding(state, "board", { kind: "production" });
 if (currentReview === undefined || !binding.ok) return { ok: false, reason: "board_unapproved" };
 const latest = new Map<string, typeof currentReview.decisions[number]>();
 for (const decision of currentReview.decisions) {
  if (decision.actor.kind !== "person" || decision.subject.kind !== "production" || decision.stage !== "board" || decision.decision === undefined) continue;
  const prior = latest.get(decision.actor.accountId);
  if (prior === undefined || prior.committedSequence < decision.committedSequence) latest.set(decision.actor.accountId, decision);
 }
 if (![...latest.values()].some((decision) => decision.decision === "approve" && HUMAN_CURRENCY_KEYS.every((key) => decision.digests[key] === binding.binding[key]))) return { ok: false, reason: "board_unapproved" };
 return { ok: true, study: { artifactId: study.artifactId, revision: study.revision, digest: study.digest } };
}
