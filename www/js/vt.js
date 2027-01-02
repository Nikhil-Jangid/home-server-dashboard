import { charWidth, acsChar, makeLine, unsplit, unsplitEdge, cutLine } from './chars.js';
import { createScreen } from './screen.js';
export { charWidth };

// Terminal model (line mode with scrollback, plus a full-screen mode in screen.js) + ttyd wire protocol. No DOM access.
const OSC = /\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\/g; // OSC, and the DCS/SOS/PM/APC strings
const MARK = '7337;dash-'; // private OSC the login program uses to tell the page what happened (ready, exit, taken, closed)
const CSI = /\x1b\[([0-9;:?>=]*)([ -\/]*)([@-~])/y; // sticky: matched in place, without copying the rest of the frame
const MAX_PENDING = 4096;
const MAX_COLS = 4096;
const MAX_COUNT = 1000;
const MAX_SGR_PARAMS = 64;
const MAX_STYLES = 1024;

// ── SGR styles ──
// A style is null (all defaults) or a frozen, interned object, so equal styles are the same object (compare with ===).
const styleCache = new Map();
function internStyle(f) {
  if (f.fg === null && f.bg === null && !f.bold && !f.dim && !f.italic && !f.underline && !f.inverse) return null;
  const key = JSON.stringify([f.fg, f.bg, f.bold, f.dim, f.italic, f.underline, f.inverse]);
  let st = styleCache.get(key);
  if (!st) {
    if (styleCache.size >= MAX_STYLES) styleCache.clear();
    st = Object.freeze({ fg: f.fg, bg: f.bg, bold: f.bold, dim: f.dim, italic: f.italic, underline: f.underline, inverse: f.inverse });
    styleCache.set(key, st);
  }
  return st;
}
const defaultFlags = () => ({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });
const byte = v => (v !== undefined && /^\d{0,4}$/.test(v) && Number(v) <= 255 ? Number(v || 0) : -1);

/** Applies SGR parameters (already split on ';', at most MAX_SGR_PARAMS) to the mutable flags. */
function applySgr(f, parts) {
  if (parts.length === 0) parts = [''];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!/^\d{0,4}$/.test(p)) continue; // junk or oversized: ignore
    const c = Number(p || 0);
    if (c === 38 || c === 48) {
      const key = c === 38 ? 'fg' : 'bg';
      const mode = parts[i + 1];
      if (mode === '5') {
        const n = byte(parts[i + 2]);
        i += parts[i + 2] === undefined ? 1 : 2;
        if (n >= 0) f[key] = n;
      } else if (mode === '2') {
        const have = Math.min(3, Math.max(0, parts.length - (i + 2)));
        const [r, g, b] = [byte(parts[i + 2]), byte(parts[i + 3]), byte(parts[i + 4])];
        i += 1 + have;
        if (have === 3 && r >= 0 && g >= 0 && b >= 0) f[key] = '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
      }
      continue;
    }
    if (c === 0) Object.assign(f, defaultFlags());
    else if (c === 1) f.bold = true;
    else if (c === 2) f.dim = true;
    else if (c === 3) f.italic = true;
    else if (c === 4) f.underline = true;
    else if (c === 7) f.inverse = true;
    else if (c === 22) { f.bold = false; f.dim = false; }
    else if (c === 23) f.italic = false;
    else if (c === 24) f.underline = false;
    else if (c === 27) f.inverse = false;
    else if (c >= 30 && c <= 37) f.fg = c - 30;
    else if (c === 39) f.fg = null;
    else if (c >= 40 && c <= 47) f.bg = c - 40;
    else if (c === 49) f.bg = null;
    else if (c >= 90 && c <= 97) f.fg = c - 90 + 8;
    else if (c >= 100 && c <= 107) f.bg = c - 100 + 8;
  }
}

