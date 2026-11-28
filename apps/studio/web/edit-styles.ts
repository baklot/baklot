// build.ts substitutes the path of this revision's provenanced editorial stylesheet (80-l-edit-*.css, built on its own).
declare const STUDIO_EDIT_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

/**
 * Loads the stylesheet of the editorial and finishing stages (L-EDIT 6) once, before such a stage is drawn, so the eager
 * app.css carries none of it and the stage never shows unstyled. A sheet that fails to load is removed and asked for again
 * on the next of those stages.
 */
export function loadEditStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_EDIT_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Editorial stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
