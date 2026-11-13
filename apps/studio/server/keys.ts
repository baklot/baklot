/**
 * Provider keys (L81). Saving or removing a key is a passkey step bound to `{provider, keyDigest}`, where keyDigest is the
 * sha256 of the key. The save record carries the key: the engine hashes it and records the step against that digest, so a
 * step prepared for another key refuses before anything is sealed. The sealed record goes through the vault (L68). The key
 * plaintext is kept in memory for the one call that seals or digests it; it reaches no stored record, log line or view.
 */
import { createHash } from "node:crypto";
import type { StudioPerson } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { KEY_PROVIDERS, type KeyProvider } from "../../../packages/pipeline/src/hosted/studio/interpretation-availability.ts";
import type { StudioServerDeps } from "./deps.ts";
import { FormRefused, objectOf, stringOf } from "./forms.ts";
import { prepareStudioPasskeyStep, PasskeyRefused, recordStudioPasskeyStep, type PasskeyRelyingParty, type PreparedPasskeyStep } from "./passkeys.ts";
import { revokeStudioCredentialAt, studioVault } from "./vault.ts";

/** The longest key the form accepts. Provider keys are far shorter; the bound stops an oversized body reaching the vault. */
export const MAX_KEY_LENGTH = 4096;

const KEY_DIGEST = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The sha256 of a key's UTF-8 bytes, lowercase hex. The browser computes the same value before it sends the key. */
export function keyDigestOf(key: string): string {
 return createHash("sha256").update(key, "utf8").digest("hex");
}

export function keyProviderOf(value: unknown): KeyProvider {
 if (typeof value !== "string" || !(KEY_PROVIDERS as readonly string[]).includes(value)) {
  throw new FormRefused("unknown_provider", "a key can be saved for openai or gemini only");
 }
 return value as KeyProvider;
}

function keyOf(value: unknown): string {
 const key = stringOf(value, "key");
 if (key.length > MAX_KEY_LENGTH || CONTROL.test(key)) throw new FormRefused("invalid_payload", "key is not a provider key");
 return key;
}

function saveKeyPurpose(provider: KeyProvider): string {
 return `save-key:${provider}`;
}

function removeKeyPurpose(provider: KeyProvider): string {
 return `remove-key:${provider}`;
}

export interface KeyStatus {
 readonly provider: KeyProvider;
 readonly state: "active" | "revoked" | "missing";
 readonly revision: number;
}

/** Each key's state and revision, read from the vault's records. No key value is read out. */
export async function keyStatuses(deps: StudioServerDeps, accountId: string): Promise<KeyStatus[]> {
 const vault = studioVault(deps);
 const statuses: KeyStatus[] = [];
 for (const provider of KEY_PROVIDERS) {
  const meta = await vault.metadata({ accountId }, provider);
  statuses.push({ provider, state: meta.state, revision: meta.revision });
 }
 return statuses;
}

/** Prepares the save step: the browser sends its key's digest, the engine binds the step to `{provider, keyDigest}`. */
export async function prepareKeySave(deps: StudioServerDeps, person: StudioPerson, input: unknown): Promise<PreparedPasskeyStep> {
 const body = objectOf(input, "the key request");
 const provider = keyProviderOf(body.provider);
 if (typeof body.keyDigest !== "string" || !KEY_DIGEST.test(body.keyDigest)) {
  throw new FormRefused("invalid_payload", "keyDigest must be the lowercase hex sha256 of the key");
 }
 return prepareStudioPasskeyStep(deps.db, person, saveKeyPurpose(provider), { provider, keyDigest: body.keyDigest }, deps.clock);
}

/**
 * Records the save. The step must have been prepared for `{provider, keyDigest: sha256(key)}`: a key other than the one the
 * step names is refused as a binding mismatch, and nothing is sealed. A verified step is consumed, then the vault seals.
 */
export async function recordKeySave(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown): Promise<{ readonly provider: KeyProvider; readonly revision: number }> {
 const body = objectOf(input, "the key request");
 const provider = keyProviderOf(body.provider);
 const key = keyOf(body.key);
 await recordStudioPasskeyStep(
  deps.db,
  { stepId: stringOf(body.stepId, "stepId"), person, purpose: saveKeyPurpose(provider), binding: { provider, keyDigest: keyDigestOf(key) }, response: body.response },
  { rp, clock: deps.clock },
 );
 const saved = await studioVault(deps).save({ accountId: person.accountId }, provider, key);
 return { provider, revision: saved.revision };
}

/** Prepares the remove step, bound to the digest of the saved key. */
export async function prepareKeyRemove(deps: StudioServerDeps, person: StudioPerson, input: unknown): Promise<PreparedPasskeyStep> {
 const provider = keyProviderOf(objectOf(input, "the key request").provider);
 const vault = studioVault(deps);
 const context = { accountId: person.accountId };
 const meta = await vault.metadata(context, provider);
 if (meta.state !== "active") throw new FormRefused("key_missing", "no key is saved for this provider");
 const key = await vault.retrieveForWorker(context, provider, meta.revision);
 if (key === null) throw new FormRefused("key_missing", "no key is saved for this provider");
 return prepareStudioPasskeyStep(deps.db, person, removeKeyPurpose(provider), { provider, keyDigest: keyDigestOf(key) }, deps.clock);
}

/**
 * Records the remove (SR1-SERVER-004). The saved key is read at one revision and its digest must be the one the step names.
 * The step is then consumed and that exact revision is tombstoned in one transaction, guarded by the revision check: a
 * replacement that lands after the digest was checked makes the revision move, so the removal refuses as a binding
 * mismatch and changes nothing. Nothing is revoked before the passkey assertion verifies.
 */
export async function recordKeyRemove(deps: StudioServerDeps, rp: PasskeyRelyingParty, person: StudioPerson, input: unknown): Promise<{ readonly provider: KeyProvider; readonly revision: number }> {
 const body = objectOf(input, "the key request");
 const provider = keyProviderOf(body.provider);
 const vault = studioVault(deps);
 const context = { accountId: person.accountId };
 const meta = await vault.metadata(context, provider);
 if (meta.state !== "active") throw new FormRefused("key_missing", "no key is saved for this provider");
 const key = await vault.retrieveForWorker(context, provider, meta.revision);
 if (key === null) throw new PasskeyRefused("binding_mismatch", "the saved key changed before removal");
 await recordStudioPasskeyStep(
  deps.db,
  {
   stepId: stringOf(body.stepId, "stepId"),
   person,
   purpose: removeKeyPurpose(provider),
   binding: { provider, keyDigest: keyDigestOf(key) },
   response: body.response,
  },
  {
   rp,
   clock: deps.clock,
   within: async (tx) => {
    if (!(await revokeStudioCredentialAt(tx, person.accountId, provider, meta.revision))) {
     throw new PasskeyRefused("binding_mismatch", "the saved key changed before removal");
    }
   },
  },
 );
 return { provider, revision: meta.revision + 1 };
}
