// Command implementations. Each command receives a context:
// { name, args, stdin, out(s), err(s), tty, io, sh, fs, p(path) } and returns an exit code.
import { normalize, FsError, parentPath, baseName, now, child, setChild } from './vfs.js';
import { MAN, HOSTS, SITES } from './world.js';
import { awkRun, awkUnescape, AwkError, Bc, cfmt, posixRe, replaceMatches, POSIX } from './awk.js';

// Wrong usage: the shell adds the "Try 'man ...'" line (unless bare) and picks the exit code.
export class Usage extends Error { constructor(msg, { code, bare = false } = {}) { super(msg); this.code = code; this.bare = bare; } }
// Marks an unexpanded array assignment (name=(...)) handed to declare/local/export.
export const RAW = '\uE00F';
export const commands = Object.create(null);
// Shell builtins have no binary in /usr/bin.
export const BUILTINS = new Set(['cd', 'export', 'unset', 'alias', 'unalias', 'history', 'source', '.', 'exit',
  'type', 'mission', 'hint', 'missions', 'stats', 'theme', 'reset', 'help', '[', 'test', 'true', 'false', 'echo', 'pwd', 'printf', 'kill']);
// Builtins that exist as a program as well, so sudo, env or xargs can run them.
export const DUAL = new Set(['[', 'test', 'true', 'false', 'echo', 'pwd', 'printf', 'kill']);

const E = '\x1b[';
export const C = {
  r: E + '0m', b: E + '1m', red: E + '31m', green: E + '32m', yellow: E + '33m', blue: E + '34m',
  magenta: E + '35m', cyan: E + '36m', gray: E + '90m',
  bred: E + '1;31m', bgreen: E + '1;32m', byellow: E + '1;33m', bblue: E + '1;34m', bcyan: E + '1;36m',
};

// ---------- helpers ----------

export function opts(ctx, bools, valued = '', long = {}, stopAtOperand = false) {
  const o = {}, rest = [];
  const a = ctx.args;
  for (let i = 0; i < a.length; i++) {
    const s = a[i];
    if (s === '--') { rest.push(...a.slice(i + 1)); break; }
    if (s.startsWith('--')) {
      const eq = s.indexOf('=');
      const k = eq < 0 ? s : s.slice(0, eq);
      const fl = long[k];
      if (!fl) throw new Usage(`unrecognized option '${k}'`);
      if (valued.includes(fl)) {
        o[fl] = eq < 0 ? a[++i] : s.slice(eq + 1);
        if (o[fl] === undefined) throw new Usage(`option '${k}' requires an argument`);
      }
      else o[fl] = true;
      continue;
    }
    if (s[0] === '-' && s.length > 1) {
      for (let j = 1; j < s.length; j++) {
        const ch = s[j];
        if (valued.includes(ch)) {
          const v = s.slice(j + 1) || a[++i];
          if (v === undefined) throw new Usage(`option requires an argument -- '${ch}'`);
          o[ch] = v;
          break;
        }
        if (!bools.includes(ch)) throw new Usage(`invalid option -- '${ch}'`);
        o[ch] = true;
      }
      continue;
    }
    rest.push(s);
    if (stopAtOperand) { rest.push(...a.slice(i + 1)); break; }
  }
  return { o, rest };
}

export const lines = text => { const l = text.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
export const pad = (n, w = 2, c = '0') => String(n).padStart(w, c);
export const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const cmpS = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Short time zone name (CET/CEST in Germany). Initials of the long name are wrong:
// "Central European Standard Time" would become "CEST".
export function tzAbbr(d = new Date()) {
  let s = 'UTC';
  try { s = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d).find(p => p.type === 'timeZoneName')?.value ?? 'UTC'; } catch { /* no Intl */ }
  return { 'GMT+1': 'CET', 'GMT+2': 'CEST', GMT: 'UTC', UTC: 'UTC' }[s] ?? s;
}
export const UID = { root: 0, daemon: 1, 'www-data': 33, hacker: 1000 };

// Read operands (or stdin) as text; reports errors in the usual "cmd: file: msg" form.
export function readAll(ctx, files) {
  const res = [];
  if (!files.length) files = ['-'];
  for (const f of files) {
    if (f === '-' || f === '/dev/stdin') { res.push({ name: f, text: ctx.stdin ?? '' }); continue; }
    try { res.push({ name: f, text: ctx.fs.readFile(ctx.p(f)) }); } catch (e) {
      ctx.err(`${ctx.name}: ${f}: ${e.message}\n`);
      ctx.fail = 1;
    }
  }
  return res;
}

export function human(n) {
  if (n < 1024) return String(n);
  for (const u of ['K', 'M', 'G', 'T']) {
    n /= 1024;
    if (n < 1024 || u === 'T') return (n < 10 ? (Math.ceil(n * 10) / 10).toFixed(1) : String(Math.ceil(n))) + u;
  }
}

export function modeStr(n) {
  const t = n.t === 'd' ? 'd' : n.t === 'l' ? 'l' : '-';
  let s = '';
  for (let i = 8; i >= 0; i--) {
    // setuid, setgid and the sticky bit show up in the place of the x.
    const x = (n.m >> i) & 1, special = i % 3 === 0 && (n.m >> (9 + i / 3)) & 1;
    s += special ? (i ? 'sS' : 'tT')[x ? 0 : 1] : x ? 'rwx'[(8 - i) % 3] : '-';
  }
  return t + s;
}

function lsDate(ts) {
  const d = new Date(ts * 1000);
  const old = Math.abs(Date.now() - d.getTime()) > 15552000000;
  return `${MON[d.getMonth()]} ${pad(d.getDate(), 2, ' ')} ${old ? ' ' + d.getFullYear() : pad(d.getHours()) + ':' + pad(d.getMinutes())}`;
}

// Regex of a grep/sed pattern: basic, ext(ended), fixed or perl. mode: see posixRe.
export function toRegex(pat, { ext = false, fixed = false, perl = false, icase = false, word = false, line = false, global = true, mode = '' } = {}) {
  let src = fixed ? pat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    : perl ? pat.replace(/\[:(\w+):\]/g, (m, c) => POSIX[c] ?? m) : posixRe(pat, ext, mode);
  // (a+)+ means the same as (a+), but makes the JS engine try exponentially many ways to match.
  src = src.replace(/(\((?:\?:)?(?:\\.|\[(?:[^\]\\]|\\.)*\]|[^()[\]\\*+?{}|^$]))([*+])\)([*+])/g, (m, atom, a, b) => `${atom}${a === '+' && b === '+' ? '+' : '*'})`);
  if (word) src = `\\b(?:${src})\\b`;
  if (line) src = `^(?:${src})$`;
  return new RegExp(src, (global ? 'g' : '') + (icase ? 'i' : ''));
}

function globRe(pat, icase) {
  let re = '^';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '\\' && i + 1 < pat.length) re += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (c === '*') re += '[^]*';
    else if (c === '?') re += '[^]';
    else if (c === '[') {
      const j = pat.indexOf(']', i + 2);
      if (j < 0) re += '\\[';
      else { re += '[' + pat.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$', icase ? 'i' : '');
}

export const joinPath = (a, b) => (a.endsWith('/') ? a + b : a + '/' + b);
const clone = n => JSON.parse(JSON.stringify(n));

// Depth-first walk yielding { disp, path, node, depth }.
// skip(entry) leaves out a directory.
function* walk(fs, disp, path, depth = 0, onError, skip) {
  const node = fs.tryLookup(path, false);
  if (!node || (node.t === 'd' && skip?.({ disp, path, node, depth }))) return;
  yield { disp, path, node, depth };
  if (node.t !== 'd') return;
  let names;
  try { names = fs.readdir(path); } catch (e) { if (onError) onError(disp, e); return; }
  for (const n of names) yield* walk(fs, joinPath(disp, n), joinPath(path, n), depth + 1, onError, skip);
}

// ---------- navigation ----------

commands.pwd = ctx => { ctx.out(ctx.sh.cwd + '\n'); };

commands.cd = ctx => {
  const sh = ctx.sh;
  if (ctx.args.length > 1) { ctx.err('bash: cd: too many arguments\n'); return 1; }
  let t = ctx.args[0];
  if (t === undefined) t = sh.env.HOME || '/';
  else if (t === '-') {
    t = sh.env.OLDPWD;
    if (!t) { ctx.err('bash: cd: OLDPWD not set\n'); return 1; }
    ctx.out(t + '\n');
  }
  const p = ctx.p(t);
  try {
    const n = ctx.fs.lookup(p);
    if (n.t !== 'd') throw new FsError('ENOTDIR');
    if (!ctx.fs.can(n, 'x')) throw new FsError('EACCES');
  } catch (e) { ctx.err(`bash: cd: ${t}: ${e.message}\n`); return 1; }
  sh.env.OLDPWD = sh.cwd;
  sh.cwd = p;
  sh.env.PWD = p;
};

commands.ls = ctx => {
  const { o, rest } = opts(ctx, 'laAhR1dtrSFpQminoXUgGkcu', '!@', {
    '--all': 'a', '--almost-all': 'A', '--human-readable': 'h', '--recursive': 'R', '--reverse': 'r', '--color': '_',
    '--directory': 'd', '--classify': 'F', '--inode': 'i', '--quote-name': 'Q', '--numeric-uid-gid': 'n', '--sort': '!', '--time': '@',
    '--group-directories-first': 'D',
  });
  if (o.n || o.o || o.g) o.l = true;
  const by = o['!'] ?? (o.t ? 'time' : o.S ? 'size' : o.X ? 'extension' : o.U ? 'none' : 'name');
  if (!['name', 'time', 'size', 'extension', 'none'].includes(by)) throw new Usage(`invalid argument '${by}' for '--sort'`);
  const ext = n => (n.lastIndexOf('.') > 0 ? n.slice(n.lastIndexOf('.')) : '');
  // Inode numbers are made up, but stay the same for the same path.
  const inode = p => { let h = 7; for (const c of p) h = (h * 31 + c.charCodeAt(0)) % 900000; return String(131072 + h); };
  const fs = ctx.fs;
  const targets = rest.length ? rest : ['.'];
  let code = 0;
  const files = [], dirs = [];
  for (const t of targets) {
    try {
      let n = fs.lookup(ctx.p(t), false);
      if (n.t === 'l' && !o.l && !o.d) n = fs.tryLookup(ctx.p(t)) || n;
      (n.t === 'd' && !o.d ? dirs : files).push({ name: t, node: n, path: ctx.p(t) });
    } catch (e) { ctx.err(`ls: cannot access '${t}': ${e.message}\n`); code = 2; }
  }
  const mark = n => (n.t === 'd' ? (o.F || o.p ? '/' : '') : !o.F ? '' : n.t === 'l' ? '@' : n.m & 0o111 ? '*' : '');
  const paint = (name, n) => {
    let s = name;
    if (ctx.tty) {
      if (n.t === 'd') s = C.bblue + name + C.r;
      else if (n.t === 'l') s = C.bcyan + name + C.r;
      else if (n.m & 0o111) s = C.bgreen + name + C.r;
    }
    return (o.Q ? `"${s}"` : s) + mark(n);
  };
  const order = ents => {
    ents.sort((a, b) => (by === 'time' ? b.node.mt - a.node.mt : by === 'size' ? fs.size(b.node) - fs.size(a.node)
      : by === 'extension' ? cmpS(ext(a.name), ext(b.name)) : 0) || cmpS(a.name, b.name));
    if (o.r) ents.reverse();
    if (o.D) ents.sort((a, b) => (b.node.t === 'd') - (a.node.t === 'd'));
    return ents;
  };
  const print = ents => {
    if (o.l) {
      const rows = ents.map(e => {
        const n = e.node;
        const nlink = n.t === 'd' ? 2 + Object.values(n.c).filter(c => c.t === 'd').length : 1;
        const size = o.h ? human(fs.size(n)) : String(fs.size(n));
        return [(o.i ? inode(e.path) + ' ' : '') + modeStr(n), String(nlink), o.g ? '' : o.n ? String(UID[n.o] ?? 1000) : n.o, o.o || o.G ? '' : o.n ? String(UID[n.g] ?? 1000) : n.g, size, lsDate(n.mt), paint(e.name, n) + (n.t === 'l' ? ' -> ' + n.to : '')];
      });
      const w = i => Math.max(...rows.map(r => r[i].length), 0);
      const w1 = w(1), w2 = w(2), w3 = w(3), w4 = w(4);
      for (const r of rows) {
        ctx.out(`${r[0]} ${r[1].padStart(w1)} ${w2 ? r[2].padEnd(w2) + ' ' : ''}${w3 ? r[3].padEnd(w3) + ' ' : ''}${r[4].padStart(w4)} ${r[5]} ${r[6]}\n`);
      }
    } else if (o.m) {
      if (ents.length) ctx.out(ents.map(e => paint(e.name, e.node)).join(', ') + '\n');
    } else if (!ctx.tty || o['1'] || o.i) {
      for (const e of ents) ctx.out((o.i ? inode(e.path) + ' ' : '') + paint(e.name, e.node) + '\n');
    } else if (ents.length) {
      const extra = (o.F || o.p ? 1 : 0) + (o.Q ? 2 : 0);
      const width = Math.max(...ents.map(e => e.name.length + extra)) + 2;
      const cols = Math.max(1, Math.floor(ctx.sh.cols / width));
      const rows = Math.ceil(ents.length / cols);
      for (let r = 0; r < rows; r++) {
        let line = '';
        for (let c = 0; c < cols; c++) {
          const e = ents[c * rows + r];
          if (!e) continue;
          const lastCol = !ents[(c + 1) * rows + r];
          line += paint(e.name, e.node) + (lastCol ? '' : ' '.repeat(width - e.name.length - (o.Q ? 2 : 0) - mark(e.node).length));
        }
        ctx.out(line + '\n');
      }
    }
  };
  let first = true;
  const multi = targets.length > 1 || o.R;
  const listDir = (path, disp) => {
    let names;
    try { names = fs.readdir(path); } catch (e) {
      ctx.err(`ls: cannot open directory '${disp}': ${e.message}\n`); code = 2; return;
    }
    const dir = fs.lookup(path);
    let ents = names.filter(n => o.a || o.A || n[0] !== '.').map(n => ({ name: n, node: dir.c[n], path: joinPath(path, n) }));
    order(ents);
    if (o.a) ents = [{ name: '.', node: dir, path }, { name: '..', node: fs.lookup(parentPath(path)), path: parentPath(path) }, ...ents];
    if (!first) ctx.out('\n');
    first = false;
    if (multi) ctx.out(disp + ':\n');
    if (o.l) {
      const total = ents.reduce((s, e) => s + (e.node.t === 'd' ? 4 : e.node.t === 'l' ? 0 : Math.ceil(fs.size(e.node) / 4096) * 4), 0);
      ctx.out(`total ${total}\n`);
    }
    print(ents);
    if (o.R) {
      for (const e of ents) {
        if (e.node.t === 'd' && e.name !== '.' && e.name !== '..') listDir(joinPath(path, e.name), joinPath(disp, e.name));
      }
    }
  };
  if (files.length) { print(order(files)); first = false; }
  dirs.sort((a, b) => cmpS(a.name, b.name));
  for (const dd of dirs) listDir(dd.path, dd.name);
  return code;
};

commands.tree = ctx => {
  const { o, rest } = opts(ctx, 'ad', 'L');
  const fs = ctx.fs;
  let nd = 0, nf = 0, code = 0;
  const max = o.L ? parseInt(o.L) : Infinity;
  const rec = (path, prefix, depth) => {
    let names;
    try { names = fs.readdir(path); } catch { return; }
    const dir = fs.lookup(path);
    names = names.filter(n => (o.a || n[0] !== '.') && (!o.d || dir.c[n].t === 'd'));
    names.forEach((n, i) => {
      const node = dir.c[n];
      const last = i === names.length - 1;
      const label = node.t === 'd' && ctx.tty ? C.bblue + n + C.r : node.t === 'l' ? `${n} -> ${node.to}` : n;
      ctx.out(prefix + (last ? '└── ' : '├── ') + label + '\n');
      if (node.t === 'd') { nd++; if (depth < max) rec(joinPath(path, n), prefix + (last ? '    ' : '│   '), depth + 1); } else nf++;
    });
  };
  for (const t of rest.length ? rest : ['.']) {
    const n = fs.tryLookup(ctx.p(t));
    if (!n || n.t !== 'd') { ctx.out(`${t}  [error opening dir]\n`); code = 2; continue; }
    ctx.out((ctx.tty ? C.bblue + t + C.r : t) + '\n');
    rec(ctx.p(t), '', 1);
  }
  ctx.out(`\n${nd} director${nd === 1 ? 'y' : 'ies'}` + (o.d ? '\n' : `, ${nf} file${nf === 1 ? '' : 's'}\n`));
  return code;
};

// ---------- reading ----------

commands.cat = ctx => {
  const { o, rest } = opts(ctx, 'nAbETvseut', '', {
    '--number': 'n', '--number-nonblank': 'b', '--show-all': 'A', '--show-ends': 'E', '--show-tabs': 'T', '--squeeze-blank': 's', '--show-nonprinting': 'v',
  });
  if (o.A || o.e) o.E = o.v = true;
  if (o.A || o.t) o.T = o.v = true;
  let n = 1, blank = false, start = true;
  for (const f of readAll(ctx, rest)) {
    if (!(o.n || o.b || o.E || o.T || o.v || o.s)) { ctx.out(f.text); continue; }
    let out = '';
    const ls = f.text.split('\n'), tail = ls.pop();
    const show = l => {
      if (o.v) l = l.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, c => '^' + String.fromCharCode(c.charCodeAt(0) ^ 64));
      return o.T ? l.replace(/\t/g, '^I') : l;
    };
    // Lines continue across files if the last one had no newline.
    const num = l => (start && (o.b ? l : o.n) ? `${pad(n++, 6, ' ')}\t` : '');
    for (const l of ls) {
      if (o.s && !l && blank && start) continue;
      out += num(l) + show(l) + (o.E ? '$' : '') + '\n';
      blank = !l; start = true;
    }
    if (tail) { out += num(tail) + show(tail); start = false; }
    ctx.out(out);
  }
};
commands.less = commands.more = ctx => { for (const f of readAll(ctx, ctx.args.filter(a => a[0] !== '-'))) ctx.out(f.text); };

function headTail(ctx, tail) {
  // -5 and (for tail) +5 are short for -n 5 and -n +5.
  const args = ctx.args.flatMap((a, i) => (/^-(n|c|-lines|-bytes)$/.test(ctx.args[i - 1] ?? '') ? [a] : /^-\d+$/.test(a) ? ['-n', a.slice(1)] : tail && /^\+\d+$/.test(a) ? ['-n', a] : [a]));
  const { o, rest } = opts({ args }, 'qvfFz', 'ncs', { '--lines': 'n', '--bytes': 'c', '--quiet': 'q', '--silent': 'q', '--verbose': 'v', '--follow': 'f' });
  const spec = o.c ?? o.n ?? '10', what = o.c !== undefined ? 'bytes' : 'lines';
  const m = /^([+-]?)(\d+)([kKMG]?)$/.exec(spec);
  if (!m) { ctx.err(`${ctx.name}: invalid number of ${what}: '${spec}'\n`); return 1; }
  const n = +m[2] * ({ k: 1024, K: 1024, M: 1048576, G: 1073741824 }[m[3]] ?? 1);
  const from = tail && m[1] === '+', butLast = !tail && m[1] === '-'; // head -n -2: all but the last 2
  const files = readAll(ctx, rest);
  files.forEach((f, i) => {
    if ((files.length > 1 && !o.q) || o.v) ctx.out(`${i ? '\n' : ''}==> ${f.name === '-' ? 'standard input' : f.name} <==\n`);
    // Pieces keep their newline, so a last line without one stays that way.
    const l = what === 'lines' ? f.text.match(/[^\n]*\n|[^\n]+$/g) ?? [] : new TextEncoder().encode(f.text);
    const sel = tail ? (from ? l.slice(Math.max(0, n - 1)) : n ? l.slice(-n) : l.slice(0, 0)) : l.slice(0, butLast ? Math.max(0, l.length - n) : n);
    if (sel.length) ctx.out(what === 'lines' ? sel.join('') : new TextDecoder().decode(sel));
  });
}
commands.head = ctx => headTail(ctx, false);
commands.tail = ctx => headTail(ctx, true);

commands.tac = ctx => { for (const f of readAll(ctx, ctx.args)) ctx.out((f.text.match(/[^\n]*\n|[^\n]+$/g) ?? []).reverse().join('')); };
commands.rev = ctx => { for (const f of readAll(ctx, ctx.args)) for (const l of lines(f.text)) ctx.out([...l].reverse().join('') + '\n'); };
commands.nl = ctx => {
  const { o, rest } = opts(ctx, 'p', 'bwsnvi', { '--body-numbering': 'b', '--number-width': 'w', '--number-separator': 's', '--number-format': 'n', '--starting-line-number': 'v', '--line-increment': 'i' });
  let n = parseInt(o.v ?? '1', 10) || 0;
  const w = Math.min(100, Math.max(1, parseInt(o.w ?? '6', 10) || 6)), sep = o.s ?? '\t', inc = parseInt(o.i ?? '1', 10) || 1;
  const num = () => (o.n === 'ln' ? String(n).padEnd(w) : pad(n, w, o.n === 'rz' ? '0' : ' '));
  for (const f of readAll(ctx, rest)) {
    for (const l of lines(f.text)) {
      if (o.b === 'a' || (o.b !== 'n' && l)) { ctx.out(num() + sep + l + '\n'); n += inc; } else ctx.out(' '.repeat(w + sep.length) + l + '\n');
    }
  }
};

