import { digestSchema } from "../../../../../core/src/studio/common.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import type { StudioInstrumentRegistry } from "../instruments/index.ts";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { RubricPack } from "../../../../../core/src/domain.ts";
import type { IsProvenPredicate } from "../../../../../core/src/measurability.ts";
import type { StudioInstrumentResult } from "../contract.ts";
import type { EditJudge } from "../edit-judge.ts";
import type { StudioTechniqueImplementation } from "../techniques.ts";
import type { MeasureOperation, SkipRule } from "../instruments/media/port.ts";
import type { SemanticGate } from "../../../../../core/src/ports.ts";
import type { TwelveLabsClient } from "../../../../../providers/src/twelvelabs.ts";
import type { StudioRenderJob } from "../../../../../core/src/studio/render-job.ts";
import type { StudioToolCommand } from "../../../../../core/src/studio/tool-command.ts";
import { z } from "zod";
import { validateProviderRecords, validateProviderCategories, type ProviderRecord, type ProviderCategory } from "../../../../../core/src/provider-records.ts";
import { validateAffiliateLinks, type AffiliateLink } from "../../../../../core/src/affiliate-links.ts";
import type { TextModelDocument } from "../../../../../providers/src/text-model-facts.ts";
import type { TextModelSource } from "../../../../../providers/src/text-model-source.ts";
import type { OxenPricedModelFacts } from "../../../../../providers/src/oxen-video.ts";
import { readPackPipeline } from "./pipeline-spec.ts";

