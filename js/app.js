// UI layer: terminal rendering, input handling, overlays and persistence.
import { Game, MISSIONS } from './game.js';
import { Shell } from './shell.js';
import { initialProcs } from './world.js';

const SAVE_KEY = 'hackterm.v1';
const MAX_NODES = 1500;
const $ = id => document.getElementById(id);
const out = $('out'), term = $('term'), input = $('cmd'), promptEl = $('prompt');

// ---------- storage (always guarded: private mode or blocked storage must not break the app) ----------
// lastRaw is the save as this tab last read or wrote it. Anything else in the storage comes from another tab.
let lastRaw = null, resetting = false, saveError = false, saveWarned = false;
function load() {
  try {
    lastRaw = localStorage.getItem(SAVE_KEY);
    return JSON.parse(lastRaw || 'null');
  } catch { return null; }
}
function save() {
  if (resetting) return;
  try {
    const raw = localStorage.getItem(SAVE_KEY);
    if (raw && raw !== lastRaw) return; // newer progress from another tab: never overwrite it
    const next = JSON.stringify({ shell: sh.serialize(), game: game.s, theme: document.body.dataset.theme, font: fontSize });
    if (next !== raw) localStorage.setItem(SAVE_KEY, next);
    lastRaw = next;
    saveError = saveWarned = false;
  } catch { saveError = true; /* storage unavailable or full */ }
}
function warnUnsaved() {
  if (!saveError || saveWarned) return;
  saveWarned = true;
  print('\x1b[33m[ Not saved: the browser storage is full or blocked. Type backup to keep your progress as a code. ]\x1b[0m\n');
}

const FONT_MIN = 10, FONT_MAX = 20;
let fontSize = null; // null = default size from the stylesheet
function applyFont(px) {
  fontSize = Number.isInteger(px) && px >= FONT_MIN && px <= FONT_MAX ? px : null;
  if (fontSize) document.documentElement.style.setProperty('--term-fs', `${fontSize}px`);
  else document.documentElement.style.removeProperty('--term-fs');
}

let game, sh, damaged = false;
// A part of the save that can't be read is replaced by a new one, so the app always starts.
function useSave(s) {
  damaged = false;
  try { game = new Game(s?.game); game.rank(); } catch { game = new Game(); damaged = true; }
  try { sh = new Shell(s?.shell); } catch { sh = new Shell(); damaged = true; }
  if (damaged) try { localStorage.setItem(`${SAVE_KEY}.damaged`, lastRaw); } catch { /* storage unavailable or full */ }
  sh.game = game;
  sh.write = (text, kind) => {
    if (kind === 'clear') clearScreen();
    else print(text);
  };
  if (s?.theme) document.body.dataset.theme = s.theme;
  applyFont(s?.font);
}
const saved = load();
useSave(saved);

// Two tabs share one save. Before a tab goes on, it takes over what the other one has saved.
function syncTabs() {
  if (busy || resetting) return;
  let raw = null;
  try { raw = localStorage.getItem(SAVE_KEY); } catch { /* storage unavailable */ }
  if (!raw || raw === lastRaw) return;
  const { cwd, pending } = sh;
  useSave(load());
  if (sh.fs.tryLookup(cwd)) sh.cwd = sh.env.PWD = cwd; // each tab keeps its own directory
  sh.pending = pending;
  hist.idx = -1;
  print('\x1b[90m[ Progress from another tab loaded ]\x1b[0m\n');
  updateHud();
  renderPrompt();
  measureCols();
}

// Ask the browser not to evict the save (Safari clears storage of sites unused for a week otherwise).
try { navigator.storage?.persist?.().catch(() => {}); } catch { /* unsupported */ }

// ---------- ANSI -> HTML ----------
const COLORS = { 31: 'red', 32: 'green', 33: 'yellow', 34: 'blue', 35: 'magenta', 36: 'cyan', 90: 'gray', 37: '', 39: '' };
const esc = s => s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
let ansi = { b: false, c: '', inv: false };
function ansiToHtml(text) {
  let html = '';
  const parts = text.split(/\x1b\[([\d;]*)m/);
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      for (const code of (parts[i] || '0').split(';').map(Number)) {
        if (code === 0) ansi = { b: false, c: '', inv: false };
        else if (code === 1) ansi.b = true;
        else if (code === 7) ansi.inv = true;
        else if (code === 22) ansi.b = false;
        else if (code in COLORS) ansi.c = COLORS[code];
      }
      continue;
    }
    if (!parts[i]) continue;
    const cls = [ansi.b && 'b', ansi.c && 'c-' + ansi.c, ansi.inv && 'inv'].filter(Boolean).join(' ');
    html += cls ? `<span class="${cls}">${esc(parts[i])}</span>` : esc(parts[i]);
  }
  return html;
}

