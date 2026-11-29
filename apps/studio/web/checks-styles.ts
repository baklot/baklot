// build.ts substitutes the path of this revision's provenanced Checks stylesheet (90-l-g.css, built on its own).
import { lazySheet } from "./lazy-sheet.ts";
declare const STUDIO_CHECKS_STYLESHEET_URL: string;

/**
 * The Checks screens' sheet, loaded with their lazy chunks, so the eager app.css carries none of it. It settles on load, on error or at the shared deadline (lazy-sheet.ts): a page
 * that waits for it takes its plain fallback when it fails, and a later page asks again.
 */
export const loadChecksStyles = lazySheet(STUDIO_CHECKS_STYLESHEET_URL, "Checks");
