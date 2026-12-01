import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import { isLoopbackHost } from "../server/config.ts";
import { installBrowserProcessGuard, LAUNCH_SWITCH, takeBrowserProcess } from "./browser-process.ts";

// Every proof browser is launched through the guarded spawn (browser-process.ts): a Bun before 1.4.4 would otherwise close the
// DevTools pipe of the browser launched after another one, and the run would hang on it.
installBrowserProcessGuard();

/**
 * Automated proof runs in an isolated headless browser (never the user's Chrome, never a headed window). Playwright's
 * headless default is chrome-headless-shell. chromium.launch gives the browser its own temporary profile, which
 * Playwright removes when the browser closes.
 */
/** The user verification a WebAuthn request asks for. */
export type UserVerificationRequirement = "required" | "preferred" | "discouraged";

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
  /** The browser's process id, when its launch was followed. */
  readonly processId: number | undefined;
  readonly context: BrowserContext;
  readonly page: Page;
  /** The CDP session that owns the virtual authenticator. Closing it removes the authenticator. */
  readonly cdp: CDPSession;
  readonly authenticator: VirtualAuthenticator;
  /**
   * Resolves once, with how the browser went away, when it goes without close(): its process ended on its own, or the
   * connection to it closed. Never rejects. A step races it, so a browser that is gone fails the step by name at once and
   * not after a stall.
   */
  readonly lost: Promise<string>;
  /** The same text once the browser is lost, undefined while it runs. */
  lostReason(): string | undefined;
  /** Origins of every network request in the context whose host is not loopback. */
  nonLoopbackRequests(): readonly string[];
  /** Updates the virtual authenticator's user-verified flag for subsequent ceremonies. */
  setUserVerified(verified: boolean): Promise<void>;
  close(): Promise<void>;
}

/** The longest a browser that failed to open is given to close. */
const CLEANUP_MS = 10_000;
/** How long a closed connection waits for the browser's process to report how it ended, before it is reported without that. */
const DISCONNECT_GRACE_MS = 1_000;

export async function openBrowserSession(options: BrowserSessionOptions = {}): Promise<BrowserSession> {
  const launchId = randomUUID();
  let browser: Browser;
  try {
    browser = await chromium.launch({ headless: true, args: [...LAUNCH_ARGS, `${LAUNCH_SWITCH}=${launchId}`] });
  } catch (error) {
    takeBrowserProcess(launchId);
    throw error;
  }
  const followed = takeBrowserProcess(launchId);
  const lost = Promise.withResolvers<string>();
  let reason: string | undefined;
  let closing = false;
  const lose = (why: string): void => {
    if (closing || reason !== undefined) return;
    reason = why;
    lost.resolve(why);
  };
  // The connection usually closes a moment before the process is reaped. Its exit code and last words are what a failure
  // needs, so a bare disconnect waits briefly for them.
  browser.on("disconnected", () => {
    const { promise: grace, resolve } = Promise.withResolvers<string>();
    const timer = setTimeout(() => resolve("lost its connection to the proof"), DISCONNECT_GRACE_MS);
    void Promise.race([followed?.ended ?? grace, grace]).then((why) => {
      clearTimeout(timer);
      lose(why);
    });
  });
  void followed?.ended.then(lose);
  const gone = lost.promise.then((why): never => {
    throw new Error(`the browser ${why} while it was being opened`);
  });
  try {
    const opened = await Promise.race([openPage(browser, options), gone]);
    return {
      ...opened,
      processId: followed?.pid,
      lost: lost.promise,
      lostReason: () => reason,
      close: async () => {
        closing = true;
        if (reason === undefined) {
          await opened.cdp.detach().catch(() => undefined);
          await opened.context.close().catch(() => undefined);
        }
        await browser.close();
      },
    };
  } catch (error) {
    closing = true;
    await closeWithin(browser.close());
    throw error;
  }
}

/** The page, the context and the virtual authenticator a session needs, opened in a browser. */
async function openPage(browser: Browser, options: BrowserSessionOptions): Promise<Omit<BrowserSession, "processId" | "lost" | "lostReason" | "close">> {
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
    setUserVerified: async (verified: boolean) => {
      await cdp.send("WebAuthn.setUserVerified", { authenticatorId: authenticator.authenticatorId, isUserVerified: verified });
    },
  };
}

/** Waits for work that may hang, then moves on after CLEANUP_MS. */
async function closeWithin(work: Promise<unknown>): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, CLEANUP_MS);
  await Promise.race([work.catch(() => undefined), promise]);
  clearTimeout(timer);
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

/**
 * Runs a WebAuthn assertion ceremony (`navigator.credentials.get`) inside the given page against its virtual
 * authenticator and returns the JSON payload the studio's verifier accepts.
 */
export async function assertPasskey(
  page: Page,
  challenge: string,
  userVerification: UserVerificationRequirement = "required",
  credentialId?: string,
): Promise<Record<string, unknown>> {
  return page.evaluate(
    async ({ challengeBase64Url, uv, credentialId: allowed }) => {
      const fromBase64Url = (value: string): ArrayBuffer => {
        const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        return bytes.buffer;
      };
      const toBase64Url = (buffer: ArrayBuffer): string => {
        const bytes = new Uint8Array(buffer);
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      };
      const credential = await navigator.credentials.get({
        publicKey: {
          challenge: fromBase64Url(challengeBase64Url),
          userVerification: uv,
          // One virtual authenticator serves every lane of a run and keeps each credential it enrolled: a caller that just enrolled one names it, so the browser never picks an earlier stack's.
          ...(allowed === null ? {} : { allowCredentials: [{ type: "public-key" as const, id: fromBase64Url(allowed) }] }),
          timeout: 300_000,
        },
      });
      if (!(credential instanceof PublicKeyCredential)) throw new Error("the browser returned no passkey assertion");
      const response = credential.response as AuthenticatorAssertionResponse;
      return {
        id: credential.id,
        rawId: toBase64Url(credential.rawId),
        type: credential.type,
        authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
        clientExtensionResults: credential.getClientExtensionResults(),
        response: {
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.authenticatorData),
          signature: toBase64Url(response.signature),
          userHandle: response.userHandle === null ? undefined : toBase64Url(response.userHandle),
        },
      };
    },
    { challengeBase64Url: challenge, uv: userVerification, credentialId: credentialId ?? null },
  );
}
