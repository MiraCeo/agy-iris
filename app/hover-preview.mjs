import { el, formatBytes } from "./ui.mjs";
import { previewCanvas } from "./queue-preview.mjs";
import { t } from "./i18n.mjs";

export const HOVER_DWELL_MS = 400;
let delay = HOVER_DWELL_MS;
export function setHoverDwellMs(ms) {
  if (![0, 200, 400, 800].includes(ms) || delay === ms) return;
  dismissPreview();
  delay = ms;
}
export const HOVER_SLOP_PX = 3;
export const PREVIEW_MAX_WIDTH = 320;
export const PREVIEW_MAX_HEIGHT = 240;

// Exactly one candidate across both surfaces and the queue dialog. A late
// unload of another instance (even the same SHA) must not cancel this one.
let active, suppressed = 0;
export function suppressPreview() {
  dismissPreview();
  suppressed++;
  let released = false;
  return () => {
    if (!released) suppressed--;
    released = true;
  };
}
export function dismissPreview(anchor) {
  if (!active || (anchor && active.anchor !== anchor)) return;
  clearTimeout(active.timer);
  active.listeners.abort();
  active.popup?.remove();
  active = null;
}

function show(anchor, item, title, { img, transform, located, originalName }) {
  const { canvas } = previewCanvas(img, transform, null, PREVIEW_MAX_WIDTH, PREVIEW_MAX_HEIGHT);
  const popup = el("div", "hover-preview");
  popup.setAttribute("aria-hidden", "true");
  popup.style.width = PREVIEW_MAX_WIDTH + 12 + "px";
  canvas.style.height = PREVIEW_MAX_HEIGHT + "px";
  const { region, width, height, bytes } = item;
  const detail = region
    ? (located ? t("原图定位 · ") : "") + "(" + region.x + ", " + region.y + ") · " + region.w + " × " + region.h
    : width + " × " + height + " · " + formatBytes(bytes);
  const names = [el("bdi", "", title)];
  if (originalName) names.push(el("bdi", "", originalName));
  popup.append(canvas, ...names, el("span", "", detail));
  (anchor.closest("dialog[open]") || document.body).append(popup);
  const rect = anchor.getBoundingClientRect();
  const left = rect.left + (rect.width - popup.offsetWidth) / 2;
  const maxTop = window.innerHeight - popup.offsetHeight - 6;
  const top = rect.bottom + 6 <= maxTop ? rect.bottom + 6 : rect.top - popup.offsetHeight - 6;
  popup.style.left = Math.max(6, Math.min(window.innerWidth - popup.offsetWidth - 6, left)) + "px";
  popup.style.top = Math.max(6, Math.min(maxTop, top)) + "px";
  return popup;
}

// Bind only the open button; no click interception or additional image reads.
// The returned callback lets a slow *existing* decode complete an elapsed dwell.
export function bindPreview(anchor, item, title, source) {
  const cancel = () => dismissPreview(anchor);
  function ready() {
    const job = active;
    if (suppressed || job?.anchor !== anchor || !job.elapsed || job.popup) return;
    if (job.pointer ? !anchor.contains(document.elementFromPoint(job.x, job.y)) : !anchor.matches(":focus-visible")) {
      return cancel();
    }
    const frame = source();
    if (frame && frame.img.naturalWidth) job.popup = show(anchor, item, title, frame);
  }
  function arm(job) {
    clearTimeout(job.timer);
    job.x0 = job.x;
    job.y0 = job.y;
    job.elapsed = false;
    job.timer = setTimeout(() => {
      if (active !== job) return;
      job.elapsed = true;
      ready();
    }, delay);
  }
  function start(pointer) {
    dismissPreview();
    if (suppressed || delay === 0) return;
    const listeners = new AbortController();
    const options = { signal: listeners.signal, capture: true };
    for (const name of ["scroll", "wheel", "resize", "blur", "pointerdown", "pointercancel"]) {
      window.addEventListener(name, cancel, { ...options, passive: true });
    }
    // A keyboard candidate need never have received pointerenter. Moving
    // straight to a sibling shortcut therefore need not generate pointerleave.
    if (!pointer) window.addEventListener("pointermove", event => {
      if (!anchor.contains(event.target)) cancel();
    }, options);
    document.addEventListener("visibilitychange", cancel, options);
    window.addEventListener("keydown", event => {
      if (event.isComposing || event.defaultPrevented || event.repeat) return;
      if (event.key !== "Escape" && !(event.altKey && !event.ctrlKey && !event.metaKey && event.key === "ArrowLeft")) return;
      if (event.key === "Escape" && active?.popup) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      cancel();
    }, options);
    active = { anchor, listeners, pointer: !!pointer, x: pointer?.clientX, y: pointer?.clientY };
    arm(active);
  }
  anchor.onfocus = () => { if (anchor.matches(":focus-visible")) start(); };
  anchor.onpointerenter = event => {
    if (event.pointerType !== "touch" && !event.buttons) start(event);
  };
  anchor.onpointermove = event => {
    const job = active;
    if (job?.anchor !== anchor || !job.pointer || job.popup || event.pointerType === "touch") return;
    job.x = event.clientX;
    job.y = event.clientY;
    // Compare to the beginning of this dwell, not to the previous move.
    if (Math.hypot(job.x - job.x0, job.y - job.y0) > HOVER_SLOP_PX) arm(job);
  };
  anchor.onpointerleave = anchor.onblur = cancel;
  return ready;
}
