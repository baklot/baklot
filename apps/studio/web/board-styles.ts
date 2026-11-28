// build.ts substitutes the path of this revision's provenanced storyboard stylesheet.
declare const STUDIO_BOARD_STYLESHEET_URL: string;

let loaded: Promise<void> | undefined;

/** The storyboard viewer's sheet, loaded before the board is drawn so the board never appears unstyled. */
export function loadBoardStyles(): Promise<void> {
  if (loaded !== undefined) return loaded;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  loaded = promise;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STUDIO_BOARD_STYLESHEET_URL;
  link.addEventListener("load", () => resolve(), { once: true });
  link.addEventListener("error", () => {
    link.remove();
    loaded = undefined;
    reject(new Error("Board stylesheet could not be loaded"));
  }, { once: true });
  document.head.append(link);
  return promise;
}
