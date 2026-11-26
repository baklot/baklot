/**
 * A shared asset's page (L-ASSETS section 5.5, the mock's asset page anatomy): a stage's anatomy at full width. Its head
 * says what it is, who holds it and where it stands; the call is under it; then its notes, what accepting would do, what
 * it is (read-only, the way a stage shows what it made, with any image it cannot show yet held), how it was checked, its
 * versions side by side, where it is verifiably used and what it has cost against those uses. Every call and note goes
 * to the server through the page's actions, and the page is then read again.
 */

import { ApiError, type StudioBlock } from "../api.ts";
import {
  assetPath, capitalised, countOf, localPath, sharedStamp, sharedStatusLine, sharedWord,
  type AssetMakingView, type AssetScreenView, type SharedAssetNote, type SharedAssetPicture, type SharedAssetValue, type SharedNotice, type StudioAssetRef,
} from "../api-shared.ts";
import { h, type Child } from "../dom.ts";
import { NOTE_REQUIRED, assetMakeRefusal, feeRefusal, passkeyRefusal } from "../refusals.ts";
import { MAKING_POLL } from "../poll.ts";
import { sharedRefusal } from "../shared-refusals.ts";
import { genericBlock, markFigure, ruleRow } from "../stage/blocks.ts";
import { stageEvidence } from "../stage/evidence.ts";
import { linkedLine, stagePath } from "../stage/head.ts";

export interface AssetScreenActions {
  /** Accept or send back the waiting version, on the state the page shows. */
  readonly call: (viewDigest: string, call: "accept" | "send_back") => Promise<void>;
  /** Pin a note: on the waiting version while one waits, otherwise a request for a new version. */
  readonly pinNote: (viewDigest: string, body: string) => Promise<void>;
  readonly withdrawNote: (noteId: string) => Promise<void>;
  /** Withdraw the rights grant: the owner act prepared, confirmed with the passkey and recorded. Rejects with the refusal. */
  readonly withdrawGrant: () => Promise<void>;
  /** Approve or decline the quote the page shows: prepared, confirmed with the passkey and recorded. Rejects with the refusal. */
  readonly decideFee: (making: AssetMakingView, decision: "approve" | "decline") => Promise<void>;
  /** A declined quote made again with its own inputs, as a new attempt. Resolves with the asset it will be. */
  readonly makeAgain: (again: NonNullable<AssetMakingView["again"]>) => Promise<StudioAssetRef>;
  /** Open a client path: the asset a new attempt will be. */
  readonly go: (path: string) => void;
  /**
   * Read the asset again and draw it. `kept` is what the open composer holds. It rides one redraw of this page
   * in the same browser session and is discarded on a failed read, navigation or a session change.
   */
  readonly reload: (kept: string) => Promise<void>;
}

/** The actions the page's parts use. A redraw keeps the composer's text without each part passing it. */
type PageActions = Omit<AssetScreenActions, "reload"> & { readonly reload: () => Promise<void> };

interface Composer {
  readonly open: boolean;
  /** The line that says why the composer opened, or null. */
  readonly why: string | null;
  readonly draft: string;
}

function imageHold(line: string): HTMLElement {
  return h("p", { class: "image-hold" }, h("span", { class: "stamp", "data-status": "held" }, "Held"), h("span", null, line));
}

function assetPicture(picture: SharedAssetPicture, hold: string): HTMLElement {
  const url = localPath(picture.url);
  if (url === null) return imageHold(hold);
  const image = h("img", { alt: picture.alt, decoding: "async" });
  const figure = picture.kind === "mark" ? markFigure(image, picture.background, picture.caption)
    : h("figure", { class: "viewer asset-picture" }, image);
  image.addEventListener("error", () => figure.replaceWith(imageHold(hold)), { once: true });
  image.src = url;
  return figure;
}

