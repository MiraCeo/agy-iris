import { digest, editDialog, invalidField, mustStop, patchMetadata, savedNotice, targets } from "./governance.mjs";
import { bind, errorLabel, msg, setText } from "./i18n.mjs";
import { composing, el } from "./ui.mjs";

const fold = s => s.toLowerCase().toUpperCase();

// A patch normalizes the entire array. Reject legacy data that would
// change even before appending, including differently spelled duplicates.
function merge(tags, additions) {
  if (!Array.isArray(tags)) return;
  const seen = new Map();
  for (const s of tags) {
    if (typeof s !== "string" || !s || s.trim() !== s || invalidField(s, 48) || seen.has(fold(s))) return;
    seen.set(fold(s), s);
  }
  for (const s of additions) if (!seen.has(fold(s))) seen.set(fold(s), s);
  if (seen.size <= 64) return [...seen.values()];
}

export function createEdits({ call, notify, onMetadataSaved, suppressPreview, isEnabled, signal }) {
  let active, deferred, destroyed = signal?.aborted;
  const cancel = () => active?.abort();
  function defer(refresh) {
    if (!active) return false;
    deferred = refresh;
    return true;
  }
  function destroy() {
    destroyed = true;
    deferred = null;
    cancel();
  }
  signal?.addEventListener("abort", destroy, { once: true });

  function begin(node, opener) {
    cancel();
    if (destroyed || isEnabled() !== true) return;
    active = new AbortController();
    const abort = active.signal;
    const release = suppressPreview?.();
    abort.onabort = () => {
      active = null;
      if (node.open) node.close();
      node.remove();
      release?.();
      // A replacement edit may start in this same turn.
      if (deferred) queueMicrotask(() => {
        if (active || !deferred) return;
        const refresh = deferred;
        deferred = null;
        refresh();
      });
    };
    function close(focus) {
      if (abort.aborted) return;
      cancel();
      if (focus) opener?.focus({ preventScroll: true });
    }
    function live() {
      if (isEnabled() !== true) close();
      return !abort.aborted;
    }
    return { close, live, abort };
  }

  async function read({ sha256, recordId }, field, abort) {
    const data = await call("detail", { sha256, obsLimit: 1 }, abort);
    if (data.sha256 !== sha256 || !digest(data.noteRev) || !digest(data.recordId) ||
        (recordId !== undefined && data.recordId !== recordId) || !data.metadataTruncated || data.metadataTruncated[field]) throw new Error();
    return data;
  }

  async function rename({ sha256, item, tile, opener, titleEl, album }, isCurrent = () => true) {
    const input = el("input", "tile-rename-input");
    const session = begin(input, opener ?? tile);
    if (!session) return;
    const { close, live, abort } = session;
    const target = { sha256, recordId: item.recordId };
    const load = committed => read(target, "userTitle", committed ? signal : abort).catch(() => null);
    const unavailable = msg("无法读取图片详情");
    let detail = await load(), ime, explicit;
    if (!live() || !isCurrent() || tile.isConnected === false) return close();
    if (!detail) {
      notify(unavailable);
      return close();
    }
    target.recordId = detail.recordId;
    input.value = detail.userTitle ?? "";
    bind(input, "aria-label", msg("自定义标题"));
    if (!album && titleEl) input.style.top = Math.max(4, titleEl.offsetTop - 3) + "px";
    input.oncompositionstart = () => { ime = true; };
    input.oncompositionend = () => { ime = false; };
    input.onkeydown = e => {
      if (!["Enter", "Escape"].includes(e.key)) return;
      e.stopPropagation?.();
      if (ime || composing(e)) return;
      e.preventDefault?.();
      if (e.key === "Escape") close(true);
      else if (!e.repeat) return commit(true);
    };
    // A synchronous focus change during teardown may precede cancel().
    input.onblur = async () => {
      await Promise.resolve();
      if (!explicit) return commit(false);
    };
    tile.dataset.renaming = "true";
    abort.addEventListener("abort", () => { delete tile.dataset.renaming; }, { once: true });
    tile.append(input);
    input.focus();
    input.select();

    async function conflict() {
      input.readOnly = true;
      detail = await load();
      if (!live()) return;
      notify(detail ? msg("当前标题：{0}。按 Enter 覆盖。", detail.userTitle || "—") : unavailable);
      input.readOnly = false;
    }

    async function commit(enter) {
      // readOnly doubles as the synchronous saving latch for Enter + blur.
      if (!live() || ime || input.readOnly) return;
      if (tile.isConnected === false) return close();
      if (!detail) return conflict();
      const userTitle = input.value.trim();
      if (input.value === detail.userTitle || userTitle === (detail.userTitle ?? "")) return close(enter);
      const invalid = invalidField(input.value, 160);
      if (invalid) return notify(invalid);
      input.readOnly = true;
      let receipt;
      try {
        receipt = await patchMetadata(call, sha256, detail.noteRev, { userTitle }, abort);
      } catch (err) {
        if (!live()) return;
        explicit = true;
        if (err.code === "NOTE_CONFLICT") return conflict();
        notify(() => errorLabel(err.code));
        input.readOnly = false;
        return;
      }
      // A committed refresh belongs to the mount, not the editable card.
      const fresh = await load(true);
      if (destroyed) return;
      close(enter);
      const warning = savedNotice(receipt, fresh);
      if (warning) notify(warning);
      return onMetadataSaved?.(fresh ?? { sha256 });
    }
  }

  function addTags(items, opener) {
    const list = targets(items);
    if (!list.length) return;
    const dialog = el("dialog");
    const session = begin(dialog, opener);
    if (!session) return;
    const { close, live, abort } = session;
    const input = el("textarea", "alias-input");
    bind(input, "aria-label", msg("标签"));
    const { status, cancel: back, save } = editDialog(dialog, msg("批量添加标签"),
      [input, el("small", "", msg("用逗号或空白分隔，每项最多 48 字。"))], () => close(true));
    input.oninput = () => {
      const parts = input.value.split(/[,\s，]+/).filter(Boolean);
      const invalid = parts.map(s => invalidField(s, 48)).find(Boolean);
      save.disabled = !!invalid || !parts.length;
      setText(status, invalid ?? "");
      return parts;
    };
    input.oninput();
    input.focus();

    save.onclick = async () => {
      if (!live() || back.disabled) return;
      const additions = input.oninput();
      if (save.disabled) return;
      save.disabled = back.disabled = input.readOnly = true;
      let saved = 0, unchanged = 0, conflicts = 0, skipped = 0, warning;
      for (const item of list) {
        if (!live()) break;
        let receipt;
        try {
          const data = await read(item, "tags", abort);
          if (!live()) break;
          const tags = merge(data.tags, additions);
          if (!tags) { skipped++; continue; }
          if (tags.length === data.tags.length) { unchanged++; continue; }
          receipt = await patchMetadata(call, item.sha256, data.noteRev, { tags }, abort);
          saved++;
          warning = savedNotice(receipt, true);
        } catch (err) {
          if (abort.aborted) break;
          receipt = err;
          if (err.code === "NOTE_CONFLICT") conflicts++;
          else skipped++;
        }
        if (warning || mustStop(receipt.details ?? receipt, receipt.code)) break;
      }
      if (destroyed) return;
      close(true);
      const summary = msg("成功 {0} · 未变 {1} · 冲突 {2} · 跳过 {3} · 未执行 {4}",
        saved, unchanged, conflicts, skipped, list.length - saved - unchanged - conflicts - skipped);
      notify(warning ? () => summary() + " · " + warning() : summary);
      if (saved) return onMetadataSaved?.();
    };
  }
  return { rename, addTags, isEditing: () => !!active, defer, cancel, destroy };
}
