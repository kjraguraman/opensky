// Corner shapes follow the system, as in Opensky's other windows.
if (!/Mac/.test(navigator.platform))
  document.documentElement.classList.add("win");
if (navigator.platform.startsWith("Win"))
  document.documentElement.classList.add("windows");
// The full-screen window can be a fraction of a DIP wider than the monitor.
// Position its marks from the native pixel offset when supplied.
function overlayPoint({ x, y }, pixel) {
  if (pixel)
    return { x: pixel.x / devicePixelRatio, y: pixel.y / devicePixelRatio };
  return { x: (x * innerWidth) / 1000, y: (y * innerHeight) / 1000 };
}
const place = (el, left, top, width, height) =>
  Object.assign(el.style, {
    left: left + "px",
    top: top + "px",
    width: width + "px",
    height: height + "px",
  });
function add(action) {
  const el = document.createElement("div");
  el.className = "mark " + action;
  document.body.append(el);
  return el;
}
// A box stands a little outside its target, but never off the screen.
function drawBox(el, x, y, w, h) {
  const edge = 4;
  const left = Math.max(edge, x - 10);
  const top = Math.max(edge, y - 10);
  const right = Math.min(innerWidth - edge, x + w + 10);
  const bottom = Math.min(innerHeight - edge, y + h + 10);
  place(el, left, top, Math.max(0, right - left), Math.max(0, bottom - top));
}
function drawLine(el, x, y, w, h) {
  place(el, x, y, w, h);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");
  svg.innerHTML = '<line x2="100%" y2="100%"/>';
  el.append(svg);
}
// Opensky's own pointer, the peak of its logo. The tip is the exact place. It
// glides there via Web Animations API and acknowledges arrival to main so
// clicks never fire before the cursor visibly reaches the target.
let peak,
  pointerPos,
  pointerRun = 0;
const nextFrame = () =>
  typeof requestAnimationFrame === "function"
    ? new Promise((r) => requestAnimationFrame(r))
    : Promise.resolve();
const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;
async function movePointer(step, pixel) {
  const run = ++pointerRun;
  const { x, y } = overlayPoint(step, pixel);
  const target = { x, y };
  const end = `translate(${x}px, ${y}px)`;
  let from = pointerPos;
  if (!peak?.isConnected) {
    peak = document.createElement("div");
    peak.innerHTML =
      '<svg viewBox="12 20 102 80"><path d="M18 87 65 29q4-5 7 1l37 57-38-24z"/></svg>';
    peak.className = "pointer";
    // Start well inside the visible screen so taskbar targets near the bottom
    // edge have an unmistakable glide and never vanish off-screen.
    const dx = x > innerWidth * 0.5 ? -160 : 160;
    const dy = y > innerHeight - 160 ? -220 : 120;
    from = { x: Math.max(24, x + dx), y: Math.max(24, y + dy) };
    document.body.append(peak);
  }
  const start = from ? `translate(${from.x}px, ${from.y}px)` : end;
  const dist = from ? Math.hypot(x - from.x, y - from.y) : 0;
  const duration =
    reducedMotion() || dist < 4
      ? 0
      : Number.isFinite(step.duration)
        ? step.duration
        : step.slow
          ? 700
          : 200;
  peak.getAnimations?.().forEach((a) => a.cancel());
  peak.className = step.slow ? "pointer slow" : "pointer";
  peak.style.transition = "none";
  peak.style.transform = start;
  pointerPos = from || target;
  if (duration > 0 && typeof peak.animate === "function") {
    await nextFrame();
    if (run !== pointerRun || !peak?.isConnected) return;
    await nextFrame();
    if (run !== pointerRun || !peak?.isConnected) return;
    const anim = peak.animate([{ transform: start }, { transform: end }], {
      duration,
      easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
      fill: "forwards",
    });
    try {
      await anim.finished;
    } catch {
      return;
    }
    if (run !== pointerRun || !peak?.isConnected) return;
    peak.style.transform = end;
    anim.cancel();
  } else {
    peak.style.transform = end;
  }
  pointerPos = target;
  await nextFrame();
  if (run !== pointerRun || !peak?.isConnected) return;
  if (step.id != null) sky.send("result", step.id, { arrived: true, x, y });
}
function tapPointer() {
  if (!peak) return;
  peak.classList.remove("tap");
  void peak.offsetWidth;
  peak.classList.add("tap");
}
sky.on("clear", () => {
  pointerRun++;
  pointerPos = null;
  document.body.replaceChildren();
});
sky.on("mark", (s, pixel) => {
  if (s.action === "pointer") return movePointer(s, pixel);
  if (s.action === "tap") return tapPointer();
  if (s.action === "numbers") {
    document.body.replaceChildren();
    for (const [i, { x, y }] of s.points.entries()) {
      const badge = add("number");
      badge.style.left = x + "px";
      badge.style.top = y + "px";
      badge.textContent = String(i + 1);
    }
    return;
  }
  const el = add(s.action);
  const { x, y } = overlayPoint(s, pixel);
  if (s.action === "label") {
    place(el, x, y, 0, 0);
    return placeLabel(el, s, x, y);
  }
  const w = ((s.w || 0) * innerWidth) / 1000;
  const h = ((s.h || 0) * innerHeight) / 1000;
  if (s.action === "line") drawLine(el, x, y, w, h);
  else drawBox(el, x, y, w, h);
  if (s.text) placeCaption(el, s.text);
});
