import { api, ApiError, type SessionView, type StudioChangeRequestView } from "../api.ts";
import { h, replaceChildren, type Child } from "../dom.ts";
import { proposalPath, requestPath } from "../paths.ts";
import { changeRefusal, stopWaitingRefusal } from "../refusals.ts";
import { linkedLine } from "../stage/head.ts";
import { signWithPasskey } from "../webauthn.ts";
import { stamp } from "./parts.ts";

/** What Stop waiting asks of the owner and what it does not do, said under the button. */
const STOP_WAITING_HINT = "Stopping asks for your passkey. It sends nothing to the provider.";

/**
 * The quote (spec 9.3, studio.js screenQuote), inside the production's frame. The memo states the request, the revision it
 * names and the model the studio chose; the slip beside it says the most the change can cost, on whose key and under which
 * cap, and Send runs it. Send opens the proposal, or the new quote when the price rose; a hold or a send already running
 * prints the server's line. A request whose target moved offers only the way back to its stage. A request whose paid answer
 * was not saved is never sent again: its slip says so, and while the owner can still close it, offers Stop waiting, even
 * after its target moved. Every line but the Stop waiting hint is the server's.
 */
export function quoteScreen(view: StudioChangeRequestView, session: SessionView, go: (path: string) => void, signal: AbortSignal, failed: (error: unknown) => void): HTMLElement {
  const stale = view.expired && view.inProgress === null && !view.answerUnavailable;
  const verdict = stale ? stamp("expired")
    : view.answerUnavailable ? h("span", { class: "stamp", "data-status": view.canCloseLoss ? "held" : "failed" }, "Answer not saved")
    : h("span", { class: "stamp", "data-status": "pending" }, "Not sent");
  const memo = h(
    "article",
    { class: "memo glass-page", "aria-labelledby": "proposal-title" },
    h("header", { class: "memo-head" }, h("h1", { id: "proposal-title" }, "Proposal"), h("p", { class: "verdict" }, verdict)),
    h("p", { class: "memo-meta" }, h("span", { class: "pid code" }, view.requestId), ` · ${view.metaLine}`),
    h("p", { class: "request read" }, view.text),
    h("p", { class: "interp" }, view.interpreterLine),
    h("p", { class: "meta" }, view.selectionLine),
    stale
      ? h(
        "div",
        { class: "refusal", "data-status": "stale" },
        view.expiredLine === null ? null : h("p", { class: "refusal-message read" }, view.expiredLine),
        h("p", null, h("a", { class: "button", href: view.stageLink.path, "data-primary": true }, view.stageLink.text)),
      )
      : null,
  );
  if (stale) return h("div", { class: "proposal single" }, memo);
  const slip = view.answerUnavailable ? lost(view, session, go, signal, failed) : price(view, session, go, signal, failed);
  return h("div", { class: "proposal" }, memo, h("div", { class: "consequences" }, slip));
}

/** What the quote said: the most the change can cost, on whose key and under which cap. */
function quoted(view: StudioChangeRequestView): Child[] {
  return [
    view.requoteLine === null ? null : h("p", { class: "meta requote" }, view.requoteLine),
    h("h2", { id: "quote-title" }, "Quote"),
    h("p", { class: "most num" }, view.maximumLine),
    h("p", { class: "meta num" }, view.maximumAmount),
    h("ul", { class: "terms" }, h("li", null, view.providerLine), h("li", null, view.capLine)),
  ];
}

/**
 * A request whose paid answer was not saved: the quote it was sent under, then the server's line for what happened and what
 * it cost, its warning when the original send may still hold the answer, and, while the owner can close it, Stop waiting.
 * Stopping is confirmed with the owner's passkey and sends nothing to the provider; the page is then drawn again from the
 * server's answer. A request that moved meanwhile (its answer recorded, or already closed) is drawn again as it is now.
 */
function lost(view: StudioChangeRequestView, session: SessionView, go: (path: string) => void, signal: AbortSignal, failed: (error: unknown) => void): HTMLElement {
  const here = requestPath(view.productionId, view.stageId, view.requestId);
  const status = h("p", { class: "status-line", role: "status", id: "send-status" });
  const warning = view.lossWarning === null ? null : h("p", { class: "loss-warning", id: "loss-warning" }, view.lossWarning);
  let stop: HTMLFormElement | null = null;
  let hint: HTMLElement | null = null;
  if (view.canCloseLoss) {
    hint = h("p", { class: "hint", id: "stop-waiting-hint" }, STOP_WAITING_HINT);
    const button = h("button", { class: "lit", type: "submit", "data-primary": true, "aria-describedby": warning === null ? "stop-waiting-hint" : "loss-warning stop-waiting-hint" }, "Stop waiting");
    const form = h("form", { "data-action": "stop-waiting", novalidate: true }, button);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      status.textContent = "Waiting for your passkey.";
      void (async () => {
        try {
          const step = await api.stopWaitingOptions(session.csrfToken, view.productionId, view.requestId);
          if (signal.aborted) return;
          const response = await signWithPasskey(step.webAuthnChallenge);
          if (signal.aborted) return;
          await api.stopWaiting(session.csrfToken, view.productionId, view.requestId, step.challengeId, response);
          if (signal.aborted) return;
          go(here);
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof ApiError && error.code === "moved") return go(here);
          if (error instanceof ApiError && (error.status === 401 || error.status === 404)) return failed(error);
          status.textContent = stopWaitingRefusal(error);
          button.disabled = false;
        }
      })();
    });
    stop = form;
  }
  return h(
    "section",
    { class: "slip price glass-pane", "aria-labelledby": "quote-title" },
    quoted(view),
    h("div", { class: "refusal", "data-status": view.canCloseLoss ? "held" : "failed" }, h("p", { class: "loss-line" }, view.readyLine), warning, stop, hint, status),
  );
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
          // A moved target, or an answer the send paid for and did not save, is drawn again: Send is not offered for either.
          if (current.expired || current.answerUnavailable) { polling = false; go(requestPath(view.productionId, view.stageId, view.requestId)); return; }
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
  return h("section", { class: "slip price glass-pane", "aria-labelledby": "quote-title" }, quoted(view), send, status);
}
