import { replaceMain } from "./main-region.ts";
import { STUDIO_BOOTED, STUDIO_UPDATED } from "./update-notice.ts";

// A static module can disappear between requests during a deploy, before the app can render its own message.
window.addEventListener("load", () => {
  if (document.documentElement.dataset[STUDIO_BOOTED] === "true") return;
  const main = document.getElementById("main");
  if (main === null) return;
  const pane = document.createElement("section");
  pane.className = "glass-pane note-pane";
  const message = document.createElement("p");
  message.className = "empty";
  message.setAttribute("role", "alert");
  message.textContent = STUDIO_UPDATED;
  pane.append(message);
  replaceMain(main, pane);
  main.dataset.screen = "message";
  main.dataset.ready = "true";
});
