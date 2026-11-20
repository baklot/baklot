/**
 * A shared asset's page (L-ASSETS section 5.5, the mock's asset page anatomy): a stage's anatomy at full width. Its head
 * says what it is, who holds it and where it stands; the call is under it; then its notes, what accepting would do, what
 * it is (read-only, the way a stage shows what it made, with any image it cannot show yet held), how it was checked, its
 * versions side by side, where it is verifiably used and what it has cost against those uses. Every call and note goes
 * to the server through the page's actions, and the page is then read again.
 */

import { ApiError, type StudioBlock, type StudioStageMeasurement, type StudioStageRead } from "../api.ts";
import {
  assetPath, capitalised, countOf, sharedStamp, sharedStatusLine, sharedWord,
  type AssetScreenView, type SharedAssetNote, type SharedAssetValue, type SharedNotice,
} from "../api-shared.ts";
import { h, type Child } from "../dom.ts";
import { NOTE_REQUIRED, passkeyRefusal } from "../refusals.ts";
import { sharedRefusal } from "../shared-refusals.ts";
import { genericBlock, ruleRow } from "../stage/blocks.ts";
import { TOOL_WORD } from "../stage/evidence.ts";
import { linkedLine, stagePath } from "../stage/head.ts";

export interface AssetScreenActions {
  /** Accept or send back the waiting version, on the state the page shows. */
  readonly call: (viewDigest: string, call: "accept" | "send_back") => Promise<void>;
  /** Pin a note: on the waiting version while one waits, otherwise a request for a new version. */
  readonly pinNote: (viewDigest: string, body: string) => Promise<void>;
  readonly withdrawNote: (noteId: string) => Promise<void>;
  /** Withdraw the rights grant: the owner act prepared, confirmed with the passkey and recorded. Rejects with the refusal. */
  readonly withdrawGrant: () => Promise<void>;
  /** Read the asset again and draw it. */
  readonly reload: () => Promise<void>;
}

/** What the open composer held when the asset changed under it, kept across the fresh read by the asset's address. */
const DRAFTS = new Map<string, string>();

interface Composer {
  readonly open: boolean;
  /** The line that says why the composer opened, or null. */
  readonly why: string | null;
  readonly draft: string;
}

