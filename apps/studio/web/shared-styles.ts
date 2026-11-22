// build.ts substitutes the path of this revision's provenanced stylesheet.
declare const STUDIO_SHARED_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

export function loadSharedStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_SHARED_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Shared stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