commands.wc = ctx => {
  const { o, rest } = opts(ctx, 'lwcmL', '', { '--lines': 'l', '--words': 'w', '--bytes': 'c', '--chars': 'm', '--max-line-length': 'L' });
  const keys = [...'lwmcL'].filter(k => o[k]);
  const show = keys.length ? keys : ['l', 'w', 'c'];
  // Several columns are as wide as the total size of all files; input from a pipe has no known size (7).
  let known = !!rest.length || !!ctx.io.in?.file;
  const enc = new TextEncoder();
  const rows = [];
  for (const f of rest.length ? rest : ['-']) {
    const got = readAll(ctx, [f])[0];
    if (f === '-' && !ctx.io.in?.file) known = false;
    if (!got && ctx.fs.tryLookup(ctx.p(f))?.t !== 'd') continue;
    if (!got) known = false;
    const t = got?.text ?? '';
    rows.push({
      l: (t.match(/\n/g) || []).length, w: (t.match(/\S+/g) || []).length, m: [...t].length, c: enc.encode(t).length,
      L: t.split('\n').reduce((x, l) => Math.max(x, [...l].length), 0), name: rest.length ? ' ' + f : '',
    });
  }
  const bytes = rows.reduce((x, r) => x + r.c, 0);
  if (rest.length > 1) {
    const sum = k => rows.reduce((x, r) => (k === 'L' ? Math.max(x, r[k]) : x + r[k]), 0);
    rows.push({ l: sum('l'), w: sum('w'), m: sum('m'), c: sum('c'), L: sum('L'), name: ' total' });
  }
  const width = show.length === 1 ? Math.max(...rows.map(r => String(r[show[0]]).length), 1) : Math.max(known ? 1 : 7, String(bytes).length);
  for (const r of rows) ctx.out(show.map(k => String(r[k]).padStart(width)).join(' ') + r.name + '\n');
};

commands.file = ctx => {
  for (const f of ctx.args) {
    const n = ctx.fs.tryLookup(ctx.p(f), false);
    let d;
    if (!n) d = 'cannot open `' + f + "' (No such file or directory)";
    else if (n.t === 'd') d = 'directory';
    else if (n.t === 'l') d = 'symbolic link to ' + n.to;
    else if (!n.d) d = 'empty';
    else if (n.d.startsWith('\x7fELF')) d = 'ELF 64-bit LSB pie executable, x86-64, dynamically linked, stripped';
    else if (n.d.startsWith('SIMTAR1\n')) d = 'POSIX tar archive (GNU)';
    else if (n.d.startsWith('\x1f\x8b')) { const nm = n.d.slice(4, Math.max(4, n.d.indexOf('\x00'))); d = `gzip compressed data${nm ? `, was "${nm}"` : ''}, from Unix`; }
    else if (n.d.startsWith('#!')) d = 'Bourne-Again shell script, ASCII text executable';
    else if (/^\s*<(!doctype|html)/i.test(n.d)) d = 'HTML document, ASCII text';
    else if (/[^\x00-\x7f]/.test(n.d)) d = 'Unicode text, UTF-8 text';
    else d = 'ASCII text';
    ctx.out(`${f}: ${d}\n`);
  }
};

commands.stat = ctx => {
  for (const f of ctx.args) {
    let n;
    try { n = ctx.fs.lookup(ctx.p(f), false); } catch (e) { ctx.err(`stat: cannot statx '${f}': ${e.message}\n`); ctx.fail = 1; continue; }
    const size = ctx.fs.size(n);
    const kind = n.t === 'd' ? 'directory' : n.t === 'l' ? 'symbolic link' : size ? 'regular file' : 'regular empty file';
    const d = new Date(n.mt * 1000);
    const ts = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.000000000`;
    const uid = UID[n.o] ?? 1000, gid = UID[n.g] ?? 1000;
    ctx.out(`  File: ${f}${n.t === 'l' ? ' -> ' + n.to : ''}\n`);
    ctx.out(`  Size: ${String(size).padEnd(10)}\tBlocks: ${String(Math.ceil(size / 4096) * 8).padEnd(10)} IO Block: 4096   ${kind}\n`);
    ctx.out(`Access: (${pad(n.m.toString(8), 4)}/${modeStr(n)})  Uid: (${pad(uid, 5, ' ')}/${n.o.padStart(8)})   Gid: (${pad(gid, 5, ' ')}/${n.g.padStart(8)})\n`);
    ctx.out(`Modify: ${ts}\nChange: ${ts}\n`);
  }
};

// ---------- file management ----------

commands.touch = ctx => {
  const { rest } = opts(ctx, 'acm');
  if (!rest.length) throw new Usage('missing file operand');
  for (const f of rest) {
    try {
      const n = ctx.fs.tryLookup(ctx.p(f));
      if (n) n.mt = now(); else ctx.fs.writeFile(ctx.p(f), '');
    } catch (e) { ctx.err(`touch: cannot touch '${f}': ${e.message}\n`); ctx.fail = 1; }
  }
};

commands.mkdir = ctx => {
  const { o, rest } = opts(ctx, 'pv', '', { '--parents': 'p' });
  if (!rest.length) throw new Usage('missing operand');
  for (const f of rest) {
    const p = ctx.p(f);
    try {
      if (o.p) {
        let cur = '';
        for (const part of p.split('/').filter(Boolean)) {
          cur += '/' + part;
          const n = ctx.fs.tryLookup(cur);
          if (!n) { ctx.fs.mkdir(cur); if (o.v) ctx.out(`mkdir: created directory '${cur}'\n`); }
          else if (n.t !== 'd') throw new FsError('ENOTDIR');
        }
      } else {
        ctx.fs.mkdir(p);
        if (o.v) ctx.out(`mkdir: created directory '${f}'\n`);
      }
    } catch (e) { ctx.err(`mkdir: cannot create directory '${f}': ${e.message}\n`); ctx.fail = 1; }
  }
};

commands.rmdir = ctx => {
  const { o, rest: dirs } = opts(ctx, 'pv', '', { '--parents': 'p' });
  if (!dirs.length) throw new Usage('missing operand');
  // -p a/b/c removes a/b/c, then a/b, then a.
  const rest = o.p ? dirs.flatMap(d => { const x = d.replace(/\/+$/, '').split('/'); return x.map((_, i) => x.slice(0, x.length - i).join('/')).filter(Boolean); }) : dirs;
  for (const f of rest) {
    try {
      const n = ctx.fs.lookup(ctx.p(f), false);
      if (n.t !== 'd') throw new FsError('ENOTDIR');
      if (Object.keys(n.c).length) throw new FsError('ENOTEMPTY');
      ctx.fs.remove(ctx.p(f));
    } catch (e) { ctx.err(`rmdir: failed to remove '${f}': ${e.message}\n`); ctx.fail = 1; }
  }
};

commands.rm = ctx => {
  const { o, rest } = opts(ctx, 'rRfiv', '', { '--recursive': 'r', '--force': 'f', '--no-preserve-root': '_' });
  const rec = o.r || o.R;
  if (!rest.length) { if (o.f) return 0; throw new Usage('missing operand'); }
  for (const f of rest) {
    const p = ctx.p(f);
    if (/(^|\/)\.\.?\/?$/.test(f)) { ctx.err(`rm: refusing to remove '.' or '..' directory: skipping '${f}'\n`); ctx.fail = 1; continue; }
    if (p === '/') {
      ctx.err("rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n");
      ctx.fail = 1; continue;
    }
    try {
      const n = ctx.fs.lookup(p, false);
      if (n.t === 'd' && !rec) throw new FsError('EISDIR');
      if (ctx.sh.cwd === p || ctx.sh.cwd.startsWith(p + '/')) ctx.sh.flags.orphaned = true;
      ctx.fs.remove(p);
      if (o.v) ctx.out(`removed ${n.t === 'd' ? 'directory ' : ''}'${f}'\n`);
    } catch (e) {
      if (o.f && e.code === 'ENOENT') continue;
      ctx.err(`rm: cannot remove '${f}': ${e.message}\n`); ctx.fail = 1;
    }
  }
  if (!ctx.fs.tryLookup(ctx.sh.cwd)) ctx.sh.cwd = '/';
};

function copyMove(ctx, move) {
  const name = ctx.name;
  const { o, rest } = opts(ctx, 'rRfivpanudL', '', { '--recursive': 'r', '--force': 'f', '--verbose': 'v', '--archive': 'a', '--no-clobber': 'n', '--update': 'u' });
  const rec = o.r || o.R || o.a;
  if (!rest.length) throw new Usage('missing file operand');
  if (rest.length === 1) throw new Usage(`missing destination file operand after '${rest[0]}'`);
  const dest = rest.pop();
  const dnode = ctx.fs.tryLookup(ctx.p(dest));
  const intoDir = dnode && dnode.t === 'd';
  if (rest.length > 1 && !intoDir) { ctx.err(`${name}: target '${dest}': Not a directory\n`); return 1; }
  const chown = n => { n.o = n.g = ctx.fs.user; n.mt = now(); if (n.t === 'd') Object.values(n.c).forEach(chown); };
  for (const src of rest) {
    const sp = ctx.p(src);
    const base = baseName(sp) || src;
    const tp = intoDir ? joinPath(ctx.p(dest), base) : ctx.p(dest);
    const tdisp = intoDir ? joinPath(dest, base) : dest;
    try {
      const n = ctx.fs.lookup(sp, false);
      if (tp === sp) { ctx.err(`${name}: '${src}' and '${tdisp}' are the same file\n`); ctx.fail = 1; continue; }
      if (n.t === 'd' && (tp + '/').startsWith(sp + '/')) {
        ctx.err(`${name}: cannot ${move ? 'move' : 'copy'} '${src}' ${move ? 'to a subdirectory of' : 'into'} itself, '${tdisp}'\n`);
        ctx.fail = 1; continue;
      }
      const existing = ctx.fs.tryLookup(tp, false);
      if (existing && existing.t === 'd' && n.t !== 'd') {
        ctx.err(`${name}: cannot overwrite directory '${tdisp}' with non-directory\n`); ctx.fail = 1; continue;
      }
      if (existing && existing.t === 'f' && (o.n || (o.u && existing.mt >= n.mt))) continue;
      if (move && existing && existing.t === 'd' && Object.keys(existing.c).length) throw new FsError('ENOTEMPTY');
      if (move) {
        ctx.fs.parent(tp); // fail early if the target directory is missing
        const { dir } = ctx.fs.parent(sp);
        if (!ctx.fs.can(dir, 'w')) throw new FsError('EACCES');
        ctx.fs.put(tp, n);
        ctx.fs.remove(sp);
      } else {
        if (n.t === 'd' && !rec) { ctx.err(`cp: -r not specified; omitting directory '${src}'\n`); ctx.fail = 1; continue; }
        if (n.t === 'f' && !ctx.fs.can(n, 'r')) throw new FsError('EACCES');
        if (n.t === 'f' && existing && existing.t === 'f') ctx.fs.writeFile(tp, n.d);
        else {
          const c = clone(n);
          if (!o.p && !o.a) chown(c);
          // cp -r into an existing directory of the same name merges the two.
          const merge = (from, to) => { for (const k of Object.keys(from.c)) { const old = child(to, k); if (old?.t === 'd' && from.c[k].t === 'd') merge(from.c[k], old); else setChild(to, k, from.c[k]); } };
          if (n.t === 'd' && existing?.t === 'd') { if (!ctx.fs.can(existing, 'w')) throw new FsError('EACCES'); merge(c, existing); } else ctx.fs.put(tp, c);
        }
      }
      if (o.v) ctx.out(`${move ? 'renamed ' : ''}'${src}' -> '${tdisp}'\n`);
    } catch (e) {
      const what = move ? `cannot move '${src}' to '${tdisp}'` : e.code === 'ENOENT' && !ctx.fs.tryLookup(sp, false) ? `cannot stat '${src}'` : `cannot create regular file '${tdisp}'`;
      ctx.err(`${name}: ${move && !ctx.fs.tryLookup(sp, false) ? `cannot stat '${src}'` : what}: ${e.message}\n`);
      ctx.fail = 1;
    }
  }
}
commands.cp = ctx => copyMove(ctx, false);
commands.mv = ctx => copyMove(ctx, true);

commands.ln = ctx => {
  const { o, rest } = opts(ctx, 'sfv');
  if (!rest.length) throw new Usage('missing file operand');
  const target = rest[0];
  let link = rest[1] ?? baseName(target);
  const ln = ctx.fs.tryLookup(ctx.p(link));
  if (ln && ln.t === 'd') link = joinPath(link, baseName(target));
  try {
    if (ctx.fs.tryLookup(ctx.p(link), false)) {
      if (!o.f) throw new FsError('EEXIST');
      ctx.fs.remove(ctx.p(link));
    }
    if (o.s) ctx.fs.put(ctx.p(link), ctx.fs.node('l', { to: target }, 0o777));
    else {
      const n = ctx.fs.lookup(ctx.p(target));
      if (n.t === 'd') { ctx.err(`ln: ${target}: hard link not allowed for directory\n`); return 1; }
      ctx.fs.put(ctx.p(link), n);
    }
  } catch (e) { ctx.err(`ln: failed to create ${o.s ? 'symbolic' : 'hard'} link '${link}': ${e.message}\n`); return 1; }
};

commands.readlink = ctx => {
  for (const f of ctx.args.filter(a => a[0] !== '-')) {
    const n = ctx.fs.tryLookup(ctx.p(f), false);
    if (n && n.t === 'l') ctx.out(n.to + '\n'); else ctx.fail = 1;
  }
};
commands.realpath = ctx => { for (const f of ctx.args) ctx.out(ctx.p(f) + '\n'); };
commands.basename = ctx => {
  const { o, rest } = opts(ctx, 'az', 's', { '--suffix': 's', '--multiple': 'a' }, true);
  if (!rest.length) throw new Usage('missing operand');
  const many = o.a || o.s !== undefined;
  if (!many && rest.length > 2) throw new Usage(`extra operand '${rest[2]}'`);
  const suffix = o.s ?? (many ? '' : rest[1] ?? '');
  for (const x of many ? rest : rest.slice(0, 1)) {
    const b = x.replace(/\/+$/, '').split('/').pop() || (x ? '/' : '');
    ctx.out((suffix && b.endsWith(suffix) && b !== suffix ? b.slice(0, -suffix.length) : b) + '\n');
  }
};
commands.dirname = ctx => {
  if (!ctx.args.length) throw new Usage('missing operand');
  for (const a of ctx.args) {
    const s = a.replace(/\/+$/, '');
    const i = s.lastIndexOf('/');
    ctx.out((!s && a ? '/' : i < 0 ? '.' : s.slice(0, i).replace(/\/+$/, '') || '/') + '\n');
  }
};

commands.nano = commands.vi = commands.vim = ctx => {
  const f = ctx.args.find(a => a[0] !== '-');
  if (!f) { ctx.err(`${ctx.name}: please name a file, e.g. ${ctx.name} notes.txt\n`); return 1; }
  const p = ctx.p(f);
  let text = '';
  const n = ctx.fs.tryLookup(p);
  if (n) {
    if (n.t === 'd') { ctx.err(`${ctx.name}: ${f}: Is a directory\n`); return 1; }
    try { text = ctx.fs.readFile(p); } catch (e) { ctx.err(`${ctx.name}: ${f}: ${e.message}\n`); return 1; }
  }
  ctx.sh.request = { type: 'editor', path: p, name: f, text, editor: ctx.name, user: ctx.fs.user };
};

commands.tar = ctx => {
  const a = [...ctx.args];
  if (!a.length) throw new Usage('You must specify one of the -c, -t, -x options');
  let flags = a.shift().replace(/^-/, '');
  while (a[0] && /^-[a-zA-Z]+$/.test(a[0])) flags += a.shift().slice(1);
  if (/[^cxtvzfjJ]/.test(flags)) throw new Usage(`invalid option -- '${flags.match(/[^cxtvzfjJ]/)[0]}'`);
  if (!flags.includes('f')) { ctx.err('tar: Refusing to read/write archive from/to terminal (missing -f option?)\n'); return 2; }
  const archive = a.shift();
  if (!archive) throw new Usage("option requires an argument -- 'f'");
  const v = flags.includes('v');
  if (flags.includes('c')) {
    if (!a.length) { ctx.err('tar: Cowardly refusing to create an empty archive\n'); return 2; }
    const entries = [];
    for (const src of a) {
      const disp = src.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!ctx.fs.tryLookup(ctx.p(src), false)) { ctx.err(`tar: ${src}: Cannot stat: No such file or directory\n`); ctx.fail = 1; continue; }
      for (const e of walk(ctx.fs, disp, ctx.p(src))) {
        const n = e.node;
        if (n.t === 'f' && !ctx.fs.can(n, 'r')) { ctx.err(`tar: ${e.disp}: Cannot open: Permission denied\n`); ctx.fail = 1; continue; }
        entries.push({ p: e.disp, t: n.t, m: n.m, d: n.t === 'f' ? n.d : undefined, to: n.to });
        if (v) ctx.out(e.disp + (n.t === 'd' ? '/' : '') + '\n');
      }
    }
    try { ctx.fs.writeFile(ctx.p(archive), 'SIMTAR1\n' + JSON.stringify(entries)); } catch (e) { ctx.err(`tar: ${archive}: Cannot open: ${e.message}\n`); return 2; }
    return ctx.fail ? 2 : 0;
  }
  let entries;
  try {
    const raw = ctx.fs.readFile(ctx.p(archive));
    if (!raw.startsWith('SIMTAR1\n')) { ctx.err('tar: This does not look like a tar archive\ntar: Exiting with failure status due to previous errors\n'); return 2; }
    entries = JSON.parse(raw.slice(8));
  } catch (e) { ctx.err(`tar: ${archive}: Cannot open: ${e.message}\n`); return 2; }
  // The archive is a plain file the user can edit, so treat every entry as untrusted.
  const valid = e => e && typeof e === 'object' && typeof e.p === 'string' && e.p && ['f', 'd', 'l'].includes(e.t)
    && (e.t !== 'f' || typeof e.d === 'string') && (e.t !== 'l' || typeof e.to === 'string');
  if (!Array.isArray(entries) || !entries.every(valid)) {
    ctx.err('tar: Archive is corrupt\ntar: Exiting with failure status due to previous errors\n');
    return 2;
  }
  for (const e of entries) {
    if (flags.includes('t') || v) ctx.out(e.p + (e.t === 'd' ? '/' : '') + '\n');
    if (!flags.includes('x')) continue;
    const p = ctx.p(e.p);
    try {
      if (e.t === 'd') { if (!ctx.fs.tryLookup(p)) ctx.fs.mkdir(p); }
      else if (e.t === 'l') ctx.fs.put(p, ctx.fs.node('l', { to: e.to }, 0o777));
      else {
        ctx.fs.writeFile(p, e.d);
        // Like real tar: restore permission bits only on files we own, never setuid bits.
        const n = ctx.fs.lookup(p);
        if (Number.isInteger(e.m) && (n.o === ctx.fs.user || ctx.fs.user === 'root')) n.m = e.m & 0o777;
      }
    } catch (er) { ctx.err(`tar: ${e.p}: Cannot open: ${er.message}\n`); ctx.fail = 1; }
  }
  return ctx.fail ? 2 : 0;
};

// ---------- text ----------

// Backslash escapes. mode: 'echo' (echo -e, printf %b: octal needs a leading 0), 'printf' or 'ansi' ($'...').
const ESCAPES = { n: '\n', t: '\t', r: '\r', e: '\x1b', E: '\x1b', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\' };
export const unescape = (s, mode = 'echo') => {
  const re = mode === 'echo' ? /\\([ntreEabfv\\]|0[0-7]{0,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8})/g
    : mode === 'printf' ? /\\([ntreEabfv\\"']|[0-7]{1,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8})/g
      : /\\([ntreEabfv\\"'?]|[0-7]{1,3}|x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8})/g;
  // Escaped bytes above 127 may be the UTF-8 form of a character: \xc3\xa4 is an umlaut.
  const bytes = /(?:\\x[89a-fA-F][0-9a-fA-F]){2,}/g;
  return s.replace(bytes, m => new TextDecoder().decode(Uint8Array.from(m.slice(2).split('\\x'), h => parseInt(h, 16)))).replace(re, (m, c) => {
    if (Object.hasOwn(ESCAPES, c)) return ESCAPES[c];
    if (/^[xuU]/.test(c)) return String.fromCodePoint(Math.min(0x10ffff, parseInt(c.slice(1), 16)));
    if (/^\d/.test(c)) return String.fromCharCode(parseInt(c, 8) & 255);
    return c;
  });
};
// echo -e and printf %b stop all output at \c.
const untilC = s => { const m = /^((?:[^\\]|\\[^c])*)\\c/.exec(s); return m ? [m[1], true] : [s, false]; };

commands.echo = ctx => {
  const a = [...ctx.args];
  let nl = true, esc = false;
  while (a.length && /^-[neE]+$/.test(a[0])) {
    const f = a.shift();
    if (f.includes('n')) nl = false;
    if (f.includes('e')) esc = f.lastIndexOf('e') > f.lastIndexOf('E');
    else if (f.includes('E')) esc = false;
  }
  let s = a.join(' ');
  if (esc) { const [t, stop] = untilC(s); s = unescape(t); if (stop) nl = false; }
  ctx.out(s + (nl ? '\n' : ''));
};

// Quote a word like printf %q and ls do, so that the shell reads it back as it is.
const shellQuote = s => (s === '' ? "''" : /[\x00-\x1f]/.test(s) ? "$'" + s.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + "'"
  : s.replace(/[^\w@%+=:.\/\u0080-\uffff-]/g, '\\$&'));

commands.printf = ctx => {
  const all = ctx.args[0] === '--' ? ctx.args.slice(1) : ctx.args;
  if (!all.length) { ctx.err('printf: usage: printf [-v var] format [arguments]\n'); return 2; }
  const args = all.slice(1);
  let i = 0, stop = false, out = '';
  const bad = a => { ctx.err(`bash: printf: ${a}: invalid number\n`); ctx.fail = 1; };
  const int = a => {
    if (a === undefined || a === '') return 0n;
    if (/^["']/.test(a)) return BigInt([...a][1]?.codePointAt(0) ?? 0);
    const m = /^\s*([-+]?)(0[xX][0-9a-fA-F]+|0[0-7]*|[1-9]\d*)/.exec(a);
    if (!m || m[0].length !== a.length) bad(a);
    if (!m) return 0n;
    const v = BigInt(/^0[0-7]+$/.test(m[2]) ? '0o' + m[2].slice(1) : m[2]);
    return m[1] === '-' ? -v : v;
  };
  const float = a => {
    if (a === undefined || a === '') return 0;
    if (/^["']/.test(a)) return [...a][1]?.codePointAt(0) ?? 0;
    const m = /^\s*[-+]?((\d+\.?\d*|\.\d+)([eE][-+]?\d+)?|0[xX][0-9a-fA-F]+|inf|nan)/i.exec(a);
    if (!m || m[0].length !== a.length) bad(a);
    return !m ? 0 : /inf/i.test(m[0]) ? (m[0].includes('-') ? -Infinity : Infinity) : Number(m[0]);
  };
  // The format is cut into text and conversions once, then used until all arguments are gone.
  const parts = [];
  const re = /%([-+ 0#']*)(\*|\d*)(?:\.(\*|-?\d*))?(?:hh|h|ll|l|L|q(?=[di])|j|z|t)?(\([^)]*\)T|[diuoxXfFeEgGcsbq%])?/g;
  let pos = 0;
  for (let m; (m = re.exec(all[0]));) { parts.push(unescape(all[0].slice(pos, m.index), 'printf'), m); pos = re.lastIndex; }
  parts.push(unescape(all[0].slice(pos), 'printf'));
  do {
    const before = i;
    for (const p of parts) {
      if (typeof p === 'string') { const [t, end] = untilC(p); out += t; if (end) { stop = true; break; } continue; }
      let [m, flags, w, prec, t] = p;
      if (t === '%') { out += '%'; continue; }
      if (t === undefined) {
        const c = all[0][p.index + m.length];
        ctx.err(c === undefined ? `bash: printf: \`${m}': missing format character\n` : `bash: printf: \`${c}': invalid format character\n`);
        ctx.out(out);
        return 1;
      }
      if (w === '*') { w = Number(int(args[i++])); if (w < 0) { flags += '-'; w = -w; } }
      if (prec === '*') prec = Number(int(args[i++]));
      prec = prec === undefined || +prec < 0 ? undefined : +prec || 0;
      const a = args[i++];
      let val;
      if (t === 's') val = a ?? '';
      else if (t === 'b') { const [x, end] = untilC(a ?? ''); val = unescape(x); if (end) stop = true; t = 's'; }
      else if (t === 'q') { val = shellQuote(a ?? ''); t = 's'; }
      else if (t === 'c') val = [...(a ?? '')][0] ?? '';
      else if (t[0] === '(') { const n = a === undefined || a === '-1' ? Date.now() / 1000 : Number(int(a)); val = strftime(t.slice(1, -2) || '%X', new Date(n * 1000)); t = 's'; }
      else if ('diuoxX'.includes(t)) val = int(a);
      else val = float(a);
      out += cfmt(flags, +w || 0, prec, t, val);
      if (stop) break;
    }
    if (i === before) break;
    if (out.length > 100000) { ctx.out(out); out = ''; }
  } while (i < args.length && !stop);
  ctx.out(out);
};

