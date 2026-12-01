// build.ts substitutes the path of this revision's provenanced delivery stylesheet (85-l-deliv.css, built on its own).
declare const STUDIO_DELIV_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

/**
 * Loads the stylesheet of the delivery stages (Master format, Handoff, Release, Destinations) once, before such a stage is
 * drawn, so the eager app.css carries none of it. A sheet that fails to load is removed and asked for again on the next
 * of those stages.
 */
export function loadDeliveryStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_DELIV_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Delivery stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
