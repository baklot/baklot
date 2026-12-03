import { StudioPackNotLinkedError, type StudioGatePackCode, type StudioPackManifest, type StudioPackRelease } from "./pack/api.ts";

// A pack link generator replaces this file with static imports from the selected pack.
export const packManifest: StudioPackManifest | null = null;
export const packRelease: StudioPackRelease | null = null;
/** The pack's content/evidence.json: the instrument evidence composed onto the engine's base dependency graph. */
export const packEvidence: unknown = null;

export function packRoot(): string {
 throw new StudioPackNotLinkedError();
}

export const packCode: StudioGatePackCode | null = null;