/** `stalled`: the page has stopped asking on its own while the make is still going, so it says so and offers Refresh. */
export function assetScreen(view: AssetScreenView, given: AssetScreenActions, notice: SharedNotice | null = null, kept = "", stalled = false): HTMLElement {
  let composer: Composer = { open: kept !== "", why: null, draft: kept };

  let notes: Node = document.createComment("notes");
  const typed = (): string => (notes instanceof HTMLElement ? notes.querySelector("textarea")?.value ?? "" : "");
  // A call, a withdrawal or a changed asset draws the page again; what the open composer holds goes with that redraw only.
  const actions: PageActions = { ...given, reload: () => given.reload(typed()) };
  const drawNotes = (): void => {
    const next = notesSection(view, actions, composer, () => {
      composer = { open: false, why: null, draft: "" };
      drawNotes();
    }) ?? document.createComment("notes");
    notes.parentNode?.replaceChild(next, notes);
    notes = next;
  };
  const openComposer = (why: string | null): void => {
    composer = { open: true, why, draft: typed() };
    drawNotes();
    if (notes instanceof HTMLElement) {
      notes.scrollIntoView({ block: "nearest" });
      notes.querySelector("textarea")?.focus();
    }
  };

  const stamp = sharedStamp(view.state);
  const head = h(
    "header",
    { class: "page-head glass-pane has-edge", "data-status": stamp },
    h("p", { class: "stage-phase" }, `${view.kindLabel} · ${view.holder.placeName}`),
    h("h1", { tabindex: "-1" }, view.name),
    view.craft === null ? null : h("p", { class: "stage-craft" }, view.craft),
    h("p", { class: "stage-purpose" }, view.purpose),
    h("p", { class: "stage-status" }, h("span", { class: "stamp", "data-status": stamp }, sharedWord(view.state)), h("span", { class: "stage-line" }, sharedStatusLine(view.state))),
  );
  // Accepted versions a production has not taken yet: the studio retries them whenever this page is opened.
  const recompile = view.recompileWaiting > 0
    ? h("p", { class: "call-alert call-notice", role: "status" }, "Some productions have not taken this version yet. The studio tries again each time this page opens.")
    : null;
  // What accepting does sits right under the call, so it is read before the call is made.
  const ifYouAccept = view.call.kind === "decide" && view.ifYouAccept.length > 0
    ? h("section", { class: "glass-pane page-list", "aria-labelledby": "accept-h" }, h("h2", { id: "accept-h" }, "If you accept"), h("ul", { class: "ruled text-rows" }, view.ifYouAccept.map((line) => h("li", null, line))))
    : null;
  const image = view.image;
  const made = h(
    "section",
    { class: "stage-made", "aria-labelledby": "made-h" },
    h(
      "div",
      { class: "made-head glass-pane" },
      h("h2", { id: "made-h" }, "What it is"),
      view.madeBy === null ? null : h("p", { class: "made-by" }, view.madeBy),
      view.blocks.length === 0 && image === null ? h("p", { class: "made-by" }, "Nothing to see yet.") : null,
      image?.held === true ? imageHold(image.line) : null,
    ),
    image === null || image.pictures.length === 0 ? null : h("div", { class: "asset-pictures" }, image.pictures.map((picture) => assetPicture(picture, image.line))),
    view.blocks.length === 0 ? null : h("div", { class: "made-doc glass-page" }, view.blocks.map(genericBlock)),
  );
  const used = h(
    "section",
    { class: "glass-pane page-list", "aria-labelledby": "used-h" },
    h("h2", { id: "used-h" }, "Where it is used"),
    view.uses.length === 0
      ? h("p", null, "No verified uses recorded.")
      : h("ul", { class: "ruled text-rows" }, view.uses.map((use) => h("li", null, h("a", { href: stagePath(use.productionId, use.stage.id) }, `${use.title} · ${use.stage.label} · version ${use.version}`)))),
  );

  const page = h(
    "div",
    { class: "studio stage-page asset-page", "data-asset": assetPath(view.asset) },
    head,
    recompile,
    callRegion(view, actions, notice, openComposer, stalled),
    notes,
    ifYouAccept,
    made,
    checkedSection(view),
    versionsSection(view),
    used,
    view.value === null ? null : valueSection(view.value),
  );
  drawNotes();
  // A composer kept across a fresh read takes focus once the page is shown.
  if (kept !== null) queueMicrotask(() => (notes instanceof HTMLElement ? notes.querySelector("textarea")?.focus() : undefined));
  return page;
}