/** xterm 256-colour palette entry 16-255 as '#rrggbb'. */
export function xterm256(n) {
  n = Math.max(0, Math.min(255, Math.trunc(n) || 0));
  const h = x => x.toString(16).padStart(2, '0');
  if (n >= 232) { const v = 8 + 10 * (n - 232); return '#' + h(v) + h(v) + h(v); }
  const L = [0, 95, 135, 175, 215, 255], c = n - 16;
  return '#' + h(L[Math.floor(c / 36) % 6]) + h(L[Math.floor(c / 6) % 6]) + h(L[c % 6]);
}

/** CSS hooks for a run's style: classes for attributes and the 16 base colours, inline colours for the rest. */
export function runAttrs(style) {
  if (!style) return { className: '', color: null, background: null };
  const cls = [];
  if (style.bold) cls.push('t-b');
  if (style.dim) cls.push('t-d');
  if (style.italic) cls.push('t-i');
  if (style.underline) cls.push('t-u');
  let fg = style.fg, bg = style.bg;
  if (style.inverse) { [fg, bg] = [bg === null ? 'var(--term-bg)' : bg, fg === null ? 'var(--t-term)' : fg]; }
  const one = (v, kind) => {
    if (v === null) return null;
    if (typeof v === 'number') {
      if (v < 16) { cls.push(kind + '-' + v); return null; }
      return xterm256(v);
    }
    return v;
  };
  const color = one(fg, 'fg'), background = one(bg, 'bg');
  return { className: cls.join(' '), color, background };
}

const ALT_MODES = new Set(['47', '1047', '1049']);
const MOUSE_MODES = new Set(['1000', '1002', '1003']);
const defaultModes = () => ({ bracketed: false, appCursor: false, mouse: false, sgrMouse: false, cursorVisible: true });

/**
 * cols/rows are the size the shell was told. Without them (0) lines never wrap and cursor addressing is ignored.
 * onMark(word) is called for each dash-* marker in the output.
 */
