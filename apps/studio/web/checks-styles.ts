// build.ts substitutes the path of this revision's provenanced Checks stylesheet (90-l-g.css, built on its own).
declare const STUDIO_CHECKS_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

/**
 * Loads the Checks screens' stylesheet once, with their lazy chunks, so the eager app.css carries none of it. A sheet that
 * fails to load is removed and asked for again on the next Checks page.
 */
export function loadChecksStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_CHECKS_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Checks stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
