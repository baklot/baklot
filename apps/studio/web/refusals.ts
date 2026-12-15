import { CHANGE_REFUSAL_MESSAGES } from "../../../packages/core/src/studio/change-refusals-data.ts";
import { ApiError, type StudioCreateRefusalCode, type StudioLineLink } from "./api.ts";
import { PasskeyCancelled } from "./webauthn.ts";

const UNREACHABLE = "The studio could not be reached. Try again.";

/** What the page says when the studio did not confirm a sign-out: the session may still be valid, so the person is not shown as signed out. */
export const SIGN_OUT_UNCONFIRMED = "The studio did not confirm the sign-out, so you may still be signed in on this device. Try again.";

/** What a paused production's refused workflow change says (409 `production_paused`); the frame's line leads to Resume. */
export const PRODUCTION_PAUSED = "This production is paused. Nothing new starts until it is resumed.";

/** A refusal the work fence answers on any workflow route (server http.ts), or null for anything else. */
function fenceRefusal(error: unknown): string | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  if (error.code === "production_paused") return PRODUCTION_PAUSED;
  if (error.code === "production_changed") return "This production changed while the request was made. Reload and try again.";
  return null;
}

/** What a changed preview or hold says on Resume: the page is read again before the next press. */
export const RESUME_CHANGED = "The work or the spending limits changed after this page was read. Refresh to see them as they are now, then resume.";

/**
 * What a refused Resume says. A changed preview or hold asks for Refresh; any other refusal the resume route answers
 * prints the sentence it sent (limits that leave no room, work that could not be verified); a production not in the
 * person's studio, a refused token or origin, and a failure with no answer each have one line.
 */
export function resumeRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "preview_changed" || error.code === "hold_changed") return RESUME_CHANGED;
    const message = typeof error.body["message"] === "string" ? error.body["message"].trim() : "";
    if (error.status === 409 && message !== "") return message;
    if (error.status === 404) return "This production is not in your studio.";
    if (error.code === "csrf_refused" || error.code === "origin_refused" || error.code === "invalid_body") return "The studio refused this change. Reload the page and try again.";
  }
  return UNREACHABLE;
}

/** What a refused passkey-confirmed change says. The codes are the server's (routes/browser-act.ts, forms, owner acts). */
export function passkeyRefusal(error: unknown): string {
  const fenced = fenceRefusal(error);
  if (fenced !== null) return fenced;
  if (error instanceof PasskeyCancelled) return "No change was made. The passkey was cancelled.";
  if (error instanceof ApiError) {
    switch (error.code) {
      case "fresh_sign_in_required":
        return "Sign in again to make this change.";
      case "expired":
        return "That took too long. Try again.";
      case "binding_mismatch":
      case "moved":
        return "The record changed while you were confirming it. Reload and try again.";
      case "invalid_assertion":
      case "verifier_refused":
      case "invalid_registration":
        return "The passkey could not be verified. Try again.";
      case "not_owner":
      case "forbidden":
        return "Only the account owner can make this change.";
      case "already_consumed":
      case "consumed":
        return "That confirmation was already used. Try again.";
      case "invalid_payload":
      case "unknown_provider":
        return "The change could not be read. Check what you entered and try again.";
      case "key_missing":
        return "No key is saved for this provider.";
    }
  }
  return UNREACHABLE;
}

/**
 * What a refused Stop waiting says. A refused token, origin or body asks for a reload; an invited member reads that the
 * request is the owner's; anything else, a cancelled passkey among them, is the passkey step's own refusal.
 */
export function stopWaitingRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "csrf_refused" || error.code === "origin_refused" || error.code === "invalid_body") return "The studio refused this change. Reload the page and try again.";
    if (error.code === "not_an_owner") return NOT_AN_OWNER;
  }
  return passkeyRefusal(error);
}

/**
 * What a refused limits save says (L-PROV 8.5). A budget below what its target has already spent and reserved, and a
 * stage with too many runs in progress to add a budget, each have their own code; anything else is the passkey step's.
 */
export function limitsRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "below_committed") return "A budget cannot be below what it has already spent and reserved.";
    if (error.code === "too_many_runs") return "Too many runs are in progress on this stage to add a budget now.";
  }
  return passkeyRefusal(error);
}