commands.grep = commands.egrep = commands.fgrep = ctx => {
  // Collect every -e PATTERN first: opts() keeps only the last value of an option.
  const pats = [], args = [];
  const FLAGS = 'ivnclrRwoEGFPxLaqHhsbUyT';
  const short = new RegExp(`^-([${FLAGS}]*)([ef])([^]*)$`);
  const fromFile = f => { const got = readAll(ctx, [f])[0]; if (got) pats.push(...lines(got.text)); return !!got; };
  let given = false; // -e or -f was used, even if the file holds no pattern
  for (let i = 0; i < ctx.args.length; i++) {
    const x = ctx.args[i];
    if (x === '--') { args.push(...ctx.args.slice(i)); break; }
    const m = short.exec(x) ?? /^--(?:reg(e)xp|(f)ile)(?:=([^]*))?$/.exec(x);
    if (m) {
      const long = x.startsWith('--'), kind = long ? m[1] ?? m[2] : m[2];
      if (!long && m[1]) args.push('-' + m[1]);
      const v = m[3] || (long && x.includes('=') ? '' : ctx.args[++i]);
      if (v === undefined) throw new Usage(`option requires an argument -- '${kind}'`);
      given = true;
      if (kind === 'e') pats.push(...v.split('\n')); else if (!fromFile(v)) return 2;
      continue;
    }
    if (/^-\d+$/.test(x)) { args.push('-C', x.slice(1)); continue; } // -3: three lines of context
    args.push(x);
  }
  // --include and friends may be given several times.
  const filters = { include: [], exclude: [], 'exclude-dir': [] };
  const plain = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^--(include|exclude|exclude-dir)(?:=([^]*))?$/.exec(args[i]);
    if (!m) { plain.push(args[i]); if (args[i] === '--') { plain.push(...args.slice(i + 1)); break; } continue; }
    const v = m[2] ?? args[++i];
    if (v === undefined) throw new Usage(`option '--${m[1]}' requires an argument`);
    filters[m[1]].push(globRe(v.replace(/\/$/, '')));
  }
  const { o, rest } = opts({ args: plain }, FLAGS, 'ABCm', {
    '--color': '_', '--colour': '_', '--ignore-case': 'i', '--invert-match': 'v', '--line-number': 'n', '--count': 'c',
    '--recursive': 'r', '--dereference-recursive': 'r', '--extended-regexp': 'E', '--basic-regexp': 'G', '--fixed-strings': 'F', '--perl-regexp': 'P',
    '--quiet': 'q', '--silent': 'q', '--no-messages': 's', '--word-regexp': 'w', '--line-regexp': 'x', '--only-matching': 'o',
    '--files-with-matches': 'l', '--files-without-match': 'L', '--with-filename': 'H', '--no-filename': 'h', '--text': 'a', '--byte-offset': 'b',
    '--max-count': 'm', '--after-context': 'A', '--before-context': 'B', '--context': 'C',
  });
  const ctxN = v => { if (!/^\d+$/.test(v ?? '0')) throw new Usage(`${v}: invalid context length argument`, { bare: true }); return +(v ?? 0); };
  const after = o.o ? 0 : ctxN(o.A ?? o.C), before = o.o ? 0 : ctxN(o.B ?? o.C);
  if (o.m !== undefined && !/^-?\d+$/.test(o.m)) throw new Usage('invalid max count', { bare: true });
  const max = o.m === undefined || +o.m < 0 ? Infinity : +o.m;
  if (ctx.name === 'egrep') o.E = true;
  if (ctx.name === 'fgrep') o.F = true;
  const files = [...rest];
  if (!given) {
    if (!files.length) { ctx.err("Usage: grep [OPTION]... PATTERNS [FILE]...\nTry 'man grep' for more information.\n"); return 2; }
    pats.push(...files.shift().split('\n'));
  }
  let re;
  try {
    // Several patterns (or a pattern with newlines) match if any of them matches.
    const parts = pats.map(p => toRegex(p, { ext: o.E, fixed: o.F, perl: o.P, icase: o.i || o.y, word: o.w, line: o.x }));
    re = parts.length === 1 ? parts[0] : parts.length ? new RegExp(parts.map(r => `(?:${r.source})`).join('|'), parts[0].flags) : /[^\s\S]/g;
  } catch (e) { ctx.err(`grep: ${/^Invalid regular expression/.test(e.message) ? 'Invalid regular expression' : e.message}\n`); return 2; }
  const rec = o.r || o.R;
  const implicit = !files.length;
  if (implicit) files.push(rec ? '.' : '-');
  const inputs = [];
  let bad = false;
  const wanted = name => !filters.exclude.some(r => r.test(name)) && (!filters.include.length || filters.include.some(r => r.test(name)));
  for (const f of files) {
    if (f === '-') { inputs.push({ name: '(standard input)', text: ctx.stdin ?? '' }); continue; }
    const n = ctx.fs.tryLookup(ctx.p(f));
    if (n?.t === 'd') {
      if (!rec) { if (!o.s) ctx.err(`grep: ${f}: Is a directory\n`); bad = true; continue; }
      const skip = e => e.depth > 0 && filters['exclude-dir'].some(r => r.test(baseName(e.path)));
      for (const e of walk(ctx.fs, f, ctx.p(f), 0, (dd, er) => { if (!o.s) ctx.err(`grep: ${dd}: ${er.message}\n`); bad = true; }, skip)) {
        if (e.node.t !== 'f' || !wanted(baseName(e.path))) continue;
        const name = implicit ? e.disp.replace(/^\.\//, '') : e.disp;
        if (!ctx.fs.can(e.node, 'r')) { if (!o.s) ctx.err(`grep: ${name}: Permission denied\n`); bad = true; continue; }
        if (e.node.d.startsWith('\x7fELF')) continue;
        inputs.push({ name, text: e.node.d });
      }
      continue;
    }
    try { inputs.push({ name: f, text: ctx.fs.readFile(ctx.p(f)) }); } catch (e) { if (!o.s) ctx.err(`grep: ${f}: ${e.message}\n`); bad = true; }
  }
  const showName = (o.H || files.length > 1 || rec) && !o.h;
  const col = ctx.tty;
  const quiet = o.c || o.l || o.L || o.q;
  const sepd = ch => (col ? `${C.cyan}${ch}${C.r}` : ch);
  let any = false, listed = false, printed = false;
  for (const f of inputs) {
    let count = 0, offset = 0;
    const shown = col ? `${C.magenta}${f.name}${C.r}` : f.name;
    const all = lines(f.text);
    // Context lines (-A/-B/-C) use "-" instead of ":" and groups are separated by "--".
    const head = (k, ch, off) => (showName ? shown + sepd(ch) : '') + (o.n ? (col ? `${C.green}${k + 1}${C.r}` : `${k + 1}`) + sepd(ch) : '')
      + (o.b ? (col ? `${C.green}${off}${C.r}` : off) + sepd(ch) : '');
    let lastOut = -1, pending = 0;
    const ctxLine = k => { ctx.out(head(k, '-', all.slice(0, k).join('\n').length + (k ? 1 : 0)) + all[k] + '\n'); lastOut = k; };
    const gap = first => { if (printed && (lastOut < 0 || first > lastOut + 1)) ctx.out(sepd('--') + '\n'); };
    for (let idx = 0; idx < all.length; idx++) {
      if (count >= max && !pending) break;
      const line = all[idx], start = offset;
      offset += line.length + 1;
      re.lastIndex = 0;
      if (count >= max || re.test(line) === !!o.v) {
        if (pending > 0 && !quiet) { ctxLine(idx); pending--; }
        continue;
      }
      count++; any = true;
      if (quiet) { if (!o.c) break; continue; }
      if (after || before) {
        const from = Math.max(lastOut + 1, idx - before);
        gap(from);
        for (let k = from; k < idx; k++) ctxLine(k);
        lastOut = idx;
        pending = after;
        printed = true;
      }
      if (o.o) {
        re.lastIndex = 0;
        if (!o.v) for (const m of line.matchAll(re)) if (m[0]) ctx.out(head(idx, ':', start + m.index) + (col ? C.bred + m[0] + C.r : m[0]) + '\n');
      } else ctx.out(head(idx, ':', start) + (col && !o.v ? line.replace(re, m => (m ? C.bred + m + C.r : m)) : line) + '\n');
    }
    if (o.q) { if (any) return 0; continue; }
    if (o.L ? !count : o.l && count) { ctx.out(shown + '\n'); listed = true; } else if (o.c && !o.l && !o.L) ctx.out((showName ? shown + sepd(':') : '') + count + '\n');
  }
  return bad ? 2 : (o.L ? listed : any) ? 0 : 1;
};

// Comparison in the order of the locale; plain character codes with LC_ALL=C.
const collator = new Intl.Collator();
commands.sort = ctx => {
  // -k may be given several times, so it is taken out before the other options.
  const keys = [], args = [];
  for (let i = 0; i < ctx.args.length; i++) {
    const m = /^(?:-([rnufbhscVMgdizm]*)k|--key=)([^]*)$/.exec(ctx.args[i]);
    if (ctx.args[i] === '--') { args.push(...ctx.args.slice(i)); break; }
    if (/^-[to]$|^--key$/.test(ctx.args[i]) && i + 1 < ctx.args.length) {
      if (ctx.args[i] === '--key') keys.push(ctx.args[++i]); else args.push(ctx.args[i], ctx.args[++i]);
      continue;
    }
    if (!m) { args.push(ctx.args[i]); continue; }
    if (m[1]) args.push('-' + m[1]);
    const v = m[2] || ctx.args[++i];
    if (v === undefined) throw new Usage("option requires an argument -- 'k'");
    keys.push(v);
  }
  const { o, rest } = opts({ args }, 'rnufbhscCVMgdizm', 'to', {
    '--reverse': 'r', '--numeric-sort': 'n', '--unique': 'u', '--ignore-case': 'f', '--ignore-leading-blanks': 'b', '--human-numeric-sort': 'h',
    '--stable': 's', '--check': 'c', '--version-sort': 'V', '--month-sort': 'M', '--general-numeric-sort': 'g', '--dictionary-order': 'd',
    '--field-separator': 't', '--output': 'o',
  });
  const sep = o.t === undefined ? undefined : o.t === '\\0' ? '\0' : o.t;
  if (sep !== undefined && [...sep].length !== 1) throw new Usage(sep ? `multi-character tab '${sep}'` : 'empty tab', { bare: true });
  const bare = { code: 2, bare: true };
  const specs = keys.map(k => {
    const m = /^(\d+)(?:\.(\d+))?([a-zA-Z]*)(?:,(\d+)(?:\.(\d+))?([a-zA-Z]*))?$/.exec(k);
    if (!m) throw new Usage(/^\d/.test(k) ? `stray character in field spec: invalid field specification '${k}'` : `invalid number at field start: invalid count at start of '${k}'`, bare);
    if (!+m[1]) throw new Usage(`field number is zero: invalid field specification '${k}'`, bare);
    const own = m[3] + (m[6] ?? '');
    const bad = /[^bdfghiMnRrV]/.exec(own);
    if (bad) throw new Usage(`stray character in field spec: invalid field specification '${k}'`, bare);
    // A key without options of its own takes the global ones.
    const flags = own ? Object.fromEntries([...own].map(c => [c, true])) : o;
    return { f: +m[1], c: +(m[2] ?? 1) || 1, ef: m[4] ? +m[4] : 0, ec: +(m[5] ?? 0), flags, b: own ? m[3].includes('b') : o.b, eb: own ? (m[6] ?? '').includes('b') : o.b };
  });
  if (!specs.length) specs.push({ all: true, flags: o });
  // [start, end] of every field; without -t a field begins with the blanks in front of it.
  const fields = l => {
    const out = [];
    if (sep !== undefined) { let p = 0; for (const x of l.split(sep)) { out.push([p, p + x.length]); p += x.length + 1; } return out; }
    for (const m of l.matchAll(/[ \t]*[^ \t]+/g)) out.push([m.index, m.index + m[0].length]);
    return out;
  };
  const skip = (l, p) => { while (l[p] === ' ' || l[p] === '\t') p++; return p; };
  const keyOf = (l, fl, k) => {
    if (k.all) return l;
    const s = fl[k.f - 1];
    if (!s) return '';
    const from = (k.b ? skip(l, s[0]) : s[0]) + k.c - 1;
    if (!k.ef) return l.slice(from);
    const e = fl[k.ef - 1];
    return l.slice(from, Math.max(from, !e ? l.length : k.ec ? (k.eb ? skip(l, e[0]) : e[0]) + k.ec : e[1]));
  };
  const env = ctx.sh.env, lc = env.LC_ALL || env.LC_COLLATE || env.LANG || '';
  const loc = /^(C|POSIX)/.test(lc) ? cmpS : (a, b) => collator.compare(a, b) || cmpS(a, b);
  const num = s => { const m = /^\s*(-?\d*\.?\d*)/.exec(s); return +m[1] || 0; };
  const conv = {
    n: num, g: s => { const v = parseFloat(s); return isNaN(v) ? -Infinity : v; },
    h: s => { const m = /^\s*(-?\d*\.?\d*)([kKMGTP]?)/.exec(s); return (+m[1] || 0) * 1024 ** ' KMGTP'.indexOf(m[2].toUpperCase() || ' '); },
    M: s => MON.findIndex(x => x.toLowerCase() === s.trim().slice(0, 3).toLowerCase()),
  };
  const prep = (s, fl) => {
    const c = Object.keys(conv).find(k => fl[k]);
    if (c) return conv[c](s);
    if (fl.b) s = s.trimStart();
    if (fl.d) s = s.replace(/[^\p{L}\p{N}\s]/gu, '');
    return fl.f ? s.toUpperCase() : s;
  };
  const cmpOne = (a, b, fl) => (typeof a === 'number' ? cmpS(a, b) : fl.V ? verCmp(a, b) : loc(a, b)) * (fl.r ? -1 : 1);
  const cmpKeys = (a, b) => { for (let i = 0; i < specs.length; i++) { const c = cmpOne(a.k[i], b.k[i], specs[i].flags); if (c) return c; } return 0; };
  const full = (a, b) => cmpKeys(a, b) || (o.s || o.u ? 0 : loc(a.l, b.l) * (o.r ? -1 : 1));
  const files = readAll(ctx, rest);
  if (files.length < rest.length) return 2;
  let rows = files.flatMap(f => lines(f.text)).map(l => { const fl = keys.length ? fields(l) : null; return { l, k: specs.map(k => prep(keyOf(l, fl, k), k.flags)) }; });
  if (o.c || o.C) {
    const at = rows.findIndex((r, i) => i > 0 && (o.u ? cmpKeys(rows[i - 1], r) >= 0 : full(rows[i - 1], r) > 0));
    if (at < 0) return 0;
    if (o.c) ctx.err(`sort: ${rest[0] ?? '-'}:${at + 1}: disorder: ${rows[at].l}\n`);
    return 1;
  }
  rows.sort(full);
  if (o.u) rows = rows.filter((r, i) => i === 0 || cmpKeys(r, rows[i - 1]) !== 0);
  const text = rows.length ? rows.map(r => r.l).join('\n') + '\n' : '';
  if (!o.o) { ctx.out(text); return; }
  try { ctx.fs.writeFile(ctx.p(o.o), text); } catch (e) { ctx.err(`sort: open failed: ${o.o}: ${e.message}\n`); return 2; }
};
// Version order (sort -V): numbers inside the text compare by value.
function verCmp(a, b) {
  const x = a.match(/\d+|\D+/g) ?? [], y = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = /^\d/.test(x[i]) && /^\d/.test(y[i]) ? x[i] - y[i] : cmpS(x[i], y[i]);
    if (c) return c;
  }
  return x.length - y.length || cmpS(a, b);
}

commands.uniq = ctx => {
  const { o, rest } = opts(ctx, 'cduiD', 'fsw', { '--count': 'c', '--repeated': 'd', '--unique': 'u', '--ignore-case': 'i', '--skip-fields': 'f', '--skip-chars': 's', '--check-chars': 'w' });
  for (const [k, what] of [['f', 'fields to skip'], ['s', 'bytes to skip'], ['w', 'bytes to compare']]) {
    if (o[k] !== undefined && !/^\d+$/.test(o[k])) throw new Usage(`${o[k]}: invalid number of ${what}`, { bare: true });
  }
  const files = readAll(ctx, rest.slice(0, 1));
  const keyOf = l => {
    if (o.f) l = l.replace(new RegExp(`^(?:[ \\t]*[^ \\t]*){${Math.min(+o.f, 1000)}}`), '');
    if (o.s || o.w) l = l.slice(+(o.s ?? 0), o.w === undefined ? undefined : +(o.s ?? 0) + +o.w);
    return o.i ? l.toLowerCase() : l;
  };
  const groups = [];
  for (const l of files.flatMap(f => lines(f.text))) {
    const g = groups[groups.length - 1], key = keyOf(l);
    if (g && g.key === key) { g.n++; if (o.D) g.all.push(l); } else groups.push({ l, key, n: 1, all: [l] });
  }
  let out = '';
  for (const g of groups) {
    if (((o.d || o.D) && g.n < 2) || (o.u && g.n > 1)) continue;
    out += o.D ? g.all.join('\n') + '\n' : (o.c ? String(g.n).padStart(7) + ' ' : '') + g.l + '\n';
  }
  if (rest[1] && rest[1] !== '-') ctx.fs.writeFile(ctx.p(rest[1]), out); else ctx.out(out);
};

