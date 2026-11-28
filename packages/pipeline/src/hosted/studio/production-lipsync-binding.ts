/**
 * What a lip sync make is bound to. The take it makes is recorded under a digest that names the graph's inputs of that take AND the two
 * files it joins: the source video and the voice. So a voice take recorded after the job was planned, or a take that is no longer the shot's
 * newest, changes the digest and the make is held at admission, and a superseded audio can never be sent. Both files must also be the
 * artifacts' current revisions, and the newest numbered ones: the take the result follows, the line's newest voice take.
 */
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { studioArtifactPointerPath, studioDigest, type StudioMediaResultTarget } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";

export type StudioLipSyncBinding = { readonly digest: string } | { readonly refusal: string };

/** The digest a lip sync's take is recorded under: the graph's own digest of the take and the files joined, as references. */
export function studioLipSyncInputDigest(graphDigest: string, inputs: readonly ArtifactRef[]): string {
  return studioDigest({ graph: graphDigest, inputs: inputs.map((input) => ({ artifactId: input.artifactId, revision: input.revision, digest: input.digest })) });
}

const TAKE = /^take\/([A-Za-z0-9][A-Za-z0-9._~-]*)\/([1-9][0-9]*)$/;
const VOICE = /^voice-take\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([1-9][0-9]*)$/;

async function currentPointer(db: StudioReader, address: StudioAddress, input: ArtifactRef): Promise<boolean> {
  const pointer = await db.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, input.artifactId));
  return pointer !== null && pointer.revision === input.revision && pointer.digest === input.digest;
}

/** The binding of a lip sync result, or why it must not be made: its files are not both the current, newest ones. */
export async function studioLipSyncBinding(db: StudioReader, address: StudioAddress, graphDigest: string, result: Pick<StudioMediaResultTarget, "artifactId" | "inputs">): Promise<StudioLipSyncBinding> {
  const [video, voice] = result.inputs;
  const destination = TAKE.exec(result.artifactId);
  const source = video === undefined ? null : TAKE.exec(video.artifactId);
  const line = voice === undefined ? null : VOICE.exec(voice.artifactId);
  if (result.inputs.length !== 2 || video === undefined || voice === undefined || destination === null || source === null || line === null
    || source[1] !== destination[1] || Number(source[2]) + 1 !== Number(destination[2])) {
    return { refusal: "The take and the voice this make joins are not the shot's take and a voice take. Nothing was sent or reserved." };
  }
  if (!await currentPointer(db, address, video) || !await currentPointer(db, address, voice)) {
    return { refusal: "The take or its voice was replaced since this was planned. Nothing was sent or reserved." };
  }
  const newerVoice = await db.get(studioArtifactPointerPath(address.accountId, address.productionId, `voice-take/${line[1]}/${Number(line[2]) + 1}`));
  if (newerVoice !== null) return { refusal: "A newer voice take of this line exists, so this one is not sent. Nothing was sent or reserved." };
  return { digest: studioLipSyncInputDigest(graphDigest, result.inputs) };
}
