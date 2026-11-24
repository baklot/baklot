import type { Page } from "playwright";

/**
 * The one wait every browser measurement of the studio takes before it reads a layout.
 *
 * A studio page is laid out more than once on its way to the layout a person sees, and the later layouts are made by the
 * page itself, on frames the measuring side does not control:
 *
 *   - Web fonts. A face is asked for when text that uses it is first laid out, and `font-display: swap` shows the system
 *     face until it arrives. `document.fonts.ready` waits only for faces already asked for, so a wait on it alone can
 *     return before the code face has been requested.
 *   - Late styles and images the page adds after the load event.
 *   - The page's own frame work. identity.js moves the navigation lens when the window is resized (a `resize` event is
 *     delivered on a frame, not when the viewport command returns) and lifts the maker's seal clear of a bar along the
 *     window's foot when an IntersectionObserver reports the bar, a frame or two after the page is drawn.
 *
 * Measuring in between reads a layout that is about to change: the stale lens spills 429 px across a 390 px window (#280),
 * and the seal still sits over the stage tabs' Details button. A machine that is slow to draw frames widens that window,
 * so these misses came and went with the load on the runner and never with the code under test.
 *
 * This waits for the page to finish instead of guessing how long that takes: every web font of a family the page uses is
 * loaded and the document has no font load left, every stylesheet and image is in, every finite animation has ended (for up to
 * the 3 s the measure has always given them: one that cannot finish, as a transition on a dialog that is not drawn, is left), the
 * window has the size the page was given, and then the layout of every element has read the same on `stableFrames` frames
 * in a row, each taken after the page's observers have been delivered for that frame, with nothing still on its way when the
 * last one is taken: a stylesheet, image or face the page asked for while the layout was read starts the count again. A page
 * that cannot settle in the budget fails with what it was waiting on; it is never measured half way.
 */

export interface SettleOptions {
  /** Readings in a row that must match before the page counts as settled, one taken on each frame. At least 2; default 3. */
  readonly stableFrames?: number;
  /** How long the page may take before the wait throws and names what it was waiting on, in milliseconds. Default 120000. */
  readonly budgetMs?: number;
}

export interface SettleReport {
  /** The window the page settled in, as the page reads it. */
  readonly viewport: string;
  /** Frames the wait took. */
  readonly frames: number;
  /** How many times the layout moved after the first reading. */
  readonly moves: number;
  /** Each face of a family the page uses, as `family weight style status`. Every one is loaded. */
  readonly faces: readonly string[];
  readonly stylesheets: number;
  readonly images: number;
  /** Animations still running when the wait gave up on them, after the 3 s it gives a page's animations. */
  readonly unfinishedAnimations: number;
}

interface SettleInput {
  readonly width: number | null;
  readonly height: number | null;
  readonly stableFrames: number;
  readonly budgetMs: number;
}

/** Waits for the page to finish laying itself out. Call it before any read of the page's geometry. */
export async function settleStudioPage(page: Page, options: SettleOptions = {}): Promise<SettleReport> {
  const stableFrames = options.stableFrames ?? 3;
  if (!Number.isInteger(stableFrames) || stableFrames < 2) throw new Error(`stableFrames must be a whole number of at least 2, not ${stableFrames}`);
  const size = page.viewportSize();
  return page.evaluate(settleInPage, { width: size?.width ?? null, height: size?.height ?? null, stableFrames, budgetMs: options.budgetMs ?? 120_000 });
}