export const ENGINE_REFERENCED_TECHNIQUES: readonly string[] = [
 "speak-a-line", "compose-the-intro", "turntable", "grade-with-a-filter",
 "fit-music-to-picture", "time-cut-to-narration", "place-the-mark",
 "composite-real-product", "stage-real-product", "edit-by-note", "make-a-loop",
];
/** Digest the named, already verified script files in canonical name order. */
export function renderScriptsDigest(scripts: Readonly<Record<string, string>>): string {
 const canonical = Object.keys(scripts).sort().map(name => `${name}\0sha256:${createHash("sha256").update(readFileSync(scripts[name]!)).digest("hex")}\n`).join("");
 return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export type StudioRenderJson = string | number | boolean | null | readonly StudioRenderJson[] | { readonly [key: string]: StudioRenderJson };


export type StudioRenderFinishRequest =
 | { readonly tool: "ffmpeg"; readonly input: string; readonly output: string; readonly frames: number; readonly fps: number }
 | { readonly tool: "ffprobe"; readonly input: string };
export type StudioRenderFinishResult = {
 readonly tool: { readonly id: string; readonly version: string };
 readonly argv: readonly string[];
 readonly stdout: string;
 readonly stderr: string;
};


export interface StudioRenderCommand {
 readonly scripts: readonly string[];
 readonly prepare?: (job: StudioRenderJob, context: {
  readonly directory: string;
  readonly inputs: Readonly<Record<string, { readonly path: string; readonly digest: string; readonly mediaType: string }>>;
  readonly outputs: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
 }) => Promise<void>;
 readonly command?: (command: StudioToolCommand, scripts: Readonly<Record<string, string>>) => StudioToolCommand;
 readonly finish?: (job: StudioRenderJob, context: {
  readonly directory: string;
  readonly outputs: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
  readonly run: (request: StudioRenderFinishRequest) => Promise<StudioRenderFinishResult>;
 }) => Promise<void>;
 /** Reserved keys: runtime, stdout, prototype-related keys, and keys already supplied by the engine or tool. */
 readonly values?: (job: StudioRenderJob, context: {
  readonly directory: string;
  readonly outputs: Readonly<Record<string, string>>;
  readonly scripts: Readonly<Record<string, string>>;
  readonly report: string | undefined;
 }) => Promise<Readonly<Record<string, StudioRenderJson>>>;

 readonly validateRefusal?: (report: unknown, job: StudioRenderJob) => boolean;
 readonly measuredRefusal?: { readonly report: string; readonly output: string };
}
export type StudioDecoderOperation = (path: string, request: Readonly<Record<string, unknown>>, dir: string) => Promise<unknown>;
export type StudioPlanPreflight = (plan: unknown, options: { readonly isProven: IsProvenPredicate }) => StudioInstrumentResult;
export type StudioJoinTimingInput = {
 readonly unit: "frames" | "seconds";
 readonly rate: number;
 readonly tolerance: number;
 readonly joins: readonly {
  readonly from: string; readonly to: string; readonly at: number;
  readonly relation: "none" | "j_cut" | "l_cut" | "continuous_bed"; readonly overlap: number;
  readonly before: { readonly lineId: string; readonly end: number } | null;
  readonly after: { readonly lineId: string; readonly start: number } | null;
  readonly unmeasured?: readonly ("before" | "after")[];
 }[];
 readonly bed: readonly { readonly start: number; readonly end: number }[] | null;
};
export type StudioJoinSoundTiming = {
 readonly check: (input: StudioJoinTimingInput) => StudioInstrumentResult;
 readonly toleranceFrames: number;
};
export type StudioReviewRubric = RubricPack;
export type StudioSemanticGatePolicy = { readonly createGate: (transport: TwelveLabsClient) => SemanticGate };
export type { MeasureOperation, SkipRule };

/** The engine API version understood by this part of the pack contract. */
export const ENGINE_PACK_API = 1;

/** The manifest fields needed to select the gate portion of a pack. */
export interface StudioPackManifest {
 readonly schemaVersion: 1;
 readonly id: string;
 readonly version: string;
 readonly engineApi: number;
 readonly runtime: readonly string[];
 readonly media?: readonly string[];
 readonly unavailableClasses?: readonly string[];
 readonly instruments: Readonly<Record<string, { readonly module: string; readonly worker?: string; readonly workers?: readonly string[] }>>;
}

export interface StudioProviderData {
 readonly records: Readonly<Record<string, ProviderRecord>>;
 readonly categories: readonly ProviderCategory[];
 readonly affiliates: Readonly<Record<string, AffiliateLink | null>>;
 readonly oxen: readonly OxenPricedModelFacts[];
 readonly text: { readonly candidates: readonly TextModelDocument[]; readonly sources: Readonly<Record<string, TextModelSource>> };
}

export interface StudioPackCode {
 readonly instruments: StudioInstrumentRegistry;
 readonly techniques: Readonly<Record<string, StudioTechniqueImplementation>>;
 readonly hooks: {
  readonly planPreflight: StudioPlanPreflight;
  readonly editValidityJudge: EditJudge;
  readonly joinSoundTiming: StudioJoinSoundTiming;
 };
 readonly inspection: Readonly<Record<string, MeasureOperation>>;
 readonly inspectionSkips: Readonly<Record<string, Readonly<Record<string, SkipRule>>>>;
 readonly decoder: Readonly<Record<string, StudioDecoderOperation>>;
 readonly render: Readonly<Record<string, StudioRenderCommand>>;
 readonly providerData: StudioProviderData;
 readonly review: { readonly rubric: StudioReviewRubric | null; readonly semanticGate: StudioSemanticGatePolicy | null };
}

/** The release data consumed by the existing studio gate and technique callers. */
export interface StudioPackRelease {
 readonly gate: StudioGateRelease;
 readonly techniqueImplementationDigests: Readonly<Record<string, string>>;
}

export interface StudioPack {
 readonly manifest: StudioPackManifest;
 readonly release: StudioPackRelease;
 readonly code: StudioPackCode;
}

export class StudioPackNotLinkedError extends Error {
 constructor() {
  super("studio pack is not linked; link a pack before starting the studio");
  this.name = "StudioPackNotLinkedError";
 }
}

export class StudioPackInvalidError extends Error {
 constructor(message: string) {
  super(`invalid studio pack: ${message}`);
  this.name = "StudioPackInvalidError";
 }
}

/** A judged media instrument must be metered before a process can use it. */
export function assertStudioInstrumentsMetered(registry: StudioInstrumentRegistry): void {
 for (const [id, entry] of Object.entries(registry)) {
  if (entry.kind === "media" && entry.judged.length > 0 && entry.meter !== "gate-instrument") {
   throw new Error(`media instrument ${id} has unmetered judged checks`);
  }
 }
}

function record(value: unknown): value is Record<string, unknown> {
 return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): value is readonly string[] {
 return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}
const ENGINE_DECODER_OPERATIONS: Readonly<Record<string, true>> = {
 probe: true, frame: true, strip: true, clip: true, contact_sheet: true, probe_audio: true, image_to_video: true, measure: true,
};

function validatePackCode(code: Record<string, unknown>, root: string | undefined): void {
 if (!record(code.techniques)) throw new StudioPackInvalidError("technique implementations are missing");
 if (!record(code.hooks)) throw new StudioPackInvalidError("hooks are missing");
 for (const name of ["planPreflight", "editValidityJudge"]) {
  if (typeof code.hooks[name] !== "function") throw new StudioPackInvalidError(`hook ${name} is not callable`);
 }
 if (!record(code.hooks.joinSoundTiming) || typeof code.hooks.joinSoundTiming.check !== "function"
  || typeof code.hooks.joinSoundTiming.toleranceFrames !== "number") {
  throw new StudioPackInvalidError("hook joinSoundTiming is not callable or lacks toleranceFrames");
 }
 for (const table of ["inspection", "decoder"]) {
  const operations = code[table];
  if (!record(operations)) throw new StudioPackInvalidError(`${table} operations are missing`);
  for (const [name, operation] of Object.entries(operations)) {
   if (typeof operation !== "function") throw new StudioPackInvalidError(`${table} operation ${name} is not callable`);
   if (table === "decoder" && Object.hasOwn(ENGINE_DECODER_OPERATIONS, name)) throw new StudioPackInvalidError(`decoder operation ${name} collides with an engine operation`);
  }
 }
 if (!record(code.inspectionSkips)) throw new StudioPackInvalidError("inspection skips are missing");
 if (!record(code.review) || !("rubric" in code.review) || !("semanticGate" in code.review)) throw new StudioPackInvalidError("review policy is missing");
 if (!record(code.providerData)) throw new StudioPackInvalidError("provider data is missing");
 const providers = code.providerData;
 if (!validateProviderRecords({ schemaVersion: 1, providers: providers.records }).valid) throw new StudioPackInvalidError("provider records are invalid");
 if (!validateAffiliateLinks({ schemaVersion: 1, links: providers.affiliates }).valid) throw new StudioPackInvalidError("affiliate links are invalid");
 if (!Array.isArray(providers.categories) || (providers.categories.length > 0 && !validateProviderCategories({ schemaVersion: 1, categories: providers.categories }).valid)) throw new StudioPackInvalidError("provider categories are invalid");
 const oxen = z.array(z.object({ id: z.string().min(1), minSeconds: z.number().positive(), maxSeconds: z.number().positive(), resolutions: z.array(z.string()).nullable(), seedParameter: z.boolean(), costPerSecond: z.number().nonnegative(), costPerSecondByResolution: z.record(z.string(), z.number().nonnegative()).nullable() }).strict().refine(item => item.maxSeconds >= item.minSeconds));
 const text = z.object({ candidates: z.array(z.object({ provider: z.enum(["openai", "gemini"]), model: z.string().min(1), page: z.string().url(), rates: z.string().url().optional(), guide: z.string().url() }).strict()), sources: z.record(z.string(), z.object({ url: z.string().url(), sha256: z.string(), observedAt: z.string(), text: z.string() }).strict()) }).strict();
 if (!oxen.safeParse(providers.oxen).success || !text.safeParse(providers.text).success) throw new StudioPackInvalidError("provider model facts are invalid");
 if (code.review.semanticGate !== null && (!record(code.review.semanticGate) || typeof code.review.semanticGate.createGate !== "function")) throw new StudioPackInvalidError("semantic gate factory is invalid");
 if (!record(code.render)) throw new StudioPackInvalidError("render commands are missing");
 if (root === undefined) throw new StudioPackInvalidError("pack root is missing");
 for (const id of ["film", "audio"] as const) {
  try { readPackPipeline(root, id); }
  catch (error) { throw new StudioPackInvalidError(error instanceof Error ? error.message : String(error)); }
 }
 const techniquesDir = resolve(root, "content/techniques");
 let files: string[];
 try { files = readdirSync(techniquesDir).filter((name) => name.endsWith(".json")); }
 catch { throw new StudioPackInvalidError(`technique descriptor ${ENGINE_REFERENCED_TECHNIQUES[0]} is missing`); }
 for (const id of ENGINE_REFERENCED_TECHNIQUES) {
  if (!files.includes(`${id}.json`)) throw new StudioPackInvalidError(`technique descriptor ${id} is missing`);
 }
 for (const name of files) {
  let descriptor: unknown;
  try { descriptor = JSON.parse(readFileSync(resolve(techniquesDir, name), "utf8")); }
  catch { throw new StudioPackInvalidError(`technique descriptor ${name} is invalid`); }
  if (!record(descriptor) || typeof descriptor.id !== "string") throw new StudioPackInvalidError(`technique descriptor ${name} is invalid`);
  if (descriptor.implementation != null) {
   const implementation = code.techniques[descriptor.id];
   if (!record(implementation) || typeof implementation.run !== "function") throw new StudioPackInvalidError(`technique ${descriptor.id} implementation is not callable`);
  }
 }
 const renderRoot = resolve(root, "checks/render");
 for (const [command, entry] of Object.entries(code.render)) {
  if (!record(entry) || !Array.isArray(entry.scripts)) throw new StudioPackInvalidError(`render command ${command} scripts are missing`);
  for (const field of ["prepare", "command", "finish", "values", "validateRefusal"]) {
   if (entry[field] !== undefined && typeof entry[field] !== "function") throw new StudioPackInvalidError(`render command ${command} ${field} is not callable`);
  }
  if (entry.measuredRefusal !== undefined && (!record(entry.measuredRefusal) ||
   typeof entry.measuredRefusal.report !== "string" || typeof entry.measuredRefusal.output !== "string" ||
   typeof entry.validateRefusal !== "function")) {
   throw new StudioPackInvalidError(`render command ${command} measured refusal is invalid`);
  }
  for (const script of entry.scripts) {
   if (typeof script !== "string" || script.length === 0 || isAbsolute(script) || script.split(/[\\/]/).includes("..") || script.includes("\\")) {
    throw new StudioPackInvalidError(`render command ${command} script ${String(script)} is outside checks/render/`);
   }
   const path = resolve(renderRoot, script);
   try {
    const actual = realpathSync(path);
    const rel = relative(realpathSync(renderRoot), actual);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("outside checks/render/");
    const digest = createHash("sha256").update(readFileSync(actual)).digest("hex");
    const manifest = readFileSync(resolve(renderRoot, "scripts.sha256"), "utf8");
    if (!manifest.split(/\r?\n/).some((line) => line === `${digest}  ${script}` || line === `${digest} *${script}`)) throw new Error("digest mismatch");
   } catch { throw new StudioPackInvalidError(`render command ${command} script ${script} is missing, outside checks/render/, or not pinned in scripts.sha256`); }
  }
 }
}

/** Validate metadata without executing pack code during link generation. */
export function validateStudioPackMetadata(value: unknown, packRoot?: string): void {
 validatePack(value, undefined, packRoot, true);
}


/**
 * Check the parts this seam consumes. This checks release shape and registration, not the bytes behind a digest; a pack fit
 * check must verify those bytes before deployment. The original objects are returned so existing callers retain identity.
 */
export function validateStudioPack(value: unknown, expectedPackId?: string, packRoot?: string): StudioPack {
 return validatePack(value, expectedPackId, packRoot, false);
}

function validatePack(value: unknown, expectedPackId: string | undefined, packRoot: string | undefined, metadataOnly: boolean): StudioPack {
 if (!record(value) || !record(value.manifest)) throw new StudioPackInvalidError("manifest is missing");
 const manifest = value.manifest;
 if (manifest.schemaVersion !== 1 || typeof manifest.id !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(manifest.id)
  || typeof manifest.version !== "string" || manifest.version.trim() === "" || !stringList(manifest.runtime)
  || (manifest.media !== undefined && !stringList(manifest.media))
  || (manifest.unavailableClasses !== undefined && !stringList(manifest.unavailableClasses))) {
  throw new StudioPackInvalidError("manifest fields are invalid");
 }
 if (manifest.engineApi !== ENGINE_PACK_API) {
  throw new StudioPackInvalidError(`engine API ${String(manifest.engineApi)} is incompatible with ${ENGINE_PACK_API}`);
 }
 if (expectedPackId !== undefined && manifest.id !== expectedPackId) {
  throw new StudioPackInvalidError(`expected pack ${expectedPackId}, linked ${manifest.id}`);
 }
 if (!record(manifest.instruments)) throw new StudioPackInvalidError("instrument declarations are missing");
 for (const [id, declaration] of Object.entries(manifest.instruments)) {
  if (!record(declaration) || typeof declaration.module !== "string"
   || (declaration.worker !== undefined && typeof declaration.worker !== "string")
   || (declaration.workers !== undefined && !stringList(declaration.workers))) {
   throw new StudioPackInvalidError(`instrument ${id} declaration is invalid`);
  }
  for (const path of [declaration.module, declaration.worker, ...((declaration.workers as string[] | undefined) ?? [])]) {
   if (path === undefined) continue;
   if (isAbsolute(path) || path.split(/[\\/]/).some((part) => part === "..") || path.length === 0) {
    throw new StudioPackInvalidError(`instrument ${id} entry path is invalid`);
   }
   if (packRoot !== undefined) {
    try {
     const root = realpathSync(packRoot);
     const target = realpathSync(resolve(root, path));
     if (target !== root && !target.startsWith(root + sep)) throw new Error("outside pack");
     readFileSync(target);
    } catch {
     throw new StudioPackInvalidError(`instrument ${id} entry ${path} is unavailable`);
    }
   }
  }
 }
 if (!record(value.release)) throw new StudioPackInvalidError("release is missing");
 const release = validateStudioGateRelease(value.release.gate);
 if (!release.valid) {
  throw new StudioPackInvalidError(`gate release is invalid: ${release.failures.map(({ field, reason }) => `${field}: ${reason}`).join("; ")}`);
 }
 if (!record(value.release.techniqueImplementationDigests)) throw new StudioPackInvalidError("technique implementation digests are missing");
 for (const [id, digest] of Object.entries(value.release.techniqueImplementationDigests)) {
  if (!digestSchema.safeParse(digest).success) throw new StudioPackInvalidError(`technique ${id} has an invalid implementation digest`);
 }
 if (metadataOnly) return value as unknown as StudioPack;
 if (!record(value.code) || !record(value.code.instruments)) throw new StudioPackInvalidError("instrument registry is missing");
 for (const id of Object.keys(manifest.instruments)) {
  if (!Object.hasOwn(value.code.instruments, id)) throw new StudioPackInvalidError(`instrument ${id} has no registry entry`);
 }
 for (const [id, entry] of Object.entries(value.code.instruments)) {
  if (!Object.hasOwn(manifest.instruments, id)) throw new StudioPackInvalidError(`instrument ${id} has no declaration`);
  if (!record(entry) || typeof entry.name !== "string" || !record(entry.labels)
   || Object.values(entry.labels).some((label) => typeof label !== "string")) throw new StudioPackInvalidError(`instrument ${id} is invalid`);
  if (entry.kind === "media") {
   if (!Array.isArray(entry.judged) || entry.judged.some((check) => typeof check !== "string")
    || typeof entry.subject !== "function" || typeof entry.operation !== "function") throw new StudioPackInvalidError(`media instrument ${id} is invalid`);
  } else if ((entry.kind !== undefined && entry.kind !== "document") || typeof entry.controlsFile !== "string" || entry.controlsFile.length === 0
   || typeof entry.input !== "string" || !["plan", "bundle", "plan+canon", "state", "series"].includes(entry.input)
   || typeof entry.run !== "function" || typeof entry.runControl !== "function") {
   throw new StudioPackInvalidError(`document instrument ${id} is invalid`);
  }
  if (release.value.instruments[id]?.implementationDigest == null) throw new StudioPackInvalidError(`instrument ${id} has no implementation digest in the gate release`);
 }
 assertStudioInstrumentsMetered(value.code.instruments as StudioInstrumentRegistry);
 validatePackCode(value.code, packRoot);
 return value as unknown as StudioPack;
}
