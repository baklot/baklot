import { api, ApiError, type StudioLineLink, type StudioStageView } from "../api.ts";
import { type Child, h } from "../dom.ts";
import { NOTE_REQUIRED, stageRefusal } from "../refusals.ts";
import type { StageScreenActions } from "../screens/stage.ts";
import { signWithPasskey } from "../webauthn.ts";

/**
 * A line the server sent, drawn as text with exactly the words of each link's `text` made an anchor to its `path`. The
 * server guarantees each `text` occurs once in its line; the client matches no other words.
 */
export function linkedLine(line: string, links: readonly StudioLineLink[]): Child[] {
  const found = links
    .map((link) => ({ link, at: line.indexOf(link.text) }))
    .filter((entry) => entry.at >= 0 && entry.link.text !== "")
    .sort((a, b) => a.at - b.at);
  const parts: Child[] = [];
  let cursor = 0;
  for (const { link, at } of found) {
    if (at < cursor) continue;
    if (at > cursor) parts.push(line.slice(cursor, at));
    parts.push(h("a", { href: link.path }, link.text));
    cursor = at + link.text.length;
  }
  if (cursor < line.length) parts.push(line.slice(cursor));
  return parts;
}

/** The client path of a stage of this production. */
export function stagePath(productionId: string, stageId: string): string {
  return `/studio/${encodeURIComponent(productionId)}/${encodeURIComponent(stageId)}`;
}

/** What the call region needs from the page around it. */
export interface CallHooks {
  /** Open the note composer, with the line that says why. */
  readonly openComposer: (why: string) => void;
}

/** The stage's head: phase, label, craft term, purpose, status, the call, and the Details toggle. */
export function stageHead(view: StudioStageView, actions: StageScreenActions, hooks: CallHooks, detailsToggle: HTMLButtonElement): HTMLElement {
  const status = view.status;
  const call = view.call;
  const callLine = call.kind === "not_applicable" ? call.text : call.kind === "decide" ? null : call.line;
  // The call region carries the line when it is the same sentence as the status line, so it is printed once.
  const statusLine = status.line === "" || status.line === callLine ? null : status.line;
  return h(
    "header",
    { class: "stage-head glass-pane has-edge", "data-status": status.stamp, "data-version": view.version ?? "" },
    h("p", { class: "stage-phase" }, `${view.stage.phase.number} · ${view.stage.phase.name}`),
    h("h1", { tabindex: "-1" }, view.stage.label),
    view.stage.craft === null ? null : h("p", { class: "stage-craft" }, view.stage.craft),
    h("p", { class: "stage-purpose" }, view.stage.purpose),
    h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": status.stamp }, status.word), statusLine === null ? null : h("span", { class: "stage-line" }, linkedLine(statusLine, status.links))),
    callRegion(view, actions, hooks),
    detailsToggle,
  );
}

function lit(link: { readonly path: string }, text: string): HTMLElement {
  return h("a", { class: "button lit", href: link.path, "data-primary": true }, text);
}

/** The server's link to the owner's invite page (`Invite a screener`, `Invite an approver`), as it sent it. */
function inviteLink(invite: StudioLineLink): HTMLElement {
  return h("a", { class: "button", href: invite.path, "data-action": "invite" }, invite.text);
}