export function createVt({ maxLines = 2000, cols = 0, rows = 0, onMark = () => {} } = {}) {
  const mk = makeLine;
  let lines = [mk()];
  let flags = defaultFlags();
  let style = null;  // interned style written by put()
  let row = 0;   // cursor line (normally the last; cursor up/down move it)
  let col = 0;   // cursor cell; equal to cols after a character in the last column, until the next one wraps
  let base = 0;  // first line of the window the shell thinks it has
  let region = null; // last row of a scroll region starting at the top, as apt's progress bar sets
  let saved = null;
  let pending = '';
  let acs = false;
  let modes = defaultModes();
  let alt = null; // the full-screen program's screen while one is running
  // Where the prompt and the last command's output are, as references to line objects (they survive trimming).
  let promptLine = lines[0], outStart = null, lastOut = null;

  const cur = () => lines[row];
  const text = l => l.join('');
  const last = () => row === lines.length - 1;
  const join = (from, to) => { let t = ''; for (let i = from; i < to; i++) t += (i > from && !lines[i].soft ? '\n' : '') + text(lines[i]); return t; };
  const follow = () => { if (rows) base = Math.max(base, lines.length - rows); };
  const unpend = () => { if (cols && col >= cols) col = cols - 1; };

  function down(soft) {
    if (region !== null && row === base + region) { lines.splice(row + 1, 0, mk()); base++; } // scroll only the region
    else if (last()) lines.push(mk());
    row++;
    if (soft) lines[row].soft = true;
    follow();
  }

  function put(ch) {
    const w = charWidth(ch);
    if (w === 0) { // combining mark: attach to the previous visible cell
      const line = cur();
      let k = Math.min(col, line.length) - 1;
      while (k > 0 && line[k] === '') k--;
      if (k >= 0) line[k] += ch;
      return;
    }
    if (cols) { if (col + w > cols) { down(true); col = 0; } } else if (col + w > MAX_COLS) return;
    const line = cur();
    while (line.length < col) { line.push(' '); line.s.push(null); }
    unsplit(line, col);
    if (w === 2) { unsplit(line, col + 1); line[col + 1] = ''; line.s[col + 1] = style; }
    line[col] = ch;
    line.s[col] = style;
    col += w;
  }

  // A tab keeps its character (so copied text keeps it) and covers the cells up to the next stop.
  function tab() {
    if (!cols) { put('\t'); return; }
    unpend();
    const line = cur(), to = Math.min(cols - 1, (Math.floor(col / 8) + 1) * 8);
    if (col >= line.length && to > col) {
      while (line.length < col) { line.push(' '); line.s.push(null); }
      for (let i = col; i < to; i++) { line[i] = i === col ? '\t' : ''; line.s[i] = null; }
    }
    col = to;
  }

  function moveTo(r, c) { // cursor addressing, relative to the window
    if (!rows) return;
    row = base + Math.min(rows - 1, Math.max(0, r));
    while (lines.length <= row) lines.push(mk());
    col = Math.min((cols || MAX_COLS) - 1, Math.max(0, c));
  }

  function setMode(p, on) {
    if (p === '1') modes.appCursor = on;
    else if (p === '25') modes.cursorVisible = on;
    else if (MOUSE_MODES.has(p)) modes.mouse = on;
    else if (p === '1006') modes.sgrMouse = on;
    else if (p === '2004') {
      if (on === modes.bracketed && on) return;
      modes.bracketed = on;
      if (alt) return;
      if (on) { // the shell is about to print its prompt: what came since the last command is that command's output
        promptLine = cur();
        if (outStart && (cur() !== outStart || col > 0)) lastOut = { from: outStart, to: cur(), col };
        outStart = null;
      } else outStart = cur();
    } else if (ALT_MODES.has(p)) {
      if (on && !alt) alt = createScreen(cols || 80, rows || 24);
      else if (!on && alt) { alt = null; modes.cursorVisible = true; }
    }
  }

  function csi(params, inter, final) {
    if (inter) return;
    if (params[0] === '?' && (final === 'h' || final === 'l')) { for (const p of params.slice(1).split(';', 32)) setMode(p, final === 'h'); return; }
    if (final === 'm') {
      if (!params.includes(':') && !/[?>=]/.test(params)) { applySgr(flags, params.split(';', MAX_SGR_PARAMS)); style = internStyle(flags); }
      return;
    }
    if (alt) { if (!/[?>=]/.test(params)) alt.csi(params, final, style); return; }
    const n = Math.min(MAX_COUNT, Math.max(1, parseInt(params, 10) || 1));
    const max = cols ? cols - 1 : MAX_COLS;
    unpend();
    const line = cur();
    switch (final) {
      case 'J':
        if (params === '2' || params === '3') { lines = [mk()]; row = 0; col = 0; base = 0; promptLine = lines[0]; }
        else if (params === '' || params === '0') { cutLine(line, col); lines.length = row + 1; }
        break;
      case 'K':
        if (params === '' || params === '0') cutLine(line, col);
        else if (params === '1') {
          const end = Math.min(col + 1, line.length);
          unsplitEdge(line, end);
          for (let i = 0; i < end; i++) { line[i] = ' '; line.s[i] = null; }
        } else if (params === '2') { line.length = 0; line.s.length = 0; }
        break;
      case 'A': row = Math.max(0, row - n); break;
      case 'B': row = Math.min(lines.length - 1, row + n); break;
      case 'C': col = Math.min(max, col + n); break;
      case 'D': col = Math.max(0, col - n); break;
      case 'G': col = Math.min(max, n - 1); break;
      case 'H': case 'f': { const [r, c] = params.split(';'); moveTo((parseInt(r, 10) || 1) - 1, (parseInt(c, 10) || 1) - 1); break; }
      case 'd': moveTo(n - 1, col); break;
      case 'r': { // only a region that starts at the top is modelled
        const [t, b] = params.split(';').map(x => parseInt(x, 10) || 0);
        region = rows && t <= 1 && b > 0 && b < rows ? b - 1 : null;
        moveTo(0, 0);
        break;
      }
      case 's': save(); break;
      case 'u': restore(); break;
      case 'P': unsplit(line, col); unsplitEdge(line, col + n); line.splice(col, n); line.s.splice(col, n); break;
      case '@': if (col < line.length) { unsplitEdge(line, col); line.splice(col, 0, ...Array(n).fill(' ')); line.s.splice(col, 0, ...Array(n).fill(null)); line.length = Math.min(line.length, cols || MAX_COLS); line.s.length = line.length; } break;
      default: break;
    }
  }
  const save = () => { saved = { r: row - base, col }; };
  const restore = () => { if (saved && rows) moveTo(saved.r, saved.col); };

  function esc(c) { // two-character escapes
    if (alt) { alt.esc(c); return; }
    if (c === '7') save(); else if (c === '8') restore();
  }

  function write(txt) {
    txt = (pending + txt).replace(OSC, (_, body) => (body && body.startsWith(MARK) ? '\x1b]' + body + '\x07' : ''));
    pending = '';
    for (let i = 0; i < txt.length; i++) {
      const ch = txt[i];
      if (ch === '\x1b') {
        if (txt.startsWith(']' + MARK, i + 1)) { // a complete marker: handled in order with the text around it
          const end = txt.indexOf('\x07', i);
          if (end > 0) { onMark(txt.slice(i + 2 + MARK.length, end)); i = end; continue; }
        }
        CSI.lastIndex = i;
        const m = CSI.exec(txt);
        if (m) { csi(m[1], m[2], m[3]); i += m[0].length - 1; continue; }
        const rest = txt.slice(i, i + MAX_PENDING + 1);
        const incomplete = rest.length === 1 || /^\x1b[\]PX^_]/.test(rest) || /^\x1b\[[0-9;:?>=]*[ -\/]*$/.test(rest) || /^\x1b[()*+]$/.test(rest);
        if (incomplete) { const r = txt.slice(i); pending = r.length <= MAX_PENDING ? r : ''; break; }
        if ('()*+'.includes(rest[1])) { if (rest[1] === '(') acs = rest[2] === '0'; i += 2; } // ESC ( B
        else { esc(rest[1]); i += 1; }                                                          // ESC =
        continue;
      }
      if (alt && alt.control(ch)) continue;
      if (ch === '\r') { col = 0; continue; }
      if (ch === '\n') { down(false); col = 0; continue; }
      if (ch === '\b') { unpend(); col = Math.max(0, col - 1); continue; }
      if (ch === '\t') { tab(); continue; }
      if (ch < ' ' || ch === '\x7f') continue;
      const print = c => (alt ? alt.put(c, style) : put(c));
      // astral code points arrive as surrogate pairs: take both halves as one character
      if (ch >= '\ud800' && ch <= '\udbff' && i + 1 < txt.length && txt[i + 1] >= '\udc00' && txt[i + 1] <= '\udfff') { print(ch + txt[i + 1]); i++; continue; }
      if (ch >= '\ud800' && ch <= '\udbff' && i + 1 === txt.length) { pending = ch; break; } // pair split across frames
      print(acs ? acsChar(ch) : ch);
    }
    if (lines.length > maxLines) {
      const drop = lines.length - maxLines;
      lines = lines.slice(drop);
      row = Math.max(0, row - drop);
      base = Math.max(0, base - drop);
    }
  }

  const at = () => (cols ? Math.min(col, cols - 1) : col); // a cursor waiting to wrap is shown on the last cell

  function snapshot() {
    const line = cur(), c = at();
    const nl = i => (i < lines.length && !lines[i].soft ? '\n' : '');
    return {
      before: join(0, row) + (row > 0 ? nl(row) : '') + text(line.slice(0, c)),
      after: text(line.slice(c)) + nl(row + 1) + join(row + 1, lines.length)
    };
  }

  /** Styled runs split at the cursor; only the newest `styledLines` lines (not counting wrapped rows) carry styles. */
  function runs({ styledLines = 500 } = {}) {
    const src = alt ? alt.lines : lines, r = alt ? alt.row : row, c = alt ? alt.col : at();
    let firstStyled = src.length;
    for (let left = alt ? Infinity : Math.max(0, styledLines); left > 0 && firstStyled > 0;) { firstStyled--; if (!src[firstStyled].soft) left--; }
    const add = (out, t, st) => {
      if (t === '') return;
      const lastRun = out[out.length - 1];
      if (lastRun && lastRun.style === st) lastRun.text += t; else out.push({ text: t, style: st });
    };
    const nl = (out, li) => { if (src[li].soft) return; if (out.length) out[out.length - 1].text += '\n'; else out.push({ text: '\n', style: null }); };
    const cells = (out, li, from, to) => {
      const l = src[li], styled = li >= firstStyled;
      for (let i = from; i < Math.min(to, l.length); i++) add(out, l[i], styled ? l.s[i] || null : null);
    };
    const before = [], after = [];
    for (let li = 0; li < r; li++) { cells(before, li, 0, Infinity); nl(before, li + 1); }
    cells(before, r, 0, c);
    if (alt && src[r].length < c) add(before, ' '.repeat(c - src[r].length), null);
    cells(after, r, c, Infinity);
    for (let li = r + 1; li < src.length; li++) { nl(after, li); cells(after, li, 0, Infinity); }
    return { before, after };
  }

  const promptRow = () => Math.max(0, lines.lastIndexOf(promptLine));

  /**
   * Arrow keys that move the shell's cursor to cell `c` of the row `dRow` rows from the cursor's.
   * '' unless the shell is at its prompt and the row belongs to what is being typed. Tapping past either end of the
   * command sends more arrows than needed, which the shell ignores.
   */
  function arrowsTo(dRow, c) {
    if (alt || !modes.bracketed) return '';
    let r = row + dRow;
    if (r < promptRow()) return '';
    if (r >= lines.length) { r = lines.length - 1; c = Infinity; }
    c = Math.max(0, Math.min(c, lines[r].length));
    while (c > 0 && lines[r][c] === '') c--;
    const back = r < row || (r === row && c < col);
    const [r0, c0, r1, c1] = back ? [r, c, row, col] : [row, col, r, c];
    let n = 0;
    for (let i = r0; i <= r1; i++) {
      const l = lines[i], from = i === r0 ? c0 : 0, to = i === r1 ? Math.min(c1, l.length) : l.length;
      for (let k = from; k < to; k++) if (l[k] !== '') n++;
      if (i < r1 && !lines[i + 1].soft) n++;
    }
    return (modes.appCursor ? '\x1bO' : '\x1b[').concat(back ? 'D' : 'C').repeat(Math.min(n, MAX_COLS));
  }

  /** Text printed by the last finished command, or by the one still running. */
  function lastOutput() {
    const from = outStart || (lastOut && lastOut.from);
    if (!from) return '';
    const a = Math.max(0, lines.indexOf(from));
    if (outStart) return join(a, lines.length).replace(/\s+$/, '');
    const b = lines.indexOf(lastOut.to);
    if (b < 0) return '';
    const head = b > a ? join(a, b) : '', tail = text(lastOut.to.slice(0, lastOut.col));
    return (head + (head && tail && !lines[b].soft ? '\n' : '') + tail).replace(/\s+$/, '');
  }

  function clear() {
    lines = [mk()]; row = 0; col = 0; base = 0; pending = ''; flags = defaultFlags(); style = null;
    region = null; saved = null; promptLine = lines[0]; outStart = null; lastOut = null;
    if (alt) alt.clear();
  }

  return {
    write,
    runs,
    clear,
    /** Forget everything a dead connection left behind (modes, a full-screen program) but keep the text. */
    reset() {
      alt = null; modes = defaultModes(); acs = false; pending = ''; flags = defaultFlags(); style = null; region = null; saved = null; outStart = null;
      row = lines.length - 1; col = lines[row].length; promptLine = lines[row];
    },
    resize(c, r) {
      const grew = r > rows;
      cols = c; rows = r; region = null;
      if (grew) base = Math.max(0, Math.min(base, lines.length - rows)); else follow();
      if (alt) alt.resize(c, r);
    },
    get modes() { return modes; },
    get fullscreen() { return alt !== null; },
    /** Rows from the prompt to the cursor, and from the cursor to the end of the text. */
    get promptSpan() { return { above: modes.bracketed ? Math.max(0, row - promptRow()) : 0, below: lines.length - 1 - row }; },
    arrowsTo,
    lastOutput,
    text: () => (alt ? alt.text() : join(0, lines.length)),
    snapshot
  };
}

