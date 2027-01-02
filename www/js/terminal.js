// Terminal panel: ttyd over WebSocket, in-terminal login, line-mode rendering.
import { COLORS } from './format.js';
import { h } from './dom.js';
import { copyText } from './copy.js';
import { createReconnect } from './reconnect.js';
import { createVt, runAttrs, keyToSeq, KEYBAR, REPEATS, keyBarSeq, cursorKey, pasteSeq, clickSeq, wheelSeq, cellAt, ctrlSeq, encodeInput, decodeFrame, resizeMessage, handshake, cellFromRect, gridSize, DEFAULT_CELL } from './vt.js';

const STATUS = {
  connecting: { color: COLORS.warn, label: 'connecting' },
  connected: { color: COLORS.healthy, label: 'connected' },
  waiting: { color: COLORS.warn, label: 'reconnecting' },
  dead: { color: COLORS.unknown, label: 'disconnected' },
  auth: { color: COLORS.crit, label: 'locked' }
};
// ttyd runs without -c: /term/token answers at once with {"token":""}; the login happens inside the terminal.
const TOKEN_TIMEOUT_MS = 10_000, WS_TIMEOUT_MS = 15_000;
const STYLED_LINES = 500, SPREAD_MAX = 10_000; // older scrollback paints as plain text, keeping the span count bounded
// Hidden-input sentinel (zero-width space) and the edits a soft keyboard reports without text.
const SENTINEL = '\u200b';
// Touch screens: the field rests as blanks around the caret instead, so that sliding on the space bar (which only
// moves the caret of the focused field) has something to move through. Each step becomes an arrow key.
const BLANK = '\u00a0';
const BLANK_W = 9.6;         // px per blank, 16 px mono: as many as fit, so the field never has to scroll
const SLIDE_LEAP = 15;       // a longer jump in one event is the browser placing the caret, not a finger
const SLIDE_ROOM = 8;        // blanks left at an edge before the caret is centred again
const SLIDE_IDLE_MS = 400, TOUCH_SETTLE_MS = 500;
const INPUT_EDITS = {
  insertLineBreak: '\r', insertParagraph: '\r',
  deleteContentBackward: '\x7f', deleteWordBackward: '\x17', deleteSoftLineBackward: '\x15', deleteHardLineBackward: '\x15',
  deleteContentForward: '\x1b[3~'
};
const REPEAT_AFTER_MS = 400, REPEAT_EVERY_MS = 60;
const TAP_SLOP = 10;       // px a finger may wander and still be a tap
const ROWS_PER_WHEEL = 2;  // rows of swipe per wheel step sent to a program (they scroll 1 to 3 lines a step)
const KEYBOARD_MIN = 80;   // px of window the keyboard must cover before the layout reacts (browser bars are smaller)
const AUTH_REASON = 'Not authorised — the terminal session was refused. Reload the page and sign in again.';