// Screen readers get the output of each command through a separate live region,
// so the boot sequence and old output are not read out again.
let spoken = null, announceTimer;
const stripAnsi = t => t.replace(/\x1b\[[\d;]*m/g, '');
function announce(text) {
  // Without frames and bars; of long output the start and the end (a finished mission is at the end).
  const t = stripAnsi(text).replace(/[\u2500-\u259f]+/g, '').trim();
  if (!t) return;
  // Emptied first, otherwise the same output twice in a row is announced only once.
  $('sr').textContent = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => { $('sr').textContent = t.length > 1500 ? `${t.slice(0, 700)} ... ${t.slice(-800)}` : t; }, 60);
}

function print(text, cls) {
  if (!text) return;
  if (spoken !== null && cls !== 'cmdline') spoken += text;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.innerHTML = ansiToHtml(text);
  out.appendChild(span);
  while (out.childNodes.length > MAX_NODES) out.removeChild(out.firstChild);
}
function clearScreen() { out.innerHTML = ''; }
const scrollDown = () => { term.scrollTop = term.scrollHeight; };

// ---------- HUD ----------
function updateHud() {
  const r = game.rank();
  $('rank').textContent = r.name;
  $('xp').textContent = r.next ? `${game.s.xp} / ${r.next} XP` : `${game.s.xp} XP`;
  $('xpbar').style.width = `${Math.round(r.progress * 100)}%`;
  $('mnum').textContent = game.mission ? `${String(game.s.idx + 1).padStart(2, '0')}/${MISSIONS.length}` : 'FREE';
  $('hud').setAttribute('aria-label', `${r.name}, ${$('xp').textContent}, ${game.mission ? `mission ${game.s.idx + 1} of ${MISSIONS.length}` : 'all missions complete'}. Show current mission`);
}
function renderPrompt() {
  ansi = { b: false, c: '', inv: false };
  promptEl.innerHTML = ansiToHtml(sh.prompt());
  fitLine();
}
// A command that doesn't fit next to the prompt gets the full width of the next line.
function fitLine() {
  const p = promptEl.textContent.length;
  $('line').classList.toggle('wide', p + Math.max(12, input.value.length + 1) > sh.cols);
}

// ---------- terminal width ----------
function measureCols() {
  // Measured in the normal text flow, so it matches real output even if the browser scales text.
  const probe = document.createElement('span');
  probe.textContent = 'M'.repeat(20);
  probe.style.visibility = 'hidden';
  probe.style.whiteSpace = 'nowrap';
  out.appendChild(probe);
  const w = probe.getBoundingClientRect().width / 20;
  probe.remove();
  const avail = term.clientWidth - 24;
  sh.cols = game.cols = Math.max(20, Math.floor(avail / (w || 8)));
  fitLine();
}

// ---------- effects ----------
function haptic() { try { navigator.vibrate?.(30); } catch { /* unsupported */ } }
// Banners are queued so that several events in quick succession don't overlap.
const bannerQueue = [];
let bannerBusy = false;
function banner(big, sub, xp) {
  bannerQueue.push({ big, sub, xp });
  if (bannerQueue.length > 3) bannerQueue.splice(0, bannerQueue.length - 3);
  if (!bannerBusy) nextBanner();
}
function nextBanner() {
  const item = bannerQueue.shift();
  const b = $('banner');
  if (!item) { bannerBusy = false; b.hidden = true; return; }
  bannerBusy = true;
  b.innerHTML = `<div class="big">${esc(item.big)}</div>${item.sub ? `<div class="sub">${esc(item.sub)}</div>` : ''}${item.xp ? `<div class="xp">+${item.xp} XP</div>` : ''}`;
  b.hidden = false;
  b.className = 'show';
  document.body.classList.add('glitch');
  setTimeout(() => document.body.classList.remove('glitch'), 400);
  setTimeout(() => {
    b.className = 'hide';
    setTimeout(nextBanner, 500);
  }, bannerQueue.length ? 1200 : 1800);
}
function toast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 3700);
}
function showEvents(events) {
  // Blank line after a mission box/notice so the next prompt doesn't stick to it.
  for (const e of events) {
    print(game.eventText(e));
    if (e.type === 'mission') {
      haptic();
      banner(e.mission.finale || (e.next ? 'MISSION COMPLETE' : 'SYSTEM PWNED'), e.mission.title, e.mission.xp);
    } else if (e.type === 'ach') toast(`🏆 ${e.ach.name} - ${e.ach.desc}`);
    else if (e.type === 'rank') banner('RANK UP', e.rank.toUpperCase());
  }
  if (events.length) print('\n');
}

