import type { StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { sharedRefusal } from "../shared-refusals.ts";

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
   status.textContent = sharedRefusal(error);
   button.disabled = false;
  });
 });
 return section;
}