/** What a refused key test says. A second test within the minute is answered with the server's own sentence. */
export function keyTestRefusal(error: unknown): string {
  if (error instanceof ApiError && error.code === "rate_limited" && typeof error.body["message"] === "string" && error.body["message"] !== "") return error.body["message"];
  return passkeyRefusal(error);
}

/** Whether a code is one the change pipeline registers (contracts/change-refusals.json), so its registered message says it. */
function isRegisteredChangeRefusal(code: string): code is keyof typeof CHANGE_REFUSAL_MESSAGES {
  return Object.hasOwn(CHANGE_REFUSAL_MESSAGES, code);
}

/**
 * What a refused change request or send says, on any stage. A code the change pipeline registers says its registered
 * message; each other code the change routes answer has one sentence here. A held request, or a send already running, is
 * an answer and not a refusal: the change control and the quote print the server's line for it.
 */
export function changeRefusal(error: unknown): string {
  const fenced = fenceRefusal(error);
  if (fenced !== null) return fenced;
  if (error instanceof ApiError) {
    if (isRegisteredChangeRefusal(error.code)) return CHANGE_REFUSAL_MESSAGES[error.code];
    switch (error.code) {
      case "invalid_body":
      case "invalid_input":
      case "invalid_payload":
        return "Describe the change in a sentence and try again.";
      case "conflict":
        return "This changed since the page loaded. Reload and ask again.";
      case "no_interpreter":
        return "No interpreter is available for this account yet.";
      case "submission_unknown":
        return "A paid request for this change may have reached the provider, so the studio will not send it again.";
      case "not_permitted":
      case "forbidden":
        return "You cannot change this production.";
      case "not_found":
        return "This production is not in your studio.";
    }
  }
  return UNREACHABLE;
}

/** What a refused proposal decision says. */
export function proposalRefusal(error: unknown): string {
  const fenced = fenceRefusal(error);
  if (fenced !== null) return fenced;
  if (error instanceof ApiError) {
    switch (error.code) {
      case "expired":
        return "This proposal has expired. Ask for the change again.";
      case "version_superseded":
      case "binding_moved":
      case "moved":
      case "conflict":
        return "The script changed after this proposal was made. Ask for the change again.";
      case "invalid_payload":
        return "That choice could not be read. Choose again and retry.";
      case "not_owner":
      case "forbidden":
        return "You cannot decide this proposal.";
      case "not_permitted":
        // The proposal was decided, applied or archived since this page drew it.
        return "This proposal can no longer be decided this way. Reload to see where it stands.";
      case "not_found":
        return "This proposal is not in your studio.";
    }
  }
  return UNREACHABLE;
}

/**
 * What a connection request that cannot be shown or decided says. A null error means the page had no request id at all.
 * The codes are the server's OAuth refusals (routes/oauth.ts oauthGuard) and the browser-write refusals.
 */
export function consentRefusal(error: unknown): string {
  const restart = "Start the connection again from the agent.";
  if (error === null || error === undefined) return `This connection request is not open. ${restart}`;
  if (error instanceof ApiError) {
    if (error.code === "expired") return `This connection request has expired. ${restart}`;
    if (error.code === "not_found") return `This connection request is not open for your account. ${restart}`;
    if (error.code === "csrf_refused" || error.code === "origin_refused") return "The studio refused this decision. Reload the page and try again.";
  }
  return UNREACHABLE;
}

/** What a refused revoke says. */
export function revokeRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "not_found") return "This agent is no longer connected to your account.";
    if (error.code === "csrf_refused" || error.code === "origin_refused") return "The studio refused this change. Reload the page and try again.";
  }
  return UNREACHABLE;
}

/** Why an archive is refused while work runs (production-archive.ts STUDIO_ARCHIVE_BUSY), said when the answer has no words. */
export const ARCHIVE_BUSY = "This production has unfinished work. Archive it after that work is resolved.";
/** Why an archive is refused (409 `not_ready`) until the production's existing work is checked, said when the answer has no words. */
export const ARCHIVE_NOT_READY = "Archive is unavailable until this production's existing work has been checked.";

/**
 * What a refused archive or restore says. Busy and not ready (its existing work not yet checked) each print the
 * sentence the server sent with them; a production the person's studio no longer holds, a refused token or origin, and a
 * failure with no answer each have one line.
 */
