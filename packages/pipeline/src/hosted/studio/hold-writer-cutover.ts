import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { MemoryStateDatabase } from "../memory-state.ts";
import { studioLiveInner } from "./live-feed.ts";
import type { StateTransaction } from "../production-state.ts";
import type { StudioBindingState, StudioRuntime, StudioStoreIdentity } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

export const STUDIO_WRITER_ATTESTATION_FORMAT = "studio-hold-writer-attestation-v4";

/**
 * The one attestation document of a store. The runtime only reads it. The operator workflow (hold-readiness.ts) writes
 * it after it has proved the drain and the inventory, and the inventory test keeps every other writer away from it.
 */
export const STUDIO_WRITER_ATTESTATION_PATH = "studioHold/writerAttestation";


/**
 * What an operator attests: this store, this protocol, every writer in the code inventory, no execution of an earlier
 * image left running when the named deploy ended, and a production inventory with no unresolved row. It holds only for the
 * one deployment that deploy drained: the commit, the image it pushed and the App Hosting rollout it created. It holds only when it carries
 * the operator's Ed25519 signature: the runtime and media identities can write this store, so a document is evidence only if a key they
 * do not hold made it. A v2 per-production receipt is not a fleet or rollback boundary; this document is.
 */
export interface StudioWriterAttestation {
  readonly format: typeof STUDIO_WRITER_ATTESTATION_FORMAT;
  /** The store it was written for, as StudioStoreIdentity.database names it. */
  readonly database: string;
  readonly holdProtocol: string;
  readonly writers: readonly string[];
  readonly drain: {
    /** The deploy run whose verify step recorded the drain. */
    readonly deployRunId: string;
    /** The revision that run deployed. */
    readonly revision: string;
    /**
     * The digest of the image that run pushed and found no other image's execution beside. A runtime holds this attestation only
     * while it runs this image, so two rollouts of one commit, which push two images, do not share it.
     */
    readonly image: string;
    /**
     * The id of the App Hosting build, and of the rollout of it, that run created: its commit, its run and its attempt (studio-deploy.yml).
     * The image does not name a rollout, because two builds of one commit can run the same image, so a runtime holds this attestation only
     * while it was started from this rollout.
     */
    readonly rollout: string;
    /** Executions of an image earlier than that one still running when it was recorded. Always 0 here. */
    readonly earlierImageExecutions: 0;
  };
  readonly inventory: {
    /** The dry run that listed every production, and the digest of what it listed. */
    readonly runId: string;
    readonly digest: string;
    readonly productions: number;
  };
  /** The run that wrote this document. */
  readonly writtenBy: string;
  readonly at: string;
  /** Ed25519 over studioWriterAttestationMessage, base64url without padding. */
  readonly signature: string;
}

export interface StudioWriterAttestationInput {
  readonly database: string;
  readonly drain: { readonly deployRunId: string; readonly revision: string; readonly image: string; readonly rollout: string };
  readonly inventory: { readonly runId: string; readonly digest: string; readonly productions: number };
  readonly holdWriterInventory: { readonly protocol: string; readonly writers: readonly string[] };
  readonly writtenBy: string;
  readonly at: string;
}

const RUN_ID = /^[1-9][0-9]{0,19}$/;
const REVISION = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** The id of an App Hosting build, as apphosting-release.sh accepts one. */
const ROLLOUT_ID = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const ATTEMPT = /^[1-9][0-9]{0,3}$/;
/** An Ed25519 signature is 64 bytes: 86 characters of base64url without padding. */
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;
const MAX_REFERENCE_BYTES = 512;
const MESSAGE_DOMAIN = "studio-hold-writer-attestation-v4\n";

/** The canonical name of a Firestore database, which is also what the operator workflow computes from its inputs. */
export function studioDatabaseIdentity(project: string, database: string): string {
  return `projects/${project}/databases/${database}`;
}

