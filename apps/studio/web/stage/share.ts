import type { StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { sharedRefusal } from "../shared-refusals.ts";

/**
 * The share offer, under What was made on the owner's page: the question, the names it would share and the button. The
 * page supplies the authenticated share, posted on the state the page shows, and its own navigation: a share opens the
 * shared asset's page, and a refusal is said under the button.
 */
export function shareOffer(view: StudioStageView, share: () => Promise<{ readonly assetPath: string }>, go: (path: string) => void): HTMLElement | null {
  const offer = view.share;
  if (view.viewer.kind !== "owner" || offer === null) return null;
  const button = h("button", { type: "button", class: "quiet", "data-action": "share" }, offer.button);
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  button.addEventListener("click", () => {
    button.disabled = true;
    alert.hidden = true;
    void share().then((reply) => go(reply.assetPath)).catch((error: unknown) => {
      alert.textContent = sharedRefusal(error);
      alert.hidden = false;
      button.disabled = false;
    });
  });
  return h(
    "section",
    { class: "share-offer glass-pane", "aria-label": "Share" },
    h("p", { class: "call-question" }, offer.question),
    h("p", { class: "call-then" }, offer.names.join(", ")),
    h("div", { class: "toolbar" }, button),
    alert,
  );
}
