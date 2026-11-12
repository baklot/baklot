import { api, ApiError } from "../api.ts";
import { h } from "../dom.ts";
import { waitText } from "./wait.ts";

const SENT = "If this address can use the studio, a code is on its way.";

/**
 * Screen 1, sign in. The address is answered the same way whatever it is, so the page never says whether an address
 * can use the studio. The code step opens after a send, and each refusal says what to do next.
 */
export function signInScreen(onSignedIn: () => void): HTMLElement {
  const requestStatus = h("p", { class: "status", role: "status", id: "request-status" });
  const codeStatus = h("p", { class: "status", role: "alert", id: "code-status" });
  const email = h("input", { id: "email", name: "email", type: "email", autocomplete: "email", required: true, spellcheck: false, "aria-describedby": "request-status" });
  const code = h("input", { id: "code", name: "code", type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, "aria-describedby": "code-status" });
  const codeForm = h(
    "form",
    { class: "panel-form", "data-action": "sign-in", hidden: true, novalidate: true },
    h("label", { for: "code" }, "Code from the email (8 digits)"),
    code,
    h("button", { type: "submit", class: "primary", "data-primary": true }, "Sign in"),
    codeStatus,
  );
  const requestForm = h(
    "form",
    { class: "panel-form", "data-action": "send-code", novalidate: true },
    h("label", { for: "email" }, "Email"),
    email,
    h("button", { type: "submit", class: "primary", "data-primary": true }, "Send code"),
    requestStatus,
  );

  requestForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendCode(email.value.trim());
  });
  codeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void signIn(email.value.trim(), code.value.trim());
  });

  async function sendCode(address: string): Promise<void> {
    requestStatus.textContent = "";
    try {
      await api.requestCode(address);
      requestStatus.textContent = SENT;
      codeForm.hidden = false;
      code.focus();
    } catch (error) {
      requestStatus.textContent = requestRefusal(error);
    }
  }

  async function signIn(address: string, digits: string): Promise<void> {
    codeStatus.textContent = "";
    try {
      await api.verifyCode(address, digits);
      onSignedIn();
    } catch (error) {
      codeStatus.textContent = verifyRefusal(error);
    }
  }

  return h(
    "section",
    { class: "panel", "aria-labelledby": "sign-in-title" },
    h("h1", { id: "sign-in-title" }, "Sign in"),
    h("p", { class: "lead" }, "We email a one-time code to your address. Enter it here to sign in."),
    requestForm,
    codeForm,
  );
}

function requestRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "invalid_email") return "Enter an email address, such as name@example.com.";
    if (error.code === "rate_limited") return `Too many requests. Try again in ${waitText(retryAfter(error))}.`;
  }
  return "The studio could not be reached. Try again.";
}

function verifyRefusal(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "rate_limited") return `Too many attempts. Try again in ${waitText(retryAfter(error))}.`;
    if (error.code === "invalid_or_expired_code") return codeRefusal(error.body);
  }
  return "The studio could not be reached. Try again.";
}

/** A wrong code says how many attempts are left; an expired code says to send another. */
function codeRefusal(body: Readonly<Record<string, unknown>>): string {
  if (body.expired === true) return "That code has expired. Send a new code.";
  const left = body.attemptsLeft;
  if (typeof left === "number" && left <= 0) return "That code is wrong, and no attempts are left. Send a new code.";
  if (typeof left === "number") return `That code is wrong. ${left} ${left === 1 ? "attempt" : "attempts"} left.`;
  return "That code is wrong or has expired.";
}

function retryAfter(error: ApiError): number {
  const seconds = error.body.retryAfterSeconds;
  return typeof seconds === "number" && seconds > 0 ? Math.ceil(seconds) : 60;
}