function reference(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= MAX_REFERENCE_BYTES
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function isoInstant(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const own = Object.keys(value).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => key === own[index]);
}

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether an App Hosting build id is the one a run of the deploy workflow creates for this commit: the first twelve characters of the commit,
 * the run and the attempt (studio-deploy.yml names the build that way). It is unique to a run and an attempt, so it names a rollout, which an
 * image alone does not, and a drain that names a run names that run's rollout and no other.
 */
export function studioRolloutIdNames(rollout: string, revision: string, deployRunId: string): boolean {
  return studioRolloutAttempt(rollout, revision, deployRunId) !== null;
}

/** The attempt of the deploy run that a rollout id names, or null when the id is not that run's build of this commit. */
export function studioRolloutAttempt(rollout: string, revision: string, deployRunId: string): string | null {
  if (!REVISION.test(revision) || !RUN_ID.test(deployRunId)) return null;
  const prefix = `c${revision.slice(0, 12)}-${deployRunId}-`;
  const attempt = rollout.startsWith(prefix) ? rollout.slice(prefix.length) : "";
  return ATTEMPT.test(attempt) ? attempt : null;
}

/**
 * The deploy generation: the one small document every studio deploy writes, in the transaction that deletes the writer attestation and before
 * the deploy rolls anything (scripts/studio-migrations/hold-attestation-revoke.ts). It names the deploy run, and the attempt of that run, that
 * started last. The operator's attest reads it in the transaction that writes the attestation and commits only while it names the deploy whose
 * drain the attestation signs. So an attest admitted for one deploy cannot put its proof back once a later deploy, or a re-run, has revoked it and
 * begun to roll the writers, and the drain of an earlier deploy cannot be attested at all. The runtime reads it in one place only,
 * `studioRolloutFenceOf` below: the release refresh passes every write it makes through it, so a process that a later deploy has superseded stops writing.
 */
export const STUDIO_DEPLOY_GENERATION_PATH = "studioHold/deployGeneration";
export const STUDIO_DEPLOY_GENERATION_FORMAT = "studio-deploy-generation-v1";

export interface StudioDeployGeneration {
  readonly format: typeof STUDIO_DEPLOY_GENERATION_FORMAT;
  /** The run of the deploy workflow whose revoke step wrote this, and the attempt of that run. A re-run is a new generation. */
  readonly deployRunId: string;
  readonly attempt: string;
  readonly at: string;
}

/** A run id of the deploy workflow, and an attempt of a run, as GitHub numbers them. */
export function isStudioDeployRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID.test(value);
}
export function isStudioDeployAttempt(value: unknown): value is string {
  return typeof value === "string" && ATTEMPT.test(value);
}

/** Parses a deploy generation. Any doubt is null: a wrong format, an unknown member, a run or an attempt that is not a number, or a time that is not an instant. */
export function parseStudioDeployGeneration(raw: unknown): StudioDeployGeneration | null {
  if (!plain(raw) || !exactKeys(raw, ["at", "attempt", "deployRunId", "format"])) return null;
  const { format, deployRunId, attempt, at } = raw;
  if (format !== STUDIO_DEPLOY_GENERATION_FORMAT || !isStudioDeployRunId(deployRunId) || !isStudioDeployAttempt(attempt) || !isoInstant(at)) return null;
  return { format, deployRunId, attempt, at };
}

/** The document a deploy's revoke step writes. It throws on a run, an attempt or a time that the reader would not accept, so the writer and the reader cannot disagree. */
export function buildStudioDeployGeneration(input: { readonly deployRunId: string; readonly attempt: string; readonly at: string }): StudioDeployGeneration {
  const built = parseStudioDeployGeneration({ format: STUDIO_DEPLOY_GENERATION_FORMAT, deployRunId: input.deployRunId, attempt: input.attempt, at: input.at });
  if (built === null) throw new Error("the deploy generation input is not valid");
  return built;
}