function parseList(spec, what) {
  return spec.split(/[, ]/).map(r => {
    const m = /^(\d*)(-?)(\d*)$/.exec(r);
    if (!m) throw new Usage(`invalid ${what} value '${r}'`);
    if (!m[1] && !m[3]) throw new Usage(m[2] ? 'invalid range with no endpoint: -' : `${what}s are numbered from 1`.replace('byte/character position', 'byte/character position'));
    const a = m[1] ? +m[1] : 1, b = m[2] ? (m[3] ? +m[3] : Infinity) : a;
    if (!a || !b) throw new Usage(`${what}s are numbered from 1`);
    if (b < a) throw new Usage('invalid decreasing range');
    return [a, b];
  });
}

commands.cut = ctx => {
  const { o, rest } = opts(ctx, 'sn', 'dfcbO', {
    '--delimiter': 'd', '--fields': 'f', '--characters': 'c', '--bytes': 'b', '--only-delimited': 's', '--complement': '!', '--output-delimiter': 'O',
  });
  const spec = o.f ?? o.c ?? o.b;
  if (spec === undefined) throw new Usage('you must specify a list of bytes, characters, or fields');
  if ([o.f, o.c, o.b].filter(x => x !== undefined).length > 1) throw new Usage('only one list may be specified');
  if (o.d !== undefined && [...o.d].length !== 1 && o.d !== '') throw new Usage('the delimiter must be a single character');
  if (o.f === undefined && o.d !== undefined) throw new Usage('an input delimiter may be specified only when operating on fields');
  const ranges = parseList(spec, o.f === undefined ? 'byte/character position' : 'field');
  const pick = arr => arr.filter((x, i) => ranges.some(([a, b]) => i + 1 >= a && i + 1 <= b) !== !!o['!']);
  const delim = o.d ?? '\t';
  for (const f of readAll(ctx, rest)) {
    let out = '';
    for (const l of lines(f.text)) {
      if (o.f === undefined) out += pick([...l]).join('') + '\n';
      else if (!l.includes(delim)) { if (!o.s) out += l + '\n'; } else out += pick(l.split(delim)).join(o.O ?? delim) + '\n';
    }
    ctx.out(out);
  }
};

const TR_CLASS = Object.assign(Object.create(null), {
  upper: 'A-Z', lower: 'a-z', digit: '0-9', alpha: 'A-Za-z', alnum: '0-9A-Za-z', space: '\\t-\\r ', blank: '\\t ',
  punct: '!-/:-@[-`{-~', xdigit: '0-9A-Fa-f', cntrl: '\\000-\\037\\177', print: ' -~', graph: '!-~',
});
function trSet(s) {
  s = s.replace(/\[:(\w+):\]/g, (m, c) => {
    if (TR_CLASS[c] === undefined) throw new Usage(`invalid character class '${c}'`, { bare: true });
    return TR_CLASS[c].replace('[-`', '\\[-`');
  });
  // Characters behind a backslash never start or end a range by accident.
  const ch = [];
  for (const m of s.matchAll(/\\([0-7]{1,3}|[^])|[^]/gu)) ch.push(m[1] === undefined ? { c: m[0] } : { c: /^[0-7abfnrtv\\]/.test(m[1]) ? unescape(m[0], 'printf') : m[1], esc: true });
  const out = [];
  for (let i = 0; i < ch.length; i++) {
    if (ch[i + 1]?.c === '-' && !ch[i + 1].esc && ch[i + 2]) {
      const a = ch[i].c.codePointAt(0), b = ch[i + 2].c.codePointAt(0);
      if (b < a) throw new Usage(`range-endpoints of '${ch[i].c}-${ch[i + 2].c}' are in reverse collating sequence order`, { bare: true });
      for (let c = a; c <= Math.min(b, a + 70000); c++) out.push(String.fromCodePoint(c));
      i += 2;
    } else out.push(ch[i].c);
  }
  return out;
}

commands.tr = ctx => {
  const { o, rest } = opts(ctx, 'dscCt', '', { '--delete': 'd', '--squeeze-repeats': 's', '--complement': 'c', '--truncate-set1': 't' }, true);
  const not = !!(o.c || o.C);
  if (!rest.length) throw new Usage('missing operand');
  if (rest.length > (o.d && !o.s ? 1 : 2)) throw new Usage(`extra operand '${rest[o.d && !o.s ? 1 : 2]}'`);
  const s1 = trSet(rest[0]), s2 = rest[1] === undefined ? null : trSet(rest[1]);
  if (!o.d && !o.s && !s2) throw new Usage(`missing operand after '${rest[0]}'`);
  if (!o.d && s2 && !s2.length) throw new Usage('when not truncating set1, string2 must be non-empty', { bare: true });
  const set1 = new Set(s1), map = new Map();
  if (s2 && !o.d) s1.forEach((c, i) => { if (!o.t || i < s2.length) map.set(c, s2[Math.min(i, s2.length - 1)]); });
  const squeeze = o.s ? new Set(s2 ?? s1) : null;
  let out = '', lastSq = null;
  for (const c of ctx.stdin ?? '') {
    let r = c;
    if (set1.has(c) !== not) {
      if (o.d) continue;
      if (s2) r = not ? s2[s2.length - 1] : map.get(c) ?? c;
    }
    if (squeeze) {
      const sq = s2 ? squeeze.has(r) : squeeze.has(r) !== not;
      if (sq && lastSq === r) continue;
      lastSq = sq ? r : null;
    }
    out += r;
  }
  ctx.out(out);
};

// Replacement of s/// as a list of strings, group numbers and case switches ({ to: 'U' }).
function sedReplacement(rep, groups, err) {
  const out = [];
  const add = s => { if (typeof out[out.length - 1] === 'string') out[out.length - 1] += s; else out.push(s); };
  for (let i = 0; i < rep.length; i++) {
    const c = rep[i];
    if (c === '&') { out.push(0); continue; }
    if (c !== '\\' || i + 1 >= rep.length) { add(c); continue; }
    const n = rep[++i];
    if (/\d/.test(n)) { if (+n > groups) throw err(`invalid reference \\${n} on 's' command's RHS`); out.push(+n); }
    else if ('ULEul'.includes(n)) out.push({ to: n });
    else add({ n: '\n', t: '\t', r: '\r' }[n] ?? n);
  }
  return out;
}
function sedSubst(parts, m) {
  let out = '', mode = 'E', once = '';
  for (const p of parts) {
    if (typeof p === 'object') { if ('ul'.includes(p.to)) once = p.to; else { mode = p.to; once = ''; } continue; }
    let s = typeof p === 'number' ? m[p] ?? '' : p;
    if (!s) continue;
    if (mode !== 'E') s = mode === 'U' ? s.toUpperCase() : s.toLowerCase();
    if (once) { s = (once === 'u' ? s[0].toUpperCase() : s[0].toLowerCase()) + s.slice(1); once = ''; }
    out += s;
  }
  return out;
}

function parseSed(script, ext) {
  const cmds = [], open = [], labels = Object.create(null);
  let i = 0;
  let lastRe = null;
  const err = (msg, at = i) => new Usage(`-e expression #1, char ${at}: ${msg}`, { code: 1, bare: true });
  // Text up to the next delimiter. In a regex the delimiter may stand inside [...].
  const delimited = (delim, isRe, what) => {
    let s = '';
    while (i < script.length && script[i] !== delim) {
      if (script[i] === '\\') {
        const n = script[i + 1];
        s += n === delim ? (isRe || delim !== '&' ? delim : '\\&') : '\\' + (n ?? '');
        i += 2;
        continue;
      }
      if (isRe && script[i] === '[') {
        const m = /^\[\^?\]?(?:\[:\w+:\]|[^\]])*\]/.exec(script.slice(i, i + 500));
        if (m) { s += m[0]; i += m[0].length; continue; }
      }
      if (script[i] === '\n' && isRe) break;
      s += script[i++];
    }
    if (script[i] !== delim) throw err(what);
    i++;
    return s;
  };
  const regex = (src, icase, global) => {
    if (!src) return null; // the last regex used
    try { return toRegex(src, { ext, icase, global, mode: 'sed' }); } catch (e) { throw err(/^Invalid regular expression/.test(e.message) ? 'Invalid preceding regular expression' : e.message); }
  };
  const number = () => { let n = ''; while (/\d/.test(script[i] ?? '')) n += script[i++]; return +n; };
  const addr = second => {
    const c = script[i] ?? '';
    if (/\d/.test(c)) {
      const n = number();
      if (script[i] === '~') { i++; return { first: n, step: number() }; }
      return { n };
    }
    if (second && (c === '+' || c === '~') && /\d/.test(script[i + 1] ?? '')) { i++; return c === '+' ? { plus: number() } : { multiple: number() }; }
    if (c === '$') { i++; return { last: true }; }
    if (c === '/' || c === '\\') {
      if (c === '\\') i++;
      const src = delimited(script[i++], true, 'unterminated address regex');
      let icase = false;
      while (/[IM]/.test(script[i] ?? '')) if (script[i++] === 'I') icase = true;
      return { re: regex(src, icase, true) };
    }
    return null;
  };
  const blanks = () => { while (/[ \t]/.test(script[i] ?? '')) i++; };
  const word = () => { blanks(); let s = ''; while (i < script.length && script[i] !== '\n') s += script[i++]; return s.trim(); };
  while (i < script.length) {
    while (/[\s;]/.test(script[i] ?? '')) i++;
    if (i >= script.length) break;
    if (script[i] === '#') { while (i < script.length && script[i] !== '\n') i++; continue; }
    const c = { a1: addr(false) };
    blanks();
    if (c.a1 && script[i] === ',') { i++; blanks(); c.a2 = addr(true); if (!c.a2) throw err("unexpected ','"); }
    if (c.a1?.n === 0 && !c.a2?.re) throw err('invalid usage of line address 0');
    blanks();
    while (script[i] === '!') { c.neg = true; i++; blanks(); }
    c.cmd = script[i++];
    if (c.cmd === undefined) throw err('missing command', i - 1);
    let end = true; // needs ; or a newline behind it
    if (c.cmd === '{') { open.push(cmds.length); end = false; }
    else if (c.cmd === '}') {
      if (c.a1) throw err("} doesn't want any addresses");
      if (!open.length) throw err("unexpected '}'");
      cmds[open.pop()].to = cmds.length;
    } else if (c.cmd === 's') {
      const delim = script[i++];
      const what = "unterminated 's' command";
      if (delim === undefined || delim === '\n' || delim === '\\') throw err(what, i - 1);
      const pat = delimited(delim, true, what), rep = delimited(delim, false, what);
      let flags = '';
      while (/[gpiImMe0-9]/.test(script[i] ?? '')) flags += script[i++];
      if (script[i] === 'w') { i++; c.file = word(); }
      if (i < script.length && !/[\s;}#]/.test(script[i])) throw err("unknown option to 's'", i + 1);
      c.re = regex(pat, /i/i.test(flags), true);
      c.nth = +(/\d+/.exec(flags)?.[0] ?? 1);
      if (!c.nth) throw err("number option to 's' command may not be zero");
      c.all = flags.includes('g');
      c.print = flags.includes('p');
      const groups = c.re ? new RegExp(c.re.source + '|').exec('').length - 1 : 9;
      c.rep = sedReplacement(rep, groups, err);
    } else if (c.cmd === 'y') {
      const delim = script[i++], what = "unterminated 'y' command";
      const chars = s => [...s.replace(/\\(.)/g, (m, x) => ({ n: '\n', t: '\t', '\\': '\\' }[x] ?? m))];
      const from = chars(delimited(delim, false, what)), to = chars(delimited(delim, false, what));
      if (from.length !== to.length) throw err("'y' command strings have different lengths");
      c.map = new Map(from.map((x, k) => [x, to[k]]));
    } else if ('aic'.includes(c.cmd)) {
      blanks();
      if (script[i] === '\\') { i++; blanks(); if (script[i] === '\n') i++; }
      let text = '';
      while (i < script.length && script[i] !== '\n') {
        if (script[i] === '\\') { text += script[i + 1] === 't' ? '\t' : script[i + 1] ?? ''; i += 2; } else text += script[i++];
      }
      if (!text) throw err("expected \\ after 'a', 'c' or 'i'");
      c.text = text + '\n';
      end = false;
    } else if (c.cmd === ':' || 'btT'.includes(c.cmd)) {
      blanks();
      let l = '';
      while (i < script.length && !(c.cmd === ':' ? /[\s;]/ : /[\s;}]/).test(script[i])) l += script[i++];
      if (c.cmd === ':') { if (!l) throw err('":" lacks a label'); labels[l] = cmds.length; }
      c.label = l;
    } else if ('rw'.includes(c.cmd)) { c.file = word(); if (!c.file) throw err('missing filename in r/R/w/W commands'); end = false; }
    else if ('qQ'.includes(c.cmd)) { blanks(); c.code = number(); }
    else if (!'dDpPnNgGhHx='.includes(c.cmd)) throw err(`unknown command: '${c.cmd}'`);
    if (end) { blanks(); if (i < script.length && !/[\n;}#]/.test(script[i])) throw err('extra characters after command', i + 1); }
    cmds.push(c);
  }
  if (open.length) throw err("unmatched '{'", 0);
  for (const c of cmds) {
    if (c.cmd === ':' || !c.label) continue;
    if (labels[c.label] === undefined) throw new Usage(`can't find label for jump to '${c.label}'`, { code: 1, bare: true });
    c.to = labels[c.label];
  }
  return { cmds, use: re => (lastRe = re ?? lastRe) };
}

commands.sed = ctx => {
  // -e and -f can be repeated; -i may carry a suffix for a backup.
  const script = [], args = [];
  let suffix;
  for (let i = 0; i < ctx.args.length; i++) {
    const x = ctx.args[i];
    if (x === '--') { args.push(...ctx.args.slice(i)); break; }
    let m;
    if ((m = /^-([nErsuz]*)i(.*)$/.exec(x)) || (m = /^--(in)-place(?:=(.*))?$/.exec(x))) { args.push('-i' + (m[1] === 'in' ? '' : m[1])); suffix = m[2] || undefined; continue; }
    if ((m = /^-([nErsuz]*)([ef])([^]*)$/.exec(x)) || (m = /^--()(expression|file)(?:=([^]*))?$/.exec(x))) {
      if (m[1]) args.push('-' + m[1]);
      const v = m[3] || ctx.args[++i];
      if (v === undefined) throw new Usage(`option requires an argument -- '${m[2][0]}'`);
      if (m[2][0] === 'e') script.push(v);
      else {
        try { script.push(ctx.fs.readFile(ctx.p(v)).replace(/\n$/, '')); } catch (e) { ctx.err(`sed: couldn't open file ${v}: ${e.message}\n`); return 1; }
      }
      continue;
    }
    args.push(x);
  }
  const { o, rest } = opts({ args }, 'nErisuz', '', { '--quiet': 'n', '--silent': 'n', '--regexp-extended': 'E', '--separate': 's' });
  if (!script.length) {
    if (!rest.length) { ctx.err('Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n'); return 1; }
    script.push(rest.shift());
  }
  const src = script.join('\n');
  if (/^#n(\n|$)/.test(src)) o.n = true;
  const { cmds, use } = parseSed(src, o.E || o.r);
  if (o.i && !rest.length) { ctx.err('sed: no input files\n'); return 1; }

  let hold = '', steps = 0, exit = null, base = 0;
  const t0 = Date.now(), written = new Set();
  const save = (f, s) => {
    if (f === '/dev/stdout') { ctx.out(s); return; }
    if (f === '/dev/stderr') { ctx.err(s); return; }
    ctx.fs.writeFile(ctx.p(f), s, written.has(f));
    written.add(f);
  };
  // Edit one stream; a missing newline at its very end stays missing.
  const edit = (text, emit) => {
    const ls = lines(text), noNl = text !== '' && !text.endsWith('\n');
    let k = 0, space = '', out = '';
    const at = () => base + k; // line numbers go on across files, except with -s and -i
    const put = s => { out += s + '\n'; };
    for (const c of cmds) { c.on = c.a1?.n === 0; c.until = undefined; }
    const is = (a, n, last) => (a.n !== undefined ? a.n === n : a.last ? last : a.first !== undefined ? (a.step ? n >= a.first && (n - a.first) % a.step === 0 : n === a.first)
      : (re => { if (!re) throw new Usage('no previous regular expression', { code: 1, bare: true }); re.lastIndex = 0; return re.test(space); })(use(a.re)));
    const hit = c => {
      if (!c.a1) return true;
      const n = at(), last = k === ls.length, { a1, a2 } = c;
      if (!a2) return is(a1, n, last);
      if (c.on) {
        const stop = c.until ?? a2.n;
        if (stop !== undefined) { if (n >= stop) c.on = false; return n <= stop; }
        if (is(a2, n, last)) c.on = false;
        return true;
      }
      if (!is(a1, n, last)) return false;
      c.until = a2.plus !== undefined ? n + a2.plus : a2.multiple ? Math.ceil(n / a2.multiple) * a2.multiple : a2.multiple === 0 ? n : undefined;
      const stop = c.until ?? a2.n;
      c.on = stop === undefined ? !(a2.last && last) : stop > n;
      return true;
    };
    let restart = false; // D with a newline: next cycle without reading a line
    while (exit === null && (restart || k < ls.length)) {
      if (!restart) space = ls[k++];
      restart = false;
      let queue = '', changed = false, print = !o.n;
      for (let pc = 0; pc < cmds.length; pc++) {
        if (++steps > 2000000 || ((steps & 255) === 0 && Date.now() - t0 > 3000) || space.length > 4000000 || hold.length > 4000000 || out.length > 8000000) {
          emit(out);
          throw new Usage('stopped after too many steps (endless loop?)', { code: 4, bare: true });
        }
        const c = cmds[pc];
        if (hit(c) === !!c.neg) { if (c.cmd === '{') pc = c.to - 1; continue; }
        if (c.cmd === 's') {
          const r = replaceMatches(space, use(c.re) ?? (() => { throw new Usage('no previous regular expression', { code: 1, bare: true }); })(), m => sedSubst(c.rep, m), c.nth, c.all);
          if (!r.count) continue;
          space = r.text; changed = true;
          if (c.print) put(space);
          if (c.file) save(c.file, space + '\n');
        } else if (c.cmd === 'p') put(space);
        else if (c.cmd === 'd') { print = false; break; }
        else if (c.cmd === 'D') { print = false; const nl = space.indexOf('\n'); if (nl >= 0) { space = space.slice(nl + 1); restart = true; } break; }
        else if (c.cmd === 'P') put(space.split('\n')[0]);
        else if (c.cmd === 'n' || c.cmd === 'N') {
          // Without a next line: n ends quietly, N prints the pattern space first (GNU).
          if (k >= ls.length) { pc = cmds.length; if (c.cmd === 'n') exit = 0; continue; }
          if (c.cmd === 'n') { if (print) put(space); out += queue; queue = ''; space = ls[k++]; } else space += '\n' + ls[k++];
        } else if (c.cmd === 'g') space = hold;
        else if (c.cmd === 'G') space += '\n' + hold;
        else if (c.cmd === 'h') hold = space;
        else if (c.cmd === 'H') hold += '\n' + space;
        else if (c.cmd === 'x') [space, hold] = [hold, space];
        else if (c.cmd === '=') put(String(at()));
        else if (c.cmd === 'y') space = [...space].map(x => c.map.get(x) ?? x).join('');
        else if (c.cmd === 'a') queue += c.text;
        else if (c.cmd === 'i') out += c.text;
        else if (c.cmd === 'c') { if (!c.a2 || !c.on || c.neg) out += c.text; print = false; break; }
        else if (c.cmd === 'r') queue += ctx.fs.tryLookup(ctx.p(c.file))?.d ?? '';
        else if (c.cmd === 'w') save(c.file, space + '\n');
        else if (c.cmd === 'b' || (c.cmd === 't' && changed) || (c.cmd === 'T' && !changed)) { changed = c.cmd === 't' ? false : changed; pc = c.to === undefined ? cmds.length : c.to - 1; }
        else if (c.cmd === 'T') changed = false;
        else if (c.cmd === 'q') { exit = c.code; break; }
        else if (c.cmd === 'Q') { exit = c.code; print = false; break; }
      }
      if (print) { put(space); if (noNl && k === ls.length && !queue) out = out.slice(0, -1); }
      out += queue;
    }
    // After q, sed -i keeps the rest of the file.
    if (exit !== null && o.i) { out += ls.slice(k).map(l => l + '\n').join(''); }
    base = o.i || o.s ? 0 : base + ls.length;
    emit(out);
  };
  const files = [];
  for (const f of rest.length ? rest : ['-']) {
    if (f === '-') { files.push({ name: '-', text: ctx.stdin ?? '' }); continue; }
    try {
      if (ctx.fs.lookup(ctx.p(f)).t === 'd') { ctx.err(`sed: ${o.i ? `couldn't edit ${f}: not a regular file` : `couldn't read ${f}: Is a directory`}\n`.replace("couldn't read", 'read error on')); ctx.fail = o.i ? 4 : 2; continue; }
      files.push({ name: f, text: ctx.fs.readFile(ctx.p(f)) });
    } catch (e) { ctx.err(`sed: can't read ${f}: ${e.message}\n`); ctx.fail = 2; }
  }
  if (o.i || o.s) {
    for (const f of files) {
      if (exit !== null) break;
      edit(f.text, s => {
        if (!o.i) { ctx.out(s); return; }
        if (suffix !== undefined) ctx.fs.writeFile(ctx.p(suffix.includes('*') ? suffix.replace(/\*/g, f.name) : f.name + suffix), f.text);
        ctx.fs.writeFile(ctx.p(f.name), s);
      });
    }
  } else if (files.length) {
    // One long stream; only the last file may lack its final newline.
    const last = files.length - 1;
    edit(files.map((f, i) => (i < last && f.text && !f.text.endsWith('\n') ? f.text + '\n' : f.text)).join(''), ctx.out);
  }
  return exit || ctx.fail || 0;
};

commands.awk = ctx => {
  const vars = Object.create(null), args = [], progs = [];
  let FS = ' ';
  const a = ctx.args;
  const assign = s => {
    const m = /^([A-Za-z_]\w*)=([^]*)$/.exec(s);
    if (!m) { ctx.err(`awk: fatal: '${s}' argument to '-v' not in 'var=value' form\n`); return false; }
    vars[m[1]] = awkUnescape(m[2]);
    return true;
  };
  let i = 0;
  for (; i < a.length; i++) {
    if (a[i] === '--') { i++; break; }
    const m = /^-([Fvf])([^]*)$/.exec(a[i]) ?? (/^--(?:assign|field-separator|file)=/.test(a[i]) ? [null, { a: 'v', f: a[i][4] === 'l' ? 'f' : 'F' }[a[i][2] === 'a' ? 'a' : 'f'], a[i].slice(a[i].indexOf('=') + 1)] : null);
    if (!m) { if (a[i][0] === '-' && a[i].length > 1) throw new Usage(`invalid option -- '${a[i].slice(1)}'`); break; }
    const v = m[2] || a[++i];
    if (v === undefined) throw new Usage(`option requires an argument -- '${m[1]}'`);
    if (m[1] === 'F') FS = v === 't' ? '\t' : awkUnescape(v);
    else if (m[1] === 'v') { if (!assign(v)) return 2; } else {
      try { progs.push(ctx.fs.readFile(ctx.p(v))); } catch (e) { ctx.err(`awk: fatal: cannot open source file '${v}' for reading: ${e.message}\n`); return 2; }
    }
  }
  args.push(...a.slice(i));
  if (!progs.length) {
    if (!args.length) { ctx.err("Usage: awk [-F fs] [-v var=value] 'program' [file ...]\n"); return 2; }
    progs.push(args.shift());
  }
  const env = Object.create(null);
  for (const k of ctx.sh.exported) if (k in ctx.sh.env) env[k] = ctx.sh.env[k];
  let k = 0, any = false, failed = false;
  // Operands of the form var=value are assignments that happen when their turn comes.
  const files = set => {
    while (k < args.length) {
      const f = args[k++], m = /^([A-Za-z_]\w*)=([^]*)$/.exec(f);
      if (m) { set(m[1], awkUnescape(m[2])); continue; }
      any = true;
      const got = readAll(ctx, [f])[0];
      if (got) return got;
      failed = true;
    }
    if (any) return null;
    any = true;
    return { name: '', text: ctx.stdin ?? '' };
  };
  const host = {
    read: p => { if (p === '-' || p === '/dev/stdin') return ctx.stdin ?? ''; try { return ctx.fs.readFile(ctx.p(p)); } catch { return undefined; } },
    write: (p, text, append) => {
      if (p === '/dev/stdout') ctx.out(text); else if (p === '/dev/stderr') ctx.err(text);
      else { try { ctx.fs.writeFile(ctx.p(p), text, append); } catch (e) { throw new AwkError(`fatal: cannot redirect to '${p}': ${e.message}`); } }
    },
    run: (cmd, stdin) => {
      let out = '';
      const io = { ...ctx.io, tty: false, out: s => { out += s; } };
      if (stdin !== null && stdin !== undefined) io.in = { text: stdin, pos: 0 };
      const code = ctx.sh.runScript(cmd, ['sh'], io, true);
      return { out, code };
    },
    strftime: (fmt, ts) => strftime(fmt, new Date(ts * 1000)),
  };
  try {
    const code = awkRun(progs.join('\n'), { out: ctx.out, FS, vars, env, files, host });
    return code || (failed ? 2 : 0);
  } catch (e) {
    if (!(e instanceof AwkError)) throw e;
    ctx.err(`awk: ${e.message}\n`);
    return 2;
  }
};

commands.tee = ctx => {
  const { o, rest } = opts(ctx, 'aip', '', { '--append': 'a' });
  const data = ctx.stdin ?? '';
  for (const f of rest) {
    try { ctx.fs.writeFile(ctx.p(f), data, !!o.a); } catch (e) { ctx.err(`tee: ${f}: ${e.message}\n`); ctx.fail = 1; }
  }
  ctx.out(data);
};

// Run a program for another command (sudo, env, xargs, find -exec): shell builtins such as cd
// and functions do not exist there. missing() reports that and gives the exit code.
export function runProgram(ctx, argv, io, missing) {
  ctx.sh.tick();
  if (BUILTINS.has(argv[0]) && !DUAL.has(argv[0])) return missing(argv[0]);
  return ctx.sh.execArgv(argv, io, true);
}

commands.xargs = ctx => {
  const { o, rest } = opts(ctx, 'tr0px', 'nILPdasE', { '--null': '0', '--no-run-if-empty': 'r', '--max-args': 'n', '--max-lines': 'L', '--max-procs': 'P', '--delimiter': 'd', '--verbose': 't', '--arg-file': 'a', '--replace': 'I' }, true);
  for (const k of 'nLP') {
    if (o[k] !== undefined && (!/^\d+$/.test(o[k]) || (k !== 'P' && +o[k] < 1))) throw new Usage(/^-?\d+$/.test(o[k]) ? `value ${o[k]} for -${k} option should be >= 1` : `invalid number "${o[k]}" for -${k} option`);
  }
  const cmd = rest.length ? rest : ['echo'];
  const io = { ...ctx.io, stdin: null, in: null };
  const text = (o.a !== undefined ? readAll(ctx, [o.a])[0]?.text : ctx.stdin) ?? '';
  let code = 0;
  // Returns false to stop: the command does not exist or asked for it with 255.
  const run = argv => {
    if (o.t) ctx.err(argv.map(shellQuote).join(' ') + '\n');
    const c = runProgram(ctx, argv, io, n => { ctx.err(`xargs: ${n}: No such file or directory\n`); return 127; });
    if (c === 126 || c === 127) { code = c; return false; }
    if (c === 255) { ctx.err(`xargs: ${argv[0]}: exited with status 255; aborting\n`); code = 124; return false; }
    if (c) code = 123;
    return true;
  };
  // Items of the input, line by line: quotes and backslashes protect blanks.
  let rows;
  if (o['0'] || o.d !== undefined) {
    const d = o['0'] ? '\0' : unescape(o.d, 'printf');
    const parts = text.split(d);
    if (parts[parts.length - 1] === '') parts.pop();
    rows = parts.map(p => [p]);
  } else {
    rows = [];
    for (const l of lines(text)) {
      const row = [], src = o.I !== undefined ? l.trimStart() : l;
      let cur = '', has = false, i = 0;
      while (i < src.length) {
        const c = src[i];
        if (c === '"' || c === "'") {
          const j = src.indexOf(c, i + 1);
          if (j < 0) { ctx.err(`xargs: unmatched ${c === '"' ? 'double' : 'single'} quote; by default quotes are special to xargs unless you use the -0 option\n`); return 1; }
          cur += src.slice(i + 1, j); has = true; i = j + 1;
        } else if (c === '\\') { cur += src[i + 1] ?? ''; has = true; i += 2; }
        else if (o.I === undefined && /\s/.test(c)) { if (has) row.push(cur); cur = ''; has = false; i++; }
        else { cur += c; has = true; i++; }
      }
      if (has) row.push(cur);
      if (row.length) rows.push(row);
    }
  }
  if (o.I !== undefined) {
    for (const [l] of rows) if (!run(cmd.map(a => a.split(o.I).join(l)))) break;
    return code;
  }
  if (!rows.length) { if (!o.r) run(cmd); return code; }
  const items = rows.flat();
  const groups = [];
  if (o.L) for (let i = 0; i < rows.length; i += +o.L) groups.push(rows.slice(i, i + +o.L).flat());
  else for (let i = 0, n = +(o.n ?? items.length); i < items.length; i += n) groups.push(items.slice(i, i + n));
  for (const g of groups) if (!run([...cmd, ...g])) break;
  return code;
};

// Differences between two lists of lines as hunks { a0, a1, b0, b1 }.
function diffLines(a, b, same) {
  let s = 0, ea = a.length, eb = b.length;
  while (s < ea && s < eb && same(a[s], b[s])) s++;
  while (ea > s && eb > s && same(a[ea - 1], b[eb - 1])) { ea--; eb--; }
  const n = ea - s, m = eb - s;
  if (!n && !m) return [];
  // The table grows with n*m; files that differ this much are shown as one change.
  if (!n || !m || n * m > 4000000) return [{ a0: s, a1: ea, b0: s, b1: eb }];
  const w = m + 1, L = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = same(a[s + i], b[s + j]) ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1]);
  const hunks = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && same(a[s + i], b[s + j])) { i++; j++; continue; }
    const h = { a0: s + i, b0: s + j };
    while ((i < n || j < m) && !(i < n && j < m && same(a[s + i], b[s + j]))) {
      if (j >= m || (i < n && L[(i + 1) * w + j] >= L[i * w + j + 1])) i++; else j++;
    }
    hunks.push({ ...h, a1: s + i, b1: s + j });
  }
  return hunks;
}