export function mountTerminal({ onState = () => {} } = {}) {
  const $ = id => document.getElementById(id);
  const out = $('term-out'), shell = $('term-shell'), panel = $('term-panel'), scrim = $('term-scrim');
  let mark = ''; // the last dash-* marker: what the login program says happened (ready, plain, exit, taken, closed)
  const vt = createVt({ onMark: word => { if (word === 'replay') vt.clear(); else mark = word; } });
  const cursor = h('span', { class: 'term-cursor' });
  let opened = false;      // a connection has worked since the page loaded
  let wantKeyboard = false; // the on-screen keyboard was up, so bring it back after a reconnect
  let ws = null, tty = true, decoder = null, status = 'dead', fullscreen = false;
  let gen = 0; // bumped by every connect() and close(); async continuations and socket handlers bail when it moves on

  const setSession = label => { $('term-session').textContent = typeof label === 'string' && label ? label : '—'; };
  setSession(null);

  function setStatus(s, reason = '') {
    status = s;
    $('term-dot').style.background = STATUS[s].color;
    $('term-label').textContent = STATUS[s].label;
    $('term-label').style.color = STATUS[s].color;
    $('term-overlay').hidden = s !== 'dead' && s !== 'auth';
    $('term-reconnect').disabled = s === 'connecting';
    $('term-overlay').querySelector('.term-ov-title').textContent = s === 'auth' ? 'Terminal locked' : 'Session ended';
    $('term-overlay-reason').textContent = reason;
    onState(STATUS[s].label);
  }

  // One run of same-style cells → a text node, or a span whose classes and inline colours come from runAttrs.
  // Colours are set as style properties (never a parsed style string), and text only ever via text nodes.
  function node(r) {
    if (!r.style) return document.createTextNode(r.text);
    const a = runAttrs(r.style);
    const style = {};
    if (a.color) style.color = a.color;
    if (a.background) style.backgroundColor = a.background;
    return h('span', { class: a.className || null, style }, r.text);
  }

  // Builds every node first, then swaps them in with no layout reads in between (one relayout per frame).
  // Pathological output (every cell a new colour) can exceed engines' argument limits (Safari: 65536),
  // so a huge list is appended node by node instead of spread.
  const jump = $('term-jump');
  const nearBottom = () => out.scrollHeight - out.scrollTop - out.clientHeight < 40;
  let pinned = true; // following the newest output; false once the user scrolled up
  function toBottom() { out.scrollTop = out.scrollHeight; pinned = true; showJump(); }
  function showJump(fresh = false) {
    if (!jump) return;
    jump.hidden = pinned || vt.fullscreen;
    jump.classList.toggle('fresh', !jump.hidden && (fresh || jump.classList.contains('fresh')));
  }
  out.addEventListener('scroll', () => { pinned = vt.fullscreen || !(out.scrollHeight - out.scrollTop - out.clientHeight >= 40); showJump(); });

  let wasFull = false;
  function paint(fresh = false) {
    const full = vt.fullscreen;
    if (full !== wasFull) { wasFull = full; shell.classList.toggle('full', full); pinned = true; }
    cursor.hidden = !vt.modes.cursorVisible;
    const atBottom = pinned || nearBottom();
    const { before, after } = vt.runs({ styledLines: STYLED_LINES });
    const nodes = [...before.map(node), cursor, ...after.map(node)];
    if (nodes.length <= SPREAD_MAX) out.replaceChildren(...nodes);
    else { out.replaceChildren(); for (const n of nodes) out.appendChild(n); }
    if (full) out.scrollTop = 0;
    else if (atBottom) out.scrollTop = out.scrollHeight;
    showJump(fresh);
    placeInput();
  }

  // Paint at most once per animation frame, however many WS messages arrive.
  let paintQueued = false;
  function schedulePaint() {
    if (paintQueued) return;
    paintQueued = true;
    requestAnimationFrame(() => { paintQueued = false; paint(true); });
  }

  const input = $('term-input');
  const coarse = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  // Touch screens: lay the hidden text box over what is being typed (or the whole screen of a full-screen program),
  // so holding a finger there brings up the phone's own Paste menu. Everything else stays selectable.
  function placeInput() {
    if (!input || !coarse() || typeof cursor.getBoundingClientRect !== 'function') return;
    const box = $('term-body').getBoundingClientRect();
    let top = 0, bottom = box.height;
    if (!vt.fullscreen) {
      const c = cursor.getBoundingClientRect(), mid = c.top + c.height / 2 - box.top, { above, below } = vt.promptSpan;
      top = Math.max(0, mid - cell.h / 2 - above * cell.h);
      bottom = Math.min(box.height, mid + cell.h / 2 + below * cell.h);
    }
    const on = status === 'connected' && bottom > top;
    Object.assign(input.style, { top: top + 'px', height: Math.max(1, bottom - top) + 'px', width: on ? '100%' : '1px', pointerEvents: on ? 'auto' : 'none' });
  }
  out.addEventListener('scroll', placeInput);

  // The on-screen keyboard covers the page instead of resizing it, so shrink the terminal to what is still visible.
  const vv = globalThis.visualViewport;
  function fitKeyboard() {
    if (!vv) return;
    const covered = window.innerHeight - vv.height - vv.offsetTop;
    const up = coarse() && window.innerHeight - vv.height > KEYBOARD_MIN && document.activeElement === input;
    shell.classList.toggle('kb', up);
    panel.style.top = up && fullscreen ? vv.offsetTop + 'px' : '';
    panel.style.bottom = up && fullscreen ? Math.max(0, covered) + 'px' : '';
    panel.style.maxHeight = up && !fullscreen ? Math.max(160, vv.height - 12) + 'px' : '';
    if (up && !fullscreen) {
      const r = panel.getBoundingClientRect(), low = r.bottom - (vv.offsetTop + vv.height) + 6, high = r.top - vv.offsetTop - 6;
      if (low > 0) window.scrollBy(0, low); else if (high < 0) window.scrollBy(0, high);
    }
  }
  if (vv) { vv.addEventListener('resize', fitKeyboard); vv.addEventListener('scroll', () => { if (fullscreen) fitKeyboard(); }); }

  // Character cell measured from a hidden block set in the terminal's own font (re-measured on fonts.ready and resize).
  const MEASURE_CHARS = 40, MEASURE_LINES = 2;
  const ruler = h('pre', { class: 'term-out', 'aria-hidden': 'true', style: {
    position: 'absolute', visibility: 'hidden', pointerEvents: 'none', height: 'auto', width: 'auto', padding: '0', border: '0', overflow: 'hidden', whiteSpace: 'pre', scrollbarGutter: 'auto'
  } }, ('M'.repeat(MEASURE_CHARS) + '\n').repeat(MEASURE_LINES - 1) + 'M'.repeat(MEASURE_CHARS));
  $('term-body').appendChild(ruler);
  let cell = DEFAULT_CELL;
  function measure() {
    if (typeof ruler.getBoundingClientRect !== 'function') return;
    cell = cellFromRect(ruler.getBoundingClientRect(), MEASURE_CHARS, MEASURE_LINES) || cell; // hidden panel → keep the last good cell
  }
  function padding() {
    if (typeof getComputedStyle !== 'function') return undefined;
    const cs = getComputedStyle(out);
    const f = k => parseFloat(cs[k]) || 0;
    const pad = { x: f('paddingLeft') + f('paddingRight'), y: f('paddingTop') + f('paddingBottom') };
    return pad.x || pad.y ? pad : undefined;
  }
  const size = () => gridSize(out.clientWidth, out.clientHeight, cell, padding());
  function syncSize() { const s = size(); vt.resize(s.cols, s.rows); return s; }

  function send(s) { if (ws && ws.readyState === WebSocket.OPEN) ws.send(encodeInput(s, tty)); }

  // The size the shell was last told (handshake or resize); a resize is only sent when it changes.
  let sentSize = '';
  function notifyResize() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !tty) return;
    const { cols, rows } = size();
    if (cols + 'x' + rows === sentSize) return;
    vt.resize(cols, rows);
    sentSize = cols + 'x' + rows;
    ws.send(resizeMessage(cols, rows));
  }

  function stopRepeat() { clearTimeout(holdTimer); clearInterval(repeatTimer); }

  function close() {
    gen++; // invalidates every in-flight connect() and every handler of the old socket
    if (!ws) return;
    const old = ws;
    ws = null;
    try { old.close(); } catch { /* already closed */ }
  }

  const retry = createReconnect({
    connect: () => { // keep what is on screen; the old connection's modes do not apply to the new one
      vt.reset();
      if (!/(^|\n)$/.test(vt.text())) vt.write('\r\n'); // one line break, however many tries it takes
      paint(); connect();
    },
    visible: () => !document.hidden,
    setT: (f, ms) => setTimeout(f, ms), clearT: t => clearTimeout(t)
  });
  function lost(reason) { retry.lost(); setStatus('waiting', reason); }

  async function connect() {
    close();
    mark = '';
    const my = gen;
    const stale = () => my !== gen;
    setStatus('connecting');
    let token = '';
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const abortTimer = setTimeout(() => ctrl && ctrl.abort(), TOKEN_TIMEOUT_MS);
    try {
      const r = await fetch('/term/token', { credentials: 'same-origin', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (stale()) return;
      if (r.status === 401 || r.status === 403) { retry.stop(); setStatus('auth', AUTH_REASON); return; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const body = await r.json();
      if (stale()) return;
      token = body.token || '';
    } catch (e) {
      if (stale()) return;
      const reason = 'Could not reach the terminal service at /term/ (' + (e.name === 'AbortError' ? 'timed out' : e.message) + '). On the server: systemctl status ttyd-dash';
      if (opened) lost(reason); else { retry.idle(); setStatus('dead', reason); } // never worked since the page loaded: show why
      return;
    } finally {
      clearTimeout(abortTimer);
    }
    const sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/term/ws', ['tty']);
    sock.binaryType = 'arraybuffer';
    ws = sock;
    decoder = new TextDecoder();
    const wsTimer = setTimeout(() => { if (!stale() && status === 'connecting') { try { sock.close(); } catch { /* ignore */ } } }, WS_TIMEOUT_MS);
    // A handler from a superseded connect() closes its own socket and does nothing else.
    const dead = () => { if (!stale()) return false; clearTimeout(wsTimer); try { sock.close(); } catch { /* ignore */ } return true; };
    sock.onopen = () => {
      if (dead()) return;
      clearTimeout(wsTimer);
      tty = sock.protocol === 'tty';
      const { cols, rows } = syncSize();
      opened = true;
      if (tty) { sock.send(handshake(token, cols, rows)); sentSize = cols + 'x' + rows; }
      setStatus('connected');
      if (!coarse()) out.focus({ preventScroll: true });
      else if (wantKeyboard && input) input.focus({ preventScroll: true });
    };
    sock.onmessage = ev => {
      if (dead() || ws !== sock) return;
      const text = decodeFrame(ev.data, tty, decoder);
      if (text != null) { retry.opened(); vt.write(text); schedulePaint(); }
    };
    sock.onclose = ev => {
      clearTimeout(wsTimer);
      if (stale() || ws !== sock) return;
      ws = null;
      stopRepeat();
      if (ev.code === 1008) { retry.stop(); setStatus('auth', AUTH_REASON); }
      else if (mark === 'exit') { retry.stop(); setStatus('dead', 'You closed this session.'); }
      else if (mark === 'taken') { retry.stop(); setStatus('dead', 'This session is open on another device. Reconnect to move it back here.'); }
      else if (ev.wasClean && mark === 'plain') { retry.stop(); setStatus('dead', 'This session has ended.'); }
      else if (mark === 'closed' || ev.wasClean) { retry.idle(); setStatus('dead', 'The login was not completed.'); } // ttyd itself never closes cleanly
      else lost('Lost connection to the terminal. Check that ttyd-dash is running and Tailscale is connected.');
    };
  }

  function setFullscreen(on) {
    fullscreen = on;
    shell.classList.toggle('fs', on);
    scrim.hidden = !on;
    fitKeyboard();
    requestAnimationFrame(() => { notifyResize(); paint(); });
  }

  // input. A latched on-screen Ctrl turns the next key, from any source, into its Ctrl form.
  const keys = $('term-keys');
  let latched = false;
  const ctrlBtn = () => keys && Array.from(keys.childNodes).find(b => b.dataset && b.dataset.key === 'Control');
  function setLatch(on) {
    latched = on;
    const b = ctrlBtn();
    if (b) b.setAttribute('aria-pressed', String(on));
  }
  function sendKey(seq) {
    if (latched) { seq = ctrlSeq(seq); setLatch(false); }
    send(cursorKey(seq, vt.modes.appCursor));
    if (!pinned) toBottom(); // typing brings the prompt back into view
  }
  function paste(text) {
    const seq = pasteSeq(text, vt.modes.bracketed);
    if (status !== 'connected' || !seq) return;
    send(seq);
    if (!pinned) toBottom();
  }
  function onKeydown(e) { // → true when the key was sent
    if (status !== 'connected') return false;
    if (e.isComposing || e.keyCode === 229) return false; // the IME owns this key; its result arrives as input/composition events
    const seq = keyToSeq(e, { hasSelection: String(getSelection()).trim() !== '', fullscreen: fullscreen && !vt.fullscreen }) // Esc belongs to vim while it runs;
    if (seq == null) return false;
    e.preventDefault();
    sendKey(seq);
    return true;
  }
  out.addEventListener('keydown', onKeydown);

  // Touch screens: a <pre> cannot raise the soft keyboard, so a tap on the output focuses a hidden textarea.
  // Its keydowns go through keyToSeq like the <pre>'s; text the keyboard produces (Android reports most keys as
  // 'Unidentified'/229) arrives as input events. The textarea holds only SENTINEL (or blanks) between events: typed text is
  // sent and removed at once (a password typed at the login prompt never stays there), and Backspace on an
  // "empty" line still has a character to delete, so the keyboard raises deleteContentBackward → DEL.
  // IME composition (Gboard composes whole words) is held until compositionend and then sent once.
  if (input) {
    let composing = false, keySent = false;
    let rest = SENTINEL, home = 1;        // what the field holds between events, and where its caret belongs
    let caret = 1, before = null;         // last caret seen (null: unknown), and where it was before being centred
    let touchedAt = -Infinity, touching = false, centreTimer = null;
    const centre = () => {
      clearTimeout(centreTimer);
      caret = home; before = null;
      if (typeof input.setSelectionRange === 'function') input.setSelectionRange(home, home);
    };
    const reset = () => {
      if (coarse()) {
        home = Math.max(10, Math.floor(($('term-body').clientWidth || 390) / BLANK_W / 2) - 1);
        rest = BLANK.repeat(home * 2);
      } else { rest = SENTINEL; home = 1; }
      input.value = rest;
      centre();
    };
    const typed = () => input.value.split(SENTINEL).join('').replace(/^\u00a0+|\u00a0+$/g, '');

    // The caret moved and nothing was typed. A finger on the page moves it too (tap, hold): that only sets the new start.
    const slid = () => {
      if (document.activeElement !== input || composing || rest === SENTINEL || input.value !== rest) return;
      const at = input.selectionStart;
      if (at !== input.selectionEnd) { caret = null; return; } // a selection, not a caret
      if (at === caret) return;
      // Centred while the finger was still down: the phone carries on from the old place, so measure from there.
      const from = before !== null && Math.abs(at - before) < Math.abs(at - caret) ? before : caret;
      caret = at; before = null;
      clearTimeout(centreTimer);
      if (from === null || touching || Date.now() - touchedAt < TOUCH_SETTLE_MS) return;
      if (Math.min(at, rest.length - at) < SLIDE_ROOM) {
        centreTimer = setTimeout(() => { const old = caret; if (input.value === rest && !composing) { centre(); before = old; } }, SLIDE_IDLE_MS);
      }
      const d = at - from;
      if (!d || Math.abs(d) > SLIDE_LEAP || status !== 'connected') return;
      if (!vt.modes.bracketed && !vt.fullscreen) return; // a login or a running command would take arrows as text
      send(cursorKey(d < 0 ? '\x1b[D' : '\x1b[C', vt.modes.appCursor).repeat(Math.abs(d)));
      if (!pinned) toBottom();
    };
    if (typeof document.addEventListener === 'function') document.addEventListener('selectionchange', slid);
    input.addEventListener('selectionchange', slid); // newer browsers report a field's caret on the field
    const touch = on => () => { touching = on; touchedAt = Date.now(); };
    $('term-body').addEventListener('touchstart', touch(true), { passive: true });
    for (const t of ['touchend', 'touchcancel']) $('term-body').addEventListener(t, touch(false));
    const flush = () => { // send whatever text the field holds besides its resting content
      const text = typed().replace(/\r?\n/g, '\r');
      reset();
      if (status !== 'connected' || !text) return;
      if (text.length > 1 && text.includes('\r')) paste(text); // a keyboard's clipboard button inserts text like typing
      else sendKey(text);
    };
    input.addEventListener('keydown', e => { keySent = onKeydown(e); });
    input.addEventListener('keyup', () => { keySent = false; });
    input.addEventListener('blur', () => { keySent = false; composing = false; if (!document.hidden && status === 'connected') wantKeyboard = false; reset(); fitKeyboard(); });
    input.addEventListener('focus', () => { wantKeyboard = true; reset(); fitKeyboard(); });
    input.addEventListener('paste', e => {
      const t = e.clipboardData && e.clipboardData.getData('text');
      if (!t) return; // no data in the event: the text arrives as an input event instead
      e.preventDefault();
      paste(t);
    });
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; flush(); });
    input.addEventListener('input', e => {
      if (composing || e.isComposing || e.inputType === 'insertCompositionText') return;
      if (keySent) { keySent = false; reset(); return; } // the keydown already sent it (Android applies the edit anyway)
      if (e.inputType === 'insertFromPaste') { const t = typed(); reset(); paste(t); return; }
      const seq = INPUT_EDITS[e.inputType];
      if (seq !== undefined) {
        reset();
        if (status === 'connected' && seq) sendKey(seq);
        return;
      }
      flush();
    });
    reset();
  }
  const body = $('term-body');

  // ── taps, clicks and scrolling ──
  const touchLike = e => (e.pointerType ? e.pointerType !== 'mouse' : coarse());
  function origin() { // where the first cell of the text box is drawn
    const r = out.getBoundingClientRect(), cs = typeof getComputedStyle === 'function' ? getComputedStyle(out) : {};
    return { x: r.left + (parseFloat(cs.paddingLeft) || 0), y: r.top + (parseFloat(cs.paddingTop) || 0) - out.scrollTop };
  }
  const gridCell = e => { const { cols, rows } = size(); return cellAt(e.clientX, e.clientY, origin(), cell, cols, rows); };

  body.addEventListener('click', e => {
    if (String(getSelection()).trim()) return; // a drag or hold that selected text is not a tap
    if (e.target && e.target.closest && e.target.closest('button')) return;
    const touch = touchLike(e);
    if (status === 'connected' && typeof e.clientX === 'number') {
      if (vt.fullscreen) {
        if (vt.modes.mouse) { const c = gridCell(e); send(clickSeq(c.col, c.row, vt.modes.sgrMouse)); }
      } else if (touch && typeof cursor.getBoundingClientRect === 'function') {
        const c = cursor.getBoundingClientRect(), o = origin();
        const keys = vt.arrowsTo(Math.floor((e.clientY - (c.top + c.height / 2 - cell.h / 2)) / cell.h), Math.max(0, Math.floor((e.clientX - o.x) / cell.w)));
        if (keys) send(keys);
      }
    }
    if (input && touch) input.focus({ preventScroll: true });
  });

  // Scrolling inside a full-screen program: wheel steps if it asked for the mouse, otherwise arrow keys.
  let owed = 0; // fractions of a row not sent yet
  function scrollProgram(rows, at) {
    if (status !== 'connected') return;
    const step = vt.modes.mouse ? ROWS_PER_WHEEL : 1;
    owed += rows;
    const n = Math.trunc(owed / step);
    if (!n) return;
    owed -= n * step;
    const c = vt.modes.mouse ? gridCell(at) : null;
    const one = c ? wheelSeq(n, c.col, c.row, vt.modes.sgrMouse) : cursorKey(n < 0 ? '\x1b[A' : '\x1b[B', vt.modes.appCursor);
    send(one.repeat(Math.min(50, Math.abs(n))));
  }
  body.addEventListener('wheel', e => {
    if (!vt.fullscreen || e.ctrlKey) return; // the normal output scrolls by itself
    e.preventDefault();
    scrollProgram(e.deltaMode === 1 ? e.deltaY : e.deltaMode === 2 ? e.deltaY * size().rows : e.deltaY / cell.h, e);
  }, { passive: false });

  // Fingers: the browser scrolls the output itself. A program's screen and the hidden text box over the prompt are
  // not scrollable, so swipes that start there are followed by hand, gliding on after the finger lifts.
  let swipe = null, glide = 0;
  const scrollBy = (px, at) => { if (vt.fullscreen) scrollProgram(px / cell.h, at); else out.scrollTop += px; };
  body.addEventListener('touchstart', e => {
    glide++; // a touch stops a glide
    const t = e.touches[0];
    swipe = e.touches.length === 1 && (vt.fullscreen || e.target === input)
      ? { x: t.clientX, y: t.clientY, y0: t.clientY, v: 0, at: e.timeStamp, moved: false } : null;
    owed = 0;
  }, { passive: true });
  body.addEventListener('touchmove', e => {
    if (!swipe) return;
    const t = e.touches[0];
    if (!swipe.moved && Math.abs(t.clientY - swipe.y0) < TAP_SLOP) return;
    swipe.moved = true;
    if (e.cancelable) e.preventDefault(); // not a tap, and the page stays still
    const d = swipe.y - t.clientY, dt = Math.max(1, e.timeStamp - swipe.at);
    swipe.v = 0.7 * (d / dt) + 0.3 * swipe.v;
    swipe.y = t.clientY; swipe.at = e.timeStamp;
    scrollBy(d, { clientX: t.clientX, clientY: t.clientY });
  }, { passive: false });
  const endSwipe = e => {
    const s = swipe;
    swipe = null;
    if (!s || !s.moved || e.type === 'touchcancel' || e.timeStamp - s.at > 60) return;
    const my = ++glide, at = { clientX: s.x, clientY: s.y };
    let v = s.v, then = e.timeStamp;
    const frame = now => {
      if (my !== glide || Math.abs(v) < 0.03) return;
      const dt = Math.min(50, Math.max(0, now - then));
      then = now;
      scrollBy(v * dt, at);
      v *= Math.exp(-dt / 325);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  };
  body.addEventListener('touchend', endSwipe);
  body.addEventListener('touchcancel', endSwipe);

  if (jump) {
    jump.addEventListener('pointerdown', e => e.preventDefault()); // keep the keyboard up
    jump.addEventListener('click', () => toBottom());
  }

  function pressKey(key) {
    if (key === 'Control') setLatch(!latched);
    else if (status === 'connected') sendKey(keyBarSeq(key));
  }
  let repeated = false, holdTimer = null, repeatTimer = null;
  function startRepeat(key) {
    stopRepeat();
    repeated = false;
    holdTimer = setTimeout(() => {
      repeated = true;
      pressKey(key);
      repeatTimer = setInterval(() => { if (status === 'connected' && !document.hidden) pressKey(key); else stopRepeat(); }, REPEAT_EVERY_MS);
    }, REPEAT_AFTER_MS);
  }

  // On-screen key bar (shown by CSS under pointer: coarse). Its buttons never take focus, so the
  // soft keyboard stays up and keystrokes keep going to the terminal.
  if (keys) {
    const noFocus = e => e.preventDefault();
    keys.addEventListener('pointerdown', noFocus);
    keys.addEventListener('mousedown', noFocus);
    keys.replaceChildren(...KEYBAR.map(k => h('button', {
      class: 'term-key mono', type: 'button', 'aria-label': k.name, dataset: { key: k.key },
      'aria-pressed': k.key === 'Control' ? 'false' : null,
      onclick: () => {
        if (repeated) { repeated = false; return; } // the hold already sent it
        pressKey(k.key);
      },
      onpointerdown: () => { if (REPEATS.has(k.key)) startRepeat(k.key); else repeated = false; },
      onpointerup: stopRepeat, onpointerleave: stopRepeat, onpointercancel: stopRepeat,
      oncontextmenu: e => e.preventDefault()
    }, k.label)));
  }
  out.addEventListener('paste', e => {
    if (status !== 'connected') return;
    e.preventDefault();
    paste(e.clipboardData.getData('text'));
  });
  body.addEventListener('mousedown', e => { if (e.target !== input && !coarse()) out.focus({ preventScroll: true }); });

  // header buttons
  const reconnect = () => { retry.stop(); vt.reset(); vt.clear(); paint(); connect(); };
  $('term-reconnect').addEventListener('click', reconnect);
  $('term-overlay-btn').addEventListener('click', reconnect);
  $('term-clear').addEventListener('click', () => {
    vt.clear(); paint();
    if (status === 'connected') send('\x0c'); // Ctrl+L: shell redraws its prompt
  });
  const copyBtn = $('term-copy');
  let copyTimer = null;
  if (copyBtn) copyBtn.addEventListener('click', async () => {
    const text = vt.lastOutput();
    const ok = await copyText(text);
    const note = $('term-note');
    note.textContent = ok ? 'Copied the last output' : text ? 'Could not copy. Hold the text to select it.' : 'No output to copy yet';
    note.hidden = false;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { note.hidden = true; }, 2000);
  });
  $('term-fs').addEventListener('click', () => setFullscreen(!fullscreen));
  scrim.addEventListener('click', () => setFullscreen(false));
  window.addEventListener('keydown', e => { if (e.key === 'Escape' && fullscreen && !vt.fullscreen) setFullscreen(false); });

  // drag-to-resize (pointer events so touch works too)
  const grab = $('term-grab');
  grab.addEventListener('pointerdown', e => {
    if (fullscreen) return;
    e.preventDefault();
    grab.setPointerCapture(e.pointerId);
    const y0 = e.clientY, h0 = panel.getBoundingClientRect().height;
    const move = ev => { panel.style.height = Math.max(180, Math.min(900, h0 + ev.clientY - y0)) + 'px'; };
    const up = () => {
      grab.removeEventListener('pointermove', move);
      grab.removeEventListener('pointerup', up);
      notifyResize();
    };
    grab.addEventListener('pointermove', move);
    grab.addEventListener('pointerup', up);
  });
  let resizeTimer = null;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { measure(); notifyResize(); }, 200); });
  if (globalThis.document.fonts && globalThis.document.fonts.ready) globalThis.document.fonts.ready.then(() => { measure(); notifyResize(); }).catch(() => {});

  // Any change of the output box (panel layout, fullscreen, a soft keyboard) re-sends the size, so a
  // right-aligned prompt never wraps because the shell still has the old column count.
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { notifyResize(); if (pinned && !vt.fullscreen) out.scrollTop = out.scrollHeight; placeInput(); }).observe(out);

  // Phones drop the connection when the page is in the background: come back as soon as it is shown again.
  if (typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) { stopRepeat(); retry.hidden(); } else retry.resume(); });
  }
  window.addEventListener('online', () => retry.resume());
  window.addEventListener('pageshow', () => retry.resume());

  measure();
  syncSize();
  paint();
  connect();
  return { setSession };
}