/**
 * The release incarnation: which deploy first served the release key that is live now. A deploy whose release key differs from the one recorded starts a
 * new incarnation; a deploy with the same key keeps it. The release refresh's cursor and its per-production markers carry the incarnation id, so scan
 * bookkeeping written under one incarnation reads as absent under another (a return to earlier pins is scanned again) and is kept across a deploy that moved no pin.
 * Only the deploy's revoke step writes it, in the transaction that writes the generation, before anything rolls out.
 */
export const STUDIO_RELEASE_INCARNATION_PATH = "studioHold/releaseIncarnation";
export const STUDIO_RELEASE_INCARNATION_FORMAT = "studio-release-incarnation-v1";

export interface StudioReleaseIncarnation {
  readonly format: typeof STUDIO_RELEASE_INCARNATION_FORMAT;
  /** The release key (`sha256:` and 64 hex) the incarnation started under. */
  readonly releaseKey: string;
  /** The deploy run and attempt that started it. */
  readonly deployRunId: string;
  readonly attempt: string;
  readonly at: string;
}

const RELEASE_KEY = /^sha256:[a-f0-9]{64}$/;

/** Parses a release incarnation. Any doubt is null. */
export function parseStudioReleaseIncarnation(raw: unknown): StudioReleaseIncarnation | null {
  if (!plain(raw) || !exactKeys(raw, ["at", "attempt", "deployRunId", "format", "releaseKey"])) return null;
  const { format, releaseKey, deployRunId, attempt, at } = raw;
  if (format !== STUDIO_RELEASE_INCARNATION_FORMAT || typeof releaseKey !== "string" || !RELEASE_KEY.test(releaseKey) || !isStudioDeployRunId(deployRunId) || !isStudioDeployAttempt(attempt) || !isoInstant(at)) return null;
  return { format, releaseKey, deployRunId, attempt, at };
}

/** The document a deploy's revoke step writes when the release key changed. It throws on an input the reader would not accept. */
export function buildStudioReleaseIncarnation(input: Omit<StudioReleaseIncarnation, "format">): StudioReleaseIncarnation {
  const built = parseStudioReleaseIncarnation({ format: STUDIO_RELEASE_INCARNATION_FORMAT, ...input });
  if (built === null) throw new Error("the release incarnation input is not valid");
  return built;
}

/** The id the scan bookkeeping carries: the run and the attempt that started the incarnation. */
export function studioReleaseIncarnationId(incarnation: StudioReleaseIncarnation): string {
  return `${incarnation.deployRunId}-${incarnation.attempt}`;
}

/**
 * The drained record: the deploy's statement that nothing of an earlier release is writing any more, so the release refresh may open for the incarnation it
 * names. The deploy writes it (scripts/studio-migrations/hold-attestation-revoke.ts --drained) after the App Hosting release, once the old revision's request
 * timeout has passed and no execution of an earlier image is unfinished. Until it names the incarnation, `studioReleaseIncarnationOf` reads none, so the refresh
 * stays closed; ordinary work is never fenced by it, so a failed deploy leaves the serving revision working.
 */
export const STUDIO_RELEASE_DRAINED_PATH = "studioHold/releaseDrained";
export const STUDIO_RELEASE_DRAINED_FORMAT = "studio-release-drained-v1";

export interface StudioReleaseDrained {
  readonly format: typeof STUDIO_RELEASE_DRAINED_FORMAT;
  /** The `studioReleaseIncarnationId` of the incarnation it opens. */
  readonly incarnation: string;
  /** The run of the deploy workflow that drained, and the attempt of that run. */
  readonly deployRunId: string;
  readonly attempt: string;
  readonly at: string;
}

/** An incarnation id is `<run>-<attempt>` (studioReleaseIncarnationId). */
const INCARNATION_ID = /^[1-9][0-9]{0,19}-[1-9][0-9]{0,3}$/;