/** The call: Accept and Send back while a version waits, otherwise what was decided, Ask for a change and a grant's withdrawal. */
function callRegion(view: AssetScreenView, actions: PageActions, notice: SharedNotice | null, openComposer: (why: string | null) => void, stalled: boolean): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const show = (words: string): void => {
    alert.textContent = words;
    alert.hidden = false;
  };
  const noticeLine = notice === null ? null : h("p", { class: "call-alert call-notice", role: "status" }, linkedLine(notice.line, notice.links));
  const region = (...children: Child[]): HTMLElement => h("div", { class: "stage-call glass-pane asset-call" }, children, alert);
  if (view.making !== null) return makingCall(view, view.making, actions, region, show, stalled);
  const call = view.call;
  switch (call.kind) {
    case "decide": {
      const accept = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "accept", "data-change-control": true, disabled: !call.accept.enabled }, "Accept");
      const sendBack = h("button", { type: "button", "data-action": "send-back" }, "Send back");
      const run = async (which: "accept" | "send_back"): Promise<void> => {
        const acceptWas = accept.disabled;
        accept.disabled = true;
        sendBack.disabled = true;
        alert.hidden = true;
        try {
          await actions.call(view.viewDigest, which);
          await actions.reload();
        } catch (error) {
          if (error instanceof ApiError && error.code === "note_required") openComposer(NOTE_REQUIRED);
          else show(sharedRefusal(error));
          accept.disabled = acceptWas;
          sendBack.disabled = false;
        }
      };
      accept.addEventListener("click", () => void run("accept"));
      sendBack.addEventListener("click", () => {
        // A send back takes a note that says what should change: with no open note, the composer asks for one first.
        if (!view.notes.some((note) => note.state === "open")) return openComposer(NOTE_REQUIRED);
        void run("send_back");
      });
      return region(
        h("p", { class: "call-question" }, call.question),
        noticeLine,
        h("div", { class: "toolbar" }, accept, sendBack),
        call.accept.why === null ? null : h("p", { class: "call-then" }, call.accept.why),
      );
    }
    case "made": {
      const ask = call.mayAsk ? h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "ask-change" }, "Ask for a change") : null;
      if (ask !== null) ask.addEventListener("click", () => openComposer(null));
      const grant = view.withdraw;
      let withdraw: Child = null;
      if (grant !== null) {
        const button = h("button", { type: "button", "data-action": "withdraw-grant", disabled: !grant.hasPasskey }, "Withdraw this grant");
        button.addEventListener("click", () => {
          button.disabled = true;
          alert.hidden = true;
          actions.withdrawGrant().then(() => actions.reload()).catch((error: unknown) => {
            // The withdrawal is an owner act: its passkey and its record answer the owner act's refusals.
            show(error instanceof ApiError && ["not_found", "csrf_refused", "origin_refused"].includes(error.code) ? sharedRefusal(error) : passkeyRefusal(error));
            button.disabled = false;
          });
        });
        withdraw = [button, grant.hasPasskey ? null : h("a", { class: "button", href: `/account/passkey?next=${encodeURIComponent(assetPath(view.asset))}` }, "Add a passkey")];
      }
      return region(
        h("p", { class: "call-question" }, call.line),
        noticeLine,
        ask === null && grant === null ? null : h("div", { class: "toolbar" }, ask, withdraw),
        grant === null ? null : h("p", { class: "call-then" }, "Withdrawing it holds the productions in progress that rely on it until a new grant is recorded."),
      );
    }
    case "sent_back":
      return region(h("p", { class: "call-question" }, call.line), noticeLine);
  }
}

/** An amount in millionths of a US dollar, in the mock's words: cents when whole, four places otherwise. Four places round up, so a bound is never shown below its amount. */
export function dollars(micros: number): string {
  if (micros > 0 && micros < 100) return "under $0.0001";
  return micros % 10_000 === 0 ? `$${(micros / 1_000_000).toFixed(2)}` : `$${(Math.ceil(micros / 100) / 10_000).toFixed(4)}`;
}

/** What a make that is still going says once the page has stopped asking on its own: it is not finished, and Refresh looks again. */
function stillWorking(actions: PageActions): HTMLElement {
  const refresh = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "refresh-making" }, "Refresh");
  refresh.addEventListener("click", () => {
    refresh.disabled = true;
    void actions.reload();
  });
  return h(
    "div",
    { class: "still-working", "data-still-working": true },
    h("p", { class: "call-alert call-notice", role: "status" }, `Still working. This page stopped checking by itself after ${Math.round(MAKING_POLL.deadlineMs / 60_000)} minutes. Refresh to see where it stands.`),
    h("div", { class: "toolbar" }, refresh),
  );
}