// ── terminal geometry (pure) ──
export const DEFAULT_CELL = { w: 7.8, h: 19.5 }; // 13px mono at line-height 1.5, used until the DOM can be measured

/** Character cell from the bounding box of a block of `chars` columns by `lines` lines; null if it is not usable. */
export function cellFromRect(rect, chars, lines) {
  if (!rect || !(chars > 0) || !(lines > 0)) return null;
  const w = rect.width / chars, h = rect.height / lines;
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? { w, h } : null;
}

/** Columns/rows that fit a client box once padding is removed (never fewer than 20x6). */
export function gridSize(width, height, cell, pad = { x: 40, y: 30 }) {
  const c = cell || DEFAULT_CELL;
  const cols = Math.floor((width - pad.x) / c.w), rows = Math.floor((height - pad.y) / c.h);
  return { cols: Math.max(20, Number.isFinite(cols) ? cols : 0), rows: Math.max(6, Number.isFinite(rows) ? rows : 0) };
}

const KEYS = {
  Enter: '\r', Backspace: '\x7f', Tab: '\t', Escape: '\x1b',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~'
};

// xterm modifier parameter: 1 + shift(1) + alt(2) + ctrl(4)
const modParam = e => 1 + (e.shiftKey ? 1 : 0) + (e.altKey ? 2 : 0) + (e.ctrlKey ? 4 : 0);
const MODIFIABLE = {
  ArrowUp: ['1', 'A'], ArrowDown: ['1', 'B'], ArrowRight: ['1', 'C'], ArrowLeft: ['1', 'D'],
  Home: ['1', 'H'], End: ['1', 'F'], Delete: ['3', '~'], PageUp: ['5', '~'], PageDown: ['6', '~']
};

