import { createHash, randomBytes } from "node:crypto";
import { mediaControlsSchema, type StudioMediaControls } from "../../../../core/src/studio/media-controls.ts";
import type { ControlMedium } from "../../../../core/src/studio/common.ts";
import type { StudioCheckJudge } from "../../../../core/src/studio/gate-release.ts";
import type { Json, StateDatabase, StateTransaction } from "../production-state.ts";
import { studioDigest, type StudioAssertionVerifier, type StudioPerson } from "./contract.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { STUDIO_CHALLENGE_LIFETIME_MS } from "./review.ts";

export type StudioCheckRefusal = "not_found" | "view_changed" | "files_missing" | "run_not_met" | "note_required" | "challenge_consumed" | "challenge_expired" | "invalid_assertion";
export class StudioCheckRefused extends Error {
 constructor(readonly code: StudioCheckRefusal) { super(code); }
}
const refuse = (code: StudioCheckRefusal): never => { throw new StudioCheckRefused(code); };
const json = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
const encoded = (value: string): string => Buffer.from(value).toString("base64url");
const hash = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const root = (instrument: string, medium: ControlMedium): string => {
 if (!/^[a-z][a-z0-9-]*$/.test(instrument) || !["document", "image", "photoreal", "cel_animation", "audio"].includes(medium)) return refuse("not_found");
 return `studioChecks/${instrument}~${medium}`;
};
export const studioCheckRunPath = (instrument: string, medium: ControlMedium, runId: string): string => `${root(instrument, medium)}/runs/${encoded(runId)}`;
export const studioCheckRunHeadPath = (instrument: string, medium: ControlMedium, manifestDigest: string, judge: StudioCheckJudge | null): string => `${root(instrument, medium)}/runHeads/${encoded(studioDigest({ manifestDigest, judge }))}`;
export const studioCheckCallPath = (instrument: string, medium: ControlMedium, callId: string): string => `${root(instrument, medium)}/calls/${encoded(callId)}`;
export const studioCheckChallengePath = (instrument: string, medium: ControlMedium, challengeId: string): string => `${root(instrument, medium)}/challenges/${encoded(challengeId)}`;
export const studioCheckConsumedPath = (instrument: string, medium: ControlMedium, challengeId: string): string => `${studioCheckChallengePath(instrument, medium, challengeId)}/consumed/current`;
export const studioCheckCallHeadPath = (instrument: string, medium: ControlMedium, manifestDigest: string, judge: StudioCheckJudge | null): string => `${root(instrument, medium)}/callHeads/${encoded(studioDigest({ manifestDigest, judge }))}`;

/** The G6 runner writes the immutable run and advances runHead together. */
export interface StudioCheckRun {
 readonly format: "studio-check-run-v1";
 readonly instrument: string;
 readonly medium: ControlMedium;
 readonly manifestDigest: string;
 readonly runId: string;
 readonly checks: readonly string[];
 readonly judge: StudioCheckJudge | null;
 readonly results: readonly { readonly controlId: string; readonly outcome: "pass" | "not_pass"; readonly reason: string | null }[];
}
export interface StudioCheckCall {
 readonly format: "studio-check-call-v1";
 readonly callId: string; readonly call: "accept" | "send_back"; readonly instrument: string; readonly medium: ControlMedium;
 readonly manifestDigest: string; readonly runId: string; readonly runDigest: string; readonly checks: readonly string[];
 readonly judge: StudioCheckJudge | null; readonly recordDigest: string; readonly note: string | null;
 readonly actor: StudioPerson; readonly credentialId: string; readonly challengeId: string; readonly at: number;
 readonly goodCount?: number; readonly badCount?: number;
}
export interface StudioCheckCandidate {
 readonly manifest: StudioMediaControls; readonly manifestDigest: string;
 readonly files: readonly { readonly sha256: string; readonly mediaType: string; readonly bytes: number; readonly present: boolean }[];
}
/** The reader supplies the committed candidate bytes and checks bucket bytes, never client-supplied facts. */
export interface StudioCheckSources {
 candidate(instrument: string, medium: ControlMedium): Promise<Uint8Array | null>;
 file(sha256: string): Promise<Uint8Array | null>;
 /** Access must be checked from transaction state when invoked with a transaction. */
 allowed(actor: StudioPerson, tx: StateTransaction): Promise<boolean>;
}
export async function loadStudioCheckCandidate(sources: Pick<StudioCheckSources, "candidate" | "file">, instrument: string, medium: ControlMedium): Promise<StudioCheckCandidate> {
 root(instrument, medium);
 const bytes = await sources.candidate(instrument, medium);
 if (bytes === null) return refuse("not_found");
 let manifest: StudioMediaControls;
 try { manifest = mediaControlsSchema.parse(JSON.parse(new TextDecoder().decode(bytes))); } catch { return refuse("not_found"); }
 if (manifest.instrument !== instrument || manifest.medium !== medium) return refuse("not_found");
 const files = await Promise.all(manifest.controls.flatMap(c => c.subject.media).map(async file => {
  const content = await sources.file(file.sha256);
  return { ...file, present: content !== null && content.byteLength === file.bytes && hash(content) === file.sha256 };
 }));
 return { manifest, manifestDigest: hash(bytes), files };
}

