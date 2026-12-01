import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every replacement of the page's main region is counted in `data-draws` (web/main-region.ts), because the proof's measurement trusts that
 * count to tell whether a read was taken across two screens. A direct write to `main`'s children anywhere else is a replacement nobody
 * counts, so this fails on one: a new screen has to go through `replaceMain`.
 */

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "../web");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    return statSync(full).isDirectory() ? sources(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** A write to the children of an element the client calls `main`: replaceChildren either way round, innerHTML, textContent, append, prepend. */
const DIRECT_WRITE = /(?:\breplaceChildren\(\s*main\b|\bmain\.(?:replaceChildren|innerHTML|textContent|append|appendChild|prepend|replaceWith|insertAdjacentHTML|insertBefore)\b)/;

test("no code under web/ writes to main's children except replaceMain", () => {
  const offenders = sources(WEB)
    .filter((file) => path.basename(file) !== "main-region.ts")
    .filter((file) => DIRECT_WRITE.test(readFileSync(file, "utf8")))
    .map((file) => path.relative(WEB, file));
  expect(offenders).toEqual([]);
});

test("the pattern finds the writes it is there to find", () => {
  for (const write of ["replaceChildren(main, node)", "replaceChildren(main)", "main.replaceChildren(pane)", "main.innerHTML = ''", "main.textContent = ''", "main.append(pane)"]) {
    expect({ write, found: DIRECT_WRITE.test(write) }).toEqual({ write, found: true });
  }
  expect(DIRECT_WRITE.test("replaceMain(main, pane)")).toBe(false);
});