export function assetScreen(view: AssetScreenView, actions: AssetScreenActions, notice: SharedNotice | null = null): HTMLElement {
  const address = assetPath(view.asset);
  const kept = DRAFTS.get(address) ?? null;
  DRAFTS.delete(address);
  let composer: Composer = { open: kept !== null, why: null, draft: kept ?? "" };

  let notes: Node = document.createComment("notes");
  const typed = (): string => (notes instanceof HTMLElement ? notes.querySelector("textarea")?.value ?? "" : "");
  const drawNotes = (): void => {
    const next = notesSection(view, actions, composer, address, () => {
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
  // What accepting does sits right under the call, so it is read before the call is made.
  const ifYouAccept = view.call.kind === "decide" && view.ifYouAccept.length > 0
    ? h("section", { class: "glass-pane page-list", "aria-labelledby": "accept-h" }, h("h2", { id: "accept-h" }, "If you accept"), h("ul", { class: "ruled text-rows" }, view.ifYouAccept.map((line) => h("li", null, line))))
    : null;
  const made = h(
    "section",
    { class: "stage-made", "aria-labelledby": "made-h" },
    h(
      "div",
      { class: "made-head glass-pane" },
      h("h2", { id: "made-h" }, "What it is"),
      view.madeBy === null ? null : h("p", { class: "made-by" }, view.madeBy),
      view.blocks.length === 0 ? h("p", { class: "made-by" }, "Nothing to see yet.") : null,
      // An image the asset refers to that cannot be shown yet is held, in the server's words, and no picture is drawn.
      view.image === null ? null : h("p", { class: "image-hold" }, h("span", { class: "stamp", "data-status": "held" }, "Held"), h("span", null, view.image.line)),
    ),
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
    { class: "studio stage-page asset-page", "data-asset": address },
    head,
    callRegion(view, actions, notice, openComposer),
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
function callRegion(view: AssetScreenView, actions: AssetScreenActions, notice: SharedNotice | null, openComposer: (why: string | null) => void): HTMLElement {
  const alert = h("p", { class: "call-alert", role: "alert", hidden: true });
  const show = (words: string): void => {
    alert.textContent = words;
    alert.hidden = false;
  };
  const noticeLine = notice === null ? null : h("p", { class: "call-alert call-notice", role: "status" }, linkedLine(notice.line, notice.links));
  const region = (...children: Child[]): HTMLElement => h("div", { class: "stage-call glass-pane asset-call" }, children, alert);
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

/** A note's stamp: open, sent, withdrawn, or answered and the version that addressed it. */
function noteStamp(note: SharedAssetNote): HTMLElement {
  const [status, word] = note.state === "open" ? ["waiting_human", "Open"]
    : note.state === "sent" ? ["pending", "Sent"]
      : note.state === "withdrawn" ? ["pending", "Withdrawn"]
        : ["passed", note.answer === null || note.answer.version === null ? "Answered" : `Addressed in version ${note.answer.version}`];
  return h("span", { class: "stamp", "data-status": status }, word);
}

function noteCard(note: SharedAssetNote, actions: AssetScreenActions): HTMLElement {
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
function notesSection(view: AssetScreenView, actions: AssetScreenActions, composer: Composer, address: string, close: () => void): HTMLElement | null {
  if (view.notes.length === 0 && !composer.open) return null;
  return h(
    "section",
    { class: "stage-notes glass-pane", "aria-labelledby": "notes-h" },
    h("h2", { id: "notes-h" }, "Notes"),
    view.notes.length === 0 ? h("p", { class: "notes-empty" }, "No notes yet.") : h("ol", { class: "note-list" }, [...view.notes].reverse().map((note) => noteCard(note, actions))),
    composer.open ? composerForm(view, actions, composer, address, close) : null,
  );
}

/** The composer. Pin note records the note on the state the page shows; a changed asset is read again with the words kept. */
function composerForm(view: AssetScreenView, actions: AssetScreenActions, composer: Composer, address: string, close: () => void): HTMLElement {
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
        DRAFTS.set(address, field.value);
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

/** A tool's measurement, as a stage's evidence draws it (stage/evidence.ts). */
function toolFinding(tool: StudioStageMeasurement): HTMLElement {
  return h(
    "li",
    { class: "finding" },
    h("div", { class: "finding-head" }, h("p", { class: "finding-lead" }, tool.lead), h("span", { class: "stamp", "data-status": tool.status }, TOOL_WORD[tool.status])),
    h("p", { class: "finding-value" }, tool.value),
    tool.tool === tool.lead ? null : h("p", { class: "finding-tool" }, tool.tool),
  );
}

/** An agent's read, as a stage's evidence draws it: waiting for its agent, or its read with its stamp and any answer. */
function agentRead(read: StudioStageRead): HTMLElement {
  if (read.waiting !== null) {
    return h("li", { class: "agent-read", "data-read-state": read.waiting.state }, h("p", { class: "agent-role" }, read.role), h("p", null, linkedLine(read.waiting.text, read.waiting.links)));
  }
  const word = read.status === "pending" ? (read.detail.decides === false && read.read !== "" ? "Does not decide" : "Not read yet.") : read.status === "held" ? "Concern" : "No concerns";
  return h(
    "li",
    { class: "agent-read" },
    h("div", { class: "finding-head" }, h("p", { class: "agent-role" }, read.role), h("span", { class: "stamp", "data-status": read.status }, word)),
    h("p", { class: "read" }, read.read),
    read.answered === null ? null : h("p", { class: "answered" }, `Answered: ${read.answered}`),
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
  return h(
    "section",
    { class: "stage-evidence glass-pane", "aria-labelledby": "ev-h" },
    h("h2", { id: "ev-h" }, "How it was checked"),
    checked.tools.length === 0 && checked.reads.length === 0
      ? h("p", { class: "evidence-empty" }, checked.empty)
      : h(
        "div",
        { class: "evidence-cols" },
        h("div", { class: "evidence-tools" }, h("h3", null, "Measured by tools"), checked.tools.length === 0 ? h("p", { class: "evidence-empty" }, checked.toolsEmpty) : h("ul", null, checked.tools.map(toolFinding))),
        h("div", { class: "evidence-agents" }, h("h3", null, "Read by agents"), checked.reads.length === 0 ? h("p", { class: "evidence-empty" }, checked.agentsEmpty) : h("ul", null, checked.reads.map(agentRead))),
      ),
    files,
  );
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