/** Runs in the page. It takes no outer variables, so Playwright can serialise it whole. */
async function settleInPage(input: SettleInput): Promise<SettleReport> {
  const root = document.documentElement;
  let cancelled = false;
  let waitingOn = "the first frame";
  let layoutNote = "no reading yet";
  let frames = 0;
  let moves = 0;
  let faces: FontFace[] = [];
  let stylesheets = 0;
  let images = 0;
  const STYLESHEET_LINKS = 'link[rel~="stylesheet"]:not([rel~="alternate"])';

  const abandoned = (): void => {
    if (cancelled) throw new Error("the settle wait was abandoned");
  };
  const quoted = (name: string): string => name.trim().replace(/^["']|["']$/g, "");
  const describeFace = (face: FontFace): string => `${quoted(face.family)} ${face.weight} ${face.style} ${face.status}`;
  const loaded = (target: EventTarget): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    target.addEventListener("load", () => resolve(), { once: true });
    target.addEventListener("error", () => resolve(), { once: true });
    return promise;
  };

  /** The next frame. The page's own frame callbacks, asked for earlier, have run by the time this resolves. */
  const nextFrame = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    requestAnimationFrame(() => resolve());
    frames += 1;
    return promise;
  };
  /** The end of the current task, so work a callback queued in the same task has run. */
  const nextTask = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      resolve();
    };
    channel.port2.postMessage(null);
    return promise;
  };
  /**
   * The next delivery of intersection observations. A new observer is told about its target in the same pass as the
   * page's own, so once it speaks, whatever the page's observers set in answer has been set (the seal's lift).
   */
  const observed = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const observer = new IntersectionObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(root);
    return promise;
  };

  const settleStylesheets = async (): Promise<void> => {
    const links = Array.from(document.querySelectorAll<HTMLLinkElement>(STYLESHEET_LINKS));
    stylesheets = links.length;
    for (const link of links) {
      if (link.sheet !== null || link.disabled) continue;
      waitingOn = `the stylesheet ${link.href}`;
      await loaded(link);
      if (link.sheet === null) throw new Error(`the stylesheet ${link.href} did not load`);
    }
  };

  const settleImages = async (): Promise<void> => {
    const all = Array.from(document.images);
    images = all.length;
    for (const image of all) {
      if (image.complete || image.loading === "lazy") continue;
      waitingOn = `the image ${image.currentSrc || image.src}`;
      await loaded(image);
    }
  };

  /** Every face of a family the page uses, whether or not it has been asked for yet. */
  const usedFaces = (): FontFace[] => {
    const stacks = new Set<string>();
    for (const element of [document.body, ...Array.from(document.body.querySelectorAll("*"))]) stacks.add(getComputedStyle(element).fontFamily);
    const used = new Set<string>();
    for (const stack of stacks) for (const name of stack.split(",")) used.add(quoted(name));
    const declared: FontFace[] = [];
    document.fonts.forEach((face) => declared.push(face));
    return declared.filter((face) => used.has(quoted(face.family)));
  };
  /** Every face of a family the page uses is asked for now, so the wait on the document's fonts has something to wait on. */
  const settleFonts = async (): Promise<void> => {
    faces = usedFaces();
    const unsettled = faces.filter((face) => face.status !== "loaded");
    if (unsettled.length > 0) {
      waitingOn = `the fonts ${unsettled.map(describeFace).join(", ")}`;
      await Promise.all(unsettled.map((face) => face.load().then(() => undefined, () => undefined)));
    }
    waitingOn = "the document's fonts";
    await document.fonts.ready;
    const failed = faces.filter((face) => face.status !== "loaded");
    if (failed.length > 0) throw new Error(`the page uses a web font that did not load: ${failed.map(describeFace).join(", ")}`);
  };

  const gaveUp = new WeakSet<Animation>();
  let unfinished = 0;
  const runningAnimations = (): Animation[] => document.getAnimations().filter((animation) => !gaveUp.has(animation) && animation.playState === "running" && animation.effect?.getComputedTiming().endTime !== Infinity);
  /** Every finite animation or transition the page has running, and any it starts when those end, for up to 3 s in all. */
  const settleAnimations = async (): Promise<void> => {
    const deadline = performance.now() + 3000;
    for (;;) {
      const running = runningAnimations();
      if (running.length === 0) return;
      const left = deadline - performance.now();
      if (left <= 0) {
        for (const animation of running) gaveUp.add(animation);
        unfinished += running.length;
        return;
      }
      waitingOn = `${running.length} running animation${running.length === 1 ? "" : "s"}`;
      const { promise: expired, resolve: expire } = Promise.withResolvers<void>();
      const timer = window.setTimeout(expire, left);
      await Promise.race([Promise.all(running.map((animation) => animation.finished.then(() => undefined, () => undefined))), expired]);
      window.clearTimeout(timer);
      abandoned();
    }
  };

  /** The box of every element and the page's own extent, in one list. Reading it makes the browser lay the page out. */
  const read = (): number[] => {
    const reading = [innerWidth, innerHeight, root.scrollWidth, root.scrollHeight, document.body.scrollWidth, document.body.scrollHeight];
    for (const element of Array.from(document.body.querySelectorAll("*"))) {
      const box = element.getBoundingClientRect();
      reading.push(box.left, box.top, box.width, box.height);
    }
    return reading;
  };
  /** What differs between two readings, in words, or null when they match. */
  const difference = (before: readonly number[], after: readonly number[]): string | null => {
    const names = ["the window width", "the window height", "the page's scroll width", "the page's scroll height", "the body's scroll width", "the body's scroll height"];
    if (before.length !== after.length) return `the page now has ${(after.length - 6) / 4} elements, not ${(before.length - 6) / 4}`;
    const elements = Array.from(document.body.querySelectorAll("*"));
    for (let index = 0; index < after.length; index += 1) {
      if (before[index] === after[index]) continue;
      if (index < names.length) return `${names[index]} went from ${before[index]} to ${after[index]}`;
      const element = elements[Math.floor((index - 6) / 4)];
      return `${element?.tagName.toLowerCase()}.${element?.className} moved`;
    }
    return null;
  };

  /**
   * What the page has asked for that has not arrived, seen now. A reading forces a layout, and the page may have asked for
   * more while it was taken: a stylesheet or image added after this round's waits, a face the new layout needs. None of
   * that is in the reading, so a reading that matches the ones before it counts only when nothing is on its way.
   */
  const stillPending = (): string | null => {
    for (const link of Array.from(document.querySelectorAll<HTMLLinkElement>(STYLESHEET_LINKS))) {
      if (link.sheet === null && !link.disabled) return `the stylesheet ${link.href}`;
    }
    for (const image of Array.from(document.images)) {
      if (!image.complete && image.loading !== "lazy") return `the image ${image.currentSrc || image.src}`;
    }
    const face = usedFaces().find((candidate) => candidate.status !== "loaded");
    if (face !== undefined) return `the font ${describeFace(face)}`;
    return runningAnimations().length > 0 ? "a running animation" : null;
  };

  const run = async (): Promise<SettleReport> => {
    let previous: number[] | null = null;
    let held = 1;
    for (;;) {
      abandoned();
      await settleStylesheets();
      await settleImages();
      await settleFonts();
      await settleAnimations();
      waitingOn = "the next frame";
      await nextFrame();
      waitingOn = "the page's intersection observers to answer";
      await observed();
      waitingOn = "the end of the frame's tasks";
      await nextTask();
      abandoned();
      // A viewport change reaches the page on a frame. By this frame, the page's resize handlers have run.
      if ((input.width !== null && innerWidth !== input.width) || (input.height !== null && innerHeight !== input.height)) {
        layoutNote = `the window is ${innerWidth}x${innerHeight}, not ${input.width}x${input.height}`;
        previous = null;
        held = 1;
        continue;
      }
      const reading = read();
      const changed: string | null = previous === null ? null : difference(previous, reading);
      if (previous === null || changed !== null) {
        if (changed !== null) moves += 1;
        held = 1;
        if (changed !== null) layoutNote = `the layout last changed: ${changed}`;
      } else {
        held += 1;
      }
      previous = reading;
      if (held >= input.stableFrames) {
        const open = stillPending();
        if (open === null) break;
        // The reading cannot include what is still on its way: count again from here.
        held = 1;
        layoutNote = `${open} was still on its way when the layout held still`;
      }
    }
    window.scrollTo(0, 0);
    return { viewport: `${innerWidth}x${innerHeight}`, frames, moves, faces: faces.map(describeFace), stylesheets, images, unfinishedAnimations: unfinished };
  };

  let timer = 0;
  const budget = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      cancelled = true;
      reject(new Error(`the page did not settle within ${input.budgetMs} ms: it was waiting for ${waitingOn} (${layoutNote})`));
    }, input.budgetMs);
  });
  try {
    return await Promise.race([run(), budget]);
  } finally {
    window.clearTimeout(timer);
    cancelled = true;
  }
}
