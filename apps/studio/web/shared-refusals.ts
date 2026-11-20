import { ApiError } from "./api.ts";

/** The shared routes return codes only. A changed view must be read again before retrying a call. */
export function sharedRefusal(error: unknown): string {
 if (error instanceof ApiError) {
  switch (error.code) {
   case "view_changed": return "This changed. Reload and try again.";
   case "notes_open": return "Each open note needs an answer, or withdraw it, before you accept.";
   case "note_required": return "Add a note first: say what should change.";
   case "not_waiting": return "There is nothing to make a call on yet.";
   case "not_author": return "Only its author can withdraw this note.";
   case "not_open": return "This note is no longer open.";
   case "nothing_to_share": return "Everything here is already shared.";
   case "too_many_productions": return "This would change more than 20 productions in one step, which the studio cannot do yet.";
   case "blocked": return "This change is blocked. Reload to see why.";
   case "unplaced": return "This production is being moved into its project. Reload the page to see it.";
   case "csrf_refused":
   case "origin_refused": return "The studio refused this request. Reload the page and try again.";
   case "not_found": return "This asset is not in your studio.";
  }
 }
 return "The studio could not be reached. Try again.";
}
