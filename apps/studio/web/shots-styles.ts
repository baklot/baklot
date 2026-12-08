import { lazySheet } from "./lazy-sheet.ts";

declare const STUDIO_SHOTS_STYLESHEET_URL: string;

export const loadShotsStyles = lazySheet(STUDIO_SHOTS_STYLESHEET_URL, "Shots");