/** Only files of checks this set can run are required for a mechanical confirmation. */
export function studioCheckFilesMissing(candidate: StudioCheckCandidate): boolean {
 const entry = STUDIO_INSTRUMENTS()[candidate.manifest.instrument];
 const unbuilt = candidate.manifest.kind === "measurement" && entry?.kind === "media" ? entry.judged : [];
 const required = new Set(candidate.manifest.controls.filter(control => !unbuilt.includes(control.check)).flatMap(control => control.subject.media.map(file => file.sha256)));
 return candidate.files.some(file => required.has(file.sha256) && !file.present);
}
interface Head { readonly runId: string; readonly runDigest: string }
interface CallHead { readonly callId: string }
interface Bound { readonly manifestDigest: string; readonly runId: string; readonly runDigest: string; readonly checks: readonly string[]; readonly judge: StudioCheckJudge | null; readonly callHead: string | null; readonly goodCount: number; readonly badCount: number; readonly met: boolean }
interface Challenge { readonly format: "studio-check-challenge-v1"; readonly actor: StudioPerson; readonly call: "accept" | "send_back"; readonly note: string | null; readonly bound: Bound; readonly createdAt: number; readonly expiresAt: number; readonly nonce: string }
export interface StudioCheckCallOptions { readonly sources: StudioCheckSources; readonly clock?: () => number }
export interface StudioCheckRecordOptions extends StudioCheckCallOptions { readonly verifier: StudioAssertionVerifier }
const digest = (value: unknown): string => studioDigest(json(value));
function validateRun(candidate: StudioCheckCandidate, run: StudioCheckRun, head: Head): Bound {
 if (run.format !== "studio-check-run-v1" || run.instrument !== candidate.manifest.instrument || run.medium !== candidate.manifest.medium || run.manifestDigest !== candidate.manifestDigest || run.runId !== head.runId || digest(run) !== head.runDigest) return refuse("view_changed");
 const checks = [...run.checks].sort();
 if (checks.length === 0 || new Set(checks).size !== checks.length || checks.some((v, i) => v !== run.checks[i])) return refuse("run_not_met");
 if ((candidate.manifest.kind === "read") !== (run.judge !== null)) return refuse("run_not_met");
 const controls = candidate.manifest.controls;
 const entry = STUDIO_INSTRUMENTS()[candidate.manifest.instrument];
 const unbuilt = candidate.manifest.kind === "measurement" && entry?.kind === "media" ? entry.judged : [];
 const active = controls.filter(control => !unbuilt.includes(control.check));
 const expectedChecks = [...new Set(active.map(control => control.check))].sort();
 const unique = new Set(controls.map(c => c.id)).size === controls.length && run.results.length === controls.length && new Set(run.results.map(r => r.controlId)).size === run.results.length;
 const covered = checks.length === expectedChecks.length && checks.every((check, index) => check === expectedChecks[index]);
 const met = unique && covered && active.length > 0 && controls.every(control => {
  const result = run.results.find(r => r.controlId === control.id);
  if (unbuilt.includes(control.check)) return result?.outcome === "not_pass" && result.reason === "not_built_here";
  return result !== undefined && result.reason !== "could_not_run" && result.reason !== "not_built_here" && result.outcome === control.expect && (control.expect !== "not_pass" || result.reason === control.reason);
 }) && checks.every(check => active.some(c => c.check === check && c.expect === "pass") && active.some(c => c.check === check && c.expect === "not_pass"));
 return { manifestDigest: candidate.manifestDigest, runId: run.runId, runDigest: head.runDigest, checks, judge: run.judge, callHead: null, met,
  goodCount: active.filter(c => c.expect === "pass").length, badCount: active.filter(c => c.expect === "not_pass").length };
}

