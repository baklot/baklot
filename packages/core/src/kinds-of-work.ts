import { OPERATION_CLASS_IDS, OPERATION_CLASSES, type OperationClass } from "./operation-classes.ts";
import { categoryOfClass, PROVIDER_CATEGORIES, type StudioCategoryId } from "./provider-records.ts";

/**
 * The kinds of work: the columns of the provider capability matrix. A kind groups the operation classes that share one set of
 * service capabilities, so a provider that can do one class of a kind can do them all in the matrix's eyes. Kinds are finer
 * than the six categories (Audio is speech, sound effects and lip sync) and coarser than the 17 classes (three of them are
 * images from words). This module is read by the studio's views only. No file in the instrument release closure imports it,
 * so it never moves an instrument pin (kinds-of-work.test.ts proves that).
 */

export type StudioKindId =
  | "shots"
  | "shot-changes"
  | "stills"
  | "still-changes"
  | "models-3d"
  | "speech"
  | "sound-effects"
  | "lip-sync"
  | "music"
  | "review"
  | "checks"
  | "reading-writing";

export interface StudioKind {
  readonly id: StudioKindId;
  /** What the column is called. */
  readonly label: string;
  readonly category: StudioCategoryId;
  readonly classes: readonly OperationClass[];
}

/** In the category order of PROVIDER_CATEGORIES. */
export const STUDIO_KINDS: readonly StudioKind[] = [
  { id: "shots", label: "Shots from a still", category: "video", classes: ["shot-video"] },
  { id: "shot-changes", label: "Change a shot", category: "video", classes: ["shot-edit"] },
  { id: "stills", label: "Sketches and stills", category: "images", classes: ["poc-study", "board-study", "shot-still"] },
  { id: "still-changes", label: "Change a still", category: "images", classes: ["still-edit"] },
  { id: "models-3d", label: "3D models", category: "3d", classes: ["model-3d"] },
  { id: "speech", label: "Speech", category: "audio", classes: ["scratch-narration", "final-voice"] },
  { id: "sound-effects", label: "Sound effects", category: "audio", classes: ["sound-effect"] },
  { id: "lip-sync", label: "Lip sync", category: "audio", classes: ["lip-sync"] },
  { id: "music", label: "Music", category: "music", classes: ["temp-score", "score"] },
  { id: "review", label: "Review", category: "language", classes: ["model-review"] },
  { id: "checks", label: "Checks", category: "language", classes: ["gate-instrument"] },
  { id: "reading-writing", label: "Reading and writing", category: "language", classes: ["change-interpretation", "agent-authoring"] },
];

const capabilityKey = (operationClass: OperationClass): string => [...OPERATION_CLASSES[operationClass].serviceCapabilities].sort().join("+");

/**
 * Throws unless the kinds are exactly the classes grouped by their service capabilities: every class in exactly one kind, each
 * kind's classes sharing one capability set and no other class sharing it, every kind in one category, and the kinds in
 * category order. The test runs it on the real list and on lists with a class moved, taken out or added twice.
 */
export function assertKindsOfWork(kinds: readonly StudioKind[]): void {
  const ids = new Set<string>();
  const homes = new Map<OperationClass, StudioKindId>();
  for (const kind of kinds) {
    if (ids.has(kind.id)) throw new Error(`kind ${kind.id} appears twice`);
    ids.add(kind.id);
    if (kind.classes.length === 0) throw new Error(`kind ${kind.id} has no class`);
    for (const cls of kind.classes) {
      const earlier = homes.get(cls);
      if (earlier !== undefined) throw new Error(`class ${cls} is in both ${earlier} and ${kind.id}`);
      homes.set(cls, kind.id);
    }
    if (new Set(kind.classes.map(capabilityKey)).size !== 1) throw new Error(`kind ${kind.id} joins classes with different service capabilities`);
    if (new Set(kind.classes.map(categoryOfClass)).size !== 1 || categoryOfClass(kind.classes[0]!) !== kind.category) throw new Error(`kind ${kind.id} is in the wrong category`);
  }
  for (const cls of OPERATION_CLASS_IDS) if (!homes.has(cls)) throw new Error(`class ${cls} is in no kind`);
  for (const kind of kinds) {
    const sharing = OPERATION_CLASS_IDS.filter((cls) => capabilityKey(cls) === capabilityKey(kind.classes[0]!));
    if (sharing.length !== kind.classes.length || sharing.some((cls) => homes.get(cls) !== kind.id)) throw new Error(`kind ${kind.id} leaves out a class that shares its service capabilities`);
  }
  const order = kinds.map((kind) => PROVIDER_CATEGORIES.findIndex((category) => category.id === kind.category));
  if (order.some((position, index) => position < 0 || (index > 0 && position < order[index - 1]!))) throw new Error("kinds are not in category order");
}

assertKindsOfWork(STUDIO_KINDS);

export const STUDIO_KIND_IDS: readonly StudioKindId[] = STUDIO_KINDS.map((kind) => kind.id);

export function studioKindOf(operationClass: OperationClass): StudioKind {
  return STUDIO_KINDS.find((kind) => kind.classes.includes(operationClass))!;
}

export function studioKind(id: string): StudioKind | null {
  return STUDIO_KINDS.find((kind) => kind.id === id) ?? null;
}