// ---------- matrix rain ----------
let matrixStop = null;
function startMatrix() {
  const cv = $('matrix');
  cv.hidden = false;
  const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const size = 16;
  const resize = () => { cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; ctx.scale(dpr, dpr); };
  resize();
  const glyphs = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789$#@%&*<>/\\|';
  const drops = [];
  const color = getComputedStyle(document.body).getPropertyValue('--fg').trim() || '#33ff66';
  let raf;
  const tick = () => {
    ctx.fillStyle = 'rgba(0,0,0,0.08)';
    ctx.fillRect(0, 0, innerWidth, innerHeight);
    ctx.font = `${size}px monospace`;
    while (drops.length < innerWidth / size) drops.push(Math.random() * -40);
    drops.forEach((y, i) => {
      const ch = glyphs[Math.floor(Math.random() * glyphs.length)];
      ctx.fillStyle = Math.random() < 0.05 ? '#fff' : color;
      ctx.fillText(ch, i * size, y * size);
      drops[i] = y * size > innerHeight && Math.random() > 0.975 ? 0 : y + 1;
    });
    raf = requestAnimationFrame(tick);
  };
  tick();
  addEventListener('resize', resize);
  const stop = () => {
    cancelAnimationFrame(raf);
    cv.hidden = true;
    removeEventListener('keydown', stop);
    removeEventListener('resize', resize);
    cv.removeEventListener('pointerdown', stop);
    matrixStop = null;
    print('\x1b[90mWake up, Neo...\x1b[0m\n');
    focusInput();
  };
  matrixStop = stop;
  cv.addEventListener('pointerdown', stop);
  setTimeout(() => addEventListener('keydown', stop), 50);
}

