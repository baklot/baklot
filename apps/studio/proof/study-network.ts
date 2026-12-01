import type { StudioLocalStack } from "../server/local-stack.ts";
import type { BrowserSession } from "./browser.ts";

/** Counts proof browsers, local vendor-guard attempts, and direct calls to loopback vendor fakes. */
export class StudyNetwork {
  private browserSessions = 0;
  private browserRequests = 0;
  private guardedAttempts = 0;
  private refusedAttempts = 0;
  private loopbackVendorAttempts = 0;

  record(browser: BrowserSession, local: StudioLocalStack, loopbackVendorAttempts = 0): void {
    this.browserSessions += 1;
    this.browserRequests += browser.nonLoopbackRequests().length;
    const refused = local.vendor.refused();
    this.refusedAttempts += refused;
    this.guardedAttempts += local.vendor.served() + refused;
    this.loopbackVendorAttempts += loopbackVendorAttempts;
  }

  lines(): readonly string[] {
    if (this.browserRequests !== 0 || this.refusedAttempts !== 0) {
      throw new Error(`study-hold: ${this.browserRequests} non-loopback browser requests and ${this.refusedAttempts} refused vendor attempts`);
    }
    return [
      `network accounting: ${this.browserSessions} browser sessions, ${this.guardedAttempts} local guard attempts including captured mail, ${this.loopbackVendorAttempts} loopback fake vendor attempts, 0 refused vendor attempts`,
      "network: 0 non-loopback requests",
    ];
  }
}
