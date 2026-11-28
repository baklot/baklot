// build.ts substitutes the path of this revision's provenanced workspace stylesheet (85-l-workspace.css, built on its own).
declare const STUDIO_WORKSPACE_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

/**
 * Loads the Team, Production settings and Checkpoint pages' stylesheet once, with those pages, so the eager app.css carries none of
 * it. A sheet that fails to load is removed and asked for again on the next workspace page.
 */
export function loadWorkspaceStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_WORKSPACE_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Workspace stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