export function keyToSeq(e, { hasSelection = false, fullscreen = false } = {}) {
  const k = e.key;
  const lower = k.length === 1 ? k.toLowerCase() : k;
  if (e.metaKey) return null;                                   // Cmd shortcuts belong to the browser
  if (e.ctrlKey && lower === 'c' && hasSelection) return null;  // copy
  if (e.ctrlKey && lower === 'v') return null;                  // paste → handled by paste event
  if (k === 'Escape' && fullscreen) return null;                // exits fullscreen instead
  const m = modParam(e);
  if (m > 1 && Object.hasOwn(MODIFIABLE, k)) {
    const [num, fin] = MODIFIABLE[k];
    return '\x1b[' + num + ';' + m + fin;
  }
  if (KEYS[k]) return KEYS[k];
  if (e.altKey) return null;
  if (e.ctrlKey && k.length === 1) {
    const c = k.toUpperCase().charCodeAt(0);
    return c >= 64 && c <= 95 ? String.fromCharCode(c - 64) : null;
  }
  return [...k].length === 1 ? k : null; // one code point (astral emoji have length 2)
}

export const encodeInput = (s, tty) => (tty ? '0' + s : s);
export const resizeMessage = (cols, rows) => '1' + JSON.stringify({ columns: cols, rows });
export const handshake = (token, cols, rows) => JSON.stringify({ AuthToken: token, columns: cols, rows });