/** Parses a drained record. Any doubt is null: a wrong format, an unknown member, an incarnation id that is not `<run>-<attempt>`, a run or an attempt that is not a number, or a time that is not an instant. */
export function parseStudioReleaseDrained(raw: unknown): StudioReleaseDrained | null {
  if (!plain(raw) || !exactKeys(raw, ["at", "attempt", "deployRunId", "format", "incarnation"])) return null;
  const { format, incarnation, deployRunId, attempt, at } = raw;
  if (format !== STUDIO_RELEASE_DRAINED_FORMAT || typeof incarnation !== "string" || !INCARNATION_ID.test(incarnation) || !isStudioDeployRunId(deployRunId) || !isStudioDeployAttempt(attempt) || !isoInstant(at)) return null;
  return { format, incarnation, deployRunId, attempt, at };
}

/** The document the deploy's drain step writes. It throws on an input the reader would not accept, so the writer and the reader cannot disagree. */
export function buildStudioReleaseDrained(input: Omit<StudioReleaseDrained, "format">): StudioReleaseDrained {
  const built = parseStudioReleaseDrained({ format: STUDIO_RELEASE_DRAINED_FORMAT, ...input });
  if (built === null) throw new Error("the release drained input is not valid");
  return built;
}

/**
 * The incarnation id of the release this process runs, read through the reader it is given: the id when the stored incarnation parses and names `releaseKey` and the
 * drained record names that same incarnation; null for any other document or none, and for an incarnation the drained record does not name. A memory store is the test
 * seam (the same one as the generation): with no incarnation it reads "local", and with a parsed incarnation and no drained record the incarnation counts as drained.
 * A non-memory store requires the record.
 */
export function studioReleaseIncarnationOf(rt: Pick<StudioRuntime, "db">, releaseKey: string): (reader: Pick<StateTransaction, "get">) => Promise<string | null> {
  return async (reader) => {
    const memory = studioLiveInner(rt.db) instanceof MemoryStateDatabase;
    const raw = await reader.get<unknown>(STUDIO_RELEASE_INCARNATION_PATH);
    if (raw === null) return memory ? "local" : null;
    const incarnation = parseStudioReleaseIncarnation(raw);
    if (incarnation === null || incarnation.releaseKey !== releaseKey) return null;
    const id = studioReleaseIncarnationId(incarnation);
    const rawDrained = await reader.get<unknown>(STUDIO_RELEASE_DRAINED_PATH);
    if (rawDrained === null) return memory ? id : null;
    return parseStudioReleaseDrained(rawDrained)?.incarnation === id ? id : null;
  };
}

/**
 * Whether a process of the release `releaseKey` may commit an ordinary moved-binding terminal result (the gate finished `binding_moved` on a binding this process cannot read as live),
 * read in the committing transaction. True with no drain record (a deploy that has not drained, or one that failed, changes nothing for the serving revision) and for a record that
 * does not parse. Otherwise true only when the record names the incarnation of this process's own release key: a stalled handler of an earlier release that wakes after the drain
 * would finish a check the new release's refresh enqueued on a binding it never measured, and the new release would then find evidence on that binding and never measure it.
 * The record's incarnation is compared with the stored incarnation of this release key; any other key, or none, is another release's.
 */
export async function studioDrainAllowsFinish(reader: Pick<StateTransaction, "get">, releaseKey: string): Promise<boolean> {
  const drained = parseStudioReleaseDrained(await reader.get<unknown>(STUDIO_RELEASE_DRAINED_PATH));
  if (drained === null) return true;
  const incarnation = parseStudioReleaseIncarnation(await reader.get<unknown>(STUDIO_RELEASE_INCARNATION_PATH));
  return incarnation !== null && incarnation.releaseKey === releaseKey && studioReleaseIncarnationId(incarnation) === drained.incarnation;
}

/** The explicit service-only admission of the finish guard (studioDrainAllowsFinish): a process with a rollout id is the service; a job has none and never gets it. */
export function studioServiceDrainGuard(rt: Pick<StudioRuntime, "identity">): { readonly drainGuard?: true } {
  return rt.identity?.rolloutId === undefined ? {} : { drainGuard: true };
}

