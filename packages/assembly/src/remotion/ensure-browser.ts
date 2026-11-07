import * as fs from "node:fs";
import { ensureBrowser } from "@remotion/renderer";

console.log("Ensuring Remotion browser is installed at build time...");
const browser = await ensureBrowser();

if (browser.type === "no-browser" || !("path" in browser) || typeof browser.path !== "string") {
  throw new Error(`Failed to ensure Remotion browser: status ${JSON.stringify(browser)}`);
}

const browserPath: string = browser.path;
console.log(`Remotion browser installed at: ${browserPath}`);

const targetSymlink = "/usr/local/bin/chrome-headless-shell";
try {
  if (!fs.existsSync(browserPath)) throw new Error(`browser missing at ${browserPath}`);
  if (fs.existsSync(targetSymlink)) fs.unlinkSync(targetSymlink);
  fs.symlinkSync(browserPath, targetSymlink);
} catch (err) {
  throw new Error(`Remotion browser was not linked at /usr/local/bin/chrome-headless-shell: ${err instanceof Error ? err.message : String(err)}`);
}
