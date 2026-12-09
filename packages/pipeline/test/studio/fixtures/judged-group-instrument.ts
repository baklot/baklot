import type { StudioBindingState } from "../../../src/hosted/studio/contract.ts";
import type { StudioMediaInstrumentEntry } from "../../../src/hosted/studio/instruments/index.ts";
import { fixtureInstruments } from "../../../../../apps/studio/proof/fixture-pack/data.ts";

/** The same bytes at two named revisions, both checked in one gate action. */
export const judgedGroupInstrument: StudioMediaInstrumentEntry = {
 ...(fixtureInstruments["still-forbidden-text"] as StudioMediaInstrumentEntry),
 labels: { text: "Text", logo: "Logo" }, judged: ["text", "logo"],
 subject(state: StudioBindingState) {
  const artifact = state.artifacts.get("board-study/SH01");
  if (artifact === undefined) return { unavailable: "missing fixture still" };
  return { subjects: [1, 2].map((revision) => ({ medium: "image" as const,
   files: [{ role: "still", label: "fixture subject", digest: artifact.digest, ref: { artifactId: artifact.artifactId, revision } }],
   input: null, documents: [] })) };
 },
};