/**
 * What every loop runtime a studio process builds takes from its studio runtime, derived in this one place (drain-guard-inventory.test.ts fails a gate runner call that does not spread it):
 * the service's drain guard, and the reader of the verified finished render that an assembly check measures. The ordinary loop runs a free assembly action a deferred refresh left pending
 * (a journal replay reaches it), and without a render it would record a held result on the live binding that nothing re-decides. Editorial is loaded lazily, off the front-door closure.
 */
export function studioLoopOptionsOf(rt: StudioRuntime, address: StudioAddress): { readonly drainGuard?: true; readonly editorialEvidenceFor: (state: StudioBindingState) => Promise<StudioBindingState["editorialEvidence"]> } {
  return { ...studioServiceDrainGuard(rt), editorialEvidenceFor: async (state) => (await import("./editorial/evidence.ts")).readFinishedEvidence(rt, address, state) };
}

/**
 * Whether the generation in the store is the deploy this drain records: the run that recorded it, and the attempt its rollout id names. A
 * deploy that started after it, another attempt of the same run and a store with no generation are all false. Never throws: any doubt is false.
 */
export function studioDeployGenerationIs(raw: unknown, drain: { readonly deployRunId: string; readonly revision: string; readonly rollout: string }): boolean {
  const generation = parseStudioDeployGeneration(raw);
  const attempt = studioRolloutAttempt(drain.rollout, drain.revision, drain.deployRunId);
  return generation !== null && attempt !== null && generation.deployRunId === drain.deployRunId && generation.attempt === attempt;
}

/**
 * The fence a release refresh passes every write it makes through (work-index.ts studioRefreshFencedDatabase): true while the deploy generation
 * names the deploy this process was started from, which is the run and the attempt its rollout id names. A deploy that started after this
 * process (or a re-run of its own) writes a generation that names another build, so the process stops being current at that deploy's revoke
 * step, before it rolls anything. An earlier build served again by a rollback names an older run and stays not current until a deploy forward.
 *
 * A store with no generation is current only in memory (the same test seam as hasStudioHoldWriterCutover): a deployed store is written by the
 * revoke step of every deploy, so one with none, a document that does not parse, or a process with no identity or no rollout id is not current.
 * It reads the document through the reader it is given, so inside a transaction the read is part of that transaction.
 */
export function studioRolloutFenceOf(rt: Pick<StudioRuntime, "db" | "identity">): (reader: Pick<StateTransaction, "get">) => Promise<boolean> {
  return async (reader) => {
    const raw = await reader.get<unknown>(STUDIO_DEPLOY_GENERATION_PATH);
    if (raw === null) return studioLiveInner(rt.db) instanceof MemoryStateDatabase;
    const generation = parseStudioDeployGeneration(raw);
    const identity = rt.identity;
    if (generation === null || identity === undefined || identity.rolloutId === undefined) return false;
    return studioRolloutAttempt(identity.rolloutId, identity.sourceRevision, generation.deployRunId) === generation.attempt;
  };
}

/**
 * Parses an attestation document. Any doubt is null: a wrong format, an unknown member, a writer list that is not the
 * code inventory, a drain with anything still running, no image digest or no rollout, a rollout that is not the one that run created for that
 * commit, an inventory field that is not what the operator writes, or a signature that is not the shape of an Ed25519 signature. Whether the
 * signature is the operator's is not decided here.
 */
