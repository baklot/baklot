// Baklot's liquid behaviour, shared by every page that links identity.css. It moves the light to the
// pointer on glass, and it runs the navigation lens: a capsule of glass under the current link that
// flows to the link pointed at or focused, and back. Without this script every page works and reads;
// it is just still. With reduced motion the light stays where the projector puts it, and the lens
// moves without travelling, because identity.css sets every transition to zero.
(() => {
 "use strict";

 const still = matchMedia("(prefers-reduced-motion: reduce)");
 const GLASS = ".glass-rail, .glass-pane, .glass-page, .glass-veil";

 // ---- the pointer's light --------------------------------------------------------------------------
 let frame = 0;
 let last = null;
 function light(event) {
  const glass = event.target instanceof Element ? event.target.closest(GLASS) : null;
  if (!glass) return;
  const r = glass.getBoundingClientRect();
  glass.style.setProperty("--px", `${Math.round(event.clientX - r.left)}px`);
  glass.style.setProperty("--py", `${Math.round(event.clientY - r.top)}px`);
 }
 document.addEventListener("pointermove", (event) => {
  if (still.matches || event.pointerType === "touch") return;
  last = event;
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; light(last); });
 }, { passive: true });
 document.addEventListener("pointerout", (event) => {
  const glass = event.target instanceof Element ? event.target.closest(GLASS) : null;
  if (glass && !glass.contains(event.relatedTarget)) {
   glass.style.removeProperty("--px");
   glass.style.removeProperty("--py");
  }
 });

 // ---- the navigation lens -----------------------------------------------------------------------------
 // Rails are redrawn when a page changes, so each rail's last lens is remembered by its label and the
 // new lens starts there: on a change of tab the glass flows from the old tab to the new one.
 const memory = new Map();
 const keyOf = (rail) => rail.getAttribute("aria-label") || "rail";
 const linksOf = (rail) => [...rail.children].filter((el) => el.tagName === "A");
 const home = (rail) => linksOf(rail).find((a) => a.getAttribute("aria-current") === "page") || null;

 function set(lens, box) {
  lens.style.setProperty("--lens-x", `${box.x}px`);
  lens.style.setProperty("--lens-y", `${box.y}px`);
  lens.style.setProperty("--lens-w", `${box.w}px`);
  lens.style.setProperty("--lens-h", `${box.h}px`);
 }

 function place(rail, link) {
  const lens = rail.querySelector(":scope > .rail-lens");
  if (!lens) return;
  if (!link) { lens.style.opacity = "0"; return; }
  const rr = rail.getBoundingClientRect();
  const lr = link.getBoundingClientRect();
  const box = { x: Math.round(lr.left - rr.left), y: Math.round(lr.top - rr.top + 4), w: Math.round(lr.width), h: Math.max(0, Math.round(lr.height - 8)) };
  set(lens, box);
  lens.style.opacity = "1";
  memory.set(keyOf(rail), box);
 }

 function setup(rail) {
  if (rail.querySelector(":scope > .rail-lens") || linksOf(rail).length === 0) return;
  const lens = document.createElement("span");
  lens.className = "rail-lens";
  lens.setAttribute("aria-hidden", "true");
  rail.prepend(lens);
  rail.classList.add("has-lens");
  const before = memory.get(keyOf(rail));
  if (before) {
   lens.style.transition = "none";
   set(lens, before);
   lens.style.opacity = "1";
   lens.getBoundingClientRect();
   lens.style.removeProperty("transition");
  }
  requestAnimationFrame(() => place(rail, home(rail)));
  const own = (target) => { const a = target instanceof Element ? target.closest("a") : null; return a && a.parentElement === rail ? a : null; };
  rail.addEventListener("pointerover", (event) => { const a = own(event.target); if (a) place(rail, a); });
  rail.addEventListener("focusin", (event) => { const a = own(event.target); if (a) place(rail, a); });
  rail.addEventListener("pointerleave", () => place(rail, home(rail)));
  rail.addEventListener("focusout", (event) => { if (!rail.contains(event.relatedTarget)) place(rail, home(rail)); });
 }

 let scan = 0;
 const scanAll = () => { scan = 0; for (const rail of document.querySelectorAll(".rail-links")) setup(rail); };
 new MutationObserver(() => { if (!scan) scan = requestAnimationFrame(scanAll); }).observe(document.documentElement, { childList: true, subtree: true });
 addEventListener("resize", () => { for (const rail of document.querySelectorAll(".rail-links.has-lens")) place(rail, home(rail)); });
 scanAll();
})();