/** Makes the make's own inputs again as a new attempt when the button is pressed. A refusal is shown and the button comes back. */
function bindMakeAgain(button: HTMLButtonElement, again: NonNullable<AssetMakingView["again"]>, actions: PageActions, show: (words: string) => void): void {
  button.addEventListener("click", () => {
    button.disabled = true;
    actions.makeAgain(again).then((asset) => actions.go(assetPath(asset))).catch((error: unknown) => {
      show(assetMakeRefusal(error));
      button.disabled = false;
    });
  });
}

/**
 * A freeform make's call (decision 0019 items 9 and 10, the mock's fee call): the studio getting its quote; the bounded
 * quote with Approve and Decline, each confirmed with the passkey; the approved make; a held make in the server's words;
 * a declined quote, which Get a new quote makes again as a new attempt.
 */
function makingCall(view: AssetScreenView, making: AssetMakingView, actions: PageActions, region: (...children: Child[]) => HTMLElement, show: (words: string) => void, stalled: boolean): HTMLElement {
  const quote = making.quote;
  switch (making.status) {
    case "pricing":
      return region(h("p", { class: "call-question" }, "The studio is getting a quote for this."), stalled ? stillWorking(actions) : null);
    case "queued":
      return region(h("p", { class: "call-question" }, "When it is ready, you will be asked whether it should be used."), stalled ? stillWorking(actions) : null);
    case "held": {
      // A make the studio never sent can be made again as it stands; one that ended after a send cannot, because the charge for it is not settled.
      const again = making.again;
      const retry = again === null ? null : h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "make-again" }, "Make it again");
      if (retry !== null && again !== null) bindMakeAgain(retry, again, actions, show);
      return region(h("p", { class: "call-question" }, making.held ?? "This is held. Nothing was sent and nothing was reserved."), retry === null ? null : h("div", { class: "toolbar" }, retry));
    }
    case "approved":
      return region(
        h("p", { class: "call-question" }, "When it is ready, you will be asked whether it should be used."),
        quote === null ? null : h("p", { class: "call-then" }, `You approved the quote with your passkey: at most ${dollars(quote.maximumMicros)} on your ${quote.provider} key.`),
        stalled ? stillWorking(actions) : null,
      );
    case "declined": {
      const again = making.again;
      const button = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "fee-requote", disabled: again === null }, "Get a new quote");
      if (again !== null) bindMakeAgain(button, again, actions, show);
      return region(h("p", { class: "call-question" }, "You declined the quote. Nothing was made and nothing was spent."), h("div", { class: "toolbar" }, button));
    }
    case "quote": {
      if (quote === null) return region(h("p", { class: "call-question" }, "The studio is getting a quote for this."));
      const most = dollars(quote.maximumMicros);
      const approve = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "fee-approve", "data-change-control": true, disabled: !making.hasPasskey }, "Approve with your passkey");
      const decline = h("button", { type: "button", "data-action": "fee-decline", disabled: !making.hasPasskey }, "Decline");
      const decide = (decision: "approve" | "decline"): void => {
        approve.disabled = true;
        decline.disabled = true;
        actions.decideFee(making, decision).then(() => actions.reload()).catch((error: unknown) => {
          show(feeRefusal(error));
          approve.disabled = false;
          decline.disabled = false;
        });
      };
      approve.addEventListener("click", () => decide("approve"));
      decline.addEventListener("click", () => decide("decline"));
      return region(
        h("p", { class: "call-question" }, `Approving starts ${view.name}, version ${making.version}: at most ${most} on your ${quote.provider} key.`),
        h("div", { class: "toolbar" }, approve, decline, making.hasPasskey ? null : h("a", { class: "button", href: `/account/passkey?next=${encodeURIComponent(assetPath(view.asset))}` }, "Add a passkey")),
        h(
          "div",
          { class: "rules quote-rules" },
          ruleRow("Quote", `At most ${most}`),
          ruleRow("Model", `${quote.model} on ${quote.provider}`),
          ruleRow("Why this model", quote.why),
          ruleRow("Priced", `One still, quoted ${quote.quotedOn}, from catalog revision ${quote.catalogRevision.replace(/^sha256:/, "").slice(0, 12)}.`),
          ruleRow("Key", `On your ${quote.provider} key`),
        ),
      );
    }
  }
}

/** A note's stamp: open, sent, withdrawn, or answered and the version that addressed it. */
function noteStamp(note: SharedAssetNote): HTMLElement {
  const [status, word] = note.state === "open" ? ["waiting_human", "Open"]
    : note.state === "sent" ? ["pending", "Sent"]
      : note.state === "withdrawn" ? ["pending", "Withdrawn"]
        : ["passed", note.answer === null || note.answer.version === null ? "Answered" : `Addressed in version ${note.answer.version}`];
  return h("span", { class: "stamp", "data-status": status }, word);
}

