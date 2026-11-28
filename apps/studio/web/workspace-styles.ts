// build.ts substitutes the path of this revision's provenanced workspace stylesheet (85-l-workspace.css, built on its own).
import { lazySheet } from "./lazy-sheet.ts";
declare const STUDIO_WORKSPACE_STYLESHEET_URL: string;

/**
 * The Team, Production settings and Checkpoint pages' sheet, loaded with those pages, so the eager app.css carries none of it. It settles on load, on error or at the shared deadline (lazy-sheet.ts): a page
 * that waits for it takes its plain fallback when it fails, and a later page asks again.
 */
export const loadWorkspaceStyles = lazySheet(STUDIO_WORKSPACE_STYLESHEET_URL, "Workspace");