/** A view may show a run as met only under the same rules the confirmation uses. */
export function studioCheckRunMet(candidate: StudioCheckCandidate, run: StudioCheckRun | null): boolean {
 if (run === null) return false;
 try { return validateRun(candidate, run, { runId: run.runId, runDigest: digest(run) }).met; }
 catch (error) { if (error instanceof StudioCheckRefused) return false; throw error; }
}
async function current(tx: StateTransaction, candidate: StudioCheckCandidate, judge: StudioCheckJudge | null): Promise<Bound> {
 const { instrument, medium } = candidate.manifest;
 const head = await tx.get<Head>(studioCheckRunHeadPath(instrument, medium, candidate.manifestDigest, judge));
 if (!head || typeof head.runId !== "string") return refuse("run_not_met");
 const run = await tx.get<StudioCheckRun>(studioCheckRunPath(instrument, medium, head.runId));
 const callHead = await tx.get<CallHead>(studioCheckCallHeadPath(instrument, medium, candidate.manifestDigest, judge));
 if (!run) return refuse("run_not_met");
 if (digest(run.judge) !== digest(judge)) return refuse("view_changed");
 return { ...validateRun(candidate, run, head), callHead: callHead?.callId ?? null };
}
export function studioCheckViewDigest(candidate: StudioCheckCandidate, bound: Bound | null): string {
 return digest({ schema: "studio-check-view-v1", manifestDigest: candidate.manifestDigest, files: candidate.files, bound });
}
export async function readStudioCheckView(db: StateDatabase, sources: StudioCheckSources, instrument: string, medium: ControlMedium, actor: StudioPerson, judge: StudioCheckJudge | null = null): Promise<{ candidate: StudioCheckCandidate; viewDigest: string; latestCall: StudioCheckCall | null; run: StudioCheckRun | null; runHead: Head | null; callHead: CallHead | null }> {
 const candidate = await loadStudioCheckCandidate(sources, instrument, medium);
 return db.transaction(async tx => {
  if (!(await sources.allowed(actor, tx))) return refuse("not_found");
  const head = await tx.get<Head>(studioCheckRunHeadPath(instrument, medium, candidate.manifestDigest, judge));
  const callHead = await tx.get<CallHead>(studioCheckCallHeadPath(instrument, medium, candidate.manifestDigest, judge));
  const latestCall = callHead === null ? null : await tx.get<StudioCheckCall>(studioCheckCallPath(instrument, medium, callHead.callId));
  const run = head === null ? null : await tx.get<StudioCheckRun>(studioCheckRunPath(instrument, medium, head.runId));
  if (head === null) return { candidate, latestCall: null, run, runHead: head, callHead, viewDigest: studioCheckViewDigest(candidate, null) };
  try {
   const bound = await current(tx, candidate, judge);
   const expectedRecord = latestCall === null ? null : digest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest: bound.manifestDigest, runId: bound.runId, runDigest: bound.runDigest, checks: bound.checks, judge: bound.judge });
   const validCall = latestCall !== null && latestCall.callId === callHead?.callId && latestCall.instrument === instrument && latestCall.medium === medium && latestCall.manifestDigest === bound.manifestDigest && latestCall.runId === bound.runId && latestCall.runDigest === bound.runDigest && digest(latestCall.checks) === digest(bound.checks) && digest(latestCall.judge) === digest(bound.judge) && latestCall.recordDigest === expectedRecord && (latestCall.call !== "accept" || bound.met);
   return { candidate, latestCall: validCall ? latestCall : null, run, runHead: head, callHead, viewDigest: studioCheckViewDigest(candidate, bound) };
  } catch (error) {
   if (!(error instanceof StudioCheckRefused) || (error.code !== "view_changed" && error.code !== "run_not_met")) throw error;
   return { candidate, latestCall: null, run: null, runHead: head, callHead, viewDigest: digest({ schema: "studio-check-stale-view-v1", manifestDigest: candidate.manifestDigest, files: candidate.files, head, callHead }) };
  }
 });
}
export async function prepareStudioCheckCall(db: StateDatabase, instrument: string, medium: ControlMedium, input: { readonly actor: StudioPerson; readonly viewDigest: string; readonly call: "accept" | "send_back"; readonly note: string | null; readonly judge?: StudioCheckJudge | null }, options: StudioCheckCallOptions): Promise<{ challengeId: string; challenge: Challenge }> {
 if (input.call === "send_back" && !input.note?.trim()) return refuse("note_required");
 const candidate = await loadStudioCheckCandidate(options.sources, instrument, medium);
 if (input.call === "accept" && studioCheckFilesMissing(candidate)) return refuse("files_missing");
 const now = (options.clock ?? Date.now)();
 return db.transaction(async tx => {
  if (!(await options.sources.allowed(input.actor, tx))) return refuse("not_found");
  const bound = await current(tx, candidate, input.judge ?? null);
  if (studioCheckViewDigest(candidate, bound) !== input.viewDigest) return refuse("view_changed");
  if (input.call === "accept" && !bound.met) return refuse("run_not_met");
  const challenge: Challenge = { format: "studio-check-challenge-v1", actor: input.actor, call: input.call, note: input.note, bound, createdAt: now, expiresAt: now + STUDIO_CHALLENGE_LIFETIME_MS, nonce: randomBytes(32).toString("base64url") };
  const challengeId = `check-challenge-${digest({ instrument, medium, challenge })}`;
  tx.create(studioCheckChallengePath(instrument, medium, challengeId), challenge);
  return { challengeId, challenge };
 });
}
export async function recordStudioCheckCall(db: StateDatabase, instrument: string, medium: ControlMedium, input: { readonly actor: StudioPerson; readonly challengeId: string; readonly response: Json }, options: StudioCheckRecordOptions): Promise<StudioCheckCall> {
 const path = studioCheckChallengePath(instrument, medium, input.challengeId);
 const challenge = await db.get<Challenge>(path);
 if (!challenge || digest(challenge.actor) !== digest(input.actor)) return refuse("not_found");
 if (await db.get(studioCheckConsumedPath(instrument, medium, input.challengeId))) return refuse("challenge_consumed");
 if ((options.clock ?? Date.now)() >= challenge.expiresAt) return refuse("challenge_expired");
 let credentialId: string;
 try { credentialId = (await options.verifier.verify({ challenge: json(challenge), response: input.response })).credentialId; } catch { return refuse("invalid_assertion"); }
 if (!credentialId?.trim()) return refuse("invalid_assertion");
 const candidate = await loadStudioCheckCandidate(options.sources, instrument, medium);
 if (candidate.manifestDigest !== challenge.bound.manifestDigest) return refuse("view_changed");
 if (challenge.call === "accept" && studioCheckFilesMissing(candidate)) return refuse("files_missing");
 return db.transaction(async tx => {
  const stored = await tx.get<Challenge>(path);
  const consumed = await tx.get(studioCheckConsumedPath(instrument, medium, input.challengeId));
  if (!stored || digest(stored) !== digest(challenge) || digest(stored.actor) !== digest(input.actor)) return refuse("not_found");
  if (consumed) return refuse("challenge_consumed");
  const at = (options.clock ?? Date.now)();
  if (at >= stored.expiresAt) return refuse("challenge_expired");
  if (!(await options.sources.allowed(input.actor, tx))) return refuse("not_found");
  const bound = await current(tx, candidate, stored.bound.judge);
  if (stored.call === "accept" && !bound.met) return refuse("run_not_met");
  if (digest(bound) !== digest(stored.bound)) return refuse("view_changed");
  const { manifestDigest, runId, runDigest, checks, judge, goodCount, badCount } = bound;
  const recordDigest = digest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest, runId, runDigest, checks, judge });
  const callId = `check-call-${digest({ challengeId: input.challengeId })}`;
  const record: StudioCheckCall = { format: "studio-check-call-v1", callId, call: stored.call, instrument, medium, manifestDigest, runId, runDigest, checks, judge, recordDigest, note: stored.note, actor: stored.actor, credentialId, challengeId: input.challengeId, at, ...(stored.call === "accept" ? { goodCount, badCount } : {}) };
  tx.create(studioCheckCallPath(instrument, medium, callId), record);
  tx.create(studioCheckConsumedPath(instrument, medium, input.challengeId), { callId, credentialId, consumedAt: at });
  tx.set(studioCheckCallHeadPath(instrument, medium, manifestDigest, judge), { callId });
  return record;
 });
}