// ---------- nano editor ----------
const ed = { req: null, original: '' };
function openEditor(req) {
  ed.req = req;
  ed.original = req.text;
  $('ed-name').textContent = req.name;
  $('ed-mod').textContent = '';
  $('ed-msg').innerHTML = req.text ? '' : '<span>[ New File ]</span>';
  $('ed-text').value = req.text;
  $('ed-foot').hidden = false;
  $('ed-ask').hidden = true;
  $('editor').hidden = false;
  $('editor').append(keysBar); // the special keys work in the editor too
  $('app').inert = true;
  input.blur();
  setTimeout(() => $('ed-text').focus(), 30);
}
function editorSave() {
  syncTabs();
  const text = $('ed-text').value;
  const prev = sh.fs.user;
  sh.fs.user = ed.req.user || prev;
  try {
    sh.fs.writeFile(ed.req.path, text);
    ed.original = text;
    $('ed-mod').textContent = '';
    const n = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
    $('ed-msg').innerHTML = `<span>[ Wrote ${n} line${n === 1 ? '' : 's'} ]</span>`;
    save();
    return true;
  } catch (e) {
    $('ed-msg').innerHTML = `<span>[ Error writing ${esc(ed.req.name)}: ${esc(e.message)} ]</span>`;
    return false;
  } finally {
    sh.fs.user = prev;
  }
}
function editorClose() {
  syncTabs();
  $('editor').hidden = true;
  $('app').append(keysBar);
  $('app').inert = false;
  ed.req = null;
  // Missions may depend on file content written in the editor.
  showEvents(game.afterRun(sh, { line: 'nano', cmds: [{ name: 'nano', args: [], code: 0 }], stdout: '', code: 0 }));
  updateHud();
  save();
  scrollDown();
  focusInput();
}
function editorAction(a) {
  if (a === 'save') editorSave();
  else if (a === 'exit') {
    if ($('ed-text').value === ed.original) editorClose();
    else { $('ed-foot').hidden = true; $('ed-ask').hidden = false; }
  } else if (a === 'yes') { if (editorSave()) editorClose(); }
  else if (a === 'no') editorClose();
  else if (a === 'cancel') { $('ed-foot').hidden = false; $('ed-ask').hidden = true; $('ed-text').focus(); }
}
$('editor').addEventListener('mousedown', keepFocus);
$('editor').addEventListener('click', e => {
  const b = e.target.closest('button[data-e]');
  if (b) editorAction(b.dataset.e);
});
$('ed-text').addEventListener('input', () => { $('ed-mod').textContent = 'Modified'; $('ed-msg').innerHTML = ''; });
$('ed-text').addEventListener('keydown', e => {
  if (e.isComposing) return;
  const k = e.key.toLowerCase();
  // "Save modified buffer?" is answered with Y, N or ^C; nothing may end up in the text.
  if (!$('ed-ask').hidden) {
    if (e.metaKey) return;
    e.preventDefault();
    if (k === 'y') editorAction('yes');
    else if (k === 'n') editorAction('no');
    else if (k === 'escape' || (e.ctrlKey && k === 'c')) editorAction('cancel');
    return;
  }
  if (k === 'tab' && !e.shiftKey && !e.ctrlKey) { e.preventDefault(); insertText('\t'); return; }
  if (!e.ctrlKey) return;
  if (k === 'o' || k === 's') { e.preventDefault(); editorAction('save'); }
  else if (k === 'x') { e.preventDefault(); editorAction('exit'); }
});

// ---------- boot / reboot ----------
let busy = false;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function bootSequence(lines, fast) {
  busy = true;
  $('line').style.visibility = 'hidden';
  let skip = fast;
  const onSkip = () => { skip = true; };
  addEventListener('pointerdown', onSkip);
  addEventListener('keydown', onSkip);
  for (const l of lines) {
    print(l + '\n');
    scrollDown();
    if (!skip) await sleep(l.startsWith('[') ? 90 : 220);
  }
  removeEventListener('pointerdown', onSkip);
  removeEventListener('keydown', onSkip);
  $('line').style.visibility = '';
  busy = false;
}
const BOOT = [
  '\x1b[90mHackTerm BIOS v1.0  (c) 2026\x1b[0m',
  '\x1b[90mMemory test: 8048576K OK\x1b[0m',
  '',
  'Booting Linux 6.8.0-hackterm ...',
  '[\x1b[32m  OK  \x1b[0m] Mounted virtual filesystem /',
  '[\x1b[32m  OK  \x1b[0m] Started OpenSSH server daemon',
  '[\x1b[32m  OK  \x1b[0m] Started nginx web server',
  '[\x1b[31mFAILED\x1b[0m] Integrity check: unknown process on CPU0',
  '[\x1b[32m  OK  \x1b[0m] Reached target Multi-User System',
  '',
  'box login: hacker',
  'Password: ********',
];
// Wide logo for tablets and desktops, a stacked one for phones in portrait.
const LOGO_WIDE = ["  _   _            _    _____", " | | | | __ _  ___| | _|_   _|__ _ __ _ __ ___", " | |_| |/ _` |/ __| |/ / | |/ _ \\ '__| '_ ` _ \\", " |  _  | (_| | (__|   <  | |  __/ |  | | | | | |", " |_| |_|\\__,_|\\___|_|\\_\\ |_|\\___|_|  |_| |_| |_|"].join('\n');
const LOGO_NARROW = ["  _  _   _   ___ _  __", " | || | /_\\ / __| |/ /", " | __ |/ _ \\ (__| ' <", " |_||_/_/ \\_\\___|_|\\_\\", "  _____ ___ ___ __  __", " |_   _| __| _ \\  \\/  |", "   | | | _||   / |\\/| |", "   |_| |___|_|_\\_|  |_|"].join('\n');
function logoFor(cols) {
  const wide = Math.max(...LOGO_WIDE.split('\n').map(l => l.length));
  return cols >= wide ? LOGO_WIDE : LOGO_NARROW;
}

