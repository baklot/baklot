import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import { isLoopbackHost } from "../server/config.ts";

/**
 * Automated proof runs in an isolated headless browser (never the user's Chrome, never a headed window). Playwright's
 * headless default is chrome-headless-shell. chromium.launch gives the browser its own temporary profile, which
 * Playwright removes when the browser closes.
 */
const LAUNCH_ARGS = [
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-client-side-phishing-detection",
  "--disable-domain-reliability",
  "--disable-sync",
  "--metrics-recording-only",
];

/** Only these schemes reach a host over the network and are counted. */
const NETWORK_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:"]);

export interface VirtualAuthenticatorOptions {
  readonly protocol: "ctap2";
  readonly ctap2Version: "ctap2_1";
  readonly transport: "internal";
  readonly hasResidentKey: true;
  readonly hasUserVerification: boolean;
  readonly isUserVerified: boolean;
  readonly automaticPresenceSimulation: true;
}

export interface VirtualAuthenticator {
  readonly authenticatorId: string;
  readonly options: VirtualAuthenticatorOptions;
}

export interface BrowserSessionOptions {
  /** Default true. False is for an authenticator with no user verification at all. */
  readonly userVerification?: boolean;
  /** Default: userVerification. False with userVerification true is the enrollment miss (L74): verification is offered and fails. */
  readonly userVerified?: boolean;
}

export interface BrowserSession {
  /** The browser's product string from CDP Browser.getVersion, which starts with HeadlessChrome/. */
  readonly version: string;
  readonly context: BrowserContext;
  readonly page: Page;
  /** The CDP session that owns the virtual authenticator. Closing it removes the authenticator. */
  readonly cdp: CDPSession;
  readonly authenticator: VirtualAuthenticator;
  /** Origins of every network request in the context whose host is not loopback. */
  nonLoopbackRequests(): readonly string[];
  close(): Promise<void>;
}

export async function openBrowserSession(options: BrowserSessionOptions = {}): Promise<BrowserSession> {
  const browser: Browser = await chromium.launch({ headless: true, args: LAUNCH_ARGS });
  try {
    const version = await headlessProduct(browser);
    const context = await browser.newContext();
    const nonLoopback: string[] = [];
    context.on("request", (request) => {
      const url = safeUrl(request.url());
      if (url !== undefined && NETWORK_PROTOCOLS.has(url.protocol) && !isLoopbackHost(url.hostname)) nonLoopback.push(url.origin);
    });
    const page = await context.newPage();
    const { cdp, authenticator } = await addVirtualAuthenticator(context, page, options.userVerification ?? true, options.userVerified ?? options.userVerification ?? true);
    return {
      version,
      context,
      page,
      cdp,
      authenticator,
      nonLoopbackRequests: () => [...nonLoopback],
      close: async () => {
        await cdp.detach().catch(() => undefined);
        await context.close().catch(() => undefined);
        await browser.close();
      },
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

/** The product string is the browser's own statement that it is headless. Playwright's version() omits it. */
async function headlessProduct(browser: Browser): Promise<string> {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { product } = (await cdp.send("Browser.getVersion")) as { product: string };
    if (!product.startsWith("HeadlessChrome/")) throw new Error(`not a headless browser: ${product}`);
    return product;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

async function addVirtualAuthenticator(context: BrowserContext, page: Page, userVerification: boolean, userVerified: boolean): Promise<{ cdp: CDPSession; authenticator: VirtualAuthenticator }> {
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  const options: VirtualAuthenticatorOptions = {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: userVerification,
    isUserVerified: userVerified,
    automaticPresenceSimulation: true,
  };
  const added = (await cdp.send("WebAuthn.addVirtualAuthenticator", { options })) as { authenticatorId: string };
  return { cdp, authenticator: { authenticatorId: added.authenticatorId, options } };
}

function safeUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}
