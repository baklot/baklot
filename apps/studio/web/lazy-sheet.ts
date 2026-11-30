/** How long a lazy stylesheet may take before the page goes on without it. */
export const LAZY_SHEET_DEADLINE_MS = 8000;

/** A lazy sheet that did not answer in time: a slow request, not a sheet that is gone. A page may go on without it. */
export class LazySheetTimeout extends Error {
  constructor(label: string) {
    super(`${label} stylesheet did not load in time`);
    this.name = "LazySheetTimeout";
  }
}

/**
 * One loader for a lazy stylesheet (the shared pages', the storyboard viewer's, the Checks pages', the workspace pages'). It adds
 * the sheet's link once and settles on `load`, on `error`, or at the deadline. An error or a deadline removes the link and forgets
 * the attempt, so the page that waited takes its plain fallback and a later page asks again; a sheet that loaded is kept for good.
 * A request that never answers therefore holds a page for the deadline at most, and never holds the pages after it.
 */
export function lazySheet(href: string, label: string, deadlineMs: number = LAZY_SHEET_DEADLINE_MS): () => Promise<void> {
  let loaded: Promise<void> | undefined;
  return () => {
    if (loaded !== undefined) return loaded;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    loaded = promise;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    const timer = setTimeout(() => fail(new LazySheetTimeout(label)), deadlineMs);
    function fail(error: Error): void {
      clearTimeout(timer);
      link.remove();
      if (loaded === promise) loaded = undefined;
      reject(error);
    }
    link.addEventListener("load", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
    link.addEventListener("error", () => fail(new Error(`${label} stylesheet could not be loaded`)), { once: true });
    document.head.append(link);
    return promise;
  };
}

// build.ts substitutes the path of this revision's provenanced capabilities stylesheet (86-l-capabilities*.css, built on its own).
declare const STUDIO_CAPABILITIES_STYLESHEET_URL: string;
let capabilitiesSheet: (() => Promise<void>) | undefined;

/**
 * The Providers, Prices and Set up pages' sheet, and the owner's setup notice on the studio home's: loaded with those pages, so the
 * eager app.css carries none of it. The loader is made on the first call, so a module that imports this file and never asks
 * for the sheet needs no URL.
 */
export function loadCapabilitiesStyles(): Promise<void> {
  capabilitiesSheet ??= lazySheet(STUDIO_CAPABILITIES_STYLESHEET_URL, "Capabilities");
  return capabilitiesSheet();
}
