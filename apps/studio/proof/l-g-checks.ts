import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { buildGateRelease, repoInput, CONFIRMATIONS_DIR, MEDIA_CONTROLS_DIR, MEDIA_FILES_DIR } from "../../../scripts/studio/gate-release.ts";
import type { StudioChecksView, StudioCheckSetView } from "../../../packages/pipeline/src/hosted/studio/checks-view.ts";
import { loadStudioCheckCalls, studioCheckStanding, STUDIO_HELD_CHECK, STUDIO_UNCONFIRMED_CHECK, type StudioConfirmedChecks } from "../../../packages/pipeline/src/hosted/studio/control-standing.ts";
import { studioCheckCallPath, type StudioCheckCall } from "../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_DEPENDENCY_GRAPH, type StudioEvidenceNode } from "../../../packages/pipeline/src/hosted/studio/dependency-graph.ts";
import { STUDIO_INSTRUMENTS } from "../../../packages/pipeline/src/hosted/studio/instruments/index.ts";
import type { StudioMeasurePort, StudioMediaSubject } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioLocalStack } from "../server/local-stack.ts";
import { assertPasskey, openBrowserSession, type BrowserSession } from "./browser.ts";
import { L_G_INSTRUMENT, L_G_MEDIUM, L_G_PLAN, type LGExample, type LGMedia } from "./l-g-media.ts";

/**
 * The Checks half of the l-g lane: the confirmer signs in, adds a passkey and the example files, runs the still set through the
 * inspection worker, accepts it with the passkey, and the release generator arms the check from that confirmation. Every request
 * goes through the studio's own routes in a headless browser's context; nothing leaves loopback.
 */

export const CONFIRMER = "jason@waldrip.net";
export const OUTSIDER = "reader@example.com";

export interface ChecksPathContext {
  readonly local: StudioLocalStack;
  readonly db: StateDatabase;
  readonly lines: string[];
  readonly media: LGMedia;
  readonly candidatesDir: string;
  readonly laneName: string;
  readonly address: StudioAddress;
  /** Stores bytes in the production's media store and returns the digest. */
  readonly store: (unitId: string, operation: string, bytes: Uint8Array, mediaType: string) => Promise<string>;
  readonly measure: StudioMeasurePort;
  /** The release the studio runs: the generated one, which arms nothing by confirmation. */
  readonly release: StudioGateRelease;
  /** The instrument whose read a model makes, to show an unarmed advisory check. */
  readonly advisoryInstrument: string;
}

const CHECKS = "/api/studio/checks";
const SET = `${CHECKS}/${L_G_INSTRUMENT}/${L_G_MEDIUM}`;

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

