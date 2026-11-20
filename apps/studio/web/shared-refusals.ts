import { ApiError } from "./api.ts";
import { REQUEST_REFUSED, stageRefusal } from "./refusals.ts";

/**
 * What a refused shared-asset read, call, note or share says. The shared routes answer codes only, and a changed view is
 * read again before a call is retried. A code that means the same on a stage (an open note, a missing note, nothing
 * waiting, another person's note) says the stage's sentence.
 */
export function sharedRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    switch (error.code) {
      case "view_changed": return "This changed. Reload and try again.";
      case "not_open": return "This note is no longer open.";
      case "nothing_to_share": return "Everything here is already shared.";
      case "too_many_productions": return "This would change more than 20 productions in one step, which the studio cannot do yet.";
      case "blocked": return "This change is blocked. Reload to see why.";
      case "unplaced": return "This production is being moved into its project. Reload the page to see it.";
      case "csrf_refused":
      case "origin_refused": return REQUEST_REFUSED;
      case "not_found": return "This asset is not in your studio.";
    }
  }
  return stageRefusal(error);
}
