/**
 * What a live refresh must not draw over. A page that follows the production draws itself again when it changes (live-page.ts), and a
 * redraw replaces every control: words a person has typed, a choice they have made and not sent, a field they are in the middle of, or a
 * recording they are watching would all be lost. These read the page for each of them, as it is now: a control stops counting the moment
 * it is back to what the page drew, so a sent or cleared form lets the refresh through.
 */

/** Controls a person has changed on this page. A redraw replaces them, so the set empties with the page it belongs to. */
const touched = new WeakSet<Element>();

const TEXT_TYPES = ["", "text", "search", "email", "url", "tel", "number", "date", "datetime-local", "time", "month", "week", "password"];
/** A field a person types or chooses in, where focus alone means they are mid-way through. */
const ENTRY = "textarea, select, input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio], [type=range], [type=file], [type=hidden], [type=image])";
/** How often a deferred refresh looks again whether what held it has gone, for what no event announces (a form cleared by the page itself). */
const RELEASE_POLL_MS = 1000;
/** What can end a hold: the person edits, sends, leaves a field, or a recording stops. */
const RELEASE_EVENTS = ["input", "change", "submit", "focusout", "pause", "ended"] as const;

/** Starts noting which controls a person changes. Call the result to stop. */
export function watchTouched(): () => void {
  const note = (event: Event): void => {
    if (event.target instanceof Element) touched.add(event.target);
  };
  document.addEventListener("input", note, true);
  document.addEventListener("change", note, true);
  return () => {
    document.removeEventListener("input", note, true);
    document.removeEventListener("change", note, true);
  };
}

/** The menu's entry as the page drew it: the one marked selected, else the first. */
function drawnIndex(select: HTMLSelectElement): number {
  return Math.max(0, Array.from(select.options).findIndex((option) => option.defaultSelected));
}

/** Whether a person can see and use the field now: on the page, enabled, and not inside a hidden or inert part of it. */
function inReach(field: HTMLElement): boolean {
  return field.isConnected && !(field as HTMLInputElement).disabled && field.closest("[hidden], [inert]") === null && field.getClientRects().length > 0;
}

/**
 * The control that holds something a person has not sent, or null. A text area with words in it counts, drawn or kept (a composer's
 * kept draft is one), while it can be seen and used: an editor that was closed, or a field that is disabled, holds nothing, because the
 * person cannot send it and Cancel is what drops it. A text field with words, a menu away from the entry it was drawn with, and a radio or
 * checkbox away from how it was drawn count once the person has changed that control: a value the client itself set when it drew the page
 * is not theirs, and a page that treated it as theirs would never draw again.
 */
export function unsentChoice(): HTMLElement | null {
  const page = document.querySelector('[data-screen="stage"]');
  if (page === null) return null;
  for (const field of Array.from(page.querySelectorAll<HTMLElement>("textarea, input, select")).filter(inReach)) {
    if (field instanceof HTMLTextAreaElement) {
      if (field.value.trim() !== "") return field;
    } else if (touched.has(field)) {
      if (field instanceof HTMLSelectElement && field.selectedIndex !== drawnIndex(field)) return field;
      if (field instanceof HTMLInputElement) {
        if ((field.type === "radio" || field.type === "checkbox") && field.checked !== field.defaultChecked) return field;
        if (TEXT_TYPES.includes(field.type) && field.value !== "") return field;
      }
    }
  }
  return null;
}

/** Whether a person is in the middle of something a redraw would cut off: focus in a field, or a recording playing. */
export function inUse(): boolean {
  const main = document.getElementById("main");
  if (main === null) return false;
  const active = document.activeElement;
  if (active instanceof HTMLElement && main.contains(active) && active.matches(ENTRY)) return true;
  return Array.from(main.querySelectorAll<HTMLMediaElement>("video, audio")).some((media) => !media.paused && !media.ended);
}

/** Whether a redraw has to wait: something unsent, or a person in the middle of something. */
export function holds(): boolean {
  return unsentChoice() !== null || inUse();
}

/**
 * Runs `run` once, when nothing holds a redraw any more. It looks again at each event that can end a hold, and every second for the holds
 * no event announces (the page clearing its own form), until then. Returns how to take it back.
 */
export function whenReleased(after: (ms: number, run: () => void) => () => void, run: () => void): () => void {
  let stopped = false;
  let cancelLook = (): void => undefined;
  const look = (): void => {
    cancelLook();
    if (stopped) return;
    if (holds()) {
      cancelLook = after(RELEASE_POLL_MS, look);
      return;
    }
    stop();
    run();
  };
  // Focus and the field's value settle after the event that announced them, so the look is taken after it.
  const soon = (): void => {
    cancelLook();
    cancelLook = after(0, look);
  };
  function stop(): void {
    stopped = true;
    cancelLook();
    for (const type of RELEASE_EVENTS) document.removeEventListener(type, soon, true);
  }
  for (const type of RELEASE_EVENTS) document.addEventListener(type, soon, true);
  cancelLook = after(RELEASE_POLL_MS, look);
  return stop;
}