export function archiveRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409 && (error.code === "busy" || error.code === "not_ready")) {
      const message = typeof error.body["message"] === "string" ? error.body["message"].trim() : "";
      if (message !== "") return message;
      return error.code === "busy" ? ARCHIVE_BUSY : ARCHIVE_NOT_READY;
    }
    if (error.status === 404) return "This production is not in your studio.";
    if (error.code === "csrf_refused" || error.code === "origin_refused") return "The studio refused this change. Reload the page and try again.";
  }
  return UNREACHABLE;
}

/** Why a restore is refused (409 `not_ready`), said when the answer has no words. Archive's sentence names the wrong action. */
export const RESTORE_NOT_READY = "Restore is unavailable until this production's existing work has been checked.";

/** What a refused restore says: the server's sentence, else its own. Every other refusal reads as an archive's does. */
export function restoreRefusal(error: unknown): string {
  if (error instanceof ApiError && error.status === 409 && error.code === "not_ready"
    && !(typeof error.body["message"] === "string" && error.body["message"].trim() !== "")) return RESTORE_NOT_READY;
  return archiveRefusal(error);
}

/**
 * The links a busy archive's answer carries (a request whose answer was not saved), each to a page of this studio. Only a
 * link with words and a path under /studio/ that leaves no room for another host, query or fragment is drawn; anything
 * else is left as words.
 */
export function archiveRefusalLinks(error: unknown): readonly StudioLineLink[] {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "busy") return [];
  const links = error.body["links"];
  if (!Array.isArray(links)) return [];
  return links.flatMap((link: unknown): StudioLineLink[] => {
    if (typeof link !== "object" || link === null || Array.isArray(link)) return [];
    const text: unknown = Reflect.get(link, "text");
    const path: unknown = Reflect.get(link, "path");
    if (typeof text !== "string" || text.trim() === "" || typeof path !== "string" || !path.startsWith("/studio/") || /\/\/|\\|\?|#/.test(path)) return [];
    return [{ text, path }];
  });
}

/** Why Pause waits while work runs on the production; nothing is paused by the refusal. */
export const PAUSE_BUSY = "Work is running on this production. Pause it once that work has finished.";

/**
 * What a refused Pause says. Work running says so; a busy answer that names where to resolve it (a request whose answer
 * was not saved) prints the server's sentence beside its links, as Archive does; any other answer prints the server's
 * sentence; a production not in the person's studio, a refused token or origin, and a failure with no answer each have
 * one line.
 */
export function pauseRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    const message = typeof error.body["message"] === "string" ? error.body["message"].trim() : "";
    if (error.status === 409 && error.code === "busy" && archiveRefusalLinks(error).length === 0) return PAUSE_BUSY;
    if (error.status === 409 && message !== "") return message;
    if (error.status === 404) return "This production is not in your studio.";
    if (error.code === "csrf_refused" || error.code === "origin_refused") return "The studio refused this change. Reload the page and try again.";
  }
  return UNREACHABLE;
}

/** What a create says when it fails for any reason the server did not put into words. */
export const CREATE_FAILED = "The production could not be created. Try again.";

/**
 * The refusals a create's placement check answers (commission-contract.ts), each with the server's own sentence. Listed
 * against the type, so a code the contract adds or drops fails the build here rather than printing the general line.
 */
const CREATE_REFUSALS: Readonly<Record<StudioCreateRefusalCode, true>> = {
  invalid_choice: true, name_empty: true, name_too_long: true, unknown_project: true, kind_not_allowed: true, too_deep: true,
  form_not_allowed: true, title_taken: true, too_many: true,
};

function isCreateRefusal(code: string): code is StudioCreateRefusalCode {
  return Object.hasOwn(CREATE_REFUSALS, code);
}

/**
 * What a refused New production says. A placement refusal, the podcast's `invalid_input` and a `conflict` print the
 * sentence the server sent with them; a refused CSRF token or origin asks for a reload; anything else, including a
 * failure with no answer, is the general line, and the same submit can be sent again.
 */
export function creationRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    const message = typeof error.body["message"] === "string" ? error.body["message"].trim() : "";
    if ((isCreateRefusal(error.code) || error.code === "invalid_input" || error.code === "conflict") && message !== "") return message;
    if (error.code === "csrf_refused" || error.code === "origin_refused") return REQUEST_REFUSED;
  }
  return CREATE_FAILED;
}