export function parseStudioWriterAttestation(raw: unknown, writerInventory?: { readonly protocol: string; readonly writers: readonly string[] }): StudioWriterAttestation | null {
  if (!plain(raw) || !exactKeys(raw, ["at", "database", "drain", "format", "holdProtocol", "inventory", "signature", "writers", "writtenBy"])) return null;
  const { format, database, holdProtocol, writers, drain, inventory, writtenBy, at, signature } = raw;
  if (writerInventory === undefined || !reference(writerInventory.protocol) || writerInventory.writers.length === 0
    || !writerInventory.writers.every(reference) || new Set(writerInventory.writers).size !== writerInventory.writers.length) return null;
  if (format !== STUDIO_WRITER_ATTESTATION_FORMAT || holdProtocol !== writerInventory.protocol) return null;
  if (!reference(database) || !reference(writtenBy) || !isoInstant(at) || typeof signature !== "string" || !SIGNATURE.test(signature)) return null;
  if (!Array.isArray(writers) || writers.length !== writerInventory.writers.length || new Set(writers).size !== writers.length
    || !writerInventory.writers.every((id) => writers.includes(id))) return null;
  if (!plain(drain) || !exactKeys(drain, ["deployRunId", "earlierImageExecutions", "image", "revision", "rollout"])
    || typeof drain.deployRunId !== "string" || !RUN_ID.test(drain.deployRunId)
    || typeof drain.revision !== "string" || !REVISION.test(drain.revision)
    || typeof drain.image !== "string" || !DIGEST.test(drain.image) || drain.earlierImageExecutions !== 0
    || typeof drain.rollout !== "string" || !ROLLOUT_ID.test(drain.rollout) || !studioRolloutIdNames(drain.rollout, drain.revision, drain.deployRunId)) return null;
  if (!plain(inventory) || !exactKeys(inventory, ["digest", "productions", "runId"])
    || typeof inventory.runId !== "string" || !RUN_ID.test(inventory.runId)
    || typeof inventory.digest !== "string" || !DIGEST.test(inventory.digest)
    || typeof inventory.productions !== "number" || !Number.isSafeInteger(inventory.productions) || inventory.productions < 0) return null;
  return {
    format, database, holdProtocol, writers: [...writers] as string[],
    drain: { deployRunId: drain.deployRunId, revision: drain.revision, image: drain.image, rollout: drain.rollout, earlierImageExecutions: 0 },
    inventory: { runId: inventory.runId, digest: inventory.digest, productions: inventory.productions },
    writtenBy, at, signature,
  };
}

/** The stored writer attestation when it parses and lists exactly the code's writers, or null. Reads only; whether the signature is the operator's is not decided here. */
export async function readStudioWriterAttestation(reader: Pick<StateTransaction, "get">, inventory?: { readonly protocol: string; readonly writers: readonly string[] }): Promise<StudioWriterAttestation | null> {
  return parseStudioWriterAttestation(await reader.get<unknown>(STUDIO_WRITER_ATTESTATION_PATH), inventory);
}

/**
 * The bytes the operator signs: everything in the document but the signature, the writers in a fixed order, as one positional
 * JSON array so no member can move into another. Any change to the store, protocol, writers, drain (its run, commit, image and rollout),
 * inventory, author or time changes it.
 */
export function studioWriterAttestationMessage(body: Omit<StudioWriterAttestation, "signature">): Buffer {
  return Buffer.from(`${MESSAGE_DOMAIN}${JSON.stringify([
    body.format, body.database, body.holdProtocol, [...body.writers].sort(),
    [body.drain.deployRunId, body.drain.revision, body.drain.image, body.drain.rollout, body.drain.earlierImageExecutions],
    [body.inventory.runId, body.inventory.digest, body.inventory.productions], body.writtenBy, body.at,
  ])}`, "utf8");
}

/** The SPKI PEM public key of an Ed25519 private key, which is what a runtime is configured with. */
export function studioAttestationPublicKeyOf(privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the attestation signing key must be an Ed25519 private key");
  return createPublicKey(key).export({ type: "spki", format: "pem" }).toString().trim();
}