export function decodeFrame(data, tty, decoder) {
  if (typeof data === 'string') return data;
  const buf = new Uint8Array(data);
  if (!tty) return decoder.decode(buf, { stream: true });
  if (buf[0] !== 0x30) return null; // '0' = output; '1' title, '2' prefs → ignored
  return decoder.decode(buf.subarray(1), { stream: true });
}

// ── on-screen key bar (touch screens have no Esc, Tab, Ctrl or arrows) ──
export const KEYBAR = [
  { key: 'Escape', label: 'Esc', name: 'Escape' },
  { key: 'Tab', label: 'Tab', name: 'Tab' },
  { key: 'Control', label: 'Ctrl', name: 'Control (applies to the next key)' },
  { key: 'ArrowLeft', label: '←', name: 'Left arrow' },
  { key: 'ArrowUp', label: '↑', name: 'Up arrow' },
  { key: 'ArrowDown', label: '↓', name: 'Down arrow' },
  { key: 'ArrowRight', label: '→', name: 'Right arrow' },
  { key: 'Backspace', label: '⌫', name: 'Backspace' },
  { key: 'Interrupt', label: '^C', name: 'Control C, stop the running command', seq: '\x03' },
  { key: '|', label: '|', name: 'Pipe', seq: '|' },
  { key: '/', label: '/', name: 'Slash', seq: '/' },
  { key: '-', label: '-', name: 'Dash', seq: '-' },
  { key: '~', label: '~', name: 'Tilde', seq: '~' },
  { key: 'Home', label: 'Home', name: 'Home, start of the line' },
  { key: 'End', label: 'End', name: 'End of the line' }
];
/** Keys that repeat while held. */
export const REPEATS = new Set(['ArrowLeft', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'Backspace']);

