import { api, ApiError, type StudioMadeRender, type StudioStageView } from "../api.ts";
import { h } from "../dom.ts";
import { TAKING_LONGER, TRY_AGAIN } from "../player/mount.ts";
import { stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";

type PlayerMade = Extract<StudioStageView["made"], { readonly kind: "player" }>;

/** The render route answers a request again only this long after the last one, as the review copy's request does. */
const ASK_EVERY_MS = 50_000;
const POLL_EVERY_MS = 3_000;
const WAIT_LIMIT_MS = 20 * 60_000;

/**
 * What was made while the shown version's render is not made (L-EDIT 5.7, 6.11). Failed: the server's line with L-F's Try
 * again, which posts the render route and reads the stage again. Otherwise the waiting line, while the page reads the render
 * by its id and reads the stage again once it finished or failed; with no render asked for, or one still queued after the
 * request interval, the page asks the render route itself. A refusal of that request is not asked again.
 */
export function renderRegion(view: StudioStageView, made: PlayerMade, render: StudioMadeRender, actions: StageScreenActions): HTMLElement {
  const host = h("div", { class: "made-player", "data-artifact": true });
  const ask = (retryFailed = false) => api.requestRender(view.productionId, view.stage.id, { viewDigest: view.viewDigest, ...(retryFailed ? { retryFailed: true } : {}) });
  if (render.state === "failed") {
    const line = h("p", { role: "alert" }, made.player.line);
    const again = h("button", { type: "button", class: "quiet", "data-action": "render-again" }, TRY_AGAIN);
    again.addEventListener("click", async () => {
      again.disabled = true;
      try {
        await ask(true);
      } catch (error) {
        // A request that did not arrive says so here; the stage read again says where any refused one stands.
        if (!(error instanceof ApiError)) {
          line.textContent = stageRefusal(error);
          again.disabled = false;
          return;
        }
      }
      if (host.isConnected) await actions.reload();
    });
    host.append(h("div", { class: "made-error glass-pane" }, line, h("div", { class: "toolbar" }, again)));
    return host;
  }
  const line = h("p", { role: "status" }, made.player.line);
  host.append(h("div", { class: "made-wait glass-pane" }, line));
  const since = Date.now();
  let ids = render.renderId === null ? [] : [render.renderId];
  let askedAt = render.state === "missing" ? Number.NEGATIVE_INFINITY : since;
  let asking = true;
  const tick = async (): Promise<void> => {
    if (!host.isConnected) return;
    if (Date.now() - since > WAIT_LIMIT_MS) {
      line.textContent = TAKING_LONGER;
      return;
    }
    for (const id of ids) {
      const read = await api.render(view.productionId, id).catch(() => null);
      if (!host.isConnected) return;
      if (read !== null && (read.state === "finished" || read.state === "failed")) return actions.reload();
    }
    if (asking && Date.now() - askedAt >= ASK_EVERY_MS) {
      askedAt = Date.now();
      try {
        ids = [...(await ask()).renderIds];
      } catch (error) {
        if (error instanceof ApiError && error.code === "view_changed") return host.isConnected ? actions.reload() : undefined;
        if (error instanceof ApiError) asking = false;
      }
    }
    if (host.isConnected) window.setTimeout(() => void tick(), POLL_EVERY_MS);
  };
  window.setTimeout(() => void tick(), 0);
  return host;
}