/** Builds the document the reader accepts, signed with the operator's key, so the operator and the reader cannot disagree about its shape. */
export function buildStudioWriterAttestation(input: StudioWriterAttestationInput, signingKeyPem: string): StudioWriterAttestation {
  const body = {
    format: STUDIO_WRITER_ATTESTATION_FORMAT, database: input.database, holdProtocol: input.holdWriterInventory.protocol,
    writers: [...input.holdWriterInventory.writers],
    drain: { deployRunId: input.drain.deployRunId, revision: input.drain.revision, image: input.drain.image, rollout: input.drain.rollout, earlierImageExecutions: 0 },
    inventory: { runId: input.inventory.runId, digest: input.inventory.digest, productions: input.inventory.productions },
    writtenBy: input.writtenBy, at: input.at,
  } as const;
  const key = createPrivateKey(signingKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("the attestation signing key must be an Ed25519 private key");
  const built = parseStudioWriterAttestation({ ...body, signature: sign(null, studioWriterAttestationMessage(body), key).toString("base64url") }, input.holdWriterInventory);
  if (built === null) throw new Error("the writer attestation input is not valid");
  return built;
}

function signatureHolds(attestation: StudioWriterAttestation, publicKeyPem: string): boolean {
  try {
    // Only a public key verifies. A private key PEM would also derive one, and a runtime must never be configured with that.
    if (!publicKeyPem.trimStart().startsWith("-----BEGIN PUBLIC KEY-----")) return false;
    const key = createPublicKey(publicKeyPem);
    return key.asymmetricKeyType === "ed25519" && verify(null, studioWriterAttestationMessage(attestation), key, Buffer.from(attestation.signature, "base64url"));
  } catch {
    return false;
  }
}

/**
 * Whether a stored attestation opens the hold for this runtime. The runtime's own identity is what the document is checked
 * against: the store it writes, the commit, the image and the rollout it runs, and the operator's public key it was configured with. The drain
 * a deploy recorded proves that no earlier image still writes when that deploy is the one serving, so a document drained by another
 * deployment is stale however well formed. Two rollouts of one commit are two deployments, and so are two builds that run one image: the
 * rollout id, which is unique to a run and an attempt of the deploy, tells them apart. The runtime and media identities can write this
 * store, so a document is evidence only when the operator's signature over it verifies; a runtime configured with no key, or one that does
 * not know its image or its rollout, accepts none. Never throws: any doubt is false.
 */
export function studioWriterAttestationHolds(raw: unknown, identity: StudioStoreIdentity | undefined): boolean {
  if (identity === undefined || !reference(identity.database) || identity.imageDigest === undefined || identity.rolloutId === undefined || identity.attestationPublicKey === undefined) return false;
  const attestation = parseStudioWriterAttestation(raw, identity.holdWriterInventory);
  return attestation !== null && attestation.database === identity.database && attestation.drain.revision === identity.sourceRevision
    && attestation.drain.image === identity.imageDigest && attestation.drain.rollout === identity.rolloutId && signatureHolds(attestation, identity.attestationPublicKey);
}

/**
 * Whether the writers of this store have been attested for the hold protocol. It is read inside the transaction that
 * commits Pause, Archive or Restore, so a revoked or replaced attestation cannot survive that commit, and its signature is
 * verified there too.
 *
 * A deployed store is open only through the attestation document. The optional simulation is a test seam: it is accepted
 * for an in-memory store alone, it does not attest to a deployment, and it is never consulted for a deployed database.
 */
export async function hasStudioHoldWriterCutover(rt: StudioRuntime, tx: StateTransaction): Promise<boolean> {
  try {
    if (studioLiveInner(rt.db) instanceof MemoryStateDatabase && rt.testOnlySimulatedHoldWriterCutover !== undefined) {
      return await rt.testOnlySimulatedHoldWriterCutover({ get: <T>(path: string) => tx.get<T>(path) }) === true;
    }
    if (rt.identity === undefined) return false;
    return studioWriterAttestationHolds(await tx.get<unknown>(STUDIO_WRITER_ATTESTATION_PATH), rt.identity);
  } catch {
    return false;
  }
}
