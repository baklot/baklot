// Baklot's liquid behaviour, shared by every page that links identity.css. It moves the light to the
// pointer on glass and lets it glide back when the pointer leaves; it runs the navigation lens, a capsule
// of glass under the current link that flows to the link pointed at or focused, and back; it fades the
// room's plate wherever an edge of it falls inside the window; it lets dust drift in the projector's
// beam, lit only where the beam falls and stirred a little by the pointer; and it sets the maker's seal
// in the window's lower right. Without this script every page works and reads; it is just still. With
// reduced motion the light stays where the projector puts it, the lens moves without travelling, because
// identity.css sets every transition to zero, and no dust is drawn.
(() => {
 "use strict";

 const still = matchMedia("(prefers-reduced-motion: reduce)");
 const GLASS = ".glass-rail, .glass-pane, .glass-page, .glass-veil";
 const root = document.documentElement;

 // ---- the pointer's light --------------------------------------------------------------------------
 // While the pointer is over glass its light follows it (data-light keeps identity.css's transition
 // short); when the pointer leaves, the light glides back to where the projector puts it.
 let frame = 0;
 let last = null;
 function light(event) {
  const glass = event.target instanceof Element ? event.target.closest(GLASS) : null;
  if (!glass) return;
  const r = glass.getBoundingClientRect();
  if (!glass.hasAttribute("data-light")) glass.setAttribute("data-light", "");
  glass.style.setProperty("--px", `${Math.round(event.clientX - r.left)}px`);
  glass.style.setProperty("--py", `${Math.round(event.clientY - r.top)}px`);
 }
 document.addEventListener("pointermove", (event) => {
  if (still.matches || event.pointerType === "touch") return;
  last = event;
  stir(event);
  if (!frame) frame = requestAnimationFrame(() => { frame = 0; light(last); });
 }, { passive: true });
 document.addEventListener("pointerout", (event) => {
  const glass = event.target instanceof Element ? event.target.closest(GLASS) : null;
  if (!glass || glass.contains(event.relatedTarget)) return;
  // A move still waiting for its frame would light the glass again after the pointer has left it.
  if (frame && last && glass.contains(last.target)) { cancelAnimationFrame(frame); frame = 0; }
  glass.removeAttribute("data-light");
  glass.style.removeProperty("--px");
  glass.style.removeProperty("--py");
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

 // A box from an earlier layout, moved inside the rail as it is now: a rail that has narrowed since never holds the
 // lens past its edge.
 function inside(box, rail) {
  const rr = rail.getBoundingClientRect();
  return { ...box, x: Math.max(0, Math.min(box.x, Math.round(rr.width) - box.w)), y: Math.max(0, Math.min(box.y, Math.round(rr.height) - box.h)) };
 }

 // Puts the lens on a box at once, without travelling.
 function jump(lens, box) {
  lens.style.transition = "none";
  set(lens, box);
  lens.getBoundingClientRect();
  lens.style.removeProperty("transition");
 }

 // With no link to rest on, the lens fades where it is and then keeps no box, so a rail that narrows later never holds
 // an unseen lens past its edge; shown again, it starts from where it was last seen. `travel` is false when the layout
 // changed under the lens rather than a person pointing or focusing: then it moves at once.
 function place(rail, link, travel = true) {
  const lens = rail.querySelector(":scope > .rail-lens");
  if (!lens) return;
  if (!link) {
   lens.style.opacity = "0";
   const park = () => { if (lens.style.opacity === "0") { jump(lens, { x: 0, y: 0, w: 0, h: 0 }); lens.dataset.parked = ""; } };
   if (travel) Promise.all(lens.getAnimations().map((animation) => animation.finished)).then(park, () => {});
   else park();
   return;
  }
  if (lens.hasAttribute("data-parked")) {
   lens.removeAttribute("data-parked");
   const before = memory.get(keyOf(rail));
   if (before) jump(lens, inside(before, rail));
  }
  const rr = rail.getBoundingClientRect();
  const lr = link.getBoundingClientRect();
  const box = { x: Math.round(lr.left - rr.left), y: Math.round(lr.top - rr.top + 4), w: Math.round(lr.width), h: Math.max(0, Math.round(lr.height - 8)) };
  if (travel) set(lens, box);
  else jump(lens, box);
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
   set(lens, inside(before, rail));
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

 // ---- the room ---------------------------------------------------------------------------------------
 // Where the page sets the room's plate (identity.css body::before), read again whenever the window, the
 // page or the plate changes, never on a frame. An edge of the plate inside the window is published as
 // --room-top or --room-left and identity.css fades it into the room over --room-feather, a short run of
 // the plate's own dark ceiling or wall, in the room and in the lensing of every glass alike. The dust
 // reads the same geometry.
 const plates = new Map();
 let room = null;

 function plateOf(url) {
  let plate = plates.get(url);
  if (plate === undefined) {
   plate = { image: new Image(), ready: false, map: null };
   plates.set(url, plate);
   plate.image.src = url;
   plate.image.decode().then(() => { plate.ready = true; settle(); }, () => { });
  }
  return plate;
 }

 // The last image in a computed background-image: the plate, under the room's two fades.
 function plateUrl(images) {
  let url = null;
  for (const match of images.matchAll(/url\((['"]?)(.*?)\1\)/g)) url = match[2];
  return url;
 }

 // A length the way background-position and background-size read one: px, a share of `whole`, or 0.
 function lengthOf(text, whole) {
  const value = text.trim();
  const px = /^(-?\d*\.?\d+)px$/.exec(value);
  if (px) return Number(px[1]);
  const share = /^(-?\d*\.?\d+)%$/.exec(value);
  if (share) return (whole * Number(share[1])) / 100;
  return /^-?0*\.?0+$/.test(value) ? 0 : null;
 }

 function sizeOf(text, width, height, natural) {
  const value = text.trim() || "auto";
  if (value === "cover" || value === "contain") {
   const scale = (value === "cover" ? Math.max : Math.min)(width / natural.width, height / natural.height);
   return { width: natural.width * scale, height: natural.height * scale };
  }
  const [across, down = "auto"] = value.split(/\s+/);
  let w = across === "auto" ? undefined : lengthOf(across, width);
  let h = down === "auto" ? undefined : lengthOf(down, height);
  if (w === null || h === null) return null;
  if (w === undefined && h === undefined) return { width: natural.width, height: natural.height };
  if (w === undefined) w = (h * natural.width) / natural.height;
  if (h === undefined) h = (w * natural.height) / natural.width;
  return { width: w, height: h };
 }

 function setVariable(name, value) {
  if (value === null) {
   if (root.style.getPropertyValue(name)) root.style.removeProperty(name);
  } else if (root.style.getPropertyValue(name) !== value) {
   root.style.setProperty(name, value);
  }
 }

 function measureRoom() {
  const body = document.body;
  const url = plateUrl(getComputedStyle(body, "::before").backgroundImage);
  let next = null;
  if (url !== null) {
   const plate = plateOf(url);
   if (!plate.ready) return; // measured again once the plate has decoded
   const page = getComputedStyle(body);
   const width = root.clientWidth;
   const height = root.clientHeight;
   const natural = { width: plate.image.naturalWidth, height: plate.image.naturalHeight };
   const size = sizeOf(page.getPropertyValue("--room-size"), width, height, natural);
   if (size !== null) {
    const left = lengthOf(page.getPropertyValue("--room-x"), width - size.width);
    const top = lengthOf(page.getPropertyValue("--room-y"), height - size.height);
    if (left !== null && top !== null) {
     const feather = Math.round(Math.min(56, Math.max(12, size.height * 0.026)));
     next = { url, plate, left, top, width: size.width, height: size.height, feather, viewWidth: width, viewHeight: height, ratio: window.devicePixelRatio || 1 };
    }
   }
  }
  // A new page in the same room keeps its dust where it is.
  const same = (a, b) => a !== null && b !== null && ["url", "left", "top", "width", "height", "viewWidth", "viewHeight", "ratio"].every((key) => a[key] === b[key]);
  if (same(room, next) || (room === null && next === null)) return;
  room = next;
  const edge = (at) => (next !== null && at > 0.5 ? `${Math.round(at * 10) / 10}px` : null);
  setVariable("--room-top", edge(next?.top ?? 0));
  setVariable("--room-left", edge(next?.left ?? 0));
  setVariable("--room-feather", next === null ? null : `${next.feather}px`);
  dust();
 }

 // ---- the dust -------------------------------------------------------------------------------------
 // Motes drift through the projector's beam on one canvas, over the room and under everything else. Each
 // is lit by the plate's own light where it floats, read from a small map of the plate, so a mote that
 // drifts out of the beam fades into the dark; its colour is the beam's there, warm by the port and cool
 // in the haze, and never brighter than the ceiling, so no glass ever holds more light than identity.css
 // allows. A pointer moving through them leaves a gentle wake that settles. At most 120 motes; none while
 // the page is hidden, none with reduced motion, no wake from touch, and only the identity's projector
 // plates (room-beam) carry dust.
 const BEAM = /\/room-beam-[^/]*\.webp(?:[?#]|$)/;
 const MOTES = 120;
 const CELLS = 96; // the light map's long side
 const LIT = [0.07, 0.28]; // the plate's luma where the beam's light begins and where it is full
 const REACH = 130; // how far the pointer stirs, in CSS px
 const TONES = 6;
 const canvas = document.createElement("canvas");
 canvas.className = "room-dust";
 canvas.setAttribute("aria-hidden", "true");
 canvas.hidden = true;
 const pen = canvas.getContext("2d");
 const motes = Array.from({ length: MOTES }, () => ({ x: 0, y: 0, depth: 0, size: 0, speed: 0, heading: 0, turn: 0, phase: 0, twinkle: 0, wx: 0, wy: 0, age: 0, dark: 0 }));
 const pointer = { x: 0, y: 0, vx: 0, vy: 0, time: -Infinity };
 let beam = null;
 let count = 0;
 let running = false;
 let tick = 0;
 let then = 0;
 let clock = 0;

 const linear = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
 const encoded = (l) => Math.round(255 * Math.min(1, l <= 0.0031308 ? l * 12.92 : 1.055 * l ** (1 / 2.4) - 0.055));
 // From the haze's cool to the port's warm, each at relative luminance 0.19, under the ceiling's 0.20.
 const COOL = [150, 196, 230];
 const WARM = [242, 212, 172];
 const sprites = Array.from({ length: TONES }, (_, i) => {
  const warmth = i / (TONES - 1);
  const mixed = COOL.map((c, k) => linear(c) + (linear(WARM[k]) - linear(c)) * warmth);
  const luminance = 0.2126 * mixed[0] + 0.7152 * mixed[1] + 0.0722 * mixed[2];
  const [r, g, b] = mixed.map((l) => encoded((l * 0.19) / luminance));
  const sprite = document.createElement("canvas");
  sprite.width = 32;
  sprite.height = 32;
  const draw = sprite.getContext("2d");
  if (draw === null) return sprite;
  const glow = draw.createRadialGradient(16, 16, 0, 16, 16, 16);
  glow.addColorStop(0, `rgba(${r}, ${g}, ${b}, 1)`);
  glow.addColorStop(0.3, `rgba(${r}, ${g}, ${b}, 0.85)`);
  glow.addColorStop(0.5, `rgba(${r}, ${g}, ${b}, 0.35)`);
  glow.addColorStop(0.75, `rgba(${r}, ${g}, ${b}, 0.08)`);
  glow.addColorStop(1, `rgba(${r}, ${g}, ${b}, 0)`);
  draw.fillStyle = glow;
  draw.fillRect(0, 0, 32, 32);
  return sprite;
 });

 // The plate's light, cell by cell: halved until near the map's size, so each cell averages its
 // pixels instead of sampling one, then eased from where the beam begins to where it is full.
 function mapOf(image) {
  const wide = image.naturalWidth >= image.naturalHeight;
  const cols = wide ? CELLS : Math.max(2, Math.round((CELLS * image.naturalWidth) / image.naturalHeight));
  const rows = wide ? Math.max(2, Math.round((CELLS * image.naturalHeight) / image.naturalWidth)) : CELLS;
  let source = image;
  let w = image.naturalWidth;
  let h = image.naturalHeight;
  while (w >= cols * 3 && h >= rows * 3) {
   w = Math.round(w / 2);
   h = Math.round(h / 2);
   const half = document.createElement("canvas");
   half.width = w;
   half.height = h;
   const draw = half.getContext("2d");
   draw.imageSmoothingQuality = "high";
   draw.drawImage(source, 0, 0, w, h);
   source = half;
  }
  const cells = document.createElement("canvas");
  cells.width = cols;
  cells.height = rows;
  const draw = cells.getContext("2d", { willReadFrequently: true });
  draw.imageSmoothingQuality = "high";
  draw.drawImage(source, 0, 0, cols, rows);
  const pixels = draw.getImageData(0, 0, cols, rows).data;
  const light = new Float32Array(cols * rows);
  const tone = new Uint8Array(cols * rows);
  for (let i = 0; i < light.length; i++) {
   const r = pixels[i * 4] / 255;
   const g = pixels[i * 4 + 1] / 255;
   const b = pixels[i * 4 + 2] / 255;
   const t = Math.min(1, Math.max(0, (0.2126 * r + 0.7152 * g + 0.0722 * b - LIT[0]) / (LIT[1] - LIT[0])));
   light[i] = t * t * (3 - 2 * t);
   tone[i] = Math.round(Math.min(1, Math.max(0, (r - b) * 2.5 + 0.5)) * (TONES - 1));
  }
  return { cols, rows, light, tone };
 }

 function lightAt(x, y) {
  const map = beam.map;
  const u = (x - room.left) / beam.cellWidth - 0.5;
  const v = (y - room.top) / beam.cellHeight - 0.5;
  if (u < -0.5 || v < -0.5 || u > map.cols - 0.5 || v > map.rows - 0.5) return 0;
  const cu = Math.min(map.cols - 1.001, Math.max(0, u));
  const cv = Math.min(map.rows - 1.001, Math.max(0, v));
  const col = Math.floor(cu);
  const row = Math.floor(cv);
  const fx = cu - col;
  const fy = cv - row;
  const i = row * map.cols + col;
  const l = map.light;
  const upper = l[i] + (l[i + 1] - l[i]) * fx;
  const lower = l[i + map.cols] + (l[i + map.cols + 1] - l[i + map.cols]) * fx;
  // Where the plate fades into the room at an edge inside the window, its light fades with it.
  const fade = Math.min(1, room.top > 0 ? (y - room.top) / room.feather : 1, room.left > 0 ? (x - room.left) / room.feather : 1);
  return (upper + (lower - upper) * fy) * Math.max(0, fade);
 }

 function toneAt(x, y) {
  const map = beam.map;
  const col = Math.min(map.cols - 1, Math.max(0, Math.floor((x - room.left) / beam.cellWidth)));
  const row = Math.min(map.rows - 1, Math.max(0, Math.floor((y - room.top) / beam.cellHeight)));
  return map.tone[row * map.cols + col];
 }

 // A mote is born where the light falls inside the window, more often where there is more of it.
 function born(mote, age) {
  const pick = Math.random() * beam.total;
  let low = 0;
  let high = beam.totalAt.length - 1;
  while (low < high) {
   const mid = (low + high) >> 1;
   if (beam.totalAt[mid] <= pick) low = mid + 1;
   else high = mid;
  }
  const col = low % beam.map.cols;
  const row = (low - col) / beam.map.cols;
  mote.x = room.left + (col + Math.random()) * beam.cellWidth;
  mote.y = room.top + (row + Math.random()) * beam.cellHeight;
  mote.depth = Math.random() ** 1.7;
  mote.size = mote.depth > 0.95 ? 3.6 + Math.random() * 1.4 : 1 + mote.depth * 1.6;
  mote.speed = (2.5 + Math.random() * 6.5) * (0.5 + mote.depth);
  mote.heading = Math.random() * Math.PI * 2;
  mote.turn = (Math.random() - 0.5) * 0.5;
  mote.phase = Math.random() * Math.PI * 2;
  mote.twinkle = 0.5 + Math.random() * 1.3;
  mote.wx = 0;
  mote.wy = 0;
  mote.age = age;
  mote.dark = 0;
 }

 function dust() {
  if (room === null || pen === null || still.matches || !BEAM.test(room.url)) { stop(); return; }
  const plate = room.plate;
  plate.map ??= mapOf(plate.image);
  const map = plate.map;
  const cellWidth = room.width / map.cols;
  const cellHeight = room.height / map.rows;
  // The light inside the window, in square CSS px, summed cell by cell: where and how many motes are born.
  const totalAt = new Float32Array(map.light.length);
  let total = 0;
  for (let row = 0; row < map.rows; row++) {
   const y = room.top + (row + 0.5) * cellHeight;
   for (let col = 0; col < map.cols; col++) {
    const x = room.left + (col + 0.5) * cellWidth;
    const i = row * map.cols + col;
    if (x >= 0 && x <= room.viewWidth && y >= 0 && y <= room.viewHeight) total += map.light[i] * cellWidth * cellHeight;
    totalAt[i] = total;
   }
  }
  count = Math.min(MOTES, Math.round(total / 3000));
  if (count < 6) { stop(); return; }
  beam = { map, cellWidth, cellHeight, totalAt, total };
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.round(room.viewWidth * ratio);
  const h = Math.round(room.viewHeight * ratio);
  if (canvas.width !== w || canvas.height !== h) {
   canvas.width = w;
   canvas.height = h;
  }
  pen.setTransform(ratio, 0, 0, ratio, 0, 0);
  for (let i = 0; i < count; i++) born(motes[i], Math.random() * 1.6);
  if (!canvas.isConnected) document.body.append(canvas);
  canvas.hidden = false;
  start();
 }

 function start() {
  if (running || count === 0 || document.hidden) return;
  running = true;
  then = performance.now();
  tick = requestAnimationFrame(step);
 }

 function pause() {
  running = false;
  if (tick) cancelAnimationFrame(tick);
  tick = 0;
 }

 function stop() {
  pause();
  count = 0;
  if (!canvas.hidden) {
   pen?.clearRect(0, 0, canvas.width, canvas.height);
   canvas.hidden = true;
  }
 }

 function step(now) {
  tick = 0;
  if (!running) return;
  const dt = Math.min(0.05, Math.max(0, (now - then) / 1000));
  then = now;
  clock += dt;
  const width = room.viewWidth;
  const height = room.viewHeight;
  pen.clearRect(0, 0, width, height);
  const settleWake = Math.exp(-dt / 0.9);
  const settlePointer = Math.exp(-dt / 0.12);
  pointer.vx *= settlePointer;
  pointer.vy *= settlePointer;
  const stirring = Math.abs(pointer.vx) + Math.abs(pointer.vy) > 20;
  for (let i = 0; i < count; i++) {
   const mote = motes[i];
   mote.age += dt;
   mote.heading += (mote.turn + 0.35 * Math.sin(clock * 0.23 + mote.phase)) * dt;
   if (stirring) {
    const dx = mote.x - pointer.x;
    const dy = mote.y - pointer.y;
    const near = 1 - (dx * dx + dy * dy) / (REACH * REACH);
    if (near > 0) {
     // Carried along the pointer's path, and parted a little to either side of it, as air is.
     const push = near * near * 0.7 * (0.6 + mote.depth * 0.6) * dt;
     const apart = (Math.hypot(pointer.vx, pointer.vy) * push * 0.35) / (Math.sqrt(dx * dx + dy * dy) || 1);
     mote.wx += pointer.vx * push + dx * apart;
     mote.wy += pointer.vy * push + dy * apart;
     const wake = Math.hypot(mote.wx, mote.wy);
     if (wake > 160) {
      mote.wx *= 160 / wake;
      mote.wy *= 160 / wake;
     }
    }
   }
   mote.wx *= settleWake;
   mote.wy *= settleWake;
   // Free drift, a slow rise from the lamp's warmth, and the wake.
   mote.x += (Math.cos(mote.heading) * mote.speed + mote.wx) * dt;
   mote.y += (Math.sin(mote.heading) * mote.speed - (0.6 + mote.depth) + mote.wy) * dt;
   const lit = lightAt(mote.x, mote.y);
   mote.dark = lit < 0.02 ? mote.dark + dt : 0;
   if (mote.dark > 1.5 || mote.x < -32 || mote.y < -32 || mote.x > width + 32 || mote.y > height + 32) {
    born(mote, 0);
    continue;
   }
   const shimmer = 0.62 + 0.38 * Math.sin(clock * mote.twinkle + mote.phase);
   const alpha = lit * Math.min(1, mote.age / 1.4) * shimmer * (mote.size > 3 ? 0.26 : 0.55 + mote.depth * 0.45);
   if (alpha < 0.01) continue;
   const span = mote.size * 4;
   pen.globalAlpha = alpha;
   pen.drawImage(sprites[toneAt(mote.x, mote.y)], mote.x - span / 2, mote.y - span / 2, span, span);
  }
  pen.globalAlpha = 1;
  tick = requestAnimationFrame(step);
 }

 // The pointer's speed, from its own events: nothing is read from the page.
 function stir(event) {
  const gap = event.timeStamp - pointer.time;
  if (gap > 0 && gap < 100) {
   const clamp = (v) => Math.max(-2400, Math.min(2400, v));
   pointer.vx = pointer.vx * 0.5 + clamp(((event.clientX - pointer.x) * 1000) / gap) * 0.5;
   pointer.vy = pointer.vy * 0.5 + clamp(((event.clientY - pointer.y) * 1000) / gap) * 0.5;
  }
  pointer.x = event.clientX;
  pointer.y = event.clientY;
  pointer.time = event.timeStamp;
 }

 document.addEventListener("visibilitychange", () => (document.hidden ? pause() : start()));

 // ---- the maker's seal ----------------------------------------------------------------------------
 // The Bushido Collective's seal in the window's lower right (identity.css section 12). It is an image
 // with a name and never a control, and it rises clear of any bar along the window's foot: a bar fixed
 // there, or a page's last bar as it scrolls into view.
 const seal = document.createElement("div");
 seal.className = "maker-seal";
 seal.setAttribute("role", "img");
 seal.setAttribute("aria-label", "Forged by The Bushido Collective");
 const lifts = new Map();
 const foot = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
   for (const entry of entries) {
    const seen = entry.intersectionRect;
    const view = entry.rootBounds;
    const atFoot = entry.isIntersecting && view !== null && seen.height > 0 && seen.bottom >= view.bottom - 1 && seen.top > view.top + 1;
    lifts.set(entry.target, atFoot ? seen.height : 0);
   }
   let lift = 0;
   for (const height of lifts.values()) lift = Math.max(lift, height);
   seal.style.setProperty("--seal-lift", `${Math.round(lift)}px`);
  }, { threshold: Array.from({ length: 21 }, (_, i) => i / 20) })
  : null;
 let bars = [];
 function watchBars() {
  if (!seal.isConnected) document.body.append(seal);
  if (foot === null) return;
  const found = [...document.querySelectorAll(".is-bar")];
  if (found.length === bars.length && found.every((bar, i) => bar === bars[i])) return;
  foot.disconnect();
  lifts.clear();
  bars = found;
  for (const bar of bars) foot.observe(bar);
 }

 // ---- keeping up with the page -------------------------------------------------------------------------
 let scan = 0;
 const scanAll = () => { scan = 0; for (const rail of document.querySelectorAll(".rail-links")) setup(rail); };
 let settling = 0;
 function settle() {
  if (!settling) settling = requestAnimationFrame(() => { settling = 0; if (document.body) { measureRoom(); watchBars(); } });
 }
 // Any new markup may hold a rail; only a new page (a change among body's children or main's) or a change
 // on body itself can move the room or bring a bar.
 new MutationObserver((records) => {
  if (!scan) scan = requestAnimationFrame(scanAll);
  if (records.some((record) => record.target === document.body || record.target.parentElement === document.body)) settle();
 }).observe(root, { childList: true, subtree: true });
 const watchBody = () => new MutationObserver(settle).observe(document.body, { attributes: true });
 if (document.body) watchBody();
 else document.addEventListener("DOMContentLoaded", watchBody, { once: true });
 addEventListener("resize", () => {
  for (const rail of document.querySelectorAll(".rail-links.has-lens")) place(rail, home(rail), false);
  bars = [];
  settle();
 });
 // A change of reduced motion starts or stops the dust even in an unchanged room.
 still.addEventListener("change", () => { room = null; settle(); });
 scanAll();
 settle();
})();
