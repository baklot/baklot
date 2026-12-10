import { api, ApiError } from "../api.ts";
import { h, type Child } from "../dom.ts";
import { PasskeyCancelled, signWithPasskey } from "../webauthn.ts";
import { waitText } from "./wait.ts";

const SENT = "If this address can use the studio, a code is on its way.";

/**
 * Screen 1, sign in. The address is answered the same way whatever it is, so the page never says whether an address
 * can use the studio. The code step opens after a send, and each refusal says what to do next. The screen is the door
 * and, at the window's foot where the top rail carries none, a corner with About.
 */
export function signInScreen(onSignedIn: () => void, onAbout: () => void, onPasskeySignedIn: () => void): DocumentFragment {
  const requestStatus = h("p", { class: "status-line", role: "status", id: "request-status" });
  const codeStatus = h("p", { class: "status-line", role: "alert", id: "code-status" });
  const email = h("input", { id: "email", name: "email", type: "email", autocomplete: "email", required: true, spellcheck: "false", "aria-describedby": "request-status" });
  const code = h("input", { id: "code", name: "code", type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, "aria-describedby": "code-status" });
  const send = h("button", { type: "submit", class: "lit", "data-primary": true }, "Send code");
  const signIn = h("button", { type: "submit", class: "lit" }, "Sign in");
  const codeForm = h(
    "form",
    { class: "panel-form", "data-action": "sign-in", hidden: true, novalidate: true },
    h("label", { for: "code" }, "Code from the email (8 digits)"),
    code,
    signIn,
    codeStatus,
  );
  const requestForm = h(
    "form",
    { class: "panel-form", "data-action": "send-code", novalidate: true },
    h("label", { for: "email" }, "Email"),
    email,
    send,
    requestStatus,
  );

  requestForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendCode(email.value.trim());
  });
  codeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void verify(email.value.trim(), code.value.trim());
  });

  async function sendCode(address: string): Promise<void> {
    requestStatus.textContent = "";
    try {
      await api.requestCode(address);
      requestStatus.textContent = SENT;
      codeForm.hidden = false;
      // The code step's Sign in is now the action that moves the work.
      send.removeAttribute("data-primary");
      signIn.setAttribute("data-primary", "");
      code.focus();
    } catch (error) {
      requestStatus.textContent = requestRefusal(error);
    }
  }

  async function verify(address: string, digits: string): Promise<void> {
    codeStatus.textContent = "";
    try {
      await api.verifyCode(address, digits);
      onSignedIn();
    } catch (error) {
      codeStatus.textContent = verifyRefusal(error);
    }
  }

  // Passkey sign-in comes first where the browser has passkeys. It asks for no address, so the page still never says whether an address can use the studio.
  const passkeyBlock = passkeysSupported() ? passkeySignInBlock(onPasskeySignedIn, send) : null;
  const about = h("button", { type: "button", class: "quiet" }, "About");
  about.addEventListener("click", () => onAbout());
  const screen = document.createDocumentFragment();
  screen.append(
    door(
      h(
        "section",
        { class: "panel glass-page", "aria-labelledby": "sign-in-title" },
        h("h1", { id: "sign-in-title" }, "Sign in"),
        passkeyBlock,
        h("p", { class: "lead" }, "We email a one-time code to your address. Enter it here to sign in."),
        requestForm,
        codeForm,
      ),
    ),
    h("p", { class: "corner glass-rail" }, about),
  );
  return screen;
}

/**
 * The door: sign in, passkey and connect an agent stand in front of a lens instead of the room. While a door is on the
 * page the body carries `data-room="lens"` and `--door-top`, the line where the bars end. Below that line and beside the
 * door's panel no glass can sit, so the lens shows ungraded there (20-account.css). Both go when the door leaves `main`.
 */
export function door(...children: Child[]): HTMLElement {
  const element = h("div", { class: "door" }, ...children);
  const main = document.getElementById("main");
  if (main === null) return element;
  const body = document.body;
  const topbar = document.getElementById("topbar");
  const place = () => body.style.setProperty("--door-top", `${Math.ceil(main.getBoundingClientRect().top + window.scrollY)}px`);
  // The bar only changes where it ends when its own size changes (a resize, a font arriving, a wrap).
  const bar = new ResizeObserver(place);
  let shown = false;
  const watch = new MutationObserver(() => {
    if (element.isConnected) {
      if (shown) return;
      shown = true;
      body.dataset.room = "lens";
      if (topbar === null) place();
      else bar.observe(topbar);
      return;
    }
    watch.disconnect();
    bar.disconnect();
    // A door that replaced this one in the same change keeps the lens.
    if (shown && main.querySelector(".door") === null) {
      delete body.dataset.room;
      body.style.removeProperty("--door-top");
    }
  });
  watch.observe(main, { childList: true, subtree: true });
  return element;
}

function requestRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "invalid_email") return "Enter an email address, such as name@example.com.";
    if (error.code === "sign_in_unavailable") return "Sign-in is temporarily unavailable. Try again.";
    if (error.code === "rate_limited") return `Too many requests. Try again in ${waitText(retryAfter(error))}.`;
  }
  return "The studio could not be reached. Try again.";
}

function verifyRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "rate_limited") return `Too many attempts. Try again in ${waitText(retryAfter(error))}.`;
    if (error.code === "invalid_or_expired_code") return "That code is wrong or has expired. Send a new code.";
  }
  return "The studio could not be reached. Try again.";
}

function retryAfter(error: ApiError): number {
  const seconds = error.body.retryAfterSeconds;
  return typeof seconds === "number" && seconds > 0 ? Math.ceil(seconds) : 60;
}

/** True where the browser can run a passkey ceremony. */
function passkeysSupported(): boolean {
  return typeof window.PublicKeyCredential === "function" && "credentials" in navigator && navigator.credentials !== undefined;
}

/**
 * Sign in with a passkey, offered first: one button, no address. The studio's options name no credential, the browser offers the
 * person's own passkey for this site, and the studio checks the assertion. A cancelled ceremony says nothing; a refusal says to send a
 * code instead and never why. The emailed code stays below, as before.
 */
function passkeySignInBlock(onPasskeySignedIn: () => void, sendCode: HTMLButtonElement): HTMLElement {
  const status = h("p", { class: "status-line", role: "alert", id: "passkey-sign-in-status" });
  const button = h("button", { type: "button", class: "lit", "data-primary": true, "data-action": "passkey-sign-in" }, "Sign in with a passkey");
  // The passkey is the action that moves the work here; the code step takes it back when it opens.
  sendCode.removeAttribute("data-primary");
  button.addEventListener("click", () => {
    button.disabled = true;
    status.textContent = "";
    signInWithPasskey().then(
      () => onPasskeySignedIn(),
      (error: unknown) => {
        status.textContent = passkeyRefusal(error);
        button.disabled = false;
      },
    );
  });
  return h("div", { class: "panel-form", "data-passkey-sign-in": true }, button, status);
}

async function signInWithPasskey(): Promise<void> {
  const { options } = await api.passkeySignInOptions();
  const response = await signWithPasskey(options.challenge);
  await api.passkeySignIn(options.challenge, response);
}

function passkeyRefusal(error: unknown): string {
  if (error instanceof PasskeyCancelled) return "";
  if (error instanceof ApiError) {
    if (error.code === "rate_limited") return `Too many attempts. Try again in ${waitText(retryAfter(error))}.`;
    if (error.code === "invalid_passkey") return "That passkey could not be used. Send a code instead.";
  }
  return "The studio could not be reached. Try again.";
}