function callRegion(view: StudioStageView, actions: StageScreenActions, hooks: CallHooks): HTMLElement {
  const call = view.call;
  const then = (prefix: string, text: string | null): HTMLElement | null => (text === null ? null : h("p", { class: "call-then" }, `${prefix}${text}`));
  const toolbar = (...children: Child[]): HTMLElement => h("div", { class: "toolbar" }, children);
  switch (call.kind) {
    case "not_applicable": {
      const target = call.go ?? call.next;
      const word = call.go === null ? "Next:" : "Go to";
      return h("div", { class: "stage-call" }, h("p", { class: "call-question" }, linkedLine(call.text, call.links)), target === null ? null : toolbar(lit({ path: stagePath(view.productionId, target.id) }, `${word} ${target.label}`)));
    }
    case "decide":
      return decideRegion(view, call, actions, hooks);
    case "made": {
      const next = call.next === null ? lit({ path: stagePath(view.productionId, "release") }, "Go to Release") : lit({ path: stagePath(view.productionId, call.next.id) }, `Next: ${call.next.label}`);
      const sendBack = view.viewer.kind === "owner" && call.sendBack !== undefined
        ? h("button", { type: "button", "data-action": "send-back", "data-focus-key": `send-back:${view.viewDigest}:${call.startsDigest ?? "-"}`, disabled: !call.sendBack.enabled }, "Send back") : null;
      const alert = sendBack === null ? null : h("p", { class: "call-alert", role: "alert", hidden: true });
      sendBack?.addEventListener("click", () => {
        if (!view.notes.some((note) => note.state === "open")) {
          hooks.openComposer(NOTE_REQUIRED);
          return;
        }
        sendBack.disabled = true;
        if (alert !== null) alert.hidden = true;
        void api.stageCall(view.productionId, view.stage.id, { viewDigest: view.viewDigest, call: "send_back", ...(call.startsDigest === undefined ? {} : { startsDigest: call.startsDigest }) })
          .then(() => actions.reload()).catch((error: unknown) => {
            if (error instanceof ApiError && error.code === "note_required") hooks.openComposer(NOTE_REQUIRED);
            else if (alert !== null) { alert.textContent = stageRefusal(error); alert.hidden = false; }
            sendBack.disabled = false;
          });
      });
      return h("div", { class: "stage-call" }, h("p", { class: "call-question" }, linkedLine(call.line, call.links)), then("You were asked: ", call.question),
        call.starts?.sendBack == null ? null : h("p", { class: "call-then", "data-starts": "send-back" }, linkedLine(call.starts.sendBack.line, call.starts.sendBack.links)),
        toolbar(next, sendBack), alert);
    }
    case "running":
    case "waiting": {
      const invite = call.kind === "waiting" && call.invite !== null ? inviteLink(call.invite) : null;
      const retry = call.kind === "waiting" && call.retry === true && view.viewer.kind === "owner"
        ? h("button", { type: "button", class: "lit", "data-action": "make-again" }, "Make again") : null;
      const confirmMake = call.kind === "waiting" && call.confirmMake === true && view.viewer.kind === "owner"
        ? h("button", { type: "button", class: "lit", "data-action": "confirm-make" }, "Confirm this make") : null;
      const renderRetry = call.kind === "waiting" && call.renderRetry === true && view.viewer.kind === "owner"
        ? h("button", { type: "button", class: "lit", "data-action": "render-again" }, "Try again") : null;
      confirmMake?.addEventListener("click", () => {
        confirmMake.disabled = true;
        void api.confirmAgentMake(view.productionId, view.stage.id, view.viewDigest).then(() => actions.reload()).catch((error: unknown) => {
          if (alert !== null) { alert.textContent = stageRefusal(error); alert.hidden = false; }
          confirmMake.disabled = false;
        });
      });
      const alert = retry === null && confirmMake === null && renderRetry === null ? null : h("p", { class: "call-alert", role: "alert", hidden: true });
      renderRetry?.addEventListener("click", () => {
        renderRetry.disabled = true;
        void api.requestRender(view.productionId, view.stage.id, { viewDigest: view.viewDigest, retryFailed: true }).then(() => actions.reload()).catch((error: unknown) => {
          if (alert !== null) { alert.textContent = stageRefusal(error); alert.hidden = false; }
          renderRetry.disabled = false;
        });
      });
      retry?.addEventListener("click", () => {
        retry.disabled = true;
        void api.makeAgentWorkAgain(view.productionId, view.stage.id, view.viewDigest, call.kind === "waiting" ? call.priceDigest : undefined).then(async (result) => {
          if (result.line !== undefined && alert !== null) { alert.textContent = result.line; alert.hidden = false; retry.disabled = false; }
          else await actions.reload();
        }).catch((error: unknown) => {
          if (alert !== null) { alert.textContent = stageRefusal(error); alert.hidden = false; }
          retry.disabled = false;
        });
      });
      // A held stage with no target, invite or retry has one way forward: its single recovery link (Connect an assistant,
      // Spending limits). It is the primary action, shown once: the sentence keeps its words and the link is the button.
      const recovery = call.kind === "waiting" && view.status.stamp === "held" && call.target === null && invite === null && retry === null && confirmMake === null && renderRetry === null && call.links.length === 1
        ? call.links[0] ?? null : null;
      return h(
        "div",
        { class: "stage-call" },
        h("p", { class: "call-question" }, recovery === null ? linkedLine(call.line, call.links) : call.line),
        then("When it is ready, you will be asked: ", call.question),
        call.target === null && invite === null && retry === null && confirmMake === null && renderRetry === null && recovery === null ? null
          : toolbar(call.target === null ? null : lit({ path: stagePath(view.productionId, call.target.id) }, `Go to ${call.target.label}`), invite, retry, confirmMake, renderRetry, recovery === null ? null : lit(recovery, recovery.text)),
        alert,
      );
    }
  }
}

