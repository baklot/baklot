import { validateStudioEditorialMediaFacts, type StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioProgramOutcome } from "../../../../../core/src/studio/program-render.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import type { StudioAddress } from "../controller-core.ts";

/** One probed input: the worker's measurement and the media type the plan gave that input. */
export type StudioProbedMedia = StudioProgramOutcome["probes"][number] & { readonly mediaType: string };
export type StudioSilenceReport = StudioProgramOutcome["silences"];
/** Who measured the facts and when. The probe time is the render's finish time. */
export interface StudioMediaFactsSource {
  readonly probedAt: string;
  readonly tool: { readonly name: string; readonly version: string };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The record of one media digest's facts, at `<production>/mediaFacts/<64 hex>`. */
export function studioMediaFactsPath(address: StudioAddress, digest: string): string {
  if (!DIGEST.test(digest)) throw new StateValueIntegrityError("invalid media digest");
  return `${hostedProductionPath(address.accountId, address.productionId)}/mediaFacts/${digest.slice("sha256:".length)}`;
}

/** The facts recorded for each digest. A digest with no record is absent from the map. */
export async function readMediaFacts(db: Pick<StateDatabase, "get">, address: StudioAddress, digests: readonly string[]): Promise<ReadonlyMap<string, StudioEditorialMediaFacts>> {
  const unique = [...new Set(digests)];
  const found = await Promise.all(unique.map((digest) => db.get<unknown>(studioMediaFactsPath(address, digest))));
  const facts = new Map<string, StudioEditorialMediaFacts>();
  unique.forEach((digest, index) => {
    const raw = found[index];
    if (raw === null || raw === undefined) return;
    const checked = validateStudioEditorialMediaFacts(raw);
    if (!checked.valid || checked.value.digest !== digest) throw new StateValueIntegrityError("media facts record does not match its digest");
    facts.set(digest, checked.value);
  });
  return facts;
}

/**
 * Writes the facts of each probed input that has none yet, inside the caller's transaction. Every read happens before
 * the first write. A record already present is kept: the same media probes to the same facts.
 */
export async function putMediaFacts(
  tx: Pick<StateTransaction, "get" | "create">,
  address: StudioAddress,
  probes: readonly StudioProbedMedia[],
  silences: StudioSilenceReport,
  renderId: string,
  source: StudioMediaFactsSource,
): Promise<void> {
  const paths = probes.map((probe) => studioMediaFactsPath(address, probe.digest));
  const existing = await Promise.all(paths.map((path) => tx.get<unknown>(path)));
  probes.forEach((probe, index) => {
    if (existing[index] !== null && existing[index] !== undefined) return;
    const spans = silences.find((entry) => entry.digest === probe.digest)?.spans ?? null;
    const checked = validateStudioEditorialMediaFacts({
      format: "studio-media-facts-v1", schemaVersion: 1, digest: probe.digest, mediaType: probe.mediaType,
      frames: probe.frames, rate: probe.rate, durationSeconds: probe.durationSeconds, width: probe.width, height: probe.height,
      audio: probe.audio, silences: spans, renderId, probedAt: source.probedAt, tool: source.tool,
    });
    if (!checked.valid) throw new StateValueIntegrityError("media facts are invalid");
    tx.create(paths[index]!, checked.value);
  });
}

/** Writes facts outside a render. A render writes its facts inside the transaction that finishes it, through putMediaFacts. */
export async function writeMediaFacts(
  db: StateDatabase,
  address: StudioAddress,
  probes: readonly StudioProbedMedia[],
  silences: StudioSilenceReport,
  renderId: string,
  source: StudioMediaFactsSource,
): Promise<void> {
  await db.transaction((tx) => putMediaFacts(tx, address, probes, silences, renderId, source));
}