commands.diff = ctx => {
  const { o, rest } = opts(ctx, 'qsuirwbBNa', 'U', { '--brief': 'q', '--unified': 'u', '--ignore-case': 'i', '--recursive': 'r', '--ignore-all-space': 'w', '--ignore-space-change': 'b', '--ignore-blank-lines': 'B', '--report-identical-files': 's', '--color': '_', '--new-file': 'N' });
  if (rest.length < 2) throw new Usage(`missing operand after '${rest[0] ?? 'diff'}'`);
  if (rest.length > 2) throw new Usage(`extra operand '${rest[2]}'`);
  if (o.U !== undefined && !/^\d+$/.test(o.U)) throw new Usage(`invalid context length '${o.U}'`);
  const around = +(o.U ?? 3);
  const norm = l => { if (o.w) l = l.replace(/\s+/g, ''); else if (o.b) l = l.replace(/\s+/g, ' ').trimEnd(); return o.i ? l.toLowerCase() : l; };
  const same = o.w || o.b || o.i ? (x, y) => norm(x) === norm(y) : (x, y) => x === y;
  const paint = (c, s) => (ctx.tty ? c + s + C.r : s) + '\n';
  const stat = f => (f === '-' ? { t: 'f' } : ctx.fs.lookup(ctx.p(f)));
  const flags = ctx.args.filter(x => /^-./.test(x)).join(' ');
  const pair = (fa, fb, header) => {
    let na, nb;
    try { na = stat(fa); } catch (e) { ctx.err(`diff: ${fa}: ${e.message}\n`); na = null; }
    try { nb = stat(fb); } catch (e) { ctx.err(`diff: ${fb}: ${e.message}\n`); nb = null; }
    if (!na || !nb) return 2;
    if (na.t === 'd' && nb.t === 'd') {
      let code = 0;
      const names = [...new Set([...Object.keys(na.c), ...Object.keys(nb.c)])].sort(cmpS);
      for (const n of names) {
        const x = child(na, n), y = child(nb, n);
        if (!x || !y) { ctx.out(`Only in ${x ? fa : fb}: ${n}\n`); code = Math.max(code, 1); }
        else if (x.t === 'd' && y.t === 'd' && !o.r) ctx.out(`Common subdirectories: ${joinPath(fa, n)} and ${joinPath(fb, n)}\n`);
        else code = Math.max(code, pair(joinPath(fa, n), joinPath(fb, n), true));
      }
      return code;
    }
    if (na.t === 'd') return pair(joinPath(fa, baseName(fb)), fb, header);
    if (nb.t === 'd') return pair(fa, joinPath(fb, baseName(fa)), header);
    const got = readAll(ctx, [fa, fb]);
    if (got.length < 2) return 2;
    const a = lines(got[0].text), b = lines(got[1].text);
    // A missing newline at the end counts as a difference of the last line.
    const cut = got.map(f => f.text !== '' && !f.text.endsWith('\n'));
    if (cut[0] !== cut[1]) { if (cut[0]) a[a.length - 1] += '\0'; else b[b.length - 1] += '\0'; }
    let hunks = diffLines(a, b, same);
    if (o.B) hunks = hunks.filter(h => [...a.slice(h.a0, h.a1), ...b.slice(h.b0, h.b1)].some(l => l !== ''));
    if (!hunks.length) { if (o.s) ctx.out(`Files ${fa} and ${fb} are identical\n`); return 0; }
    if (o.q) { ctx.out(`Files ${fa} and ${fb} differ\n`); return 1; }
    if (header) ctx.out(`diff ${flags ? flags + ' ' : ''}${fa} ${fb}\n`);
    const line = (c, mark, l, x, k) => {
      const noNl = l.endsWith('\0') || (cut[x] && k === (x ? b : a).length - 1);
      ctx.out(paint(c, mark + l.replace(/\0$/, '')) + (noNl ? '\\ No newline at end of file\n' : ''));
    };
    if (o.u || o.U !== undefined) {
      const time = n => strftime('%Y-%m-%d %H:%M:%S.000000000 %z', new Date((n.mt ?? Date.now() / 1000) * 1000));
      ctx.out(paint(C.b, `--- ${fa}\t${time(na)}`) + paint(C.b, `+++ ${fb}\t${time(nb)}`));
      for (let i = 0; i < hunks.length;) {
        // Hunks whose context would touch are printed together.
        let j = i;
        while (j + 1 < hunks.length && hunks[j + 1].a0 - hunks[j].a1 <= 2 * around) j++;
        const a0 = Math.max(0, hunks[i].a0 - around), b0 = Math.max(0, hunks[i].b0 - around);
        const a1 = Math.min(a.length, hunks[j].a1 + around), b1 = Math.min(b.length, hunks[j].b1 + around);
        const r = (s, e) => (e - s === 1 ? s + 1 : `${e === s ? s : s + 1},${e - s}`);
        ctx.out(paint(C.cyan, `@@ -${r(a0, a1)} +${r(b0, b1)} @@`));
        let p = a0;
        for (; i <= j; i++) {
          const h = hunks[i];
          for (; p < h.a0; p++) line('', ' ', a[p], 0, p);
          for (let k = h.a0; k < h.a1; k++) line(C.red, '-', a[k], 0, k);
          for (let k = h.b0; k < h.b1; k++) line(C.green, '+', b[k], 1, k);
          p = h.a1;
        }
        for (; p < a1; p++) line('', ' ', a[p], 0, p);
      }
      return 1;
    }
    const rng = (s, e) => (e - s <= 1 ? String(e - s === 0 ? s : s + 1) : `${s + 1},${e}`);
    for (const h of hunks) {
      const del = h.a1 > h.a0, add = h.b1 > h.b0;
      ctx.out(`${rng(h.a0, h.a1)}${del && add ? 'c' : del ? 'd' : 'a'}${rng(h.b0, h.b1)}\n`);
      for (let k = h.a0; k < h.a1; k++) line(C.red, '< ', a[k], 0, k);
      if (del && add) ctx.out('---\n');
      for (let k = h.b0; k < h.b1; k++) line(C.green, '> ', b[k], 1, k);
    }
    return 1;
  };
  return pair(rest[0], rest[1], false);
};
commands.cmp = ctx => {
  const { o, rest } = opts(ctx, 's', '', { '--silent': 's', '--quiet': 's' });
  if (rest.length < 2) throw new Usage(`missing operand after '${rest[0] ?? 'cmp'}'`);
  const got = readAll(ctx, rest.slice(0, 2));
  if (got.length < 2) return 2;
  const [a, b] = got.map(f => new TextEncoder().encode(f.text));
  const n = Math.min(a.length, b.length);
  let i = 0, line = 1;
  while (i < n && a[i] === b[i]) if (a[i++] === 10) line++;
  if (i === a.length && i === b.length) return 0;
  if (!o.s) {
    if (i < n) ctx.out(`${rest[0]} ${rest[1]} differ: byte ${i + 1}, line ${line}\n`);
    else ctx.err(`cmp: EOF on ${rest[a.length < b.length ? 0 : 1]} ${n ? `after byte ${n}, line ${line - (a[n - 1] === 10 || b[n - 1] === 10 ? 1 : 0)}` : 'which is empty'}\n`);
  }
  return 1;
};

commands.base64 = ctx => {
  const { o, rest } = opts(ctx, 'di', 'w', { '--decode': 'd', '--wrap': 'w', '--ignore-garbage': 'i' });
  if (o.w !== undefined && !/^\d+$/.test(o.w)) throw new Usage(`invalid wrap size: '${o.w}'`, { bare: true });
  const f = readAll(ctx, rest.slice(0, 1))[0];
  if (!f) return 1;
  if (o.d) {
    try {
      const bin = atob(f.text.replace(/\s+/g, ''));
      ctx.out(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))));
    } catch { ctx.err('base64: invalid input\n'); return 1; }
  } else {
    const bytes = new TextEncoder().encode(f.text);
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    const s = btoa(bin), w = +(o.w ?? 76);
    if (s) ctx.out(w ? s.match(new RegExp(`.{1,${Math.min(w, 60000)}}`, 'g')).join('\n') + '\n' : s);
  }
};

commands.seq = ctx => {
  // Negative numbers are operands, not options.
  let sep = '\n', wide = false, fmt = null;
  const given = [];
  const a = ctx.args;
  for (let i = 0; i < a.length; i++) {
    const m = /^-([sf])([^]*)$/.exec(a[i]) ?? /^--(s|f)(?:eparator|ormat)=([^]*)$/.exec(a[i]);
    if (m) {
      const v = m[2] || a[++i];
      if (v === undefined) throw new Usage(`option requires an argument -- '${m[1]}'`);
      if (m[1] === 's') sep = unescape(v); else fmt = v;
    } else if (a[i] === '-w' || a[i] === '--equal-width') wide = true;
    else if (/^-[^\d.]/.test(a[i])) throw new Usage(`invalid option -- '${a[i][1]}'`);
    else if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(a[i])) throw new Usage(`invalid floating point argument: '${a[i]}'`);
    else given.push(a[i]);
  }
  const n = given.map(Number);
  if (!n.length) throw new Usage('missing operand');
  if (n.length > 3) throw new Usage(`extra operand '${given[3]}'`);
  const [first, step, last] = n.length === 1 ? [1, 1, n[0]] : n.length === 2 ? [n[0], 1, n[1]] : n;
  if (!step) throw new Usage(`invalid Zero increment value: '${given[1]}'`);
  const conv = fmt === null ? null : /^((?:[^%]|%%)*)%([-+ 0#']*)(\d*)(?:\.(\d+))?([aefgAEFG])((?:[^%]|%%)*)$/.exec(fmt);
  if (fmt !== null && !conv) throw new Usage(`format '${fmt}' has ${/%/.test(fmt.replace(/%%/g, '')) ? 'unknown directive' : 'no % directive'}`);
  // Each value is counted from the first one, so 0.1 steps don't pile up rounding errors.
  const digits = given.length > 1 ? Math.min(20, Math.max(...given.slice(0, 2).map(x => (x.split('.')[1] ?? '').length))) : 0;
  const count = Math.min(10000, Math.floor((last - first) / step + 1e-9) + 1);
  const vals = [];
  for (let k = 0; k < count; k++) vals.push(first + k * step);
  let out = vals.map(v => (conv ? conv[1].replace(/%%/g, '%') + cfmt(conv[2], +conv[3] || 0, conv[4] === undefined ? undefined : +conv[4], conv[5], v) + conv[6].replace(/%%/g, '%') : v.toFixed(digits)));
  if (wide && !conv) { const w = Math.max(...out.map(x => x.length), 0); out = out.map(x => (x[0] === '-' ? '-' + x.slice(1).padStart(w - 1, '0') : x.padStart(w, '0'))); }
  if (out.length) ctx.out(out.join(sep) + '\n');
};

commands.bc = ctx => {
  const { o, rest } = opts(ctx, 'lqs', '', { '--mathlib': 'l', '--quiet': 'q' });
  const bc = new Bc(o.l ? 20 : 0);
  // Files come first, then standard input.
  const inputs = rest.length ? readAll(ctx, rest).map(f => ({ ...f, file: true })) : [];
  inputs.push({ name: '(standard_in)', text: rest.length && ctx.tty ? '' : ctx.stdin ?? '' });
  for (const f of inputs) {
    const ls = lines(f.text.replace(/\/\*[^]*?\*\//g, m => m.replace(/[^\n]/g, '')).replace(/\\\n/g, ''));
    for (let k = 0; k < ls.length; k++) {
      for (const st of ls[k].replace(/#.*/, '').match(/(?:"[^"]*"|[^;"])+/g) ?? []) {
        const s = st.trim();
        if (!s) continue;
        if (s === 'quit' || s === 'halt') return 0;
        const str = /^"([^"]*)"$/.exec(s);
        if (str) { ctx.out(str[1]); continue; }
        ctx.sh.tick();
        try {
          const items = /^print\b/.test(s) ? s.slice(5).match(/(?:"[^"]*"|[^,"])+/g) ?? [] : null;
          if (items) { for (const it of items) { const q = /^\s*"([^"]*)"\s*$/.exec(it); ctx.out(q ? unescape(q[1]) : bc.run(`(${it})`) ?? ''); } continue; }
          const v = bc.run(s);
          // Long numbers are wrapped like bc does it.
          if (v !== null) ctx.out((v.length > 69 ? v.match(/.{1,69}/g).join('\\\n') : v) + '\n');
        } catch (e) {
          if (!(e instanceof AwkError)) throw e;
          ctx.err(e.message === 'syntax error' ? `${f.name} ${k + 1}: syntax error\n` : `Runtime error (func=(main), adr=${s.length}): ${e.message}\n`);
          break;
        }
      }
    }
  }
};