/** The words a note needs before a send back (A2, the mock's sentence). */
export const NOTE_REQUIRED = "Add a note first: say what should change.";

/** What an invited member reads where a page or an action is the production owner's alone (`not_an_owner`). */
export const NOT_AN_OWNER = "This is for the production's owner.";

/** What a choice of loudness standard says when none of the listed standards was chosen (`invalid_standard`, L-EDIT 6.7). */
export const CHOOSE_A_STANDARD = "Choose one of the standards.";

/** What a write says while the studio holds the production's policy for a step (`policy_busy`). */
export const POLICY_BUSY = "The studio is finishing a step on this production. Try again in a moment.";

/** What a write refused for its CSRF token or its origin says: the page is read again before the write is sent again. */
export const REQUEST_REFUSED = "The studio refused this request. Reload the page and try again.";

/** What a refused Check the cut again says while other work holds the production (409 `busy`): the server's own busy line. */
export const CUT_RECHECK_BUSY = "Other work on this production must finish before the cut can be checked again.";

/** What a refused Check the cut again says once its offer is gone (409 `not_offered`). */
export const CUT_RECHECK_NOT_OFFERED = "Checking the cut again is not available now. Reload to see where it stands.";

/**
 * What a refused stage call or note says (section 7.5): the front door's refusals, and a decision handler's own refusals
 * passed through (the greenlight's prepare and record). Anything else is the passkey ceremony's own refusal.
 */
export function stageRefusal(error: unknown): string {
  const fenced = fenceRefusal(error);
  if (fenced !== null) return fenced;
  if (error instanceof ApiError) {
    switch (error.code) {
      case "not_owner": return "Only the owner of this production can do this.";
      case "not_released": return "Nothing is released yet.";
      case "release_moved": return "The release no longer holds. Reload to see what changed.";
      case "file_not_released": return "That file is not part of the current release.";
      case "file_unverified": return "That file does not match its digest, so no link was made.";
      case "signer_unavailable": return "The studio cannot make links here.";
      case "link_stopped": return "This link has stopped working. Make a new one.";
      case "link_limit": return "This production cannot keep more links.";
      case "export_running": return "An audit export is already being made.";
      case "nothing_to_make_again": return "There is nothing to make again here.";
      case "choice_unavailable":
        return "That choice is not open for this shot any more. Reload and choose again.";
      case "model_not_eligible":
        return "That model cannot make this shot on your keys.";
      case "price_unconfirmed":
        return "This decision starts paid work with no price shown. The owner must confirm the price.";
      case "price_changed":
        return "The price changed since you opened this stage. Reload to see the new amount, then make the call again.";
      case "view_changed":
      case "binding_moved":
      case "version_superseded":
        return "This stage changed while you were reading it. Reload and make the call again.";
      case "notes_open":
        return "Each open note needs an answer, or withdraw it, before you accept.";
      case "note_required":
        return NOTE_REQUIRED;
      case "not_waiting":
        return "There is nothing to make a call on yet.";
      case "not_open":
        return "That step is not held now. Reload to see where it stands.";
      case "passkey_required":
        return "This call needs your passkey. Reload and make the call again.";
      case "not_a_decision":
        return "This stage takes no decision now. Reload to see where it stands.";
      case "not_eligible":
      case "forbidden":
        return "You cannot make this call on this production.";
      case "not_ready":
        return typeof error.body["line"] === "string" && error.body["line"] !== ""
          ? error.body["line"] : "This call cannot be made yet. The checks it rests on must have evidence first.";
      case "loudness_fixed":
        return "The mix has been made, so this standard stays.";
      case "invalid_standard":
        return CHOOSE_A_STANDARD;
      case "policy_busy":
        return POLICY_BUSY;
      case "not_author":
        return "Only the person who pinned this note can withdraw it.";
      case "already_answered":
        return "This note already has an answer.";
      case "not_allowed":
        return "Only the owner, a delegate or the note's author can answer it.";
      case "invalid_body":
      case "invalid_payload":
        return "The note could not be read. Write it again and pin it.";
      case "challenge_expired":
        return "That took too long. Make the call again.";
      case "challenge_consumed":
        return "That call was already recorded.";
      case "not_found":
        return "This stage is not in your studio.";
      case "not_an_owner":
        return NOT_AN_OWNER;
      case "busy":
        return CUT_RECHECK_BUSY;
      case "not_offered":
        return CUT_RECHECK_NOT_OFFERED;
    }
  }
  return passkeyRefusal(error);
}

