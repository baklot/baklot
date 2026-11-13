import { ApiError } from "./api.ts";
import { PasskeyCancelled } from "./webauthn.ts";

const UNREACHABLE = "The studio could not be reached. Try again.";

/** What a refused passkey-confirmed change says. The codes are the server's (routes/browser-act.ts, forms, owner acts). */
export function passkeyRefusal(error: unknown): string {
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

/** What a refused change request says. A held request is an answer, not a refusal, and is shown by the change control. */
export function changeRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "invalid_input" || error.code === "invalid_payload") return "Describe the change in a sentence and try again.";
    if (error.code === "conflict") return "The script changed since this page loaded. Reload and ask again.";
    if (error.code === "not_found") return "This production is not in your studio.";
  }
  return UNREACHABLE;
}

/** What a refused proposal decision says. */
export function proposalRefusal(error: unknown): string {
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

/**
 * What a refused greenlight decision says. The codes are the server's: the prepare refusals (greenlight.ts) and the record
 * refusals (review.ts). Anything else is the passkey ceremony's own refusal.
 */
export function greenlightRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "not_eligible":
      case "forbidden":
        return "Only a board member can decide the greenlight.";
      case "not_ready":
        return "The greenlight is not ready. The plan and board gates must have evidence first.";
      case "view_changed":
      case "binding_moved":
      case "version_superseded":
        return "The plan or script changed after you read the greenlight. Reload and decide again.";
      case "challenge_expired":
        return "That took too long. Greenlight again.";
      case "challenge_consumed":
        return "That decision was already recorded.";
      case "invalid_payload":
        return "The decision could not be read. Check what you entered and try again.";
      case "not_found":
        return "This production is not in your studio.";
    }
  }
  return passkeyRefusal(error);
}
