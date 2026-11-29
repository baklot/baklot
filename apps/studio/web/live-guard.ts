/**
 * What a live refresh must not draw over. A page that follows the production draws itself again when it changes
 * (live-page.ts), and a redraw replaces every control: words a person has typed, a choice they have made and not sent, a field
 * they are in the middle of, or a recording they are watching would all be lost. These read the page for each of them.
 */

/** Controls a person has changed on this page. A redraw replaces them, so the set empties with the page it belongs to. */
const touched = new WeakSet<Element>();

const TEXT_TYPES = ["", "text", "search", "email", "url", "tel", "number", "date", "datetime-local", "time", "month", "week", "password"];
/** A field a person types or chooses in, where focus alone means they are mid-way through. */
const ENTRY = "textarea, select, input:not([type=button], [type=submit], [type=reset], [type=checkbox], [type=radio], [type=range], [type=file], [type=hidden], [type=image])";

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

/**
 * The control that holds something a person has not sent, or null. A text area with words in it always counts, drawn or kept
 * (a composer's kept draft is one). A text field, a menu, a radio or a checkbox counts once the person has changed it: a value the
 * client itself set when it drew the page is not theirs, and a page that treated it as theirs would never draw again.
 */
export function unsentChoice(): HTMLElement | null {
  const page = document.querySelector('[data-screen="stage"]');
  if (page === null) return null;
  for (const field of Array.from(page.querySelectorAll<HTMLElement>("textarea, input, select"))) {
    if (field instanceof HTMLTextAreaElement) {
      if (field.value.trim() !== "") return field;
    } else if (touched.has(field)) {
      if (field instanceof HTMLSelectElement) return field;
      if (field instanceof HTMLInputElement && (field.type === "radio" || field.type === "checkbox" || (TEXT_TYPES.includes(field.type) && field.value !== ""))) return field;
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

/** Runs `run` once, when focus leaves a field or a recording pauses or ends: the moments `inUse` can stop being true. Returns how to take it back. */
export function whenIdle(run: () => void): () => void {
  const types = ["focusout", "pause", "ended"] as const;
  const off = (): void => {
    for (const type of types) document.removeEventListener(type, fire, true);
  };
  function fire(): void {
    off();
    run();
  }
  for (const type of types) document.addEventListener(type, fire, true);
  return off;
}
