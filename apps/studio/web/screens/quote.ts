import { api, ApiError, type SessionView, type StudioChangeRequestView } from "../api.ts";
import { h, replaceChildren } from "../dom.ts";
import { proposalPath, requestPath } from "../paths.ts";
import { changeRefusal } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";
import { stamp } from "./parts.ts";

/**
 * The quote (spec 9.3, studio.js screenQuote), inside the production's frame. The memo states the request, the revision it
 * names and the model the studio chose; the slip beside it says the most the change can cost, on whose key and under which
 * cap, and Send runs it. Send opens the proposal, or the new quote when the price rose; a hold or a send already running
 * prints the server's line. A request whose target moved offers only the way back to its stage. Every line is the server's.
 */
export function quoteScreen(view: StudioChangeRequestView, session: SessionView, go: (path: string) => void, signal: AbortSignal, failed: (error: unknown) => void): HTMLElement {
  const memo = h(
    "article",
    { class: "memo glass-page", "aria-labelledby": "proposal-title" },
    h("header", { class: "memo-head" }, h("h1", { id: "proposal-title" }, "Proposal"), h("p", { class: "verdict" }, view.expired && view.inProgress === null ? stamp("expired") : h("span", { class: "stamp", "data-status": "pending" }, "Not sent"))),
    h("p", { class: "memo-meta" }, h("span", { class: "pid code" }, view.requestId), ` · ${view.metaLine}`),
    h("p", { class: "request read" }, view.text),
    h("p", { class: "interp" }, view.interpreterLine),
    h("p", { class: "meta" }, view.selectionLine),
    view.expired && view.inProgress === null
      ? h(
        "div",
        { class: "refusal", "data-status": "stale" },
        view.expiredLine === null ? null : h("p", { class: "refusal-message read" }, view.expiredLine),
        h("p", null, h("a", { class: "button", href: view.stageLink.path, "data-primary": true }, view.stageLink.text)),
      )
      : null,
  );
  if (view.expired && view.inProgress === null) return h("div", { class: "proposal single" }, memo);
  return h("div", { class: "proposal" }, memo, h("div", { class: "consequences" }, price(view, session, go, signal, failed)));
}

/** The price and Send. Send waits for the server's answer; a refusal or a hold leaves Send ready to press again. */
function price(view: StudioChangeRequestView, session: SessionView, go: (path: string) => void, signal: AbortSignal, failed: (error: unknown) => void): HTMLElement {
  const status = h("p", { class: "status-line", role: "status", id: "send-status" });
  const button = h("button", { class: "lit", type: "submit", "data-primary": true }, "Send");
  const send = h("form", { "data-action": "send", novalidate: true }, button);
  let polling = false;
  let timer: number | undefined;
  signal.addEventListener("abort", () => {
    if (timer !== undefined) window.clearTimeout(timer);
    polling = false;
  }, { once: true });
  const follow = (sent: NonNullable<StudioChangeRequestView["sent"]>): void => {
    go(sent.kind === "proposal" ? proposalPath(view.productionId, view.stageId, sent.proposalId) : requestPath(view.productionId, view.stageId, sent.requestId));
  };
  const poll = (): void => {
    if (polling) return;
    polling = true;
    const read = (): void => {
      timer = window.setTimeout(() => {
        timer = undefined;
        if (signal.aborted || !send.isConnected) { polling = false; return; }
        void api.changeRequest(view.productionId, view.requestId).then((current) => {
          if (signal.aborted || !send.isConnected) { polling = false; return; }
          if (current.sent !== null) { polling = false; follow(current.sent); return; }
          if (current.inProgress !== null) {
            replaceChildren(status, linkedLine(current.inProgress.line, current.inProgress.links));
            read();
            return;
          }
          if (current.expired) { polling = false; go(requestPath(view.productionId, view.stageId, view.requestId)); return; }
          polling = false;
          button.disabled = false;
          status.textContent = current.readyLine;
        }).catch((error: unknown) => {
          if (signal.aborted || !send.isConnected) { polling = false; return; }
          if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
            polling = false;
            failed(error);
            return;
          }
          read();
        });
      }, 2000);
    };
    read();
  };
  if (view.inProgress !== null) {
    button.disabled = true;
    replaceChildren(status, linkedLine(view.inProgress.line, view.inProgress.links));
    poll();
  }
  send.addEventListener("submit", (event) => {
    event.preventDefault();
    button.disabled = true;
    replaceChildren(status);
    void api
      .sendChange(session.csrfToken, view.productionId, view.requestId)
      .then((reply) => {
        if (signal.aborted) return;
        switch (reply.kind) {
          case "proposal":
            go(proposalPath(view.productionId, view.stageId, reply.proposalId));
            return;
          case "requoted":
            go(requestPath(view.productionId, view.stageId, reply.requestId));
            return;
          case "held":
            replaceChildren(status, linkedLine(reply.line, reply.links));
            button.disabled = false;
            return;
          case "in_progress":
            replaceChildren(status, linkedLine(reply.line, reply.links));
            poll();
            return;
        }
      })
      .catch((error: unknown) => {
        if (signal.aborted) return;
        status.textContent = changeRefusal(error);
        button.disabled = false;
      });
  });
  return h(
    "section",
    { class: "slip price glass-pane", "aria-labelledby": "quote-title" },
    view.requoteLine === null ? null : h("p", { class: "meta requote" }, view.requoteLine),
    h("h2", { id: "quote-title" }, "Quote"),
    h("p", { class: "most num" }, view.maximumLine),
    h("p", { class: "meta num" }, view.maximumAmount),
    h("ul", { class: "terms" }, h("li", null, view.providerLine), h("li", null, view.capLine)),
    send,
    status,
  );
}
