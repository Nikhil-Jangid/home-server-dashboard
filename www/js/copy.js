/**
 * Copy text to the clipboard; resolves to whether it worked. The clipboard API exists only on https, so plain http
 * (the .local address) falls back to selecting a hidden text box and using the browser's copy command.
 */
export async function copyText(text, { nav = globalThis.navigator, doc = globalThis.document } = {}) {
  if (!text) return false;
  if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    try { await nav.clipboard.writeText(text); return true; } catch { /* refused: try the older way */ }
  }
  if (!doc.body || typeof doc.execCommand !== 'function') return false;
  const had = doc.activeElement;
  const box = doc.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', ''); // no keyboard on phones
  Object.assign(box.style, { position: 'fixed', top: '0', left: '0', opacity: '0', fontSize: '16px' });
  doc.body.appendChild(box);
  let ok = false;
  try {
    box.focus({ preventScroll: true });
    box.setSelectionRange(0, text.length);
    ok = doc.execCommand('copy');
  } catch { ok = false; }
  box.remove();
  if (had && typeof had.focus === 'function') had.focus({ preventScroll: true });
  return ok;
}
