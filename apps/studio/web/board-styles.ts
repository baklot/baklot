// build.ts substitutes the path of this revision's provenanced storyboard stylesheet.
import { lazySheet } from "./lazy-sheet.ts";
declare const STUDIO_BOARD_STYLESHEET_URL: string;

/**
 * The storyboard viewer's sheet, loaded with the storyboard stage, so the eager app.css carries none of it. It settles on load, on error or at the shared deadline (lazy-sheet.ts): a page
 * that waits for it takes its plain fallback when it fails, and a later page asks again.
 */
export const loadBoardStyles = lazySheet(STUDIO_BOARD_STYLESHEET_URL, "Board");