function noteCard(note: SharedAssetNote, actions: PageActions): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const withdraw = note.mayWithdraw ? h("button", { type: "button", class: "quiet", "data-action": "note-withdraw", "data-note-id": note.id }, "Withdraw") : null;
  if (withdraw !== null) {
    withdraw.addEventListener("click", () => {
      withdraw.disabled = true;
      alert.hidden = true;
      actions.withdrawNote(note.id).then(() => actions.reload()).catch((error: unknown) => {
        alert.textContent = sharedRefusal(error);
        alert.hidden = false;
        withdraw.disabled = false;
      });
    });
  }
  return h(
    "li",
    { class: "note", "data-note": note.id, "data-note-state": note.state },
    h("div", { class: "note-head" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.author), `, ${note.when}`), noteStamp(note)),
    h("p", { class: "read note-body" }, note.body),
    note.answer === null
      ? null
      : h("div", { class: "note-reply" }, h("p", { class: "note-meta" }, h("span", { class: "note-author" }, note.answer.author), `, ${note.answer.when}`), h("p", { class: "read" }, note.answer.body)),
    withdraw === null ? null : h("div", { class: "toolbar" }, withdraw),
    alert,
  );
}

/** Notes, newest first, and the composer when it is open. Nothing is drawn when there are no notes and no composer. */
function notesSection(view: AssetScreenView, actions: PageActions, composer: Composer, close: () => void): HTMLElement | null {
  if (view.notes.length === 0 && !composer.open) return null;
  return h(
    "section",
    { class: "stage-notes glass-pane", "aria-labelledby": "notes-h" },
    h("h2", { id: "notes-h" }, "Notes"),
    view.notes.length === 0 ? h("p", { class: "notes-empty" }, "No notes yet.") : h("ol", { class: "note-list" }, [...view.notes].reverse().map((note) => noteCard(note, actions))),
    composer.open ? composerForm(view, actions, composer, close) : null,
  );
}

/** The composer. Pin note records the note on the state the page shows; a changed asset is read again with the words kept. */
function composerForm(view: AssetScreenView, actions: PageActions, composer: Composer, close: () => void): HTMLElement {
  const field = h("textarea", { id: "note-field-asset", name: "note", "data-note-field": true, "aria-describedby": "note-hint-asset", maxlength: 2000 });
  field.value = composer.draft;
  const alert = h("p", { class: "call-alert", role: "alert", hidden: composer.why === null }, composer.why ?? "");
  const pin = h("button", { type: "button", "data-action": "note-pin" }, "Pin note");
  const cancel = h("button", { type: "button", class: "quiet", "data-action": "note-cancel" }, "Cancel");
  pin.addEventListener("click", async () => {
    const body = field.value.trim();
    if (body === "") {
      alert.textContent = NOTE_REQUIRED;
      alert.hidden = false;
      field.focus();
      return;
    }
    pin.disabled = true;
    alert.hidden = true;
    try {
      await actions.pinNote(view.viewDigest, body);
      close();
      await actions.reload();
    } catch (error) {
      if (error instanceof ApiError && error.code === "view_changed") {
        // The asset changed: it is read again, and the composer opens again with what was typed.
        await actions.reload();
        return;
      }
      alert.textContent = sharedRefusal(error);
      alert.hidden = false;
      pin.disabled = false;
    }
  });
  cancel.addEventListener("click", close);
  return h(
    "div",
    { class: "note-composer", "data-composer": true },
    h("label", { for: "note-field-asset" }, "What should change?"),
    h("p", { class: "hint", id: "note-hint-asset" }, "Say it in your own words."),
    field,
    alert,
    h("div", { class: "toolbar" }, pin, cancel),
  );
}

/** How it was checked: tools and agents in two lists that never mix, and the client's files under Details. */
function checkedSection(view: AssetScreenView): HTMLElement {
  const checked = view.checked;
  const files = view.files.length === 0
    ? null
    : h(
      "details",
      { class: "asset-details" },
      h("summary", null, "Details"),
      h("div", { class: "asset-details-body" }, h("h3", { class: "details-sub" }, "Files"), h("ul", { class: "file-list" }, view.files.map((file) => h("li", null, h("p", null, h("strong", null, file.name)), h("p", null, file.line))))),
    );
  return stageEvidence({ tools: checked.tools, agents: checked.reads, empty: { tools: checked.toolsEmpty, agents: checked.agentsEmpty } }, checked.empty, files);
}

