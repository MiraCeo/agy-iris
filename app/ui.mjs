import { bind, setText } from "./i18n.mjs";

export const composing = e => e.isComposing || e.keyCode === 229;

const paths = {
  "arrow-left": "M20 12H4m7-7-7 7 7 7",
  "arrow-right": "M4 12h16m-7-7 7 7-7 7",
  "arrow-up": "M12 20V4m-7 7 7-7 7 7",
  home: "m3 10 9-8 9 8v10a1 1 0 0 1-1 1h-5v-8H9v8H4a1 1 0 0 1-1-1Z",
  "chevron-left": "m15 5-7 7 7 7",
  "chevron-right": "m9 5 7 7-7 7",
  "chevron-down": "m5 9 7 7 7-7",
  minus: "M5 12h14",
  plus: "M5 12h14M12 5v14",
  maximize: "M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5",
  hand: "M8 12V4a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v8a7 7 0 0 1-7 7c-4 0-6-2-10-9a1.8 1.8 0 0 1 3-2l2 2Z",
  scan: "M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5M7 7h10v10H7z",
  layers: "m12 2 10 5-10 5L2 7ZM2 12l10 5 10-5M2 17l10 5 10-5",
  folder: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18",
  copy: "M9 9h12v12H9ZM15 6V3H3v12h3",
  pencil: "m4 16 12-12a3 3 0 0 1 4 4L8 20l-5 1 1-5Zm10-10 4 4",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7",
  "external-link": "M14 3h7v7m0-7L10 14M9 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4",
  x: "M6 6l12 12M18 6 6 18",
  "zoom-in": "M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0Zm-2 6 6 6M6 10h8m-4-4v8",
  paperclip: "m20 11-9 9a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8L14 6",
  image: "M5 3H19Q21 3 21 5V19Q21 21 19 21H5Q3 21 3 19V5Q3 3 5 3ZM3 17l5-5 4 4 4-6 5 6M11 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0",
  refresh: "M20 5v5h-5M4 19v-5h5m11-4a8.3 8.3 0 0 0-15-3M4 14a8.3 8.3 0 0 0 15 3",
  upload: "M12 16V3m-5 5 5-5 5 5M3 15v4q0 2 2 2h14q2 0 2-2v-4",
  activity: "M2 12h5l3-9 4 18 3-9h5",
  shield: "m12 2 8 3v6c0 5-3 9-8 11-5-2-8-6-8-11V5Zm-4 10 3 3 5-6",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Zm-2 5.5 5 5",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  list: "M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12",
  filter: "M3 7h4m4 0h10M3 17h10m4 0h4M7 5h4v4H7zM13 15h4v4h-4z",
  play: "M6 4l14 8-14 8Z",
  check: "m5 12 5 5 9-10",
  sort: "M4 5h11M4 11h8M4 17h5m9-7v11m-4-4 4 4 4-4",
};

export function icon(name, size = 16) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[name]);
  for (const [key, value] of Object.entries({
    width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": 1.75, "stroke-linejoin": "round", "stroke-linecap": "round", "aria-hidden": "true",
  })) svg.setAttribute(key, value);
  svg.append(path);
  return svg;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const i = Math.min(4, Math.floor(Math.log2(Math.max(bytes, 1)) / 10));
  return Number((bytes / 1024 ** i).toFixed(i ? 1 : 0)) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}

export function el(tag, cls, text) {
  const element = document.createElement(tag);
  if (cls) element.className = cls;
  if (text !== undefined) setText(element, text);
  return element;
}

export function button(name, label, action) {
  const btn = el("button", "btn icon-only");
  btn.type = "button";
  bind(btn, "title", label);
  bind(btn, "aria-label", label);
  btn.append(icon(name));
  btn.onclick = action;
  return btn;
}