function welcome(restored) {
  if (damaged) print('\x1b[33m[ Part of the save could not be read and was replaced. If you have a backup code, type restore CODE. ]\x1b[0m\n\n');
  if (restored) print(`\x1b[90m[ Session restored · Rank: ${game.rank().name} · ${game.s.xp} XP ]\x1b[0m\n\n`);
  else {
    print(`\x1b[1;32m${logoFor(sh.cols)}\x1b[0m\n\n`);
    print('Welcome, Operator. This is a real Linux shell - simulated.\n');
    print('Everything you learn here works exactly the same on real servers.\n');
    print('Commands: \x1b[1mmission\x1b[0m  \x1b[1mhint\x1b[0m  \x1b[1mhelp\x1b[0m  \x1b[1mman <command>\x1b[0m  \x1b[1mstats\x1b[0m\n');
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (/iPhone|iPad/.test(navigator.userAgent) && !standalone) {
      print('\x1b[90mTip: Share -> "Add to Home Screen" for fullscreen, offline use and a save that is kept.\x1b[0m\n');
    }
    print('\n');
  }
  print(game.missionText());
  print('\n');
  announce(game.missionText());
}
async function reboot() {
  busy = true;
  const alive = sh.procs.some(p => p.pid === 1337);
  print('\nBroadcast message from root@box: The system is going down for reboot NOW!\n');
  await sleep(700);
  clearScreen();
  sh.procs = initialProcs().filter(p => p.pid !== 1337 || alive);
  sh.cwd = sh.env.HOME;
  save();
  await bootSequence(BOOT, false);
  print('\n');
  renderPrompt();
  focusInput();
}

// ---------- command execution ----------
const hist = { idx: -1, draft: '' };
// The input has a single line. Line breaks (multi-line commands from the history or
// the clipboard) are shown as this sign and turned back into line breaks when used.
const NL = '\u21b5';
const toLine = s => s.replace(/\n/g, NL), fromLine = s => s.replaceAll(NL, '\n');
function submit() {
  if (busy) return;
  syncTabs();
  const line = fromLine(input.value);
  input.value = '';
  hist.idx = -1;
  ansi = { b: false, c: '', inv: false };
  print(sh.prompt() + line.replace(/\n/g, '\n> ') + '\n', 'cmdline');
  spoken = '';
  let run;
  try {
    run = sh.run(line);
  } catch (e) {
    print(`bash: internal error: ${e.message}\n`);
    run = { line, code: 1, cmds: [], stdout: '' };
  }
  const req = sh.request;
  sh.request = null;
  showEvents(game.afterRun(sh, run));
  save();
  warnUnsaved();
  announce(spoken);
  spoken = null;
  updateHud();
  renderPrompt();
  if (req) handleRequest(req);
  scrollDown();
}
function handleRequest(req) {
  if (req.type === 'editor') openEditor(req);
  else if (req.type === 'matrix') { input.blur(); startMatrix(); }
  else if (req.type === 'theme') { document.body.dataset.theme = req.name; save(); }
  else if (req.type === 'font') {
    applyFont(req.size);
    measureCols();
    print(`Font size: ${fontSize ? `${fontSize}px` : 'default'} (${sh.cols} characters per line)\n`);
    save();
    scrollDown();
  }
  else if (req.type === 'backup') copyBackup(req.code);
  else if (req.type === 'reboot') reboot();
  else if (req.type === 'reset') {
    resetting = true; // leaving the page must not save the old state again
    try { localStorage.removeItem(SAVE_KEY); } catch { /* ignore */ }
    location.reload();
  }
}

function copyBackup(code) {
  const done = () => { print('\x1b[32m(copied to the clipboard)\x1b[0m\n'); scrollDown(); };
  try {
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(code).then(done, () => {});
  } catch { /* clipboard unavailable: the code is on screen */ }
}

