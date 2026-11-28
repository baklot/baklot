// build.ts substitutes the path of this revision's provenanced stylesheet.
import { lazySheet } from "./lazy-sheet.ts";
declare const STUDIO_SHARED_STYLESHEET_URL: string;

/**
 * The shared pages' sheet, loaded with their lazy chunk, so the eager app.css carries none of it. It settles on load, on error or at the shared deadline (lazy-sheet.ts): a page
 * that waits for it takes its plain fallback when it fails, and a later page asks again.
 */
export const loadSharedStyles = lazySheet(STUDIO_SHARED_STYLESHEET_URL, "Shared");
