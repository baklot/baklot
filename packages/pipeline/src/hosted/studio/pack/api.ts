import { digestSchema } from "../../../../../core/src/studio/common.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import type { StudioInstrumentRegistry } from "../instruments/index.ts";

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
}

/** The gate portion of the code exported by a pack. Other pack capabilities are wired separately. */
export interface StudioGatePackCode {
 readonly instruments: StudioInstrumentRegistry;
}

/** The release data consumed by the existing studio gate and technique callers. */
export interface StudioPackRelease {
 readonly gate: StudioGateRelease;
 readonly techniqueImplementationDigests: Readonly<Record<string, string>>;
}

export interface StudioGatePack {
 readonly manifest: StudioPackManifest;
 readonly release: StudioPackRelease;
 readonly code: StudioGatePackCode;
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

/**
 * Check the parts this seam consumes. This checks release shape and registration, not the bytes behind a digest; a pack fit
 * check must verify those bytes before deployment. The original objects are returned so existing callers retain identity.
 */
export function validateStudioGatePack(value: unknown, expectedPackId?: string): StudioGatePack {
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
 if (!record(value.release)) throw new StudioPackInvalidError("release is missing");
 const release = validateStudioGateRelease(value.release.gate);
 if (!release.valid) {
  throw new StudioPackInvalidError(`gate release is invalid: ${release.failures.map(({ field, reason }) => `${field}: ${reason}`).join("; ")}`);
 }
 if (!record(value.release.techniqueImplementationDigests)) throw new StudioPackInvalidError("technique implementation digests are missing");
 for (const [id, digest] of Object.entries(value.release.techniqueImplementationDigests)) {
  if (!digestSchema.safeParse(digest).success) throw new StudioPackInvalidError(`technique ${id} has an invalid implementation digest`);
 }
 if (!record(value.code) || !record(value.code.instruments)) throw new StudioPackInvalidError("instrument registry is missing");
 for (const [id, entry] of Object.entries(value.code.instruments)) {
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
 return value as unknown as StudioGatePack;
}