// After every change of the input: layout, and the cursor stays in view.
function inputChanged() {
  fitLine();
  scrollDown();
  if (input.selectionStart === input.value.length) input.scrollLeft = input.scrollWidth;
}
function setInput(v) {
  input.value = toLine(v);
  const end = input.value.length;
  announce(v);
  inputChanged();
  requestAnimationFrame(() => { input.setSelectionRange(end, end); inputChanged(); });
}
function historyNav(dir) {
  const h = sh.history;
  if (!h.length) return;
  if (hist.idx === -1) { if (dir > 0) return; hist.draft = input.value; hist.idx = h.length; }
  hist.idx = Math.max(0, Math.min(h.length, hist.idx + dir));
  if (hist.idx === h.length) { hist.idx = -1; setInput(hist.draft); } else setInput(h[hist.idx]);
}
function complete() {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos), after = input.value.slice(pos);
  const res = sh.complete(fromLine(before));
  const line = toLine(res.line);
  if (res.options.length > 100) {
    const text = `${res.options.length} possibilities. Type the first letters, then TAB.`;
    print(`\x1b[90m${text}\x1b[0m\n`);
    announce(text);
  } else if (res.options.length > 1) {
    ansi = { b: false, c: '', inv: false };
    print(sh.prompt() + input.value + '\n', 'cmdline');
    const w = Math.max(...res.options.map(o => o.length)) + 2;
    const cols = Math.max(1, Math.floor(sh.cols / w));
    const rows = Math.ceil(res.options.length / cols);
    let txt = '';
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const o = res.options[c * rows + r];
        if (o !== undefined) txt += res.options[(c + 1) * rows + r] !== undefined ? o.padEnd(w) : o;
      }
      txt += '\n';
    }
    print(txt);
    announce(res.options.join(' '));
  } else if (line !== before) announce(line);
  input.value = line + after;
  input.setSelectionRange(line.length, line.length);
  inputChanged();
}
function ctrlC() {
  if (busy) return;
  ansi = { b: false, c: '', inv: false };
  print(sh.prompt() + input.value + '^C\n', 'cmdline');
  input.value = '';
  hist.idx = -1;
  sh.pending = null; // also abandons an unfinished multi-line command
  sh.lastCode = 130;
  // trap '...' INT: Ctrl-C runs the trap instead of only cancelling the line.
  if (sh.trapSignal('INT')) save();
  renderPrompt();
  scrollDown();
}
// back: how far the cursor moves back after inserting (pairs like ${} put it inside).
// A selection is wrapped by such a pair instead of being replaced.
function insertText(t, back = 0) {
  const el = field();
  const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? s;
  const sel = el.value.slice(s, e);
  const text = back && sel ? t.slice(0, t.length - back) + sel + t.slice(t.length - back) : t;
  el.setRangeText(text, s, e, 'end');
  if (back) el.setSelectionRange(s + text.length - back, s + text.length - back);
  el.dispatchEvent(new Event('input'));
}
// The special keys work on the editor while it is open, otherwise on the command line.
const field = () => ($('editor').hidden ? input : $('ed-text'));
const keysBar = $('keys');
function toggleSymbols(on = !keysBar.classList.contains('alt')) {
  keysBar.classList.toggle('alt', on);
  $('sym').setAttribute('aria-pressed', String(on));
  $('sym').textContent = on ? 'abc' : '#+=';
  try { localStorage.setItem('hackterm-keys', on ? 'alt' : ''); } catch { /* storage unavailable */ }
}
try { if (localStorage.getItem('hackterm-keys') === 'alt') toggleSymbols(true); } catch { /* storage unavailable */ }
function moveCursor(d) {
  const el = field();
  const p = Math.max(0, Math.min(el.value.length, (el.selectionStart ?? 0) + d));
  el.setSelectionRange(p, p);
}
// Arrow up/down in the editor: same column in the line above or below.
function moveLine(d) {
  const el = $('ed-text'), v = el.value, pos = el.selectionStart;
  const start = v.lastIndexOf('\n', pos - 1) + 1;
  const lines = v.split('\n');
  const row = v.slice(0, start).split('\n').length - 1 + d;
  if (row < 0 || row >= lines.length) return;
  const p = lines.slice(0, row).reduce((n, l) => n + l.length + 1, 0) + Math.min(pos - start, lines[row].length);
  el.setSelectionRange(p, p);
}
const upDown = d => ($('editor').hidden ? historyNav(d) : moveLine(d));