// ---------- search ----------

const FIND_TIME = { min: 60, time: 86400 };
commands.find = ctx => {
  const a = [...ctx.args], fs = ctx.fs;
  const bare = { bare: true };
  const paths = [];
  while (a.length && /^-[HLP]$/.test(a[0])) a.shift();
  while (a.length && !a[0].startsWith('-') && !['!', '(', ')', ','].includes(a[0])) paths.push(a.shift());
  if (!paths.length) paths.push('.');
  let maxd = Infinity, mind = 0, depthFirst = false, acts = false, code = 0;
  const need = flag => { if (!a.length) throw new Usage(`missing argument to \`${flag}'`, bare); return a.shift(); };
  const batches = []; // -exec ... {} + runs once at the end
  const missing = n => { ctx.err(`find: ‘${n}’: No such file or directory\n`); return 1; };
  const exec = argv => runProgram(ctx, argv, { ...ctx.io, stdin: null, in: null }, missing);
  const amount = (flag, s, re = /^([+-]?)(\d+(?:\.\d+)?)$/) => {
    const m = re.exec(s);
    if (!m) throw new Usage(`invalid argument \`${s}' to \`${flag}'`, bare);
    return m;
  };
  const cmpN = (sign, x, n) => (sign === '+' ? x > n : sign === '-' ? x < n : x === n);
  const fmt = (f, e) => f.replace(/%(-?\d*)(?:(T|A|C)(.)|([a-zA-Z%]))/g, (m, w, t, tc, c) => {
    const n = e.node, d = new Date(n.mt * 1000);
    const dir = e.disp.includes('/') ? e.disp.replace(/\/[^/]*$/, '') || '/' : '.';
    const v = t ? (tc === '@' ? `${n.mt}.0000000000` : strftime('%' + tc, d)) : {
      p: e.disp, f: e.disp === '/' ? '/' : baseName(e.disp), h: dir, P: e.depth ? e.disp.slice(e.root.length).replace(/^\//, '') : '', H: e.root,
      s: fs.size(n), m: (n.m & 0o7777).toString(8), M: modeStr(n), u: n.o, g: n.g, d: e.depth, y: n.t, l: n.t === 'l' ? n.to : '',
      t: strftime('%a %b %e %H:%M:%S.0000000000 %Y', d), U: UID[n.o] ?? 1000, G: UID[n.g] ?? 1000, n: n.t === 'd' ? 2 : 1, '%': '%',
    }[c];
    return v === undefined ? m : cfmt(w.startsWith('-') ? '-' : '', Math.abs(+w) || 0, undefined, 's', String(v));
  });
  const prim = () => {
    const t = a.shift();
    if (t === '!' || t === '-not') { if (!a.length) throw new Usage(`expected an expression after '${t}'`, bare); const x = prim(); return e => !x(e); }
    if (t === '(') {
      const x = or();
      if (a.shift() !== ')') throw new Usage("invalid expression; I was expecting to find a ')' somewhere but did not see one.", bare);
      return x;
    }
    const glob = icase => { const re = globRe(need(t), icase); return s => re.test(s); };
    switch (t) {
      case '-name': case '-iname': { const g = glob(t === '-iname'); return e => g(baseName(e.disp.replace(/(.)\/+$/, '$1')) || '/'); }
      case '-path': case '-wholename': case '-ipath': { const g = glob(t === '-ipath'); return e => g(e.disp); }
      case '-regex': case '-iregex': {
        const src = need(t);
        let re;
        try { re = toRegex(src, { line: true, global: false, icase: t === '-iregex' }); } catch (e) { throw new Usage(`failed to compile regular expression '${src}': ${e.message}`, bare); }
        return e => re.test(e.disp);
      }
      case '-type': {
        const k = need(t).split(',');
        for (const x of k) if (!/^[fdlbcps]$/.test(x)) throw new Usage(`Unknown argument to -type: ${x}`, bare);
        return e => k.includes(e.node.t);
      }
      case '-maxdepth': case '-mindepth': {
        const v = need(t);
        if (!/^\d+$/.test(v)) throw new Usage(`Expected a positive decimal integer argument to ${t}, but got '${v}'`, bare);
        if (t === '-maxdepth') maxd = +v; else mind = +v;
        return () => true;
      }
      case '-empty': return e => (e.node.t === 'd' ? !Object.keys(e.node.c).length : e.node.t === 'f' && !e.node.d);
      case '-user': case '-group': {
        const u = need(t), key = t === '-user' ? 'o' : 'g';
        if (UID[u] === undefined && !/^\d+$/.test(u) && !['sudo'].includes(u)) throw new Usage(`invalid ${t.slice(1)} name or GID argument to ${t}: '${u}'`.replace('user name or GID', 'user name or UID'), bare);
        return e => e.node[key] === u || String(UID[e.node[key]]) === u;
      }
      case '-perm': {
        const v = need(t), how = /^[-/]/.exec(v)?.[0], spec = how ? v.slice(1) : v;
        const make = modeOf(spec);
        if (!make) throw new Usage(`invalid mode '${v}'`, bare);
        const m = make({ t: 'f', m: 0 }, 0);
        return e => { const x = e.node.m & 0o7777; return how === '-' ? (x & m) === m : how === '/' ? !m || (x & m) !== 0 : x === m; };
      }
      case '-size': {
        const m = amount(t, need(t), /^([+-]?)(\d+)([bckwMG]?)$/);
        const unit = { c: 1, w: 2, k: 1024, M: 1048576, G: 1073741824 }[m[3]] ?? 512;
        return e => cmpN(m[1], Math.ceil(fs.size(e.node) / unit), +m[2]);
      }
      case '-mtime': case '-mmin': case '-atime': case '-amin': case '-ctime': case '-cmin': {
        const m = amount(t, need(t)), unit = FIND_TIME[t.slice(2)];
        // -mmin rounds up, -mtime down (whole days).
        return e => { const x = Math.max(0, now() - e.node.mt) / unit; return cmpN(m[1], unit === 60 ? Math.ceil(x) : Math.floor(x), +m[2]); };
      }
      case '-newer': {
        const f = need(t), n = fs.tryLookup(ctx.p(f));
        if (!n) throw new Usage(`‘${f}’: No such file or directory`, bare);
        return e => e.node.mt > n.mt; }
      case '-readable': return e => fs.can(e.node, 'r');
      case '-writable': return e => fs.can(e.node, 'w');
      case '-executable': return e => fs.can(e.node, 'x');
      case '-true': return () => true;
      case '-false': return () => false;
      case '-depth': depthFirst = true; return () => true;
      case '-prune': return e => { e.prune = true; return true; };
      case '-print': acts = true; return e => { ctx.out(e.disp + '\n'); return true; };
      case '-print0': acts = true; return e => { ctx.out(e.disp + '\0'); return true; };
      case '-printf': { acts = true; const f = unescape(need(t), 'printf'); return e => { ctx.out(fmt(f, e)); return true; }; }
      case '-delete':
        acts = depthFirst = true;
        return e => {
          if (e.disp === '.') return true;
          try {
            if (e.node.t === 'd' && Object.keys(e.node.c).length) throw new FsError('ENOTEMPTY');
            fs.remove(e.path);
            return true;
          } catch (er) { ctx.err(`find: cannot delete ‘${e.disp}’: ${er.message}\n`); code = 1; return false; }
        };
      case '-exec': case '-execdir': case '-ok': {
        acts = true;
        const argv = [];
        while (a.length && a[0] !== ';' && !(a[0] === '+' && argv[argv.length - 1] === '{}')) argv.push(a.shift());
        if (!a.length || !argv.length) throw new Usage(`missing argument to \`${t}'`, bare);
        if (a.shift() === '+') { const b = { argv: argv.slice(0, -1), files: [] }; batches.push(b); return e => { b.files.push(e.disp); return true; }; }
        return e => exec(argv.map(x => x.split('{}').join(e.disp))) === 0;
      }
      default:
        throw new Usage(t.startsWith('-') ? `unknown predicate \`${t}'` : t === ')' ? "invalid expression; you have too many ')'" : `paths must precede expression: \`${t}'`, bare);
    }
  };
  const and = () => { let l = prim(); while (a.length && ![')', '-o', '-or', ','].includes(a[0])) { if (a[0] === '-a' || a[0] === '-and') a.shift(); const x = l, r = prim(); l = e => x(e) && r(e); } return l; };
  const or = () => { let l = and(); while (a[0] === '-o' || a[0] === '-or') { a.shift(); const x = l, r = and(); l = e => x(e) || r(e); } return l; };
  let test = () => true;
  if (a.length) {
    test = or();
    if (a.length) throw new Usage("invalid expression; you have too many ')'", bare);
  }
  const visit = (root, disp, path, depth) => {
    const node = fs.tryLookup(path, false);
    if (!node) return;
    const e = { root, disp, path, node, depth };
    const check = () => { if (depth >= mind && test(e) && !acts) ctx.out(disp + '\n'); };
    if (!depthFirst) check();
    if (node.t === 'd' && depth < maxd && !e.prune) {
      let names = [];
      try { names = fs.readdir(path); } catch (er) { ctx.err(`find: ‘${disp}’: ${er.message}\n`); code = 1; }
      for (const n of names) visit(root, joinPath(disp, n), joinPath(path, n), depth + 1);
    }
    if (depthFirst) check();
  };
  for (const p of paths) {
    if (!fs.tryLookup(ctx.p(p), false)) { ctx.err(`find: ‘${p}’: No such file or directory\n`); code = 1; continue; }
    visit(p, p, ctx.p(p), 0);
  }
  for (const b of batches) if (b.files.length && exec([...b.argv, ...b.files])) code = 1;
  return code;
};

commands.which = ctx => {
  const { rest } = opts(ctx, 'a');
  if (!rest.length) return 1;
  for (const n of rest) {
    const node = n.includes('/') ? ctx.fs.tryLookup(ctx.p(n)) : null;
    if (node?.t === 'f' && node.m & 0o111) ctx.out(n + '\n');
    else if (commands[n] && (!BUILTINS.has(n) || DUAL.has(n))) ctx.out(`/usr/bin/${n}\n`); else ctx.fail = 1;
  }
};

// ---------- permissions ----------

// Compile a mode like 755 or u+x,go-w into (node, umask) => new mode bits; null if it is invalid.
function modeOf(spec) {
  if (/^[0-7]{1,4}$/.test(spec)) return n => (n.t === 'd' && spec.length < 4 ? n.m & 0o6000 : 0) | parseInt(spec, 8);
  const clauses = [];
  for (const c of spec.split(',')) {
    const m = /^([ugoa]*)((?:[+\-=](?:[ugo]|[rwxXst]*))+)$/.exec(c);
    if (!m) return null;
    for (const p of m[2].matchAll(/([+\-=])([ugo]|[rwxXst]*)/g)) clauses.push([m[1], p[1], p[2]]);
  }
  return (n, umask) => {
    let m = n.m;
    for (const [who, op, perms] of clauses) {
      let bits = 0, special = 0;
      if (/^[ugo]$/.test(perms)) bits = (m >> { u: 6, g: 3, o: 0 }[perms]) & 7;
      else for (const p of perms) bits |= p === 'r' ? 4 : p === 'w' ? 2 : p === 'x' || (p === 'X' && (n.t === 'd' || m & 0o111)) ? 1 : 0;
      let mask = 0, all = 0;
      for (const w of who || 'a') {
        for (const x of w === 'u' ? 'u' : w === 'g' ? 'g' : w === 'o' ? 'o' : 'ugo') {
          const sh = { u: 6, g: 3, o: 0 }[x];
          mask |= bits << sh; all |= 7 << sh;
          if (perms.includes('s') && x !== 'o') special |= x === 'u' ? 0o4000 : 0o2000;
        }
      }
      if (perms.includes('t')) special |= 0o1000;
      if (!who) mask &= ~umask; // +w without a letter respects the umask
      mask |= special;
      m = op === '+' ? m | mask : op === '-' ? m & ~mask : (m & ~all) | mask;
    }
    return m;
  };
}
commands.chmod = ctx => {
  const long = { '--recursive': '-R', '--verbose': '-v', '--silent': '-f', '--quiet': '-f' };
  const all = ctx.args.map(x => long[x] ?? x);
  const a = all.filter(x => !/^-[Rvfc]+$/.test(x) && x !== '--');
  const rec = all.some(x => /^-[vfc]*R/.test(x)), verbose = all.some(x => /^-[Rfc]*v/.test(x));
  if (a.length < 2) throw new Usage(a.length ? `missing operand after '${a[0]}'` : 'missing operand');
  const spec = a.shift();
  const apply = modeOf(spec);
  if (!apply) throw new Usage(`invalid mode: '${spec}'`);
  const show = m => `${(m & 0o7777).toString(8).padStart(4, '0')} (${modeStr({ t: 'f', m }).slice(1)})`;
  for (const f of a) {
    try {
      const root = ctx.fs.lookup(ctx.p(f));
      const nodes = rec ? walk(ctx.fs, f, ctx.p(f), 0, (dd, e) => { ctx.err(`chmod: cannot read directory '${dd}': ${e.message}\n`); ctx.fail = 1; }) : [{ node: root, disp: f }];
      for (const { node: n, disp } of nodes) {
        if (rec && n.t === 'l') continue;
        if (ctx.fs.user !== 'root' && n.o !== ctx.fs.user) { ctx.err(`chmod: changing permissions of '${disp}': Operation not permitted\n`); ctx.fail = 1; continue; }
        const old = n.m;
        n.m = apply(n, ctx.fs.umask);
        if (verbose) ctx.out(old === n.m ? `mode of '${disp}' retained as ${show(n.m)}\n` : `mode of '${disp}' changed from ${show(old)} to ${show(n.m)}\n`);
      }
    } catch (e) { ctx.err(`chmod: cannot access '${f}': ${e.message}\n`); ctx.fail = 1; }
  }
};

commands.chown = ctx => {
  const a = ctx.args.filter(x => !/^-[Rvf]+$/.test(x));
  const rec = ctx.args.some(x => /^-[vf]*R/.test(x));
  if (a.length < 2) throw new Usage('missing operand');
  const [user, group] = a.shift().split(':');
  for (const f of a) {
    try {
      ctx.fs.lookup(ctx.p(f));
      if (ctx.fs.user !== 'root') { ctx.err(`chown: changing ownership of '${f}': Operation not permitted\n`); ctx.fail = 1; continue; }
      for (const e of rec ? walk(ctx.fs, f, ctx.p(f)) : [{ node: ctx.fs.lookup(ctx.p(f)) }]) {
        if (user) e.node.o = user;
        if (group) e.node.g = group;
      }
    } catch (e) { ctx.err(`chown: cannot access '${f}': ${e.message}\n`); ctx.fail = 1; }
  }
};

commands.sudo = ctx => {
  const a = ctx.args.filter((x, i) => !(i === 0 && /^-[EHn]+$/.test(x)));
  if (!a.length) { ctx.err('usage: sudo command\n'); return 1; }
  if (['su', '-i', '-s', 'bash', 'sh'].includes(a[0]) && a.length <= 2) {
    ctx.err('sudo: root shells are locked in this simulation - use "sudo <command>"\n');
    return 1;
  }
  const sh = ctx.sh;
  if (!sh.flags.lectured) {
    sh.flags.lectured = true;
    ctx.err('We trust you have received the usual lecture from the local System\nAdministrator. It usually boils down to these three things:\n\n    #1) Respect the privacy of others.\n    #2) Think before you type.\n    #3) With great power comes great responsibility.\n\n');
  }
  const prev = ctx.fs.user;
  ctx.fs.user = 'root';
  try { return runProgram(ctx, a, ctx.io, n => { ctx.err(`sudo: ${n}: command not found\n`); return 1; }); } finally { ctx.fs.user = prev; }
};
commands.su = ctx => { ctx.err('su: Authentication failure\n'); return 1; };
commands.passwd = ctx => { ctx.err('passwd: Authentication token manipulation error\npasswd: password unchanged\n'); return 10; };

// ---------- system ----------

commands.whoami = ctx => { ctx.out(ctx.fs.user + '\n'); };
commands.id = ctx => {
  const { o, rest } = opts(ctx, 'ugGnr', '', { '--user': 'u', '--group': 'g', '--groups': 'G', '--name': 'n', '--real': 'r' });
  const who = rest[0] ?? ctx.fs.user;
  if (UID[who] === undefined) { ctx.err(`id: '${who}': no such user\n`); return 1; }
  const groups = [[UID[who], who], ...(who === 'hacker' ? [[27, 'sudo']] : [])];
  if ([o.u, o.g, o.G].filter(Boolean).length > 1) throw new Usage('cannot print "only" of more than one choice', { bare: true });
  if (o.u || o.g) ctx.out(`${o.n ? who : UID[who]}\n`);
  else if (o.G) ctx.out(groups.map(g => g[o.n ? 1 : 0]).join(' ') + '\n');
  else if (o.n) throw new Usage('cannot print only names or real IDs in default format', { bare: true });
  else ctx.out(`uid=${UID[who]}(${who}) gid=${UID[who]}(${who}) groups=${groups.map(g => `${g[0]}(${g[1]})`).join(',')}\n`);
};
commands.groups = ctx => { ctx.out(ctx.fs.user === 'root' ? 'root\n' : 'hacker sudo\n'); };
commands.hostname = ctx => { ctx.out(/^(-I|-i|--(all-)?ip-address(es)?)$/.test(ctx.args[0] ?? '') ? (ctx.args[0] === '-i' ? '127.0.1.1\n' : '192.168.1.10 \n') : 'box\n'); };
commands.uname = ctx => {
  const { o } = opts(ctx, 'asnrvmo');
  const parts = { s: 'Linux', n: 'box', r: '6.8.0-hackterm', v: '#1 SMP PREEMPT_DYNAMIC', m: 'x86_64', o: 'GNU/Linux' };
  const keys = o.a ? 'snrvmo' : Object.keys(o).length ? 'snrvmo'.split('').filter(k => o[k]).join('') : 's';
  ctx.out([...keys].map(k => parts[k]).join(' ') + '\n');
};

// date(1) formats, also used by awk, printf, find and diff.
export function strftime(fmt, d, utc = false) {
  const g = k => d[(utc ? 'getUTC' : 'get') + k]();
  const Y = g('FullYear'), mo = g('Month'), day = g('Date'), H = g('Hours'), M = g('Minutes'), S = g('Seconds'), wd = g('Day');
  const yday = Math.round((Date.UTC(Y, mo, day) - Date.UTC(Y, 0, 1)) / 864e5) + 1;
  const off = utc ? 0 : -d.getTimezoneOffset();
  const zone = sep => (off < 0 ? '-' : '+') + pad(Math.floor(Math.abs(off) / 60)) + sep + pad(Math.abs(off) % 60);
  // ISO 8601 week: the one that holds the Thursday.
  const thu = new Date(Date.UTC(Y, mo, day + 4 - (wd || 7)));
  const week = Math.ceil(((thu - Date.UTC(thu.getUTCFullYear(), 0, 1)) / 864e5 + 1) / 7);
  const long = opt => new Date(Date.UTC(Y, mo, day)).toLocaleDateString('en-US', { ...opt, timeZone: 'UTC' });
  const one = (c, flag, width) => {
    // [value, width, padding character] or finished text
    const num = {
      d: [day, 2, '0'], e: [day, 2, ' '], H: [H, 2, '0'], I: [H % 12 || 12, 2, '0'], k: [H, 2, ' '], l: [H % 12 || 12, 2, ' '], m: [mo + 1, 2, '0'],
      M: [M, 2, '0'], S: [S, 2, '0'], j: [yday, 3, '0'], y: [Y % 100, 2, '0'], C: [Math.floor(Y / 100), 2, '0'], Y: [Y, 1, '0'], G: [thu.getUTCFullYear(), 1, '0'],
      g: [thu.getUTCFullYear() % 100, 2, '0'], V: [week, 2, '0'], u: [wd || 7, 1, '0'], w: [wd, 1, '0'], s: [Math.floor(d / 1000), 1, '0'],
      N: [(g('Milliseconds') * 1e6), 9, '0'], U: [Math.floor((yday + 6 - wd) / 7), 2, '0'], W: [Math.floor((yday + 6 - ((wd + 6) % 7)) / 7), 2, '0'], q: [Math.floor(mo / 3) + 1, 1, '0'],
    }[c];
    if (num) return flag === '-' ? String(num[0]) : String(num[0]).padStart(width || num[1], flag === '_' ? ' ' : flag === '0' ? '0' : num[2]);
    const sub = { F: '%Y-%m-%d', T: '%H:%M:%S', R: '%H:%M', D: '%m/%d/%y', c: '%a %b %e %H:%M:%S %Y', x: '%m/%d/%y', X: '%H:%M:%S', r: '%I:%M:%S %p', h: '%b' }[c];
    let s = sub ? strftime(sub, d, utc)
      : { a: DAY[wd], b: MON[mo], A: () => long({ weekday: 'long' }), B: () => long({ month: 'long' }), p: H < 12 ? 'AM' : 'PM', P: H < 12 ? 'am' : 'pm', n: '\n', t: '\t', '%': '%', z: zone(''), Z: utc ? 'UTC' : tzAbbr(d) }[c];
    if (typeof s === 'function') s = s();
    if (s === undefined) return null;
    return (flag === '^' ? s.toUpperCase() : s).padStart(width);
  };
  return fmt.replace(/%:z|%([-_0^#]?)(\d{0,3})([a-zA-Z%])/g, (m, flag, width, c) => (m === '%:z' ? zone(':') : one(c, flag, +width || 0) ?? m));
}

// The strings date -d and touch -d understand: 2024-01-31 12:30, @0, tomorrow, 3 days ago, next friday ...
// Returns null if the text makes no sense.
function parseDate(text, utc = false) {
  const n = new Date();
  // Wall-clock fields; relative parts are added at the end.
  const f = utc ? [n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), n.getUTCHours(), n.getUTCMinutes(), n.getUTCSeconds()]
    : [n.getFullYear(), n.getMonth(), n.getDate(), n.getHours(), n.getMinutes(), n.getSeconds()];
  let s = text.trim().toLowerCase(), zone = null, timeSet = false, dateSet = false, weekday = null;
  const add = [0, 0, 0, 0, 0, 0];
  let m;
  if ((m = /^@(-?\d+)(?:\.\d+)?$/.exec(s))) return new Date(+m[1] * 1000);
  const setDate = (y, mo, d) => {
    if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return false;
    f[0] = y; f[1] = mo - 1; f[2] = d; dateSet = true;
    return true;
  };
  const setTime = (h, mi, sec) => { if (h > 23 || mi > 59 || sec > 60) return false; f[3] = h; f[4] = mi; f[5] = sec; timeSet = true; return true; };
  const month = x => MON.findIndex(k => x.startsWith(k.toLowerCase())) + 1;
  const mon = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  const unit = { sec: [5, 1], second: [5, 1], min: [4, 1], minute: [4, 1], hour: [3, 1], day: [2, 1], week: [2, 7], fortnight: [2, 14], month: [1, 1], year: [0, 1] };
  const rules = [
    [/^(\d{4})-(\d{1,2})-(\d{1,2})(?=$|[\st])t?/, x => setDate(+x[1], +x[2], +x[3])],
    [/^(\d{4})\/(\d{1,2})\/(\d{1,2})\b/, x => setDate(+x[1], +x[2], +x[3])],
    [/^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/, x => setDate(+x[3], +x[1], +x[2])],
    [/^(\d{4})(\d\d)(\d\d)\b/, x => setDate(+x[1], +x[2], +x[3])],
    [new RegExp(`^${mon}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?![\\d:])`), x => setDate(+(x[3] ?? f[0]), month(x[1]), +x[2])],
    [new RegExp(`^(\\d{1,2})[\\s-]+${mon}(?:[\\s-]+(\\d{4}))?(?![\\d:])`), x => setDate(+(x[3] ?? f[0]), month(x[2]), +x[1])],
    [/^(\d{1,2}):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(am|pm)?/, x => setTime(x[4] ? (+x[1] % 12) + (x[4] === 'pm' ? 12 : 0) : +x[1], +x[2], +(x[3] ?? 0))],
    [/^(\d{1,2})\s*(am|pm)\b/, x => setTime((+x[1] % 12) + (x[2] === 'pm' ? 12 : 0), 0, 0)],
    [/^(utc|gmt|z)\b/, () => { zone = 0; return true; }],
    [/^([+-])(\d\d):?(\d\d)\b(?!\s*[a-z])/, x => { if (!timeSet) return false; zone = (x[1] === '-' ? -1 : 1) * (+x[2] * 60 + +x[3]); return true; }],
    [/^(now|today)\b/, () => true],
    [/^(midnight|noon)\b/, x => setTime(x[1] === 'noon' ? 12 : 0, 0, 0)],
    [/^(tomorrow|yesterday)\b/, x => { add[2] += x[1] === 'tomorrow' ? 1 : -1; return true; }],
    [/^(?:([+-]?)\s*(\d{1,6})|(next|last|this|an?))\s*(second|sec|minute|min|hour|day|week|fortnight|month|year)s?\b(\s+ago\b)?/, x => {
      const [k, by] = unit[x[4]];
      const c = x[2] !== undefined ? +(x[1] + x[2]) : { next: 1, last: -1, this: 0 }[x[3]] ?? 1;
      add[k] += c * by * (x[5] ? -1 : 1);
      return true;
    }],
    [/^(?:(next|last|this)\s+)?(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/, x => { weekday = { d: DAY.findIndex(k => k.toLowerCase() === x[2]), how: x[1] }; return true; }],
    [/^(?:,|at\b|on\b)/, () => true],
  ];
  while (s) {
    const r = rules.find(([re]) => (m = re.exec(s)));
    if (!r || !r[1](m)) return null;
    s = s.slice(m[0].length).trimStart();
  }
  if ((dateSet || weekday) && !timeSet) f[3] = f[4] = f[5] = 0;
  if (weekday && !dateSet) {
    const today = new Date(Date.UTC(f[0], f[1], f[2])).getUTCDay();
    let ahead = (weekday.d - today + 7) % 7;
    if (weekday.how === 'next' && !ahead) ahead = 7;
    if (weekday.how === 'last') ahead -= 7;
    f[2] += ahead;
  }
  for (let i = 0; i < 6; i++) f[i] += add[i];
  const d = zone !== null || utc ? new Date(Date.UTC(...f) - (zone ?? 0) * 60000) : new Date(...f);
  return isNaN(d) ? null : d;
}

commands.date = ctx => {
  const { o, rest } = opts({ args: ctx.args.flatMap(a => (a === '--rfc-3339' ? ['--rfc-3339=date'] : [a.replace(/^-I(?=.)/, '--iso-8601=')])) }, 'uRI', 'drf3', {
    '--date': 'd', '--reference': 'r', '--utc': 'u', '--universal': 'u', '--rfc-email': 'R', '--iso-8601': 'I', '--rfc-3339': '3',
  });
  const utc = !!o.u || /^(UTC|GMT)/.test(ctx.sh.env.TZ ?? '');
  let d = new Date();
  if (o.r !== undefined) {
    const n = ctx.fs.tryLookup(ctx.p(o.r));
    if (!n) { ctx.err(`date: ${o.r}: No such file or directory\n`); return 1; }
    d = new Date(n.mt * 1000);
  }
  if (o.d !== undefined) d = parseDate(o.d, utc);
  if (!d) { ctx.err(`date: invalid date '${o.d}'\n`); return 1; }
  if (rest.length > 1) throw new Usage(`extra operand '${rest[1]}'`);
  if (rest.length && rest[0][0] !== '+') {
    if (!/^\d{8,12}(\.\d\d)?$/.test(rest[0])) { ctx.err(`date: invalid date '${rest[0]}'\n`); return 1; }
    ctx.err('date: cannot set date: Operation not permitted\n');
    return 1;
  }
  const iso = ctx.args.map(a => /^(?:-I|--iso-8601=)(.*)$/.exec(a)?.[1]).find(Boolean);
  const fmt = rest.length ? rest[0].slice(1) : o.R ? '%a, %d %b %Y %H:%M:%S %z'
    : o.I ? { seconds: '%Y-%m-%dT%H:%M:%S%:z', s: '%Y-%m-%dT%H:%M:%S%:z', minutes: '%Y-%m-%dT%H:%M%:z', hours: '%Y-%m-%dT%H%:z' }[iso] ?? '%F'
      : o['3'] !== undefined ? (/^s/.test(o['3']) ? '%F %T%:z' : '%F') : '%a %b %e %H:%M:%S %Z %Y';
  ctx.out(strftime(fmt, d, utc) + '\n');
};

commands.cal = ctx => {
  const d = new Date();
  const y = d.getFullYear(), m = d.getMonth();
  const title = `${d.toLocaleDateString('en-US', { month: 'long' })} ${y}`;
  ctx.out(' '.repeat(Math.max(0, Math.floor((20 - title.length) / 2))) + title + '\nSu Mo Tu We Th Fr Sa\n');
  let line = '   '.repeat(new Date(y, m, 1).getDay());
  const days = new Date(y, m + 1, 0).getDate();
  for (let i = 1; i <= days; i++) {
    const cell = pad(i, 2, ' ');
    line += (i === d.getDate() && ctx.tty ? E + '7m' + cell + C.r : cell) + ' ';
    if (new Date(y, m, i).getDay() === 6 || i === days) { ctx.out(line.trimEnd() + '\n'); line = ''; }
  }
};

commands.uptime = ctx => {
  const d = new Date();
  ctx.out(` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())} up 3 days,  2:14,  1 user,  load average: 0.97, 0.99, 1.02\n`);
};

commands.free = ctx => {
  const { o } = opts(ctx, 'hmg');
  const v = o.h ? ['7.7Gi', '1.6Gi', '4.9Gi', '12Mi', '1.2Gi', '6.1Gi', '2.0Gi', '0B', '2.0Gi']
    : ['8048576', '1699840', '5120000', '12288', '1228736', '6400000', '2097148', '0', '2097148'];
  ctx.out('               total        used        free      shared  buff/cache   available\n');
  ctx.out('Mem:    ' + v.slice(0, 6).map(x => x.padStart(12)).join('') + '\n');
  ctx.out('Swap:   ' + v.slice(6).map(x => x.padStart(12)).join('') + '\n');
};

commands.df = ctx => {
  const { o } = opts(ctx, 'hT');
  const used = Math.ceil(ctx.fs.usage() / 1024) + 4200000;
  const rows = [
    ['/dev/sda1', 20511312, used, '/'],
    ['tmpfs', 804856, 1200, '/run'],
    ['tmpfs', 4024284, 0, '/dev/shm'],
  ];
  const f = n => (o.h ? human(n * 1024) : String(n));
  ctx.out(`Filesystem     ${o.h ? ' Size  Used Avail' : '1K-blocks    Used Available'} Use% Mounted on\n`);
  for (const [dev, size, u, mnt] of rows) {
    const w = o.h ? 5 : 9;
    ctx.out(`${dev.padEnd(14)} ${f(size).padStart(w)} ${f(u).padStart(o.h ? 5 : 7)} ${f(size - u).padStart(o.h ? 5 : 9)} ${String(Math.ceil((u / size) * 100)).padStart(3)}% ${mnt}\n`);
  }
};

commands.du = ctx => {
  const { o, rest } = opts(ctx, 'shac', 'd', { '--max-depth': 'd' });
  const fs = ctx.fs;
  const maxd = o.s ? 0 : o.d !== undefined ? parseInt(o.d) : Infinity;
  const show = (kb, name) => ctx.out(`${o.h ? human(kb * 1024) : kb}\t${name}\n`);
  let grand = 0;
  const rec = (path, disp, depth) => {
    const n = fs.tryLookup(path, false);
    if (!n) return 0;
    if (n.t !== 'd') {
      const kb = n.t === 'l' ? 0 : Math.max(Math.ceil(fs.size(n) / 4096) * 4, n.d ? 4 : 0);
      if ((o.a && depth <= maxd) || depth === 0) show(kb, disp);
      return kb;
    }
    let sum = 4;
    let names = [];
    try { names = fs.readdir(path); } catch (e) { ctx.err(`du: cannot read directory '${disp}': ${e.message}\n`); ctx.fail = 1; }
    for (const c of names) sum += rec(joinPath(path, c), joinPath(disp, c), depth + 1);
    if (depth <= maxd) show(sum, disp);
    return sum;
  };
  for (const t of rest.length ? rest : ['.']) {
    if (!fs.tryLookup(ctx.p(t), false)) { ctx.err(`du: cannot access '${t}': No such file or directory\n`); ctx.fail = 1; continue; }
    grand += rec(ctx.p(t), t, 0);
  }
  if (o.c) show(grand, 'total');
};

// ---------- processes ----------

commands.ps = ctx => {
  const flags = ctx.args.join('').replace(/-/g, '');
  const all = /[aexA]/.test(flags);
  const self = { pid: ctx.sh.nextPid++, user: 'hacker', cpu: 0, mem: 0.1, tty: 'pts/0', time: '0:00', cmd: 'ps ' + ctx.args.join(' ') };
  const procs = [...ctx.sh.procs, self].filter(p => all || p.tty === 'pts/0');
  if (flags.includes('u')) {
    ctx.out('USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\n');
    for (const p of procs) {
      ctx.out(`${p.user.padEnd(8)} ${pad(p.pid, 7, ' ')} ${p.cpu.toFixed(1).padStart(4)} ${p.mem.toFixed(1).padStart(4)} ${pad(Math.round(4000 + p.mem * 21000), 6, ' ')} ${pad(Math.round(900 + p.mem * 8000), 5, ' ')} ${p.tty.padEnd(8)} ${p.cpu > 50 ? 'R' : 'S'}    08:13 ${p.time.padStart(6)} ${p.cmd.trim()}\n`);
    }
  } else if (flags.includes('f')) {
    ctx.out('UID          PID    PPID  C STIME TTY          TIME CMD\n');
    for (const p of procs) ctx.out(`${p.user.padEnd(8)} ${pad(p.pid, 7, ' ')} ${pad(p.pid === 1 ? 0 : p.pid > 2048 ? 2048 : 1, 7, ' ')} ${pad(Math.round(p.cpu), 2, ' ')} 08:13 ${p.tty.padEnd(8)} 00:${pad(p.time.replace(/.*:/, ''))}:00 ${p.cmd.trim()}\n`);
  } else {
    ctx.out('    PID TTY          TIME CMD\n');
    for (const p of procs) ctx.out(`${pad(p.pid, 7, ' ')} ${p.tty.padEnd(8)} 00:00:${pad(p.time.replace(/.*:/, ''))} ${p.cmd.replace(/^-/, '').split(' ')[0]}\n`);
  }
};

commands.top = commands.htop = ctx => {
  const procs = [...ctx.sh.procs].sort((a, b) => b.cpu - a.cpu);
  const load = procs.some(p => p.pid === 1337) ? '0.97, 0.99, 1.02' : '0.02, 0.11, 0.42';
  ctx.out(`top - up 3 days,  1 user,  load average: ${load}\nTasks: ${procs.length} total,   1 running\n\n`);
  ctx.out((ctx.tty ? E + '7m' : '') + '    PID USER      %CPU  %MEM     TIME+ COMMAND' + (ctx.tty ? C.r : '') + '\n');
  for (const p of procs) ctx.out(`${pad(p.pid, 7, ' ')} ${p.user.padEnd(8)} ${p.cpu.toFixed(1).padStart(5)} ${p.mem.toFixed(1).padStart(5)} ${p.time.padStart(9)} ${p.cmd.trim()}\n`);
};

function killPid(ctx, pid, check = false) {
  const sh = ctx.sh;
  const idx = sh.procs.findIndex(p => p.pid === pid);
  if (idx < 0) { ctx.err(`bash: kill: (${pid}) - No such process\n`); return false; }
  const p = sh.procs[idx];
  if (pid === 1 || (p.user !== ctx.fs.user && ctx.fs.user !== 'root')) { ctx.err(`bash: kill: (${pid}) - Operation not permitted\n`); return false; }
  if (pid === 2048 || check) return true;
  sh.procs.splice(idx, 1);
  return true;
}
commands.kill = ctx => {
  if (ctx.args[0] === '-l') { ctx.out(' 1) SIGHUP\t 2) SIGINT\t 3) SIGQUIT\t 9) SIGKILL\t15) SIGTERM\t18) SIGCONT\t19) SIGSTOP\n'); return 0; }
  const a = ctx.args.filter((x, i) => !(x.startsWith('-') || ['-s', '-n'].includes(ctx.args[i - 1])));
  const check = /^-0$|^-[sn]$/.test(ctx.args[0] ?? '') && (ctx.args[0] === '-0' || ctx.args[1] === '0'); // signal 0 only asks
  if (!a.length) { ctx.err('kill: usage: kill [-s sigspec | -n signum | -sigspec] pid\n'); return 2; }
  for (const x of a) {
    if (!/^\d+$/.test(x)) { ctx.err(`bash: kill: ${x}: arguments must be process or job IDs\n`); ctx.fail = 1; continue; }
    if (!killPid(ctx, +x, check)) ctx.fail = 1;
  }
};
commands.killall = commands.pkill = ctx => {
  const a = ctx.args.filter(x => !x.startsWith('-'));
  if (!a.length) throw new Usage('no process name specified');
  for (const name of a) {
    const hits = ctx.sh.procs.filter(p => (ctx.name === 'pkill' ? p.cmd.includes(name) : p.cmd.replace(/^[-./]*/, '').split(/[ :]/)[0].endsWith(name)));
    if (!hits.length) { if (ctx.name === 'killall') ctx.err(`${name}: no process found\n`); ctx.fail = 1; continue; }
    for (const p of hits) if (!killPid(ctx, p.pid)) ctx.fail = 1;
  }
};
commands.pgrep = ctx => {
  const name = ctx.args.find(x => !x.startsWith('-'));
  const hits = ctx.sh.procs.filter(p => name && p.cmd.includes(name));
  for (const p of hits) ctx.out(p.pid + '\n');
  return hits.length ? 0 : 1;
};
commands.sleep = ctx => {
  if (!ctx.args.length) throw new Usage('missing operand');
  const bad = ctx.args.find(a => !/^(\d+\.?\d*|\.\d+|inf(inity)?)[smhd]?$/i.test(a));
  if (bad !== undefined) throw new Usage(`invalid time interval '${bad}'`);
};
commands.true = () => 0;
commands.false = () => 1;

// ---------- network (simulated) ----------

export const isIp = s => /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(s);
// Resolve a host name or IP; null means "Name or service not known".
export function resolveHost(host) {
  const h = (host ?? '').replace(/\.$/, '').toLowerCase();
  return HOSTS[h] ?? (isIp(h) ? h : null);
}
// Machines on the simulated network that answer: everything with a name, plus the local network.
const LAN = ['192.168.1.1', '192.168.1.10', '192.168.1.23'];
const answers = ip => ip.startsWith('127.') || LAN.includes(ip) || Object.values(HOSTS).includes(ip);
// Name under which SITES knows a host that was given as an IP.
const siteName = host => (SITES[host] !== undefined ? host : Object.keys(SITES).find(k => HOSTS[k] === HOSTS[host] || HOSTS[k] === host) ?? host);

commands.ping = ctx => {
  const { o, rest } = opts(ctx, '46qnvD', 'ciWwst');
  const host = rest[0];
  if (!host) throw new Usage('usage error: Destination address required', { code: 1 });
  const ip = resolveHost(host);
  if (!ip) { ctx.err(`ping: ${host}: Name or service not known\n`); return 2; }
  if (o.c !== undefined && !/^[1-9]\d*$/.test(o.c)) { ctx.err(`ping: invalid argument: '${o.c}'\n`); return 1; }
  const n = Math.min(parseInt(o.c ?? '4') || 4, 20);
  ctx.out(`PING ${host} (${ip}) 56(84) bytes of data.\n`);
  if (!answers(ip)) { ctx.out(`\n--- ${host} ping statistics ---\n${n} packets transmitted, 0 received, 100% packet loss, time ${(n - 1) * 1024}ms\n\n`); return 1; }
  const base = ip.startsWith('127.') ? 0.04 : /^(10|192\.168)\./.test(ip) ? 0.6 : 14;
  const times = [];
  for (let i = 1; i <= n; i++) {
    const t = base + Math.random() * base * 0.4;
    times.push(t);
    if (!o.q) ctx.out(`64 bytes from ${ip}: icmp_seq=${i} ttl=${ip.startsWith('127.') ? 64 : 57} time=${t.toFixed(t < 1 ? 3 : 1)} ms\n`);
  }
  const avg = times.reduce((a, b) => a + b, 0) / n;
  ctx.out(`\n--- ${host} ping statistics ---\n${n} packets transmitted, ${n} received, 0% packet loss, time ${(n - 1) * 1001}ms\n`);
  ctx.out(`rtt min/avg/max/mdev = ${Math.min(...times).toFixed(3)}/${avg.toFixed(3)}/${Math.max(...times).toFixed(3)}/0.042 ms\n`);
};

const siteOf = url => url.replace(/^https?:\/\//, '').replace(/[/:].*$/, '');
commands.curl = ctx => {
  const { o, rest } = opts(ctx, 'sSfILOkvi', 'oHAXdum', { '--head': 'I', '--silent': 's', '--output': 'o', '--location': 'L', '--fail': 'f', '--remote-name': 'O', '--insecure': 'k', '--include': 'i', '--verbose': 'v' });
  const url = rest[0];
  if (!url) { ctx.err("curl: try 'curl --help' for more information\n"); return 2; }
  const host = siteOf(url);
  const body = SITES[siteName(host)];
  if (body === undefined) {
    ctx.err(resolveHost(host) ? `curl: (7) Failed to connect to ${host} port 80: Connection refused\n` : `curl: (6) Could not resolve host: ${host}\n`);
    return resolveHost(host) ? 7 : 6;
  }
  if (o.I) { ctx.out(`HTTP/1.1 200 OK\nServer: nginx/1.24.0\nContent-Type: text/html; charset=UTF-8\nContent-Length: ${body.length}\nConnection: keep-alive\n\n`); return 0; }
  const file = o.o ?? (o.O ? (url.replace(/\/+$/, '').split('/').pop() === host ? 'index.html' : url.split('/').pop()) : null);
  if (file) { ctx.fs.writeFile(ctx.p(file), body); return 0; }
  ctx.out(body);
};
commands.wget = ctx => {
  const { o, rest } = opts(ctx, 'q', 'O');
  const url = rest[0];
  if (!url) { ctx.err('wget: missing URL\n'); return 1; }
  const host = siteOf(url);
  const body = SITES[siteName(host)];
  if (body === undefined) { ctx.err(`wget: unable to resolve host address ‘${host}’\n`); return 4; }
  const file = o.O ?? 'index.html';
  ctx.fs.writeFile(ctx.p(file), body);
  if (!o.q) ctx.err(`Resolving ${host}... ${resolveHost(host) ?? '127.0.0.1'}\nConnecting to ${host}:80... connected.\nHTTP request sent, awaiting response... 200 OK\nLength: ${body.length} [text/html]\nSaving to: ‘${file}’\n\n${file}        100%[===================>]     ${body.length}  --.-KB/s    in 0s\n\n`);
};
commands.ifconfig = ctx => {
  ctx.out('eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500\n        inet 192.168.1.10  netmask 255.255.255.0  broadcast 192.168.1.255\n        ether 02:42:ac:11:00:02  txqueuelen 0  (Ethernet)\n\nlo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536\n        inet 127.0.0.1  netmask 255.0.0.0\n');
};
commands.ip = ctx => {
  const a = ctx.args[0] ?? '';
  if (/^a/.test(a)) ctx.out('1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536 state UNKNOWN\n    inet 127.0.0.1/8 scope host lo\n2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP\n    link/ether 02:42:ac:11:00:02 brd ff:ff:ff:ff:ff:ff\n    inet 192.168.1.10/24 brd 192.168.1.255 scope global eth0\n');
  else if (/^r/.test(a)) ctx.out('default via 192.168.1.1 dev eth0\n192.168.1.0/24 dev eth0 proto kernel scope link src 192.168.1.10\n');
  else { ctx.err('Usage: ip [ OPTIONS ] OBJECT { COMMAND | help }\nwhere  OBJECT := { address | route }\n'); return 255; }
};
commands.ssh = ctx => {
  const t = ctx.args.find(x => !x.startsWith('-'));
  if (!t) { ctx.err('usage: ssh [user@]hostname\n'); return 255; }
  const host = t.split('@').pop();
  ctx.err(resolveHost(host) ? `ssh: connect to host ${host} port 22: Connection refused\n` : `ssh: Could not resolve hostname ${host}: Name or service not known\n`);
  return 255;
};
commands.apt = commands['apt-get'] = ctx => {
  if (ctx.fs.user !== 'root') { ctx.err('E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock, are you root?\n'); return 100; }
  ctx.out('Reading package lists... Done\nBuilding dependency tree... Done\nAll packages are up to date. (Simulation: no real network)\n');
};

// ---------- shell builtins ----------

commands.env = commands.printenv = ctx => {
  const sh = ctx.sh, list = () => { for (const k of Object.keys(sh.env)) if (sh.exported.has(k)) ctx.out(`${k}=${k === 'PWD' ? sh.cwd : sh.env[k]}\n`); };
  if (ctx.name === 'printenv') {
    if (!ctx.args.length) return list();
    for (const k of ctx.args) { if (sh.exported.has(k) && k in sh.env) ctx.out(sh.env[k] + '\n'); else ctx.fail = 1; }
    return;
  }
  // env [-i] [-u NAME] [NAME=VALUE]... [COMMAND]: changes count for COMMAND only.
  const { o, rest } = opts(ctx, 'i', 'u', { '--ignore-environment': 'i', '--unset': 'u' }, true);
  if (rest[0] === '-') { rest.shift(); o.i = true; }
  return sh.subshell(() => {
    if (o.i) sh.exported.clear();
    if (o.u) sh.exported.delete(o.u);
    while (rest.length && rest[0].indexOf('=') > 0) {
      const x = rest.shift(), eq = x.indexOf('=');
      sh.env[x.slice(0, eq)] = x.slice(eq + 1);
      sh.exported.add(x.slice(0, eq));
    }
    if (!rest.length) { list(); return 0; }
    return runProgram(ctx, rest, ctx.io, n => { ctx.err(`env: '${n}': No such file or directory\n`); return 127; });
  });
};
commands.export = ctx => {
  const sh = ctx.sh;
  const a = ctx.args.filter(x => x !== '-p' && x !== '-f' && x !== '-n');
  if (!a.length) { for (const k of [...sh.exported].sort()) if (k in sh.env) ctx.out(`declare -x ${k}="${sh.env[k]}"\n`); return; }
  const off = ctx.args.includes('-n');
  for (let x of a) {
    if (off) { sh.exported.delete(x.split('=')[0]); continue; }
    const raw = x.startsWith(RAW);
    if (raw) x = x.slice(1);
    const eq = x.indexOf('=');
    const k = eq < 0 ? x : x.slice(0, eq);
    if (!/^[A-Za-z_]\w*$/.test(k)) { ctx.err(`bash: export: \`${x}': not a valid identifier\n`); ctx.fail = 1; continue; }
    if (eq >= 0) {
      try { sh.assign(k, undefined, false, x.slice(eq + 1), !raw); } catch (e) { ctx.err(`bash: ${e.message}\n`); ctx.fail = 1; continue; }
    }
    sh.exported.add(k);
  }
};
commands.alias = ctx => {
  const sh = ctx.sh;
  if (!ctx.args.length) { for (const k of Object.keys(sh.aliases).sort()) ctx.out(`alias ${k}='${sh.aliases[k]}'\n`); return; }
  for (const x of ctx.args) {
    const eq = x.indexOf('=');
    if (eq > 0) sh.aliases[x.slice(0, eq)] = x.slice(eq + 1);
    else if (Object.hasOwn(sh.aliases, x)) ctx.out(`alias ${x}='${sh.aliases[x]}'\n`);
    else { ctx.err(`bash: alias: ${x}: not found\n`); ctx.fail = 1; }
  }
};
commands.unalias = ctx => {
  if (ctx.args[0] === '-a') { ctx.sh.aliases = Object.create(null); return; }
  for (const k of ctx.args) {
    if (Object.hasOwn(ctx.sh.aliases, k)) delete ctx.sh.aliases[k];
    else { ctx.err(`bash: unalias: ${k}: not found\n`); ctx.fail = 1; }
  }
};
commands.history = ctx => {
  if (ctx.args[0] === '-c') { ctx.sh.history = []; return; }
  const h = ctx.sh.history;
  const n = /^\d+$/.test(ctx.args[0] ?? '') ? +ctx.args[0] : h.length;
  h.slice(-n).forEach((l, i) => ctx.out(`${pad(h.length - Math.min(n, h.length) + i + 1, 5, ' ')}  ${l}\n`));
};
commands.clear = ctx => { ctx.sh.write('', 'clear'); };
commands.exit = commands.logout = ctx => {
  if (ctx.sh.depth > 0) {
    ctx.sh.exiting = true;
    const n = ctx.args[0];
    if (n === undefined) return ctx.sh.lastCode;
    if (/^[-+]?\d+$/.test(n)) return Number(BigInt.asUintN(8, BigInt(n.replace('+', ''))));
    ctx.err(`bash: exit: ${n}: numeric argument required\n`);
    return 2;
  }
  ctx.out('logout\n');
  ctx.err('There is no escape from HackTerm. ;)\n');
};

// Text of a script file, or its error reported and the exit code.
function scriptText(ctx, f, code) {
  try { return { text: ctx.fs.readFile(ctx.p(f)) }; } catch (e) {
    ctx.err(`bash: ${f}: ${e.message}\n`);
    return { code: code ?? (e.code === 'ENOENT' ? 127 : 126) };
  }
}
commands.bash = commands.sh = ctx => {
  const a = [...ctx.args], o = {}, flags = { e: 'errexit', u: 'nounset', x: 'xtrace', n: 'noexec' };
  let c = false;
  while (a.length && /^[-+]./.test(a[0])) {
    const x = a.shift();
    if (x === '--') break;
    if (x === '--version') { ctx.out('GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)\n'); return 0; }
    if (x.startsWith('--')) continue;
    for (const k of x.slice(1)) {
      if (k === 'c') c = true;
      else if (k === 'o') { const v = a.shift(); if (v) o[v] = true; }
      else if (flags[k]) o[flags[k]] = x[0] === '-';
      else if (!'sil'.includes(k)) { ctx.err(`bash: -${k}: invalid option\n`); return 2; }
    }
  }
  const io = { ...ctx.io, opts: o };
  if (c) {
    if (!a.length) { ctx.err('bash: -c: option requires an argument\n'); return 2; }
    return ctx.sh.runScript(a[0], a.length > 1 ? a.slice(1) : ['bash'], io, true, '-c');
  }
  if (a.length) {
    const r = scriptText(ctx, a[0]);
    return r.text === undefined ? r.code : ctx.sh.runScript(r.text, a, io, true);
  }
  // echo 'ls' | bash
  if (ctx.io.in) return ctx.sh.runScript(ctx.stdin ?? '', ['bash'], { ...io, in: null, stdin: null }, true);
  ctx.err('bash: nested shells do not exist in this simulation - use "bash script.sh"\n');
  return 1;
};
commands.source = commands['.'] = ctx => {
  const [f, ...args] = ctx.args, { argv } = ctx.sh;
  if (f === undefined) { ctx.err(`bash: ${ctx.name}: filename argument required\n`); return 2; }
  const r = scriptText(ctx, f, 1);
  // $0 stays; the positional parameters change only if there are arguments.
  return r.text === undefined ? r.code : ctx.sh.runScript(r.text, [argv[0], ...(args.length ? args : argv.slice(1))], ctx.io, false, f);
};

// test and [: like bash, the number of arguments decides how they are read, so that
// [ "$x" = "!" ] or [ -n ] mean what they should.
class TestErr extends Error {}
const TEST_UNARY = /^-[abcdefghknoprstuvwxzGLNOS]$/;
const TEST_BINARY = /^(?:=|==|!=|<|>|-eq|-ne|-lt|-le|-gt|-ge|-nt|-ot|-ef)$/;
commands.test = commands['['] = ctx => {
  const a = [...ctx.args], { fs, sh } = ctx;
  if (ctx.name === '[') { if (a.pop() !== ']') { ctx.err("bash: [: missing `]'\n"); return 2; } }
  const st = f => (f === '' ? null : fs.tryLookup(ctx.p(f)));
  const int = v => { if (!/^\s*[-+]?\d+\s*$/.test(v)) throw new TestErr(`${v}: integer expression expected`); return BigInt(v.trim().replace(/^\+/, '')); };
  const binary = (l, op, r) => {
    switch (op) {
      case '=': case '==': return l === r;
      case '!=': return l !== r;
      case '<': return l < r;
      case '>': return l > r;
      case '-nt': case '-ot': case '-ef': {
        const x = st(l), y = st(r);
        if (op === '-ef') return !!x && x === y;
        const [p, q] = op === '-nt' ? [x, y] : [y, x];
        return !!p && (!q || p.mt > q.mt);
      }
    }
    const x = int(l), y = int(r);
    return { '-eq': x === y, '-ne': x !== y, '-lt': x < y, '-le': x <= y, '-gt': x > y, '-ge': x >= y }[op];
  };
  const unary = (op, v) => {
    const c = op[1];
    if (c === 'z') return v === '';
    if (c === 'n') return v !== '';
    if (c === 'v') { const m = /^([A-Za-z_]\w*|\d+)(?:\[(.*)\])?$/.exec(v); return !!m && (/^[@*]$/.test(m[2] ?? '') ? sh.arrayItems(m[1]).length > 0 : sh.paramAt(m[1], m[2]) !== undefined); }
    if (c === 'o') return !!sh.opts[v];
    if (c === 't') return /^\d+$/.test(v) && +v < 3 && !!ctx.tty;
    if (c === 'L' || c === 'h') return (v === '' ? null : fs.tryLookup(ctx.p(v), false))?.t === 'l';
    const n = st(v);
    if (!n) return false;
    const dev = n.t === 'f' && /^\/dev\/(?!fd\/)/.test(ctx.p(v));
    switch (c) {
      case 'f': return n.t === 'f' && !dev;
      case 'd': return n.t === 'd';
      case 'c': return dev;
      case 's': return fs.size(n) > 0;
      case 'r': case 'w': case 'x': return fs.user === 'root' && c === 'x' && n.t === 'f' ? !!(n.m & 0o111) : fs.can(n, c);
      case 'O': return n.o === fs.user;
      case 'G': return n.g === fs.user;
      case 'u': return !!(n.m & 0o4000);
      case 'g': return !!(n.m & 0o2000);
      case 'k': return !!(n.m & 0o1000);
      case 'b': case 'p': case 'S': case 'N': return false;
      default: return true; // -e, -a
    }
  };
  const by = x => {
    if (!x.length) return false;
    if (x.length === 1) return x[0] !== '';
    if (x.length === 2) {
      if (x[0] === '!') return x[1] === '';
      if (TEST_UNARY.test(x[0])) return unary(x[0], x[1]);
      throw new TestErr(`${x[0]}: unary operator expected`);
    }
    if (x.length === 3) {
      if (TEST_BINARY.test(x[1])) return binary(...x);
      if (x[1] === '-a') return x[0] !== '' && x[2] !== '';
      if (x[1] === '-o') return x[0] !== '' || x[2] !== '';
      if (x[0] === '!') return !by(x.slice(1));
      if (x[0] === '(' && x[2] === ')') return x[1] !== '';
      throw new TestErr(`${x[1]}: binary operator expected`);
    }
    if (x.length === 4 && x[0] === '!') return !by(x.slice(1));
    if (x.length === 4 && x[0] === '(' && x[3] === ')') return by(x.slice(1, 3));
    // Longer: ! and -a bind tighter than -o.
    let i = 0;
    const prim = () => {
      if (i >= x.length) throw new TestErr('argument expected');
      if (x[i] === '!') { i++; return !prim(); }
      if (TEST_BINARY.test(x[i + 1] ?? '') && i + 2 < x.length) { i += 3; return binary(x[i - 3], x[i - 2], x[i - 1]); }
      if (x[i] === '(') { i++; const v = or(); if (x[i++] !== ')') throw new TestErr("`)' expected"); return v; }
      if (TEST_UNARY.test(x[i]) && i + 1 < x.length) { i += 2; return unary(x[i - 2], x[i - 1]); }
      return x[i++] !== '';
    };
    const and = () => { let v = prim(); while (x[i] === '-a') { i++; v = prim() && v; } return v; };
    const or = () => { let v = and(); while (x[i] === '-o') { i++; v = and() || v; } return v; };
    const v = or();
    if (i < x.length) throw new TestErr('too many arguments');
    return v;
  };
  try { return by(a) ? 0 : 1; } catch (e) {
    if (!(e instanceof TestErr)) throw e;
    ctx.err(`bash: ${ctx.name}: ${e.message}\n`);
    return 2;
  }
};

// ---------- help ----------

commands.man = ctx => {
  const n = ctx.args.find(a => !a.startsWith('-'));
  if (!n) { ctx.err('What manual page do you want?\nFor example, try \'man man\'.\n'); return 1; }
  const m = MAN[n];
  if (!m) { ctx.err(`No manual entry for ${n}\n`); return 16; }
  const B = ctx.tty ? C.b : '', R = ctx.tty ? C.r : '';
  let s = `${B}NAME${R}\n    ${n} - ${m[1]}\n\n${B}SYNOPSIS${R}\n    ${m[0]}\n`;
  if (m[4]) {
    const w = Math.max(...m[4].map(([o]) => (o.length <= 11 ? o.length : 0)));
    s += `\n${B}OPTIONS${R}\n` + m[4].map(([o, t]) => `    ${B}${o.padEnd(w)}${R}  ${t}`).join('\n') + '\n';
  }
  if (m[2].length) s += `\n${B}EXAMPLES${R}\n` + m[2].map(x => `    ${ctx.tty ? C.green : ''}$ ${x}${R}`).join('\n') + '\n';
  ctx.out(s);
};
commands.whatis = ctx => {
  for (const n of ctx.args) {
    if (MAN[n]) ctx.out(`${n} (1) - ${MAN[n][1]}\n`); else { ctx.err(`${n}: nothing appropriate.\n`); ctx.fail = 1; }
  }
};
commands.apropos = ctx => {
  const q = (ctx.args[0] ?? '').toLowerCase();
  const hits = Object.entries(MAN).filter(([n, m]) => n.includes(q) || m[1].toLowerCase().includes(q));
  for (const [n, m] of hits) ctx.out(`${n} (1) - ${m[1]}\n`);
  return hits.length ? 0 : 1;
};
commands.help = ctx => {
  const cats = {};
  for (const [n, m] of Object.entries(MAN)) (cats[m[3]] ??= []).push(n);
  const B = ctx.tty ? C.bcyan : '', R = ctx.tty ? C.r : '';
  let s = `${B}HackTerm - command overview${R}\n`;
  for (const [cat, names] of Object.entries(cats)) s += `\n${B}${cat}${R}\n  ${names.join('  ')}\n`;
  s += `\nDetails: ${ctx.tty ? C.green : ''}man <command>${R}   Operators: | > >> < && || ; $VAR $(cmd) * ? {a,b}\n`;
  s += `Variables: \${v:-default} \${v%.txt} \${v#*/} \${v/old/new} \${v^^} \${#v}   Arrays: a=(x y) \${a[1]} \${a[@]} \${#a[@]}\n`;
  ctx.out(s);
};

// ---------- fun / UI ----------

commands.theme = ctx => {
  const names = ['green', 'amber', 'cyan', 'red', 'mono'];
  if (!names.includes(ctx.args[0])) { ctx.out(`usage: theme [${names.join('|')}]\n`); return ctx.args.length ? 1 : 0; }
  ctx.sh.request = { type: 'theme', name: ctx.args[0] };
};
commands.cmatrix = ctx => { ctx.sh.request = { type: 'matrix' }; };
commands.reboot = commands.shutdown = commands.poweroff = ctx => {
  if (ctx.fs.user !== 'root') { ctx.err(`${ctx.name}: must be superuser.\n`); return 1; }
  ctx.sh.request = { type: 'reboot' };
};
commands.neofetch = ctx => {
  const g = ctx.tty ? C.bgreen : '', r = ctx.tty ? C.r : '';
  const art = ['   ┌──────────┐ ', '   │ >_       │ ', '   │          │ ', '   │  HACK    │ ', '   │  TERM    │ ', '   └──────────┘ ', '                '];
  const info = [`${g}${ctx.fs.user}@box${r}`, '-----------', `${g}OS${r}: HackTerm Linux 1.0 (Nightfall)`, `${g}Kernel${r}: 6.8.0-hackterm`, `${g}Shell${r}: bash 5.2.21`, `${g}CPU${r}: HackTerm Virtual CPU (4)`, `${g}Memory${r}: 1660MiB / 7860MiB`];
  ctx.out(art.map((a, i) => g + a + r + (info[i] ?? '')).join('\n') + '\n');
};
commands.cowsay = ctx => {
  const t = ctx.args.join(' ') || (ctx.stdin ?? '').trim() || 'Moo';
  ctx.out(` ${'_'.repeat(t.length + 2)}\n< ${t} >\n ${'-'.repeat(t.length + 2)}\n        \\   ^__^\n         \\  (oo)\\_______\n            (__)\\       )\\/\\\n                ||----w |\n                ||     ||\n`);
};
commands.fortune = ctx => {
  const f = ['There is no place like 127.0.0.1.', 'rm -rf / is not a solution. Usually.', 'It is always DNS.', 'If you have backups, you need no courage.', 'chmod 777 is not a security concept.', 'Read the logs. Always.'];
  ctx.out(f[Math.floor(Math.random() * f.length)] + '\n');
};