/**
 * What a refused invitation says (section 12). The codes are the invitation route's (routes/invitations.ts) and the
 * session's owner-only refusal; `email` is the address as it was entered. Any other answer gets the general line.
 */
export function invitationRefusal(error: unknown, email: string): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "not_an_owner":
        return NOT_AN_OWNER;
      case "already_member":
        return `${email} is already on this production.`;
      case "own_address":
        return "That is your own address.";
      case "screener_conflict":
        return "This person approves on this production, so they cannot also screen it.";
      case "policy_busy":
        return POLICY_BUSY;
      case "too_many_invitations":
        return "This production has reached its limit of 20 invitations.";
      case "invalid_email":
        return "Enter an email address.";
      case "invalid_role":
        return "Choose what they do.";
      case "not_found":
        return "This production is not in your studio.";
    }
  }
  return UNREACHABLE;
}

/**
 * A write that hands out durable access (an invitation, an agent's connection) is refused `fresh_sign_in_required` while the sign-in is
 * older than the fresh window. The page then sends the person through `/signin?next=<this page>&fresh=1` and back. True when it did.
 */
export function signInAgain(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.code !== "fresh_sign_in_required") return false;
  window.location.assign(`/signin?next=${encodeURIComponent(window.location.pathname + window.location.search)}&fresh=1`);
  return true;
}

/** Words for a refused recording upload. */
export function recordingRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "not_audio": return "This production has no recordings: it is not sound only.";
      case "not_started": return "Recordings are added once the listening review is approved.";
      case "recordings_closed":
      case "consent_missing":
      case "consent_withdrawn":
        if (typeof error.body["line"] === "string" && error.body["line"] !== "") return error.body["line"];
        break;
      case "digest_mismatch": return "The file changed on the way. Send it again.";
      case "payload_too_large":
      case "too_large": return "A recording can be at most 256 MB.";
      case "not_audio_file": return "The studio reads WAV, MP3, M4A and FLAC recordings.";
    }
  }
  return UNREACHABLE;
}

/** The mock's sentence when a kind that needs the client's own files has none (`file_required`). */
export const FILES_FIRST = "Add the client's files first.";
/** The one kind the studio makes from words and a file, said when another is chosen (`kind_not_made`). */
export const KIND_NOT_MADE = "The studio can make characters and voices. It cannot make this kind yet.";
/** The sentence for a picture added with no word on its rights (`rights_required`): the studio records the answer as the owner's source licence. */
export const RIGHTS_FIRST = "Say what rights you have for this picture.";
/** The sentence for a picture whose rights are declared without the word that they allow commercial editing and use (`rights_required`). */
export const COMMERCIAL_FIRST = "Confirm that this licence allows commercial editing and use.";
/** The sentence for a picture refused because its rights were withdrawn while it was being added (`rights_moved`). */
export const RIGHTS_MOVED = "The rights for this picture changed while it was being added. Add it again and say what rights you have for it.";
/** The picture types the library takes. */
export const PICTURE_TYPES = "Add a PNG, JPEG or WebP picture.";
/** The sentence for a name the studio cannot use (`invalid_name`). */
export const NAME_INVALID = "Use letters or numbers in the name.";
/** The sentence for a file over the library's 20 MB limit (`too_large`, and the HTTP layer's `payload_too_large`). */
export const FILE_TOO_LARGE = "A file can be at most 20 MB.";
/** The sentence for a project that cannot hold a character (`holder_unavailable`). */
export const HOLDER_UNAVAILABLE = "This project cannot hold a character.";

/** What a refused library file says (POST /api/studio/library/files). */
export function libraryFileRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "unsupported_type": return PICTURE_TYPES;
      case "too_large":
      case "payload_too_large": return FILE_TOO_LARGE;
      case "invalid_name": return NAME_INVALID;
      case "invalid_file": return "This file could not be read. Add another.";
      case "rights_required": return RIGHTS_FIRST;
      case "rights_moved": return RIGHTS_MOVED;
      case "invalid_body": return "The rights for this picture could not be read. Choose them again.";
      case "holder_unavailable": return "This place is not available. Choose another.";
      case "library_unavailable": return "The library cannot take files right now. Try again.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
    }
  }
  return UNREACHABLE;
}