type DecideCall = Extract<StudioStageView["call"], { readonly kind: "decide" }>;

/** Decision calls go through prepare and the passkey before they are recorded. */
function decideRegion(view: StudioStageView, call: DecideCall, actions: StageScreenActions, hooks: CallHooks): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  // A decision control acts on the candidate and the view digest this page was drawn with, and its key says so: when either changes, the
  // control is not the same one, and focus does not rest on a decision about something the person has not seen.
  const preview = view.viewer.kind === "owner" && "candidate" in view ? view.candidate ?? null : null;
  const target = [view.viewDigest, call.startsDigest ?? "-", preview === null ? "-" : `${preview.candidateId}:${preview.viewDigest}`].join(":");
  const accept = h(
    "button",
    { type: "button", class: "lit", "data-primary": true, "data-action": "accept", "data-focus-key": `accept:${target}`, "data-change-control": view.change === null, disabled: !call.accept.enabled },
    call.accept.label,
  );
  const sendBack = h("button", { type: "button", "data-action": "send-back", "data-focus-key": `send-back:${target}`, disabled: !call.sendBack.enabled }, "Send back");
  const needsPasskey = (call.choices != null || call.accept.passkey) && !call.accept.hasPasskey;
  const addPasskey = needsPasskey ? h("a", { class: "button", href: `/account/passkey?next=${encodeURIComponent(stagePath(view.productionId, view.stage.id))}` }, "Add a passkey") : null;
  if (needsPasskey) accept.disabled = true;
  const choices = (call.choices ?? []).map((choice) => ({
    choice,
    button: h("button", {
      type: "button", "data-choice": choice.id, "data-focus-key": `choose:${choice.id}:${target}`, "data-primary": choice.enabled,
      disabled: !choice.enabled || !call.accept.enabled || !call.accept.passkey || !call.accept.hasPasskey,
    }, choice.label),
  }));
  const buttons = call.choices == null ? [accept, sendBack] : choices.map((item) => item.button);
  const show = (text: string): void => {
    alert.textContent = text;
    alert.hidden = false;
  };
  type Action = { readonly call: "accept" | "send_back"; readonly passkey: boolean } | { readonly call: "choose"; readonly choice: string; readonly passkey: true };
  const candidate = preview === null ? undefined : { candidateId: preview.candidateId, viewDigest: preview.viewDigest };
  // The price the page showed travels with the call, so a price that changed since is refused as such.
  const shown = view.call.kind === "decide" && view.call.startsDigest !== undefined ? { startsDigest: view.call.startsDigest } : {};
  const run = async (action: Action): Promise<void> => {
    const disabled = buttons.map((button) => button.disabled);
    for (const button of buttons) button.disabled = true;
    alert.hidden = true;
    try {
      if (action.passkey) {
        const input = action.call === "choose"
          ? { viewDigest: view.viewDigest, call: action.call, choice: action.choice, ...(candidate === undefined ? {} : { candidate }) }
          : { viewDigest: view.viewDigest, ...shown, call: action.call, ...(candidate === undefined ? {} : { candidate }) };
        const prepared = await api.prepareStageDecision(view.productionId, view.stage.id, input);
        if (candidate !== undefined && prepared.candidate === undefined) throw new Error("the prepared decision did not name the candidate");
        const response = await signWithPasskey(prepared.webAuthnChallenge);
        await api.recordStageDecision(view.productionId, view.stage.id, {
          challengeId: prepared.challengeId, response, ...(prepared.candidate === undefined ? {} : { candidate: prepared.candidate }),
        });
      } else {
        await api.stageCall(view.productionId, view.stage.id, { viewDigest: view.viewDigest, ...shown, call: action.call, ...(candidate === undefined ? {} : { candidate }) });
      }
      await actions.reload();
    } catch (error) {
      if (error instanceof ApiError && error.code === "note_required") hooks.openComposer(NOTE_REQUIRED);
      else show(stageRefusal(error));
      buttons.forEach((button, index) => { button.disabled = disabled[index] ?? true; });
    }
  };
  accept.addEventListener("click", () => void run({ call: "accept", passkey: call.accept.passkey }));
  sendBack.addEventListener("click", () => {
    if (!(preview?.notes ?? view.notes).some((note) => note.state === "open")) {
      hooks.openComposer(NOTE_REQUIRED);
      return;
    }
    void run({ call: "send_back", passkey: call.sendBack.passkey });
  });
  for (const { choice, button } of choices) {
    button.addEventListener("click", () => void run({ call: "choose", choice: choice.id, passkey: true }));
  }
  const controls = call.choices == null
    ? h("div", { class: "toolbar" }, accept, addPasskey, sendBack)
    : h("div", { class: "choices" }, choices.map(({ choice, button }) =>
      h("div", null, button, h("p", null, choice.line), choice.why === null ? null : h("p", null, choice.why),
        choice.link === null ? null : h("a", { href: choice.link.href }, choice.link.label))), addPasskey);
  // The owner confirms the price of what an approver's or a screener's decision starts, first: the server says what each call needs and what was confirmed.
  const confirmation = (name: string, item: { readonly state: "needed" | "confirmed"; readonly line: string; readonly work?: readonly { readonly label: string; readonly subject: string | null; readonly quantity: number; readonly attempts: number; readonly state: "priced" | "held" | "connected"; readonly maximum: string | null }[] } | null | undefined, input: { readonly call: "accept" | "send_back" | "choose"; readonly choice?: string }): HTMLElement | null => {
    if (item === null || item === undefined || view.viewer.kind !== "owner") return null;
    const work = item.work?.length ? h("details", { "data-price-work": name },
      h("summary", null, "What this price covers"),
      h("ul", null, item.work.map((row) => h("li", null,
        `${row.label}${row.subject === null ? "" : ` (${row.subject})`}: ${row.quantity} ${row.quantity === 1 ? "unit" : "units"}, ${row.attempts} ${row.attempts === 1 ? "try" : "tries"}. `,
        row.state === "held" ? "Held, not included." : row.state === "connected" ? "Connected assistant, no studio charge." : `At most ${row.maximum}.`)))) : null;
    if (item.state === "confirmed") return h("div", null, h("p", { class: "call-then", "data-price": "confirmed", "data-call": name }, item.line), work);
    const button = h("button", { type: "button", "data-action": "confirm-price", "data-call": name }, "Confirm this price");
    button.addEventListener("click", () => {
      button.disabled = true;
      void api.confirmDecisionPrice(view.productionId, view.stage.id, { viewDigest: view.viewDigest, startsDigest: call.startsDigest ?? "", ...input })
        .then(() => actions.reload()).catch((error: unknown) => { show(stageRefusal(error)); button.disabled = false; });
    });
    return h("div", null, h("div", { class: "toolbar" }, button, h("p", { class: "call-then", "data-price": "needed", "data-call": name }, item.line)), work);
  };
  const prices = [
    confirmation("accept", call.priceConfirmation?.accept, { call: "accept" }),
    confirmation("send-back", call.priceConfirmation?.sendBack, { call: "send_back" }),
    ...Object.entries(call.priceConfirmation?.choices ?? {}).map(([id, item]) => confirmation(`choose-${id}`, item, { call: "choose", choice: id })),
  ];
  return h(
    "div",
    { class: "stage-call" },
    call.heading == null ? null : h("h3", { class: "call-heading" }, call.heading),
    call.question === null ? null : h("p", { class: "call-question" }, call.question),
    call.note == null ? null : h("p", { class: "call-note" }, call.note),
    // What each call starts and the most it can cost, as the server printed it from the ceiling admission enforces.
    call.starts?.accept == null ? null : h("p", { class: "call-then", "data-starts": "accept" }, linkedLine(call.starts.accept.line, call.starts.accept.links)),
    call.starts?.sendBack == null ? null : h("p", { class: "call-then", "data-starts": "send-back" }, linkedLine(call.starts.sendBack.line, call.starts.sendBack.links)),
    ...prices,
    controls,
    call.accept.why === null ? null : h("p", { class: "call-then" }, linkedLine(call.accept.why, call.accept.whyLinks)),
    // The person who makes this call may not be on the production yet: the server says whom to invite.
    call.invite === null ? null : h("div", { class: "toolbar" }, inviteLink(call.invite)),
    alert,
  );
}
