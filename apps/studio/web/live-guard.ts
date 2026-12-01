/**
 * What a live refresh must not draw over. A page that follows the production draws itself again when it changes (live-page.ts), and a
 * redraw replaces every control, so what a person has not sent would be lost. The rule is fixed, and the tests are named for it:
 *
 * - Unsent: a `textarea`, `select` or `input` (every type except range, button, submit, reset, image, hidden and file) that is connected,
 *   not disabled, inside `main` or an open dialog, and whose current value differs from the value it was rendered with (`value` against
 *   `defaultValue`, `checked` against `defaultChecked`, `selected` against `defaultSelected`). Visibility does not matter: a collapsed editor
 *   still holds its draft. Nothing else counts. A menu with no entry marked selected is rendered with its first entry.
 * - In use: a field that has focus and can take typing holds the page while it has focus, even when empty, and so does media that is playing.
 *
 * Cancel on an editor sets its fields back to their rendered values, which is what stops it holding.
 */

/** A field a person types or chooses in. */
const EDITABLE = "textarea, select, input:not([type=range], [type=button], [type=submit], [type=reset], [type=image], [type=hidden], [type=file])";
/** A field that takes typing, where focus alone means the person is mid-way through. */
const TYPING = "textarea, select, input:not([type=range], [type=button], [type=submit], [type=reset], [type=image], [type=hidden], [type=file], [type=checkbox], [type=radio])";
/** How often a deferred refresh looks again whether what held it has gone, for what no event announces (a form cleared by the page itself). */
const RELEASE_POLL_MS = 1000;
/** What can end a hold: the person edits, sends, leaves a field, or a recording stops. */
const RELEASE_EVENTS = ["input", "change", "submit", "focusout", "pause", "ended"] as const;

/** The places a person's work lives on a page: the main region, and the dialog when one is open. */
function places(): Element[] {
  return [document.getElementById("main"), document.querySelector("dialog[open]")].filter((place): place is Element => place !== null);
}

/** Whether a field is not what the page rendered it as. */
function differs(field: HTMLElement): boolean {
  if (field instanceof HTMLSelectElement) {
    const marked = Array.from(field.options).some((option) => option.defaultSelected);
    return Array.from(field.options).some((option, index) => option.selected !== (marked ? option.defaultSelected : index === 0 && !field.multiple));
  }
  if (field instanceof HTMLInputElement && (field.type === "radio" || field.type === "checkbox")) return field.checked !== field.defaultChecked;
  const text = field as HTMLInputElement | HTMLTextAreaElement;
  return text.value !== text.defaultValue;
}

/** The field that holds something a person has not sent, or null. */
export function unsentChoice(): HTMLElement | null {
  for (const place of places()) {
    for (const field of Array.from(place.querySelectorAll<HTMLElement>(EDITABLE))) {
      if (field.isConnected && !(field as HTMLInputElement).disabled && differs(field)) return field;
    }
  }
  return null;
}

/** Whether a person is in the middle of something a redraw would cut off: focus in a field that takes typing, or a recording playing. */
export function inUse(): boolean {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.matches(TYPING) && !(active as HTMLInputElement).disabled && !(active as HTMLInputElement).readOnly
    && places().some((place) => place.contains(active))) return true;
  return places().some((place) => Array.from(place.querySelectorAll<HTMLMediaElement>("video, audio")).some((media) => !media.paused && !media.ended));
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