/** Bytes a key-bar key sends: the physical key's sequence (Esc too, even in fullscreen). Control latches instead → null. */
export function keyBarSeq(key) {
  const k = KEYBAR.find(x => x.key === key);
  return !k || key === 'Control' ? null : k.seq ?? KEYS[key];
}

/** Arrow, Home and End keys in the form the running program asked for. */
export const cursorKey = (seq, appCursor) => (appCursor ? seq.replace(/^\x1b\[([A-DHF])$/, '\x1bO$1') : seq);

/**
 * Pasted text as input. Control characters are dropped (so the text cannot end the paste early or press keys);
 * when the program supports it the text is wrapped, so several lines wait for Enter instead of running.
 */
export function pasteSeq(text, bracketed) {
  const t = String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').replace(/\n/g, '\r');
  return bracketed && t ? '\x1b[200~' + t + '\x1b[201~' : t;
}

const mouse = (button, col, row, sgr, release) => {
  if (sgr) return '\x1b[<' + button + ';' + (col + 1) + ';' + (row + 1) + (release ? 'm' : 'M');
  if (col > 222 || row > 222) return ''; // the old encoding has one byte per coordinate
  return '\x1b[M' + String.fromCharCode(32 + (release ? 3 : button), 33 + col, 33 + row);
};
/** A left click, or one wheel step (dir < 0 = up), at a zero-based cell. */
export const clickSeq = (col, row, sgr) => mouse(0, col, row, sgr, false) + mouse(0, col, row, sgr, true);
export const wheelSeq = (dir, col, row, sgr) => mouse(dir < 0 ? 64 : 65, col, row, sgr, false);

/** Zero-based cell under a point, given the box of the first cell. */
export const cellAt = (x, y, origin, cell, cols, rows) => ({
  col: Math.min(cols - 1, Math.max(0, Math.floor((x - origin.x) / cell.w))),
  row: Math.min(rows - 1, Math.max(0, Math.floor((y - origin.y) / cell.h)))
});

/** What a latched Ctrl makes of the next input: a control code, or the xterm Ctrl form of a cursor/edit key. */
export function ctrlSeq(seq) {
  const s = String(seq);
  let m = /^\x1b\[([A-DHF])$/.exec(s);
  if (m) return '\x1b[1;5' + m[1];
  m = /^\x1b\[(\d+)~$/.exec(s);
  if (m) return '\x1b[' + m[1] + ';5~';
  if (!s) return s;
  const ch = s[0], rest = s.slice(1);
  if (ch === ' ') return '\x00' + rest;
  if (ch === '?') return '\x7f' + rest;
  const c = ch.toUpperCase().charCodeAt(0);
  return c >= 64 && c <= 95 ? String.fromCharCode(c - 64) + rest : s;
}