/** The newer version's blocks, with what it adds to the older one marked: new list items and changed rows. */
function withAdded(after: readonly StudioBlock[], before: readonly StudioBlock[]): (HTMLElement | null)[] {
  const items = new Set(before.flatMap((block) => (block.type === "list" ? block.items : [])));
  const rows = new Set(before.flatMap((block) => (block.type === "rows" ? block.rows.map((row) => JSON.stringify(row)) : [])));
  return after.map((block) => {
    if (block.type === "list") return h("ul", { class: "made-list" }, block.items.map((item) => h("li", null, items.has(item) ? item : h("ins", null, item))));
    if (block.type === "rows") return h("div", { class: "rules" }, block.rows.map(([label, value]) => ruleRow(label, rows.has(JSON.stringify([label, value])) ? value : h("ins", null, value))));
    return genericBlock(block);
  });
}

/** Versions, newest first, and Compare versions: the version before and the current one side by side. */
function versionsSection(view: AssetScreenView): HTMLElement | null {
  if (view.versions.length === 0) return null;
  const compare = view.compare;
  let comparison: Child = null;
  if (compare !== null) {
    const panel = h(
      "div",
      { class: "compare-versions", id: "compare-panel", hidden: true },
      h("div", null, h("h3", null, `Version ${compare.beforeVersion}`), compare.before.map(genericBlock)),
      h("div", null, h("h3", null, `Version ${compare.afterVersion}`), withAdded(compare.after, compare.before)),
    );
    const toggle = h("button", { type: "button", "data-action": "compare-versions", "aria-expanded": "false", "aria-controls": "compare-panel" }, "Compare versions");
    toggle.addEventListener("click", () => {
      const opening = panel.hidden;
      panel.hidden = !opening;
      toggle.setAttribute("aria-expanded", String(opening));
    });
    comparison = [h("div", { class: "toolbar" }, toggle), panel];
  }
  return h(
    "section",
    { class: "glass-pane page-list", "aria-labelledby": "versions-h" },
    h("h2", { id: "versions-h" }, "Versions"),
    h("ol", { class: "version-list" }, view.versions.map((version) => h("li", null, h("p", null, h("strong", null, `Version ${version.version}`), ` · ${version.day} · ${version.summary}`)))),
    comparison,
  );
}

/**
 * Value (decision 0019 D13): what making it actually cost across every attempt, the productions that verifiably used
 * it, the cost per use once one has, and the regeneration those uses avoided, an estimate kept apart from any charge. A
 * cost the server has not settled reads as not recorded, never as zero.
 */
function valueSection(value: SharedAssetValue): HTMLElement {
  const uses = (count: number): string => (count === 0 ? "None yet" : capitalised(countOf(count, "production")));
  return h(
    "section",
    { class: "glass-pane page-list", "aria-labelledby": "value-h" },
    h("h2", { id: "value-h" }, "Value"),
    h(
      "div",
      { class: "rules" },
      ruleRow("Cost to make", value.cost ?? "Not recorded"),
      ruleRow("Verified uses", uses(value.uses)),
      value.uses > 0 && value.costPerUse !== null ? ruleRow("Cost per use", value.costPerUse) : null,
      value.avoided === null ? null : ruleRow("Regeneration avoided", value.avoided),
    ),
    value.avoided === null ? null : h("p", { class: "hint" }, "Regeneration avoided is an estimate, not a charge and not a profit: each verified use after the first would otherwise have made that version again."),
    value.versions.length === 0
      ? null
      : h(
        "div",
        { class: "scrolltable" },
        h(
          "table",
          { class: "ledger" },
          h("thead", null, h("tr", null, ["Version", "Verified uses", "Cost to make"].map((cell) => h("th", { scope: "col" }, cell)))),
          h("tbody", null, value.versions.map((entry) => h(
            "tr",
            null,
            h("td", { "data-label": "Version" }, `Version ${entry.version}`),
            h("td", { "data-label": "Verified uses" }, uses(entry.uses)),
            h("td", { "data-label": "Cost to make" }, entry.cost ?? "Not recorded"),
          ))),
        ),
      ),
  );
}