/** The newest sign-in code mailed to `email` since `after`; the server sends mail as detached work in this process. */
async function codeSince(local: StudioLocalStack, email: string, after: number): Promise<string> {
  for (let attempt = 0; attempt < 5000; attempt++) {
    const message = local.resend.messages().slice(after).filter((entry) => entry.to === email).at(-1);
    const code = message === undefined ? undefined : /\b(\d{8})\b/.exec(message.text)?.[1];
    if (code !== undefined) return code;
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
  throw new Error(`no sign-in code reached ${email}`);
}

/** Signs `email` in with the mailed code and, when asked, adds a passkey to the browser's virtual authenticator. Returns the csrf token. */
async function signIn(local: StudioLocalStack, session: BrowserSession, email: string, passkey: boolean): Promise<string> {
  const page = session.page;
  const before = local.resend.messages().length;
  await page.goto(`${local.origin}/signin`, { waitUntil: "load" });
  await page.waitForSelector('main[data-screen="signin"][data-ready="true"]');
  await page.fill("#email", email);
  await page.click('form[data-action="send-code"] button[type="submit"]');
  await page.waitForSelector('form[data-action="sign-in"]:not([hidden])');
  await page.fill("#code", await codeSince(local, email, before));
  await page.click('form[data-action="sign-in"] button[type="submit"]');
  await page.waitForSelector('main[data-screen="passkey"][data-ready="true"]');
  if (passkey) {
    const verified = page.waitForResponse((response) => new URL(response.url()).pathname === "/account/passkeys/verify", { timeout: 20_000 });
    await page.getByRole("button", { name: "Add a passkey" }).click();
    requireThat((await verified).status() === 200, "the passkey was not added");
  }
  return page.evaluate(async () => {
    const response = await fetch("/auth/session");
    const body = await response.json() as { csrfToken?: unknown };
    if (typeof body.csrfToken !== "string") throw new Error("the session has no csrf token");
    return body.csrfToken;
  });
}

interface Answer { readonly status: number; readonly body: unknown }

/** One request through the browser context, so the session cookie is the signed-in person's. */
function asPerson(local: StudioLocalStack, session: BrowserSession, csrf: string): (method: string, path: string, body?: Uint8Array | object) => Promise<Answer> {
  return async (method, path, body) => {
    const raw = body instanceof Uint8Array;
    const response = await session.context.request.fetch(`${local.origin}${path}`, {
      method,
      headers: { origin: local.origin, "x-csrf-token": csrf, ...(body === undefined ? {} : { "content-type": raw ? "application/octet-stream" : "application/json" }) },
      ...(body === undefined ? {} : { data: raw ? Buffer.from(body) : JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try { parsed = JSON.parse(text); } catch { /* a body that is not JSON stays text */ }
    return { status: response.status(), body: parsed };
  };
}

const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined);

export async function checksPath(context: ChecksPathContext): Promise<void> {
  const { local, db, lines, media, candidatesDir } = context;
  const examples: readonly LGExample[] = [media.good, media.truncated, media.sketchSize, media.wrongShape, media.blank];
  const byDigest = new Map(examples.map((example) => [example.sha256, example]));
  const hexOf = (digest: string): string => digest.slice("sha256:".length);
  let confirmer: BrowserSession | undefined;
  let outsider: BrowserSession | undefined;
  try {
    // ---- the confirmer: sign in, add a passkey, open Checks ---------------------------------------------------------------
    confirmer = await openBrowserSession();
    const csrf = await signIn(local, confirmer, CONFIRMER, true);
    const api = asPerson(local, confirmer, csrf);
    const listed = await api("GET", CHECKS);
    requireThat(listed.status === 200, `the confirmer could not read Checks: ${listed.status}`);
    const list = listed.body as StudioChecksView;
    const rows = list.groups.flatMap((group) => group.rows);
    const deciding = rows.filter((row) => row.word === "Decides now");
    requireThat(rows.length > 0 && deciding.length > 0, "the Checks list has no rows or none that decide on committed examples");
    const own = rows.find((row) => row.instrument === L_G_INSTRUMENT && row.medium === L_G_MEDIUM);
    requireThat(own?.href === `/account/checks/${L_G_INSTRUMENT}/${L_G_MEDIUM}`, "the still set has no page");
    lines.push(`checks list ${rows.length} checks; ${deciding.length} decide now on committed examples before any confirmation`);

    // ---- the example files: named files are stored, others and altered ones are refused ----------------------------------
    const wanted = list.files.filter((file) => !file.present);
    requireThat(wanted.length === examples.length, `the candidate names ${wanted.length} missing files, not ${examples.length}`);
    for (const file of wanted) {
      const example = byDigest.get(file.sha256);
      requireThat(example !== undefined, `a named file is not one of the lane's examples: ${file.sha256}`);
      const stored = await api("PUT", `${CHECKS}/files/sha256/${hexOf(file.sha256)}`, example.bytes);
      requireThat(stored.status === 200, `a named file was refused: ${stored.status} ${JSON.stringify(stored.body)}`);
    }
    const unnamed = await api("PUT", `${CHECKS}/files/sha256/${hexOf(media.unnamed.sha256)}`, media.unnamed.bytes);
    requireThat(unnamed.status === 409 && field(unnamed.body, "error") === "not_named", `an unnamed file was not refused as not_named: ${unnamed.status} ${JSON.stringify(unnamed.body)}`);
    const altered = new Uint8Array(media.good.bytes);
    altered[altered.length - 1] = (altered[altered.length - 1] ?? 0) ^ 1;
    const changed = await api("PUT", `${CHECKS}/files/sha256/${hexOf(media.good.sha256)}`, altered);
    requireThat(changed.status === 400 && field(changed.body, "error") === "digest_mismatch", `a file with one byte changed was not refused as digest_mismatch: ${changed.status} ${JSON.stringify(changed.body)}`);
    const after = (await api("GET", CHECKS)).body as StudioChecksView;
    requireThat(after.files.every((file) => file.present), "a named file is still missing after the upload");
    lines.push(`example files sent: ${wanted.length} named, 1 refused not_named, 1 with a changed byte refused digest_mismatch`);

    // ---- accept before any run is refused; then the measured run -----------------------------------------------------------
    const before = (await api("GET", SET)).body as StudioCheckSetView;
    const early = await api("POST", `${SET}/calls/prepare`, { viewDigest: before.viewDigest, call: "accept", note: null });
    requireThat(early.status === 409 && field(early.body, "error") === "run_not_met", `Accept before a run was not refused as run_not_met: ${early.status} ${JSON.stringify(early.body)}`);
    const started = await api("POST", `${SET}/runs`, { viewDigest: before.viewDigest });
    requireThat(started.status === 200, `the run was refused: ${started.status} ${JSON.stringify(started.body)}`);
    let ran: StudioCheckSetView | undefined;
    for (let attempt = 0; attempt < 240 && ran === undefined; attempt++) {
      const view = (await api("GET", SET)).body as StudioCheckSetView;
      if (view.actions.accept.enabled || view.word === "Failed") ran = view;
      else await Bun.sleep(500);
    }
    requireThat(ran !== undefined, "the run did not finish in two minutes");
    const all = [...ran.good, ...ran.bad];
    requireThat(ran.word !== "Failed" && all.length === 8 && all.every((example) => example.result?.asExpected === true),
      `the run did not meet every example: ${all.filter((example) => example.result?.asExpected !== true).map((example) => `${example.id}: ${example.result?.line ?? "no result"}`).join("; ")}`);
    lines.push(`${L_G_INSTRUMENT} ran on ${all.length} examples, every one as expected (${ran.good.length} good, ${ran.bad.length} bad)`);

    // ---- a person who is not a confirmer finds none of it -------------------------------------------------------------------
    outsider = await openBrowserSession();
    const outsiderApi = asPerson(local, outsider, await signIn(local, outsider, OUTSIDER, false));
    const goodPath = `${CHECKS}/files/sha256/${hexOf(media.good.sha256)}`;
    const refused: readonly (readonly [string, string, Uint8Array | object | undefined])[] = [
      ["GET", CHECKS, undefined], ["GET", SET, undefined], ["GET", goodPath, undefined], ["PUT", goodPath, media.good.bytes],
      ["POST", `${SET}/runs`, { viewDigest: ran.viewDigest }], ["POST", `${SET}/calls/prepare`, { viewDigest: ran.viewDigest, call: "accept", note: null }],
      ["POST", `${SET}/calls/record`, { challengeId: "x", response: {} }],
    ];
    for (const [method, path, body] of refused) {
      const answer = await outsiderApi(method, path, body);
      requireThat(answer.status === 404 && field(answer.body, "error") === "not_found", `${method} ${path} was not hidden from a non-confirmer: ${answer.status} ${JSON.stringify(answer.body)}`);
    }
    lines.push(`a non-confirmer gets not_found on all ${refused.length} Checks routes`);

    // ---- Accept with the passkey: the call records both counts --------------------------------------------------------------
    const prepared = await api("POST", `${SET}/calls/prepare`, { viewDigest: ran.viewDigest, call: "accept", note: null });
    requireThat(prepared.status === 200, `Accept was not prepared: ${prepared.status} ${JSON.stringify(prepared.body)}`);
    const challenge = prepared.body as { challengeId: string; webAuthnChallenge: string };
    const assertion = await assertPasskey(confirmer.page, challenge.webAuthnChallenge);
    const recorded = await api("POST", `${SET}/calls/record`, { challengeId: challenge.challengeId, response: assertion });
    const callId = field(recorded.body, "callId");
    requireThat(recorded.status === 200 && typeof callId === "string", `Accept was not recorded: ${recorded.status} ${JSON.stringify(recorded.body)}`);
    const call = await db.get<StudioCheckCall>(studioCheckCallPath(L_G_INSTRUMENT, L_G_MEDIUM, callId));
    requireThat(call !== null && call.call === "accept" && call.goodCount === 4 && call.badCount === 4, `the call record is not an accept of 4 good and 4 bad: ${JSON.stringify(call)}`);
    requireThat(typeof assertion["id"] === "string" && call.credentialId === assertion["id"], "the call does not name the credential that signed it");
    lines.push(`accepted with passkey ${call.credentialId}, confirmation ${callId}, ${call.goodCount} good and ${call.badCount} bad examples recorded`);
    const accepted = (await api("GET", SET)).body as StudioCheckSetView;
    requireThat(accepted.word === "Accepted", `the set page does not say Accepted: ${accepted.word}`);
    const replay = await api("POST", `${SET}/calls/record`, { challengeId: challenge.challengeId, response: assertion });
    requireThat(replay.status === 409, `a second record of one challenge was not refused: ${replay.status}`);

    // ---- the arming pull request's generator: confirmation and candidate become an armed release ----------------------------
    const manifestBytes = new Uint8Array(await readFile(join(candidatesDir, `${L_G_INSTRUMENT}.${L_G_MEDIUM}.json`)));
    const confirmationFile = `${CONFIRMATIONS_DIR}/${L_G_INSTRUMENT}.${L_G_MEDIUM}.json`;
    const mediaFile = `${MEDIA_CONTROLS_DIR}/${L_G_INSTRUMENT}.${L_G_MEDIUM}.json`;
    const confirmation = {
      schemaVersion: 1, instrument: L_G_INSTRUMENT, medium: L_G_MEDIUM, callId: call.callId, recordDigest: call.recordDigest, manifestDigest: call.manifestDigest,
      runId: call.runId, runDigest: call.runDigest, confirmedAt: new Date(call.at).toISOString(), confirmedBy: CONFIRMER, checks: call.checks, judge: call.judge,
      goodCount: call.goodCount, badCount: call.badCount,
    };
    const input = repoInput();
    // The candidate's files are not in the repository, so the generator reads them from the lane's own bytes.
    const read = (path: string): Uint8Array => {
      const hex = path.startsWith(`${MEDIA_FILES_DIR}/`) ? path.slice(MEDIA_FILES_DIR.length + 1) : undefined;
      return (hex === undefined ? undefined : byDigest.get(`sha256:${hex}`)?.bytes) ?? input.read(path);
    };
    const armedRelease = buildGateRelease({
      ...input, read,
      mediaControls: [...input.mediaControls.filter((item) => item.file !== mediaFile), { file: mediaFile, bytes: manifestBytes }],
      confirmations: [{ file: confirmationFile, bytes: new TextEncoder().encode(JSON.stringify(confirmation)) }],
    });
    const armedEntry = armedRelease.instruments[L_G_INSTRUMENT];
    const armed = armedEntry?.armed?.[L_G_MEDIUM];
    requireThat(armedEntry !== undefined && armed !== undefined && armed.confirmation.callId === callId && armed.checks.join(",") === "blank,decodes,shape,size", "the generated release does not arm the set with its confirmation");
    requireThat(context.release.instruments[L_G_INSTRUMENT]?.armed === undefined, "the committed release already arms the still set");
    lines.push(`release arms ${L_G_INSTRUMENT} for ${L_G_MEDIUM} on checks ${armed.checks.join(", ")}, bound to confirmation ${callId}`);

    // ---- the armed check decides on stills; the same stills through the production port and the real worker -----------------
    const nodes = STUDIO_DEPENDENCY_GRAPH().evidence as unknown as readonly StudioEvidenceNode[];
    const stillNode = nodes.find((node) => node.instrument === L_G_INSTRUMENT);
    requireThat(stillNode !== undefined, "the graph has no node for the still instrument");
    const confirmed = await loadStudioCheckCalls(db, armedRelease);
    const entry = STUDIO_INSTRUMENTS()[L_G_INSTRUMENT];
    requireThat(entry?.kind === "media", `${L_G_INSTRUMENT} is not a registered media instrument`);
    const verdicts: string[] = [];
    for (const [label, example] of [["good", media.good], ["sketch", media.sketchSize]] as const) {
      const digest = await context.store(`checks/${label}`, "still", example.bytes, example.mediaType);
      requireThat(digest === example.sha256, `the stored still is not the example: ${digest}`);
      const subject: StudioMediaSubject = { medium: L_G_MEDIUM, files: [{ role: "still", digest, label: `${label} still` }], input: { ...L_G_PLAN }, documents: [] };
      const measured = await entry.operation(subject, { measure: context.measure, checks: ["decodes", "size", "shape", "blank"], judge: null, scope: { address: context.address, step: studioDigest({ lane: context.laneName, still: label }) } });
      requireThat(!("unavailable" in measured), `the still check could not measure the ${label} still: ${"unavailable" in measured ? measured.unavailable : ""}`);
      for (const result of measured.checks) {
        const standing = studioCheckStanding({ node: stillNode, medium: L_G_MEDIUM, release: armedRelease, confirmed, judgeModel: null, check: result.check });
        requireThat("decides" in standing && standing.decides, `${result.check} does not decide under the armed release`);
      }
      const failed = measured.checks.filter((result) => result.result !== "pass");
      verdicts.push(failed.length === 0 ? `the ${L_G_PLAN.width} by ${L_G_PLAN.height} still passed` : `the 1024 by 576 still failed: ${failed.map((result) => result.reasons.join(",")).join("; ")}`);
      requireThat(label === "good" ? failed.length === 0 : failed.length === 1 && failed[0]?.check === "size" && failed[0].reasons.includes("wrong_size"), `the ${label} still came out wrong: ${JSON.stringify(failed)}`);
    }
    lines.push(`armed ${L_G_INSTRUMENT} decides on stills: ${verdicts.join("; ")}`);

    // ---- an unarmed check still says a person is the check; a release naming a missing confirmation arms nothing ---------------
    const produce = nodes.find((node) => node.instrument === "produce-assessment");
    const advisory = nodes.find((node) => node.instrument === context.advisoryInstrument);
    requireThat(produce !== undefined && advisory !== undefined, "the graph has no produce-assessment or advisory node");
    const held = studioCheckStanding({ node: produce, medium: "photoreal", release: context.release, confirmed: new Map(), judgeModel: null });
    requireThat("holds" in held && held.holds === "unarmed", "an unarmed required read does not hold its unit");
    const advice = studioCheckStanding({ node: advisory, medium: "image", release: context.release, confirmed: new Map(), judgeModel: null, judged: false });
    requireThat("decides" in advice && advice.decides === false && advice.line === STUDIO_UNCONFIRMED_CHECK, "an unarmed when-armed check does not say it does not decide");
    lines.push(`unarmed check holds: ${STUDIO_HELD_CHECK}`);
    lines.push(`unarmed advisory check reports: ${STUDIO_UNCONFIRMED_CHECK}`);
    const missingRelease: StudioGateRelease = {
      ...armedRelease,
      instruments: { ...armedRelease.instruments, [L_G_INSTRUMENT]: { ...armedEntry, armed: { [L_G_MEDIUM]: { ...armed, confirmation: { callId: `check-call-sha256:${"0".repeat(64)}`, recordDigest: armed.confirmation.recordDigest } } } } },
    };
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(" ")); };
    let missing: StudioConfirmedChecks;
    try { missing = await loadStudioCheckCalls(db, missingRelease); } finally { console.warn = warn; }
    const standing = studioCheckStanding({ node: stillNode, medium: L_G_MEDIUM, release: missingRelease, confirmed: missing, judgeModel: null });
    requireThat("holds" in standing && standing.holds === "confirmation_missing" && warned.some((line) => line.includes("confirmation_missing")), `a release naming a missing confirmation did not leave the check unarmed: ${JSON.stringify(standing)}`);
    lines.push("release naming a missing confirmation leaves the check unarmed (confirmation_missing)");
    requireThat(confirmer.nonLoopbackRequests().length === 0 && outsider.nonLoopbackRequests().length === 0, "a Checks browser made a non-loopback request");
  } finally {
    await Promise.all([confirmer?.close().catch(() => undefined), outsider?.close().catch(() => undefined)]);
  }
}