/** What a refused New shared asset says (POST /api/studio/shared/make). */
export function assetMakeRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "kind_not_made": return KIND_NOT_MADE;
      case "file_required": return FILES_FIRST;
      case "invalid_name": return NAME_INVALID;
      case "holder_unavailable": return HOLDER_UNAVAILABLE;
      case "kind_not_here": return "This kind cannot be shared in that place. Choose another place, or another kind.";
      case "payload_too_large": return FILE_TOO_LARGE;
      case "name_taken": return "Something shared there already has this name.";
      case "busy": return "Something is already being made there. Try again once it is ready.";
      case "view_changed": return "This changed. Reload and try again.";
      case "invalid_body": return "The studio could not read this. Check what you entered and try again.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
    }
  }
  return UNREACHABLE;
}

/** What a refused quote approval or decline says. Anything not the quote's own is the passkey step's refusal. */
export function feeRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "moved": return "The quote changed. Reload to see the new one.";
      case "rights_withdrawn": return "The source licence for this file was withdrawn. Productions that relied on it are held until each use is recorded under a new grant.";
      case "rights_missing": return "The rights on record for this file do not cover this use. Add the picture again and say what rights you have for it.";
      case "not_found": return "This quote is not open any more. Reload to see where it stands.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
    }
  }
  return passkeyRefusal(error);
}

/** What a Checks page says when the examples moved on after it was read (409 `view_changed`); the page is read again under it. */
export const CHECKS_CHANGED = "These examples changed after this page was read. Here they are as they are now.";

/** What the Checks budget form says of an amount it cannot read; nothing is sent. */
export const CHECKS_BUDGET_AMOUNT = "Enter the budget in dollars, with up to six decimal places.";

/** What the Checks page says once the budget was set and the page read again under it. */
export const CHECKS_BUDGET_SET = "Checks budget set.";

/** A line the server put in a refusal's body (`line`, else `message`), or null. */
function serverLine(error: ApiError): string | null {
  for (const field of ["line", "message"]) {
    const value = error.body[field];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

/**
 * What a refused Checks run or call says (L-G 10, routes/checks.ts). A spend refusal of a judged read prints the line the
 * admission sent with it; anything not the route's own is the passkey step's refusal.
 */
export function checksRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "view_changed": return CHECKS_CHANGED;
      case "files_missing": return "Some example files are not stored yet. Add them, then run the check.";
      case "run_not_met": return "Every example must come out as expected before you accept. Run the check again once they do.";
      case "note_required": return NOTE_REQUIRED;
      case "passkey_required": return "This call needs your passkey. Add one, then make the call.";
      case "challenge_expired": return "That took too long. Make the call again.";
      case "challenge_consumed": return "That call was already recorded.";
      case "invalid_assertion": return "The passkey could not be verified. Try again.";
      case "not_found": return "This check is not open to you.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
    }
    // A refused spend (the Checks budget unset or spent, or the read's admission: a key, a cap, a route) carries its own words in `line`.
    const line = serverLine(error);
    if (line !== null) return line;
    switch (error.code) {
      case "key_missing": return "No key is saved for this provider. Save one on Providers, then run the read.";
      case "spend_refused":
      case "budget_exceeded":
      case "cap_missing": return "Your spending limits do not allow this read. Change them on Spending limits, then run it.";
      case "rate_limited": return "Too many runs at once. Wait a moment and run it again.";
      case "route_unavailable": return "The model for this read cannot be reached on your keys right now. Try again later.";
    }
  }
  return passkeyRefusal(error);
}

/** What a refused example file says, after its name (PUT /api/studio/checks/files/sha256/:hex). */
export function checkFileRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "not_named": return "No check names this file, so it was not stored.";
      case "digest_mismatch": return "The file changed on the way. Pick the folder again.";
      case "too_large":
      case "payload_too_large": return "A file can be at most 256 MB.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
    }
  }
  return UNREACHABLE;
}
