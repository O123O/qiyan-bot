// Puts text on the clipboard. The async Clipboard API exists only in a secure context (https or
// localhost); a panel served over plain http elsewhere falls back to a hidden textarea and the
// legacy copy command, which still works from a click.
export async function copyText(text: string, doc: Document = document): Promise<boolean> {
  const clipboard = doc.defaultView?.navigator.clipboard;
  if (clipboard && doc.defaultView?.isSecureContext) {
    try { await clipboard.writeText(text); return true; } catch { /* denied: try the fallback */ }
  }
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  doc.body.appendChild(area);
  area.select();
  try { return doc.execCommand("copy"); } catch { return false; } finally { area.remove(); }
}
