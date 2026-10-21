/**
 * Backlot OpenTimelineIO canonical portable timeline storage.
 *
 * Re-exports:
 * - Schema definitions (standard Timeline.1, Stack.1, Track.1, Clip.2, Gap.1, etc.)
 * - ResolvedAssembly model & bidirectional converters (pure functional translation)
 * - Atomic local .otiod directory bundle storage and validation
 * - Standard, deterministic streaming ZIP64 .otioz archive packaging and safe extraction
 */

export * from "./schema.ts";
export * from "./convert.ts";
export * from "./bundle.ts";
export * from "./archive.ts";
