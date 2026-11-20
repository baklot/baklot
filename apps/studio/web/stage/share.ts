import { ApiError, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";

/** The page supplies the authenticated write and its own navigation callback. */
export function shareOffer(view: StudioStageView, share: () => Promise<{ readonly assetPath: string }>, go: (path: string) => void): HTMLElement | null {
 const offer = view.share;
 if (view.viewer.kind !== "owner" || offer === null) return null;
 const button = h("button", { type: "button", class: "quiet", "data-action": "share" }, offer.button);
 const status = h("p", { role: "status", class: "share-status" });
 const section = h("section", { class: "share-offer glass-pane", "aria-label": "Share" }, h("p", null, offer.question), h("p", null, offer.names.join(", ")), button, status);
 button.addEventListener("click", () => {
  button.disabled = true;
  status.textContent = "";
  void share().then((reply) => go(reply.assetPath)).catch((error: unknown) => {
   if (error instanceof ApiError && error.code === "view_changed") status.textContent = "This changed. Reload and try again.";
   else if (error instanceof ApiError && error.code === "nothing_to_share") status.textContent = "Everything here is already shared.";
   else if (error instanceof ApiError && error.code === "too_many_productions") status.textContent = "This would change more than 20 productions in one step, which the studio cannot do yet.";
   else status.textContent = "The studio could not share this. Try again.";
   button.disabled = false;
  });
 });
 return section;
}