input.addEventListener('input', inputChanged);
input.addEventListener('paste', e => {
  const t = (e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!t.includes('\n')) return;
  e.preventDefault();
  insertText(toLine(t));
});
input.addEventListener('keydown', e => {
  if (e.isComposing) return;
  const k = e.key;
  if (k === 'Enter') { e.preventDefault(); submit(); }
  else if (k === 'Tab') { e.preventDefault(); complete(); }
  else if (k === 'ArrowUp') { e.preventDefault(); historyNav(-1); }
  else if (k === 'ArrowDown') { e.preventDefault(); historyNav(1); }
  else if (k === 'PageUp' || k === 'PageDown') { e.preventDefault(); term.scrollTop += (k === 'PageUp' ? -0.9 : 0.9) * term.clientHeight; }
  else if (e.ctrlKey && !e.metaKey) {
    const c = k.toLowerCase();
    if (c === 'c') { e.preventDefault(); ctrlC(); }
    else if (c === 'l') { e.preventDefault(); clearScreen(); }
    else if (c === 'u') { e.preventDefault(); input.value = input.value.slice(input.selectionStart); input.setSelectionRange(0, 0); inputChanged(); }
    else if (c === 'a') { e.preventDefault(); input.setSelectionRange(0, 0); }
    else if (c === 'e') { e.preventDefault(); moveCursor(Infinity); }
  }
});

// Special keys bar: acting on click means that swiping the bar types nothing and that
// VoiceOver and keyboards can use it. Cancelling mousedown keeps the software keyboard open.
function keepFocus(e) { if (e.target.closest('button')) e.preventDefault(); }
keysBar.addEventListener('mousedown', keepFocus);
keysBar.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || !$('ed-ask').hidden) return;
  if (document.activeElement !== field()) field().focus();
  if (b.dataset.i) insertText(b.dataset.i, +(b.dataset.c || 0));
  else ({
    sym: () => toggleSymbols(), tab: () => ($('editor').hidden ? complete() : insertText('\t')), up: () => upDown(-1), down: () => upDown(1),
    left: () => moveCursor(-1), right: () => moveCursor(1), ctrlc: ctrlC, ctrll: clearScreen,
  })[b.dataset.k]?.();
});

function focusInput() {
  if (!$('editor').hidden || matrixStop) return;
  input.focus({ preventScroll: true });
}
// Tap anywhere in the terminal focuses the input, unless the user is selecting text.
term.addEventListener('click', () => {
  if (String(getSelection())) return;
  focusInput();
});
$('hud').addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('hud').click(); }
});
$('hud').addEventListener('click', () => {
  if (busy) return;
  print(game.missionText());
  announce(game.missionText());
  scrollDown();
  focusInput();
});

// ---------- viewport (iOS keyboard handling) ----------
let atBottom = true, lastHeight = 0;
term.addEventListener('scroll', () => { atBottom = term.scrollHeight - term.clientHeight - term.scrollTop < 30; }, { passive: true });
function fitViewport() {
  const vv = window.visualViewport;
  const h = vv ? vv.height * vv.scale : innerHeight; // zooming in must not shrink the layout
  // Scrolled up to read? Then only an opening keyboard goes back to the prompt.
  const follow = atBottom || (h < lastHeight && document.activeElement === input);
  lastHeight = h;
  document.documentElement.style.setProperty('--vh', `${h}px`);
  document.body.classList.toggle('kbd', document.documentElement.clientHeight - h > 120);
  document.body.classList.toggle('compact', h < 260);
  if (vv && vv.scale === 1) window.scrollTo(0, 0);
  measureCols();
  if (follow) scrollDown();
}
window.visualViewport?.addEventListener('resize', fitViewport);
window.visualViewport?.addEventListener('scroll', () => { if (window.visualViewport.scale === 1) window.scrollTo(0, 0); });
addEventListener('resize', fitViewport);
addEventListener('pagehide', save);
document.addEventListener('visibilitychange', () => { if (document.hidden) save(); else syncTabs(); });
addEventListener('focus', syncTabs);

// ---------- service worker (offline) ----------
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support is optional */ });
}

// ---------- start ----------
(async () => {
  fitViewport();
  updateHud();
  renderPrompt();
  save(); // also tells other open tabs about a reset
  // Someone who left before the first command still gets the full welcome.
  if (saved && (game.s.cmds > 0 || game.s.idx > 0)) welcome(true);
  else {
    await bootSequence(BOOT, false);
    welcome(false);
  }
  renderPrompt();
  scrollDown();
  focusInput();
})();
