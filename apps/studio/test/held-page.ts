import type { Page } from "playwright";

/**
 * What the negative controls of the settle wait (proof/settle.ts) share: a page's work held back while the page draws
 * frames, then let go. Nothing waits on the clock; a thing stays held for exactly the frames the test lets the page draw.
 */

/** Frames the page draws while a thing is held back: more than any wait that ignores the thing needs to return. */
export const HELD_FRAMES = 12;

/** The page draws `count` more frames. */
export function drawFrames(page: Page, count: number): Promise<void> {
  return page.evaluate(async (wanted) => {
    for (let frame = 0; frame < wanted; frame += 1) await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }, count);
}

/**
 * Makes the page's intersection observers hear back late: every answer is held until `releaseObservers`. identity.js
 * lifts the maker's seal clear of a bar along the window's foot from an observer's answer. Call it before the page loads.
 */
export async function holdObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const Native = window.IntersectionObserver;
    const waiting: (() => void)[] = [];
    let holding = true;
    window.IntersectionObserver = class extends Native {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        super((entries, observer) => {
          if (holding) waiting.push(() => callback(entries, observer));
          else callback(entries, observer);
        }, options);
      }
    };
    Reflect.set(window, "__releaseObservers", () => {
      holding = false;
      for (const answer of waiting.splice(0)) answer();
    });
  });
}

/** Lets every held answer through, and every later one. */
export async function releaseObservers(page: Page): Promise<void> {
  await page.evaluate(() => {
    const release = Reflect.get(window, "__releaseObservers");
    if (typeof release !== "function") throw new Error("the page's observers are not held");
    release();
  });
}

/**
 * Adds a stylesheet link to the page while the settle wait is taking its `sample`th reading. The wait scans the page's links at
 * the start of each round and asks the document for one observer delivery in the middle of it, so a link added when that
 * observer starts watching the document arrives after the round's scan and before its reading is taken. Call it before the
 * page loads.
 */
export async function appendStylesheetDuringSample(page: Page, href: string, sample: number): Promise<void> {
  await page.addInitScript((input) => {
    const Native = window.IntersectionObserver;
    let rounds = 0;
    window.IntersectionObserver = class extends Native {
      override observe(target: Element): void {
        if (target === document.documentElement) {
          rounds += 1;
          if (rounds === input.sample) {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = input.href;
            document.head.append(link);
          }
        }
        super.observe(target);
      }
    };
  }, { href, sample });
}
