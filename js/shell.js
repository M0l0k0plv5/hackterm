// Shell interpreter: lexer, parser, expansion and execution on top of the VFS.
import { VFS, normalize, baseName } from './vfs.js';
import { commands, Usage, BUILTINS, DUAL, opts, RAW, toRegex, unescape } from './commands.js';
import './more.js'; // registers the additional commands
import { FsError } from './vfs.js';
import { buildWorld, initialProcs, MAN } from './world.js';
import { shellArith, ArithError, POSIX } from './awk.js';

class SyntaxErr extends Error {}
// Input that is valid so far but unfinished (open quote, missing `done`, trailing `|` ...).
class Incomplete extends SyntaxErr {}
class ExpandErr extends Error {}
// Expansion errors that abort the whole input line (or script), like ${x:?} and set -u in bash.
class FatalExpand extends ExpandErr {}
// Aborts only the current line: a script goes on with the next one (division by zero, bad subscript).
class DiscardLine extends FatalExpand {}
// Control flow signals. They are not Errors, so generic catch blocks can tell them apart.
export class Signal { constructor(n = 1) { this.n = n; } }
class BreakSig extends Signal {}
class ContinueSig extends Signal {}
class ReturnSig extends Signal {}
// soft: only the loop limit; a pipe may hand on the output produced before it hit.
class LimitSig extends Signal { constructor(msg, soft = false) { super(); this.msg = msg; this.soft = soft; } }

// Limit for brace expansion so a typo like {1..100000000} cannot freeze the tab.
const MAX_WORDS = 10000;
// Everything runs synchronously in the UI thread, so runaway loops must be cut off.
export const LIMITS = { steps: 50000, loops: 10000, ms: 3000, funcDepth: 100, text: 8000000 };

// Unquoted special characters are replaced by private-use placeholders during
// expansion so that quoted ones stay literal.
const P = { '*': '\uE000', '?': '\uE001', '[': '\uE002', '{': '\uE003', '}': '\uE004', ',': '\uE005' };
const UNP = Object.fromEntries(Object.entries(P).map(([k, v]) => [v, k]));
const restore = s => s.replace(/[\uE000-\uE005]/g, c => UNP[c]);
const HAS_GLOB = /[\uE000-\uE002]/;
const AMP = '\uE006'; // unquoted & in ${x/pattern/replacement}
const ELF = '\x7fELF';

// Index of the backtick closing the one at i, or -1 (\` inside belongs to a nested one).
function matchTick(src, i) {
  for (let j = i + 1; j < src.length; j++) { if (src[j] === '\\') j++; else if (src[j] === '`') return j; }
  return -1;
}
// Command inside backticks: \` \\ \$ lose their backslash (and \" within double quotes).
const tickText = (s, quoted) => s.replace(quoted ? /\\([`\\$"])/g : /\\([`\\$])/g, '$1');

// Index of the ' closing the one at i, or -1; ansi: in $'...' a backslash can escape it.
function matchSingle(src, i, ansi = src[i - 1] === '$') {
  if (!ansi) return src.indexOf("'", i + 1);
  for (let j = i + 1; j < src.length; j++) { if (src[j] === '\\') j++; else if (src[j] === "'") return j; }
  return -1;
}

// Index of the `"` closing the one at i, or -1. $(...), ${...} and `...` inside may hold quotes of their own.
function matchQuote(src, i) {
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    if (c === '"') return j;
    if (c === '\\') { j++; continue; }
    if (c === '`') j = matchTick(src, j);
    else if (c === '$' && src[j + 1] === '(') j = matchParen(src, j + 1);
    else if (c === '$' && src[j + 1] === '{') j = matchBrace(src, j + 1, true);
    else continue;
    if (j < 0) return -1;
  }
  return -1;
}

function matchParen(src, i) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') { j++; continue; }
    if (c === "'") { const k = matchSingle(src, j); if (k < 0) return -1; j = k; continue; }
    if (c === '"') { const k = matchQuote(src, j); if (k < 0) return -1; j = k; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return j;
  }
  return -1;
}

// Index of the `}` closing the `{` at i, honouring quotes and nested braces.
// quoted: inside double quotes, where a ' is an ordinary character.
function matchBrace(src, i, quoted = false) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') { j++; continue; }
    if (c === "'" && !quoted) { const k = matchSingle(src, j); if (k < 0) return -1; j = k; continue; }
    if (c === '"') { const k = matchQuote(src, j); if (k < 0) return -1; j = k; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j;
  }
  return -1;
}

const ASSIGN_HEAD = /^[A-Za-z_]\w*(\[[^\]]*\])?\+?=$/;

const OPS = /(&>>|&>|&&|\|\||\|&|;;&|;&|;;|<<<|<<-|<<|<&|>>|>&|>\||>|<|\||;|&|\(|\))/y;

// Split source text into raw words (quotes kept), operators, newlines, `((..))`,
// `[[..]]` and here-documents (attached to their `<<` operator).
// cond: the source of a [[ ]], where < and > only compare.
export function lex(src, cond = false) {
  const toks = [];
  const pendingDocs = [];
  // Tokens carry their source span (s, e) so function bodies and jobs can show their text.
  let w = '', has = false, i = 0, ws = 0;
  const push = () => { if (has) { toks.push({ t: 'w', v: w, s: ws, e: i }); w = ''; has = false; } };
  const eof = q => new Incomplete(`unexpected EOF while looking for matching \`${q}'`);
  // Read the bodies of all here-documents opened on the line that just ended.
  const readDocs = () => {
    for (const hd of pendingDocs) {
      let body = '', done = false;
      while (i < src.length) {
        let nl = src.indexOf('\n', i);
        if (nl < 0) nl = src.length;
        let line = src.slice(i, nl);
        i = nl + 1;
        if (hd.strip) line = line.replace(/^\t+/, '');
        if (line === hd.delim) { done = true; break; }
        body += line + '\n';
      }
      if (!done) throw new Incomplete(`here-document delimited by end-of-file (wanted \`${hd.delim}')`);
      hd.body = body;
    }
    pendingDocs.length = 0;
  };
  while (i < src.length) {
    if (!has) ws = i;
    const c = src[i];
    if (c === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; } // line continuation
      if (i + 1 >= src.length) throw new Incomplete('unexpected end of file after backslash');
      w += src.slice(i, i + 2); has = true; i += 2; continue;
    }
    if (c === "'") {
      const j = matchSingle(src, i);
      if (j < 0) throw eof("'");
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    if (c === '"') {
      const j = matchQuote(src, i);
      if (j < 0) throw eof('"');
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    if (c === '$' && src[i + 1] === '(') {
      const j = matchParen(src, i + 1);
      if (j < 0) throw eof(')');
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    if (c === '$' && src[i + 1] === '{') {
      const j = matchBrace(src, i + 1);
      if (j < 0) throw eof('}');
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    // Process substitution <(...) and >(...) is part of a word.
    if (!cond && (c === '<' || c === '>') && src[i + 1] === '(') {
      const j = matchParen(src, i + 1);
      if (j < 0) throw eof(')');
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    if (c === '`') {
      const j = matchTick(src, i);
      if (j < 0) throw eof('`');
      w += src.slice(i, j + 1); has = true; i = j + 1; continue;
    }
    if (c === '\n') { push(); toks.push({ t: 'o', v: '\n', s: i, e: i + 1 }); i++; if (pendingDocs.length) readDocs(); continue; }
    if (c === ' ' || c === '\t' || c === '\r') { push(); i++; continue; }
    if (c === '#' && !has) { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (!has && src.startsWith('((', i)) {
      const j = matchParen(src, i);
      if (j < 0) throw eof('))');
      if (src[j - 1] === ')' && j - 1 > i + 1) { toks.push({ t: 'arith', v: src.slice(i + 2, j - 1), s: i, e: j + 1 }); i = j + 1; continue; }
    }
    if (!has && src.startsWith('[[', i) && /\s/.test(src[i + 2] ?? '\n')) {
      let j = i + 2;
      for (; j < src.length; j++) {
        const d = src[j];
        if (d === '\\') { j++; continue; }
        if (d === "'" || d === '"') {
          j = d === '"' ? matchQuote(src, j) : matchSingle(src, j);
          if (j < 0) throw eof(d);
          continue;
        }
        if (/\s/.test(d) && src.startsWith(']]', j + 1) && !/[^\s;&|)]/.test(src[j + 3] ?? ' ')) break;
      }
      if (j >= src.length) throw eof(']]');
      toks.push({ t: 'dbr', v: src.slice(i + 2, j), s: i, e: j + 3 });
      i = j + 3;
      continue;
    }
    // Array assignment: name=( ... ) stays one word.
    if (c === '(' && has && ASSIGN_HEAD.test(w)) {
      const j = matchParen(src, i);
      if (j < 0) throw eof(')');
      w += src.slice(i, j + 1); i = j + 1; continue;
    }
    OPS.lastIndex = i;
    const m = OPS.exec(src);
    if (m) {
      // A number directly in front of a redirection is the file descriptor: 2> 2>&1 0<
      const fd = !cond && /^[<>]/.test(m[1]) && /^\d{1,3}$/.test(w) ? +w : undefined;
      if (fd !== undefined) { w = ''; has = false; }
      push();
      const tok = { t: 'o', v: m[1], s: fd === undefined ? i : ws, e: i + m[1].length, fd };
      toks.push(tok);
      i += m[1].length;
      if (tok.v === '<<' || tok.v === '<<-') {
        while (src[i] === ' ' || src[i] === '\t') i++;
        let j = i;
        while (j < src.length && !/[\s;&|<>()]/.test(src[j])) j++;
        const raw = src.slice(i, j);
        if (!raw) throw new SyntaxErr("syntax error near unexpected token `newline'");
        tok.hd = { delim: raw.replace(/['"\\]/g, ''), quoted: /['"\\]/.test(raw), strip: tok.v === '<<-', body: null };
        pendingDocs.push(tok.hd);
        i = j;
        tok.e = j;
      }
      continue;
    }
    w += c; has = true; i++;
  }
  push();
  if (pendingDocs.length) throw new Incomplete(`here-document delimited by end-of-file (wanted \`${pendingDocs[0].delim}')`);
  return toks;
}

// Tokens of a [[ ]]. The regex behind =~ is one word, whatever ( ) | it contains.
function lexCond(src) {
  const toks = [];
  for (let from = 0; ;) {
    let at = -1;
    for (let j = from; j < src.length && at < 0; j++) {
      if (src[j] === '\\') j++;
      else if (src[j] === "'") j = matchSingle(src, j);
      else if (src[j] === '"') j = matchQuote(src, j);
      else if (/^\s=~\s/.test(src.slice(j, j + 4))) at = j;
    }
    toks.push(...lex(src.slice(from, at < 0 ? src.length : at), true).filter(t => !(t.t === 'o' && t.v === '\n')));
    if (at < 0) return toks;
    toks.push({ t: 'w', v: '=~' });
    let i = at + 4, depth = 0;
    while (/\s/.test(src[i] ?? '')) i++;
    const start = i;
    for (; i < src.length && (depth > 0 || !/[\s)]/.test(src[i])); i++) {
      if (src[i] === '\\') i++;
      else if (src[i] === "'") i = matchSingle(src, i);
      else if (src[i] === '"') i = matchQuote(src, i);
      else if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
    }
    if (i > start) toks.push({ t: 'w', v: src.slice(start, i) });
    from = i;
  }
}

const REDIR_OPS = new Set(['>', '>>', '>|', '<', '&>', '&>>', '>&', '<&', '<<<']);
const CASE_ENDS = [';;', ';&', ';;&'];
const CLOSERS = new Set(['then', 'elif', 'else', 'fi', 'do', 'done', 'esac', '}']);

// Recursive-descent parser producing an AST:
// list -> andor -> pipe -> simple | if | for | cfor | while | case | group | subshell | arith | dbr | funcdef
export function parse(toks, src = '') {
  let i = 0;
  const peek = () => toks[i];
  const isW = (t, v) => !!t && t.t === 'w' && t.v === v;
  const isO = (t, v) => !!t && t.t === 'o' && t.v === v;
  const unexpected = t => (t
    ? new SyntaxErr(`syntax error near unexpected token \`${t.v === '\n' ? 'newline' : t.t === 'arith' ? '((' : t.t === 'dbr' ? '[[' : t.v}'`)
    : new Incomplete('syntax error: unexpected end of file'));
  const skipNl = () => { while (isO(peek(), '\n')) i++; };
  const expectW = v => { skipNl(); if (!isW(peek(), v)) throw unexpected(peek()); i++; };
  const need = l => { if (!l.items.length) throw unexpected(peek()); return l; };
  const atEnd = (t, terms) => !t || isO(t, ')') || (t.t === 'o' && CASE_ENDS.includes(t.v)) || (t.t === 'w' && terms.includes(t.v));

  function list(terms = []) {
    const items = [];
    for (;;) {
      skipNl();
      if (atEnd(peek(), terms)) break;
      const node = andOr();
      const s = peek();
      if (s && s.t === 'o' && (s.v === ';' || s.v === '\n' || s.v === '&')) { i++; items.push({ node, bg: s.v === '&', nl: s.v === '\n' }); continue; }
      items.push({ node, bg: false });
      if (atEnd(s, terms)) break;
      throw unexpected(s);
    }
    return { type: 'list', items };
  }
  const span = (from, node) => { if (src && from) node.src = src.slice(from.s, toks[i - 1].e); return node; };
  function andOr() {
    const from = peek();
    const first = pipeline();
    const rest = [];
    while (isO(peek(), '&&') || isO(peek(), '||')) {
      const op = toks[i++].v;
      skipNl();
      rest.push({ op, pipe: pipeline() });
    }
    return span(from, { type: 'andor', first, rest });
  }
  function pipeline() {
    let bang = false;
    if (isW(peek(), '!')) { bang = true; i++; }
    const cmds = [command()];
    while (isO(peek(), '|') || isO(peek(), '|&')) {
      if (toks[i++].v === '|&') cmds[cmds.length - 1] = { type: 'group', body: cmds[cmds.length - 1], redirs: [{ op: '>&', fd: 2, target: '1' }] };
      skipNl();
      cmds.push(command());
    }
    return { type: 'pipe', cmds, bang };
  }
  function redirs(node) {
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'o') break;
      if (t.hd) { node.redirs.push({ op: '<<', hd: t.hd, fd: t.fd }); i++; continue; }
      if (!REDIR_OPS.has(t.v)) break;
      const n = toks[++i];
      if (!n || n.t !== 'w') throw unexpected(n);
      node.redirs.push({ op: t.v, target: n.v, fd: t.fd });
      i++;
    }
    return node;
  }
  function command() {
    const t = peek();
    if (!t) throw unexpected(t);
    if (t.t === 'arith') { i++; return redirs({ type: 'arith', expr: t.v, redirs: [] }); }
    if (t.t === 'dbr') { i++; return redirs({ type: 'dbr', expr: t.v, redirs: [] }); }
    if (isO(t, '(')) {
      i++;
      const body = need(list());
      if (!isO(peek(), ')')) throw unexpected(peek());
      i++;
      return redirs({ type: 'subshell', body, redirs: [] });
    }
    if (t.t === 'w') {
      if (CLOSERS.has(t.v)) throw unexpected(t);
      if (t.v === 'if') return redirs(ifCmd());
      if (t.v === 'for') return redirs(forCmd());
      if (t.v === 'while' || t.v === 'until') return redirs(whileCmd());
      if (t.v === 'case') return redirs(caseCmd());
      if (t.v === '{') { i++; const body = need(list(['}'])); expectW('}'); return redirs({ type: 'group', body, redirs: [] }); }
      if (t.v === 'function') {
        const from = t;
        i++;
        const n = peek();
        if (!n || n.t !== 'w') throw unexpected(n);
        i++;
        if (isO(peek(), '(')) { i++; if (!isO(peek(), ')')) throw unexpected(peek()); i++; }
        return funcBody(n.v, from);
      }
      if (isO(toks[i + 1], '(') && isO(toks[i + 2], ')')) { i += 3; return funcBody(t.v, t); }
    }
    return simple();
  }
  function funcBody(name, from) {
    if (!/^[^\s'"\\$`/=]+$/.test(name) || /^\d+$/.test(name)) throw new SyntaxErr(`\`${name}': not a valid identifier`);
    skipNl();
    const body = command();
    if (body.type === 'simple') throw new SyntaxErr(`syntax error near unexpected token \`${body.words[0] ?? 'newline'}'`);
    span(from, body);
    return { type: 'funcdef', name, body };
  }
  function simple() {
    const node = { type: 'simple', words: [], redirs: [] };
    for (;;) {
      const t = peek();
      if (!t) break;
      if (t.t === 'w') { node.words.push(t.v); i++; continue; }
      if (t.t === 'o' && (REDIR_OPS.has(t.v) || t.hd)) { redirs(node); continue; }
      break;
    }
    if (!node.words.length && !node.redirs.length) throw unexpected(peek());
    return node;
  }
  function ifCmd() {
    i++;
    const clauses = [];
    let elseBody = null;
    for (;;) {
      const cond = need(list(['then']));
      expectW('then');
      const body = need(list(['elif', 'else', 'fi']));
      clauses.push({ cond, body });
      if (isW(peek(), 'elif')) { i++; continue; }
      if (isW(peek(), 'else')) { i++; elseBody = need(list(['fi'])); }
      expectW('fi');
      return { type: 'if', clauses, else: elseBody, redirs: [] };
    }
  }
  function forCmd() {
    i++;
    const t = peek();
    if (t && t.t === 'arith') {
      i++;
      const parts = t.v.split(';');
      if (parts.length !== 3) throw new SyntaxErr('syntax error: arithmetic expression required');
      if (isO(peek(), ';') || isO(peek(), '\n')) i++;
      expectW('do');
      const body = need(list(['done']));
      expectW('done');
      return { type: 'cfor', init: parts[0], cond: parts[1], step: parts[2], body, redirs: [] };
    }
    if (!t || t.t !== 'w') throw unexpected(t);
    if (!/^[A-Za-z_]\w*$/.test(t.v)) throw new SyntaxErr(`\`${t.v}': not a valid identifier`);
    i++;
    let words = null;
    skipNl();
    if (isW(peek(), 'in')) { i++; words = []; while (peek() && peek().t === 'w') words.push(toks[i++].v); }
    if (isO(peek(), ';') || isO(peek(), '\n')) i++;
    expectW('do');
    const body = need(list(['done']));
    expectW('done');
    return { type: 'for', name: t.v, words, body, redirs: [] };
  }
  function whileCmd() {
    const until = toks[i++].v === 'until';
    const cond = need(list(['do']));
    expectW('do');
    const body = need(list(['done']));
    expectW('done');
    return { type: 'while', until, cond, body, redirs: [] };
  }
  function caseCmd() {
    i++;
    const w = peek();
    if (!w || w.t !== 'w') throw unexpected(w);
    i++;
    expectW('in');
    const items = [];
    for (;;) {
      skipNl();
      const t = peek();
      if (!t) throw unexpected(t);
      if (isW(t, 'esac')) { i++; break; }
      if (isO(t, '(')) i++;
      const pats = [];
      for (;;) {
        const p = peek();
        if (!p || p.t !== 'w') throw unexpected(p);
        pats.push(p.v);
        i++;
        if (isO(peek(), '|')) { i++; continue; }
        break;
      }
      if (!isO(peek(), ')')) throw unexpected(peek());
      i++;
      const body = list(['esac']);
      const item = { pats, body, end: ';;' };
      items.push(item);
      if (peek()?.t === 'o' && CASE_ENDS.includes(peek().v)) { item.end = toks[i++].v; continue; }
      skipNl();
      if (isW(peek(), 'esac')) { i++; break; }
      throw unexpected(peek());
    }
    return { type: 'case', word: w.v, items, redirs: [] };
  }

  const root = list();
  if (i < toks.length) throw unexpected(toks[i]);
  return root;
}

function braceExpand(s, budget = { left: MAX_WORDS * 4 }) {
  if (--budget.left < 0) throw new ExpandErr(`brace expansion: too many words (max ${MAX_WORDS})`);
  const open = s.indexOf(P['{']);
  if (open < 0) return [s];
  let depth = 0, close = -1;
  const commas = [];
  for (let i = open; i < s.length; i++) {
    if (s[i] === P['{']) depth++;
    else if (s[i] === P['}']) { if (--depth === 0) { close = i; break; } }
    else if (s[i] === P[','] && depth === 1) commas.push(i);
  }
  const literal = () => {
    // Not a valid brace expression: keep this brace literal and continue behind it.
    const rest = braceExpand(s.slice(open + 1), budget);
    return rest.map(r => s.slice(0, open) + '{' + r);
  };
  if (close < 0) return literal();
  const pre = s.slice(0, open), post = s.slice(close + 1), inner = s.slice(open + 1, close);
  let parts;
  if (commas.length) {
    parts = [];
    let last = open + 1;
    for (const c of [...commas, close]) { parts.push(s.slice(last, c)); last = c + 1; }
  } else {
    const m = /^(?:(-?\d+)\.\.(-?\d+)|([a-zA-Z])\.\.([a-zA-Z]))(?:\.\.(-?\d+))?$/.exec(inner);
    if (m) {
      const num = m[1] !== undefined;
      const a = num ? +m[1] : m[3].charCodeAt(0), b = num ? +m[2] : m[4].charCodeAt(0);
      const step = Math.abs(+(m[5] ?? 1)) || 1, n = Math.floor(Math.abs(b - a) / step);
      if (!(n < MAX_WORDS)) throw new ExpandErr(`brace expansion: too many words (max ${MAX_WORDS})`);
      // {01..10}: a leading zero pads all numbers to the same width.
      const width = num && [m[1], m[2]].some(x => /^-?0\d/.test(x)) ? Math.max(m[1].length, m[2].length) : 0;
      const show = v => (num ? (v < 0 ? '-' : '') + String(Math.abs(v)).padStart(width - (v < 0 ? 1 : 0), '0') : String.fromCharCode(v));
      parts = Array.from({ length: n + 1 }, (_, k) => show(a <= b ? a + k * step : a - k * step));
    } else return literal();
  }
  return parts.flatMap(p => braceExpand(pre + p + post, budget));
}

// Brace expansion of a raw word. It comes before all other expansions, so {1..$n} stays as it is.
function braceWords(raw) {
  if (!raw.includes('{')) return [raw];
  let mask = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    let j = i;
    if (c === '\\') j = i + 1;
    else if (c === "'") j = matchSingle(raw, i);
    else if (c === '"') j = matchQuote(raw, i);
    else if (c === '`') j = matchTick(raw, i);
    else if ('$<>'.includes(c) && raw[i + 1] === '(') j = matchParen(raw, i + 1);
    else if (c === '$' && raw[i + 1] === '{') j = matchBrace(raw, i + 1);
    if (j < 0) return [raw];
    mask += j > i ? raw.slice(i, j + 1) : '{},'.includes(c) ? P[c] : c;
    i = j;
  }
  const words = braceExpand(mask);
  if (words.length > MAX_WORDS) throw new ExpandErr(`brace expansion: too many words (max ${MAX_WORDS})`);
  return words.map(w => w.replace(/[\uE003-\uE005]/g, c => UNP[c]));
}

// Regex source for the bracket expression at i ([a-z], [!0-9], [[:digit:]]) and the index of its `]`, or null.
function globBracket(s, i) {
  let j = i + 1;
  const not = s[j] === '!' || s[j] === '^';
  if (not) j++;
  const from = j;
  if (s[j] === ']') j++; // a ] right at the start is an ordinary character
  while (j < s.length && s[j] !== ']') {
    const k = s.startsWith('[:', j) ? s.indexOf(':]', j) : -1;
    j = k < 0 ? j + 1 : k + 2;
  }
  if (j >= s.length) return null;
  const set = s.slice(from, j).replace(/^\]|\\/g, '\\$&').replace(/\[:(\w+):\]/g, (m, c) => POSIX[c] ?? '');
  const re = `[${not ? '^' : ''}${set}]`;
  try { new RegExp(re); } catch { return { re: '[^\\s\\S]', end: j }; } // [z-a] matches nothing
  return { re, end: j };
}

// Regex source for a glob with expansion placeholders; quoted parts are already literal.
function globSource(seg, lazy = false) {
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === P['*']) re += lazy ? '[\\s\\S]*?' : '[\\s\\S]*';
    else if (c === P['?']) re += '[\\s\\S]';
    else if (c === P['[']) {
      const b = globBracket(restore(seg), i);
      if (!b) re += '\\[';
      else { re += b.re; i = b.end; }
    } else re += restore(c).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return re;
}
function segRe(seg) { return new RegExp('^(?:' + globSource(seg) + ')$'); }

// ${x#p} ${x##p} ${x%p} ${x%%p}: remove the shortest/longest matching prefix/suffix.
function trimPattern(s, pat, op) {
  if (op === '#' || op === '##') {
    const m = new RegExp('^(?:' + globSource(pat, op === '#') + ')').exec(s);
    return m ? s.slice(m[0].length) : s;
  }
  const full = new RegExp('^(?:' + globSource(pat) + ')$');
  if (op === '%%') { const m = new RegExp('(?:' + globSource(pat) + ')$').exec(s); return m ? s.slice(0, m.index) : s; }
  for (let k = s.length; k >= 0; k--) if (full.test(s.slice(k))) return s.slice(0, k);
  return s;
}

// ${x/p/r} first match, ${x//p/r} all, ${x/#p/r} prefix, ${x/%p/r} suffix (longest matches).
function replacePattern(s, pat, rep, mode) {
  const src = globSource(pat);
  const put = m => rep.replaceAll(AMP, () => m);
  if (mode === '#') return s.replace(new RegExp('^(?:' + src + ')'), put);
  if (mode === '%') return s.replace(new RegExp('(?:' + src + ')$'), put);
  if (!pat) return s;
  return s.replace(new RegExp(src, mode === '/' ? 'g' : ''), m => (m ? put(m) : ''));
}

// A stack overflow from endlessly nested input (the wording differs between browsers).
const tooDeep = e => e instanceof Error && /call stack|too much recursion/i.test(e.message);

// Collected output of a pipe or $(...), limited so that it cannot fill the memory.
function grow(buf, s) {
  if (buf.length + s.length > LIMITS.text) throw new LimitSig(`Aborted: more than ${LIMITS.text} characters of output in a pipe or $(...)`);
  return buf + s;
}

// Offset and length of ${x:off:len}; a : inside ( ), ${ } or a ?: belongs to the expression.
function splitSlice(s) {
  let depth = 0, tern = 0;
  for (let i = 0; i < s.length; i++) {
    if ('({['.includes(s[i])) depth++;
    else if (')}]'.includes(s[i])) depth--;
    else if (s[i] === '?' && !depth) tern++;
    else if (s[i] === ':' && !depth && --tern < 0) return [s.slice(0, i), s.slice(i + 1)];
  }
  return [s];
}

// Quote a word so the shell reads it back unchanged (set -x).
const quoteWord = x => (/[\x00-\x1f]/.test(x) ? "$'" + x.replace(/[\\']/g, '\\$&').replace(/\n/g, '\\n').replace(/\t/g, '\\t') + "'" : `'${x.replace(/'/g, "'\\''")}'`);

const SHELL_DEFAULTS = Object.assign(Object.create(null), {
  BASH: '/bin/bash', BASH_VERSION: '5.2.21(1)-release', OSTYPE: 'linux-gnu', PPID: '2047',
  SHLVL: '1', IFS: ' \t\n', HISTSIZE: '500', OPTIND: '1',
});
const ASSIGN = /^([A-Za-z_]\w*)(?:\[((?:\$\{[^}]*\}|\[[^\]]*\]|[^\]])*)\])?(\+?)=([\s\S]*)$/;
// Builtins whose name=value arguments are assignments (no word splitting, arrays allowed).
const DECL = new Set(['declare', 'typeset', 'local', 'readonly', 'export']);

// Commands that report a wrong option with exit code 2; most others use 1.
const USAGE_2 = new Set(['ls', 'sort', 'grep', 'egrep', 'fgrep', 'diff', 'awk', 'tar', 'expr', 'cmp', 'ping', 'xxd']);

export class Shell {
  constructor(saved) {
    const s = saved || {};
    this.fs = new VFS(s.root || buildWorld());
    if (Number.isInteger(s.umask)) this.fs.umask = s.umask & 0o777;
    this.cwd = s.cwd || '/home/hacker';
    // Null-prototype maps: variable and alias names come from the user.
    const dict = o => Object.assign(Object.create(null), o);
    this.env = dict(s.env || {
      USER: 'hacker', HOME: '/home/hacker', SHELL: '/bin/bash', HOSTNAME: 'box',
      PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
      EDITOR: 'nano', PWD: '/home/hacker',
    });
    this.exported = new Set(s.exported || Object.keys(this.env));
    this.aliases = dict(s.aliases || { ll: 'ls -la', la: 'ls -A' });
    this.history = s.history || [];
    this.procs = s.procs || initialProcs();
    this.nextPid = s.nextPid || 2100;
    this.flags = dict(s.flags || {});
    this.funcs = dict(s.funcs || {});
    // name -> [values] for indexed arrays (holes are null), name -> {key: value} (null prototype) for declare -A
    this.arrays = dict(s.arrays || {});
    for (const k in this.arrays) if (!Array.isArray(this.arrays[k])) this.arrays[k] = dict(this.arrays[k]);
    this.readonly = new Set(s.attrs?.readonly || []);
    this.intVars = new Set(s.attrs?.int || []);
    this.opts = { errexit: false, nounset: false, xtrace: false, pipefail: false };
    this.traps = Object.create(null);
    this.dirStack = [];
    this.jobs = []; // finished background jobs not yet reported
    this.jobCodes = new Map();
    this.runId = 0;
    this.condDepth = 0; // >0 while evaluating a condition (no errexit / ERR trap)
    this.started = Date.now();
    this.getopt = { ind: 1, sub: 1 };
    this.pending = null; // unfinished multi-line input
    this.scripts = 0; // running scripts, nested
    this.aliasing = []; // aliases being expanded
    this.procFds = []; // <(...) files of the running command
    this.loopDepth = 0;
    this.funcDepth = 0;
    this.frames = []; // saved variables for `local`, one map per function call
    this.budget = { steps: 0, loops: 0, t0: Date.now() };
    this.lastCode = 0;
    this.argv = ['bash'];
    this.cols = 80;
    this.depth = 0;
    this.request = null; // UI side effects: { type: 'editor'|'matrix'|'theme'|'reboot'|'reset', ... }
    this.cmdLog = [];
    this.screen = []; // default sink when no UI is attached
    this.write = (text, kind) => this.screen.push({ text, kind });
    if (!this.fs.tryLookup(this.cwd)) this.cwd = '/';
    this.installBinaries();
  }

  // Populate /usr/bin with stubs so that ls /bin, which and file behave sensibly.
  installBinaries() {
    const { dev } = this.fs.root.c;
    if (dev?.t === 'd' && !dev.c.urandom) dev.c.urandom = { t: 'f', d: '', m: 0o666, o: 'root', g: 'root', mt: dev.mt };
    const bin = this.fs.root.c.usr.c.bin;
    for (const name of Object.keys(commands)) {
      if ((BUILTINS.has(name) && !DUAL.has(name)) || bin.c[name]) continue;
      bin.c[name] = { t: 'f', d: ELF, m: 0o755, o: 'root', g: 'root', mt: bin.mt };
    }
  }

  serialize() {
    return {
      root: this.fs.root, cwd: this.cwd, env: this.env, exported: [...this.exported],
      aliases: this.aliases, history: this.history.slice(-500), procs: this.procs,
      nextPid: this.nextPid, flags: this.flags, umask: this.fs.umask, funcs: this.funcs,
      arrays: this.arrays, attrs: { readonly: [...this.readonly], int: [...this.intVars] },
    };
  }

  prompt() {
    if (this.pending !== null) return '> ';
    const home = this.env.HOME || '';
    let p = this.cwd;
    if (home && (p === home || p.startsWith(home + '/'))) p = '~' + p.slice(home.length);
    return `\x1b[1;32m${this.fs.user}@box\x1b[0m:\x1b[1;34m${p}\x1b[0m$ `;
  }

  // Value of a parameter, or undefined if it is not set.
  param(k) {
    switch (k) {
      case '?': return String(this.lastCode);
      case '$': case 'BASHPID': return '2048';
      case '#': return String(this.argv.length - 1);
      case '@': return this.argv.slice(1).join(' ');
      case '*': return this.argv.slice(1).join(this.ifsJoin());
      case '!': return this.lastBg === undefined ? undefined : String(this.lastBg);
      case '-': return 'hB' + (this.opts.errexit ? 'e' : '') + (this.opts.nounset ? 'u' : '') + (this.opts.xtrace ? 'x' : '');
      case 'PWD': return this.cwd;
      case 'RANDOM': return String(Math.floor(Math.random() * 32768));
      case 'SECONDS': return String(Math.floor((Date.now() - this.started) / 1000));
      case 'UID': case 'EUID': return this.fs.user === 'root' ? '0' : '1000';
    }
    if (/^\d+$/.test(k)) return this.argv[+k];
    if (Object.hasOwn(this.arrays, k)) return this.arrays[k][0] ?? undefined;
    if (Object.hasOwn(this.env, k)) return this.env[k];
    return SHELL_DEFAULTS[k];
  }

  getVar(k) {
    const v = this.param(k);
    if (v === undefined && this.opts.nounset && k !== '@' && k !== '*') throw new FatalExpand(`${/^\d+$/.test(k) ? '$' : ''}${k}: unbound variable`);
    return v ?? '';
  }

  isAssoc(name) { return Object.hasOwn(this.arrays, name) && !Array.isArray(this.arrays[name]); }

  // Subscript of an associative array: expanded like a word, never arithmetic.
  assocKey(raw) { return this.expand(raw, false)[0] ?? ''; }

  // Fresh copies of all arrays (for subshells).
  cloneArrays() {
    const out = Object.create(null);
    for (const k in this.arrays) out[k] = Array.isArray(this.arrays[k]) ? [...this.arrays[k]] : Object.assign(Object.create(null), this.arrays[k]);
    return out;
  }

  arrayItems(name) {
    if (this.isAssoc(name)) return Object.values(this.arrays[name]);
    if (Object.hasOwn(this.arrays, name)) return this.arrays[name].filter(v => v !== undefined && v !== null);
    const v = this.param(name);
    return v === undefined ? [] : [v];
  }

  arrayIndex(name, raw) {
    const len = Object.hasOwn(this.arrays, name) ? this.arrays[name].length : 1;
    let k = parseInt(this.arith(raw || '0'), 10) || 0;
    if (k < 0) k += len;
    if (k < 0) throw new DiscardLine(`${name}[${raw}]: bad array subscript`);
    return k;
  }

  // name or name[idx]; idx @ or * joins all elements.
  paramAt(name, idx) {
    if (idx === undefined) return name === '@' || name === '*' ? (this.argv.length > 1 ? this.argv.slice(1).join(' ') : undefined) : this.param(name);
    if (!/^[A-Za-z_]\w*$/.test(name)) throw new FatalExpand(`${name}[${idx}]: bad substitution`);
    if (idx === '@' || idx === '*') { const it = this.arrayItems(name); return it.length ? it.join(' ') : undefined; }
    if (this.isAssoc(name)) { const key = this.assocKey(idx); return Object.hasOwn(this.arrays[name], key) ? this.arrays[name][key] : undefined; }
    const k = this.arrayIndex(name, idx);
    if (Object.hasOwn(this.arrays, name)) return this.arrays[name][k] ?? undefined;
    return k === 0 ? this.param(name) : undefined;
  }

  // Separator of "$*" and "${a[*]}": the first character of IFS.
  ifsJoin() { return (this.env.IFS ?? ' ')[0] ?? ''; }

  // Keys of ${!arr[@]}.
  arrayKeys(name) {
    if (this.isAssoc(name)) return Object.keys(this.arrays[name]);
    if (Object.hasOwn(this.arrays, name)) return this.arrays[name].map((v, k) => (v === undefined || v === null ? null : String(k))).filter(k => k !== null);
    return this.param(name) === undefined ? [] : ['0'];
  }

  // Everything inside ${...}. Returns a string, an array (${a[@]}, ${@:2}: one word per element) or
  // { word } - raw text of ${x:-word} that is still to be expanded in place.
  // quoted: inside double quotes, where ${a[*]} is one word and the default keeps its ' characters.
  paramExpand(body, quoted = false) {
    let m;
    const bad = () => new FatalExpand(`\${${body}}: bad substitution`);
    if (body === '#') return String(this.argv.length - 1);
    if ((m = /^#([A-Za-z_]\w*|\d+|[@*?$!-])(?:\[([\s\S]*)\])?$/.exec(body))) {
      const [, n, idx] = m;
      if (n === '@' || n === '*') return String(this.argv.length - 1);
      if (idx === '@' || idx === '*') return String(this.arrayItems(n).length);
      const v = this.paramAt(n, idx);
      if (v === undefined && this.opts.nounset) throw new FatalExpand(`${n}: unbound variable`);
      return String([...(v ?? '')].length);
    }
    if ((m = /^!([A-Za-z_]\w*)\[([@*])\]$/.exec(body))) {
      const keys = this.arrayKeys(m[1]);
      return m[2] === '*' && quoted ? keys.join(this.ifsJoin()) : keys;
    }
    if ((m = /^!([A-Za-z_]\w*)[@*]$/.exec(body))) {
      // ${!prefix*}: names of all variables starting with prefix.
      return [...new Set([...Object.keys(this.env), ...Object.keys(this.arrays)])].filter(k => k.startsWith(m[1])).sort();
    }
    if ((m = /^!([A-Za-z_]\w*|\d+)((?![\[])[\s\S]*)$/.exec(body))) {
      const ref = this.param(m[1]) ?? '';
      if (!/^([A-Za-z_]\w*(\[[^\]]*\])?|\d+|[@*#?])$/.test(ref)) throw new FatalExpand(`${ref}: invalid indirect expansion`);
      return this.paramExpand(ref + m[2], quoted);
    }
    m = /^([A-Za-z_]\w*|\d+|[?$#@*!-])/.exec(body);
    if (!m) throw bad();
    const name = m[1];
    let op = body.slice(name.length), idx;
    if (op[0] === '[' && /\w$/.test(name)) {
      // The subscript may hold brackets and expansions of its own: ${a[${#a[@]}-1]}
      let d = 0, j = 0;
      for (; j < op.length; j++) {
        if (op[j] === '$' && op[j + 1] === '{') { j = matchBrace(op, j + 1); if (j < 0) throw bad(); }
        else if (op[j] === '$' && op[j + 1] === '(') { j = matchParen(op, j + 1); if (j < 0) throw bad(); }
        else if (op[j] === '[') d++;
        else if (op[j] === ']' && --d === 0) break;
      }
      if (j >= op.length) throw bad();
      idx = op.slice(1, j);
      op = op.slice(j + 1);
    }
    const star = (idx ?? name) === '*', many = star || (idx ?? name) === '@';
    const val = this.paramAt(name, idx);
    // Result of an operation on every element (or on the single value).
    const each = f => {
      if (!many) return f(val ?? '');
      const items = (idx === undefined ? this.argv.slice(1) : this.arrayItems(name)).map(f);
      return star && quoted ? items.join(this.ifsJoin()) : items;
    };
    const check = () => { if (val === undefined && this.opts.nounset && !many) this.getVar(name); };
    if (!op) { check(); return each(x => x); }
    let r;
    if ((r = /^(:?)([-=?+])([\s\S]*)$/.exec(op))) {
      const [, colon, kind, wordRaw] = r;
      const empty = val === undefined || (colon && val === '');
      const word = () => (quoted ? this.expandText(wordRaw, true) : this.expand(wordRaw, false)[0] ?? '');
      const lazy = () => (quoted ? this.expandText(wordRaw, true) : { word: wordRaw });
      if (kind === '-') return empty ? lazy() : each(x => x);
      if (kind === '+') return empty ? '' : lazy();
      if (kind === '?') {
        if (empty) throw new FatalExpand(`${name}: ${wordRaw ? word() : colon ? 'parameter null or not set' : 'parameter not set'}`);
        return each(x => x);
      }
      if (!empty) return each(x => x);
      if (!/^[A-Za-z_]\w*$/.test(name)) throw new FatalExpand(`$${name}: cannot assign in this way`);
      const w = word();
      this.assign(name, idx, false, w, true);
      return w;
    }
    check();
    if ((r = /^(##?|%%?)([\s\S]*)$/.exec(op))) {
      const pat = this.expand(r[2], false, true)[0] ?? '';
      return each(x => trimPattern(x, pat, r[1]));
    }
    if ((r = /^\/([/#%]?)((?:\\[\s\S]|[^/\\])*)(?:\/([\s\S]*))?$/.exec(op))) {
      const pat = this.expand(r[2], false, true)[0] ?? '';
      // An unquoted & in the replacement stands for the match.
      const raw = (r[3] ?? '').replace(/\\[\s\S]|'[^']*'|"[^"]*"|&/g, x => (x === '&' ? AMP : x));
      const rep = this.expand(raw, false)[0] ?? '';
      return each(x => replacePattern(x, pat, rep, r[1]));
    }
    if ((r = /^(\^\^?|,,?)([\s\S]*)$/.exec(op))) {
      const up = r[1][0] === '^', whole = r[1].length === 2;
      const re = r[2] ? this.patternRe(r[2]) : null;
      const conv = c => (re && !re.test(c) ? c : up ? c.toUpperCase() : c.toLowerCase());
      return each(x => { const ch = [...x]; return whole ? ch.map(conv).join('') : ch.length ? conv(ch[0]) + ch.slice(1).join('') : ''; });
    }
    if (op[0] === ':') {
      const [offRaw, lenRaw] = splitSlice(op.slice(1));
      const off = parseInt(this.arith(offRaw), 10);
      const len = lenRaw === undefined ? undefined : parseInt(this.arith(lenRaw), 10);
      // ${@:2} counts like $2, so element 0 is $0.
      const list = !many ? [...(val ?? '')] : idx === undefined ? this.argv : this.arrayItems(name);
      const a = off < 0 ? list.length + off : off;
      if (a < 0 || a > list.length) return many ? [] : '';
      const b = len === undefined ? list.length : len < 0 ? list.length + len : a + len;
      if (len < 0 && (b < a || many)) throw new FatalExpand(`${lenRaw.trim()}: substring expression < 0`);
      const part = list.slice(a, b);
      return !many ? part.join('') : star && quoted ? part.join(this.ifsJoin()) : part;
    }
    throw bad();
  }

  // Assign name[idx](+)=value. A raw value "(a b c)" assigns an array; preExpanded values are taken literally.
  assign(name, idx, append, value, preExpanded = false) {
    if (this.readonly.has(name)) throw new ExpandErr(`${name}: readonly variable`);
    if (idx === undefined && !preExpanded && /^\([\s\S]*\)$/.test(value)) {
      const words = lex(value.slice(1, -1)).filter(t => t.t === 'w').map(t => t.v);
      if (this.isAssoc(name)) {
        // m=([key]=value ...): every element needs a subscript.
        const map = append ? this.arrays[name] : Object.create(null);
        for (const w of words) {
          const mm = /^\[([^\]]*)\]=([\s\S]*)$/.exec(w);
          if (!mm) throw new ExpandErr(`${name}: ${w}: must use subscript when assigning associative array`);
          map[this.assocKey(mm[1])] = this.expand(mm[2], false)[0] ?? '';
          if (Object.keys(map).length > MAX_WORDS) throw new ExpandErr(`${name}: array too large (max ${MAX_WORDS})`);
        }
        this.arrays[name] = map;
        return;
      }
      if (words.some(w => /^\[[^\]]*\]=/.test(w))) {
        // a=([3]=x y): explicit indices; following elements continue after them.
        const arr = append ? [...(this.arrays[name] || this.arrayItems(name))] : [];
        let pos = arr.length;
        for (const w of words) {
          const mm = /^\[([^\]]*)\]=([\s\S]*)$/.exec(w);
          if (mm) {
            pos = parseInt(this.arith(mm[1] || '0'), 10) || 0;
            if (pos < 0 || pos >= MAX_WORDS) throw new ExpandErr(`${name}[${mm[1]}]: bad array subscript`);
            arr[pos++] = this.expand(mm[2], false)[0] ?? '';
          } else {
            for (const x of this.expand(w)) { if (pos >= MAX_WORDS) throw new ExpandErr(`${name}: array too large (max ${MAX_WORDS})`); arr[pos++] = x; }
          }
        }
        for (let i = 0; i < arr.length; i++) if (arr[i] === undefined) arr[i] = null;
        this.arrays[name] = arr;
        delete this.env[name];
        return;
      }
      const items = words.flatMap(w => this.expand(w));
      if (items.length > MAX_WORDS) throw new ExpandErr(`${name}: array too large (max ${MAX_WORDS})`);
      const all = append ? [...(Object.hasOwn(this.arrays, name) ? this.arrays[name] : this.arrayItems(name)), ...items] : items;
      if (all.length > MAX_WORDS) throw new ExpandErr(`${name}: array too large (max ${MAX_WORDS})`);
      this.arrays[name] = all;
      delete this.env[name];
      return;
    }
    let v = preExpanded ? value : (this.expand(value, false)[0] ?? '');
    const int = this.intVars.has(name);
    if (int) v = this.arith(append ? `(${this.paramAt(name, idx) || 0})+(${v || 0})` : v || '0');
    const join = old => {
      const x = append && !int ? (old ?? '') + v : v;
      if (x.length > LIMITS.text) throw new LimitSig(`Aborted: ${name} grew larger than ${LIMITS.text} characters`);
      return x;
    };
    if (this.isAssoc(name)) {
      const map = this.arrays[name], key = idx === undefined ? '0' : this.assocKey(idx);
      if (!Object.hasOwn(map, key) && Object.keys(map).length >= MAX_WORDS) throw new ExpandErr(`${name}: array too large (max ${MAX_WORDS})`);
      map[key] = join(Object.hasOwn(map, key) ? map[key] : undefined);
      return;
    }
    if (idx !== undefined) {
      if (!Object.hasOwn(this.arrays, name)) {
        this.arrays[name] = Object.hasOwn(this.env, name) ? [this.env[name]] : [];
        delete this.env[name];
      }
      const k = this.arrayIndex(name, idx);
      if (k >= MAX_WORDS) throw new ExpandErr(`${name}[${idx}]: index too large for this simulator (max ${MAX_WORDS - 1})`);
      this.arrays[name][k] = join(this.arrays[name][k]);
      return;
    }
    if (Object.hasOwn(this.arrays, name)) { this.arrays[name][0] = join(this.arrays[name][0]); return; }
    this.env[name] = join(this.env[name]);
  }

  // A signal sent to the shell itself (Ctrl-C, kill $$): runs its trap.
  // Returns false if no trap is set, so the caller applies the default action.
  trapSignal(sig, io) {
    const t = this.traps[sig];
    if (t === undefined) return false;
    if (t === '' || this.inSignal) return true; // trap '' SIG ignores the signal
    if (!io) {
      io = { in: null, tty: true, out: x => this.write(x, 'out'), err: x => this.write(x, 'err') };
      this.budget = { steps: 0, loops: 0, t0: Date.now() };
    }
    const saved = this.lastCode;
    this.inSignal = true;
    try { this.runLine(t, this.normIo(io)); } catch (e) {
      if (e instanceof LimitSig) io.err(`bash: ${e.msg}\n`); else if (!(e instanceof Signal)) throw e;
    } finally { this.inSignal = false; this.exiting = false; }
    this.lastCode = saved;
    return true;
  }

  expandError(e, io, prefix = '') {
    io.err(`bash: ${prefix}${e.message}\n`);
    if (e instanceof FatalExpand) { this.exiting = true; this.discard = e instanceof DiscardLine; this.lastCode = 1; }
    return 1;
  }

  // Plain scalar assignment from builtins (read, for, getopts ...): honours readonly, arrays and -i.
  setVar(name, v) { this.assign(name, undefined, false, v, true); }

  // Remember a variable's state so the current function can restore it (local / declare).
  saveLocal(k) {
    const frame = this.frames[this.frames.length - 1];
    if (!frame || Object.hasOwn(frame, k)) return;
    frame[k] = {
      env: Object.hasOwn(this.env, k) ? this.env[k] : undefined,
      arr: Object.hasOwn(this.arrays, k) ? this.arrays[k] : undefined,
      int: this.intVars.has(k), ro: this.readonly.has(k),
    };
    delete this.arrays[k];
    this.readonly.delete(k);
  }

  // Value of an arithmetic expression as a decimal string; errors abort the current line.
  arith(raw) {
    const expr = /[$`"\\]/.test(raw) ? this.expandText(raw, true) : raw;
    // Subscripts are evaluated once per access; the ones of associative arrays are plain keys.
    const vars = {
      get: (k, idx) => {
        const v = this.paramAt(k, idx);
        if (v === undefined && this.opts.nounset) throw new FatalExpand(`${k}: unbound variable`);
        return v;
      },
      set: (k, idx, v) => this.assign(k, idx, false, v, true),
    };
    try { return String(shellArith(expr.trimStart(), vars)); } catch (e) {
      if (e instanceof ArithError) throw new DiscardLine(e.message);
      throw e;
    }
  }

  // ((...)), let and for ((...)): an error is reported but does not abort the line. Returns null then.
  arithSafe(expr, io, who) {
    try { return this.arith(expr); } catch (e) {
      if (!(e instanceof DiscardLine)) throw e;
      io.err(`bash: ${who}: ${e.message}\n`);
      return null;
    }
  }

  // Run fn in a subshell: variables, directory, options, functions and traps are its own.
  subshell(fn, io) {
    const keep = ['cwd', 'env', 'exported', 'funcs', 'aliases', 'arrays', 'opts', 'dirStack', 'readonly', 'intVars', 'traps', 'frames', 'getopt', 'argv', 'loopDepth'];
    const saved = {};
    for (const k of keep) saved[k] = this[k];
    const umask = this.fs.umask;
    const copy = o => Object.assign(Object.create(null), o);
    this.env = copy(this.env);
    this.arrays = this.cloneArrays();
    this.funcs = copy(this.funcs);
    this.aliases = copy(this.aliases);
    this.opts = { ...this.opts };
    this.getopt = { ...this.getopt };
    this.dirStack = [...this.dirStack];
    this.exported = new Set(this.exported);
    this.readonly = new Set(this.readonly);
    this.intVars = new Set(this.intVars);
    this.frames = this.frames.map(copy);
    this.traps = Object.create(null);
    this.loopDepth = 0;
    this.depth++;
    let code;
    try {
      try { code = fn(); } catch (sig) {
        if (sig instanceof ReturnSig) code = sig.n;
        else if (sig instanceof BreakSig || sig instanceof ContinueSig) code = 0;
        else throw sig;
      }
      if (this.exiting) code = this.lastCode;
      if (this.traps.EXIT && io) {
        this.exiting = false;
        this.lastCode = code;
        const t = this.traps.EXIT;
        delete this.traps.EXIT;
        this.runLine(t, io);
      }
      return code;
    } finally {
      Object.assign(this, saved);
      this.fs.umask = umask;
      this.depth--;
      this.exiting = this.discard = false;
    }
  }

  // Run a command line and return its stdout (for $(...) and backticks).
  capture(src) {
    let out = '';
    const io = this.normIo({ stdin: null, tty: false, out: s => { out = grow(out, s); }, err: s => this.write(s, 'err') });
    this.captures = (this.captures ?? 0) + 1;
    this.lastCode = this.subshell(() => { this.opts.errexit = false; return this.runLine(src, io); }, io);
    return out.replace(/\n+$/, '');
  }

  // <(cmd) as a file under /dev/fd; removed again when the command is done.
  procSubst(op, src) {
    if (op === '>') throw new ExpandErr('process substitution >(...) is not supported in HackTerm - use a pipe');
    const dir = this.fs.root.c.dev;
    if (!dir) throw new ExpandErr('/dev/fd: No such file or directory');
    let out = '';
    const io = { in: null, tty: false, out: s => { out = grow(out, s); }, err: s => this.write(s, 'err') };
    this.subshell(() => this.runLine(src, io), io);
    if (!dir.c.fd) dir.c.fd = { t: 'd', c: Object.create(null), m: 0o755, o: 'root', g: 'root', mt: dir.mt };
    let n = 63;
    while (Object.hasOwn(dir.c.fd.c, n)) n--;
    dir.c.fd.c[n] = { t: 'f', d: out, m: 0o600, o: this.fs.user, g: this.fs.user, mt: dir.mt };
    this.procFds.push(n);
    return `/dev/fd/${n}`;
  }
  // Run fn and drop the <(...) files its expansions created.
  withProcFds(fn) {
    const saved = this.procFds;
    this.procFds = [];
    try { return fn(); } finally {
      const dev = this.fs.root.c.dev;
      if (this.procFds.length && dev?.c.fd) {
        for (const n of this.procFds) delete dev.c.fd.c[n];
        if (!Object.keys(dev.c.fd.c).length) delete dev.c.fd;
      }
      this.procFds = saved;
    }
  }

  // quoted: inside double quotes or a here-document.
  dollar(raw, i, quoted = false) {
    const n = raw[i + 1];
    if (n === '(') {
      const j = matchParen(raw, i + 1);
      if (j < 0) return ['$', i + 1];
      const inner = raw.slice(i + 2, j);
      if (inner.startsWith('(') && matchParen(inner, 0) === inner.length - 1) return [this.arith(inner.slice(1, -1)), j + 1];
      return [this.capture(inner), j + 1];
    }
    if (n === '{') {
      const j = matchBrace(raw, i + 1, quoted);
      if (j < 0) return ['$', i + 1];
      return [this.paramExpand(raw.slice(i + 2, j), quoted), j + 1];
    }
    const m = /^([A-Za-z_]\w*|[?$#@*!0-9-])/.exec(raw.slice(i + 1, i + 200));
    if (!m) return ['$', i + 1];
    const v = this.getVar(m[1]);
    return [m[1] === '@' || (m[1] === '*' && !quoted) ? this.argv.slice(1) : v, i + 1 + m[1].length];
  }

  // Text inside double quotes, a here-document or $((...)): only $ and ` are special.
  // dq: inner " are quotes to be removed, not text.
  expandText(body, dq = false) {
    const esc = dq ? '$`\\"' : '$`\\';
    let out = '', i = 0;
    while (i < body.length) {
      const q = body[i];
      if (q === '\\' && i + 1 < body.length && esc.includes(body[i + 1])) { out += body[i + 1]; i += 2; }
      else if (q === '$') { const [t, n] = this.dollar(body, i, true); out += Array.isArray(t) ? t.join(' ') : t; i = n; }
      else if (q === '`' && matchTick(body, i) > 0) { const j = matchTick(body, i); out += this.capture(tickText(body.slice(i + 1, j), dq)); i = j + 1; }
      else { if (!dq || q !== '"') out += q; i++; }
    }
    return out;
  }

  // Expand one raw word into zero or more fields.
  // keepGlob returns the unsplit word with glob placeholders intact (for patterns).
  expand(raw, split = true, keepGlob = false) {
    if (!split) {
      const st = this.newFields();
      this.expandInto(raw, st, false);
      if (st.has) st.out.push(st.cur);
      const s = st.out.join(' ');
      return st.out.length ? [keepGlob ? s : restore(s)] : [''];
    }
    const words = [];
    for (const w of braceWords(raw)) {
      const st = this.newFields();
      this.expandInto(w, st, true);
      if (st.has) st.out.push(st.cur);
      for (const f of st.out) { if (HAS_GLOB.test(f)) words.push(...this.glob(f)); else words.push(f); }
    }
    return words;
  }

  // Fields under construction. has: the current one exists (even if empty); ws: the last one was
  // ended by IFS white space, so a separator like : right behind it does not make an empty field.
  newFields() {
    const ifs = this.env.IFS ?? ' \t\n';
    return { out: [], cur: '', has: false, ws: false, ifs, plain: ifs === ' \t\n' };
  }

  // Add the result of an unquoted expansion: split at IFS, glob characters stay active.
  addUnquoted(st, txt, split) {
    const t = txt.replace(/[*?[]/g, c => P[c]);
    if (!split) { st.cur += t; st.has = true; return; }
    const end = () => { st.out.push(st.cur); st.cur = ''; st.has = false; };
    if (st.plain) {
      t.split(/[ \t\n]+/).forEach((p, k) => {
        if (k > 0 && st.has) end();
        if (p) { st.cur += p; st.has = true; }
      });
      return;
    }
    for (const c of t) {
      if (!st.ifs.includes(c)) { st.cur += c; st.has = true; st.ws = false; continue; }
      const space = ' \t\n'.includes(c);
      if (st.has) { end(); st.ws = space; } else if (!space) { if (st.ws) st.ws = false; else end(); }
    }
  }

  expandInto(raw, st, split) {
    const add = t => { st.cur += t; st.has = true; st.ws = false; };
    const next = () => { if (st.has) st.out.push(st.cur); st.cur = ''; st.has = false; };
    let i = 0;
    while (i < raw.length) {
      const c = raw[i];
      if (c === '\\') { if (raw[i + 1] !== '\n') add(raw[i + 1] ?? ''); i += 2; continue; }
      if (c === "'") {
        const j = matchSingle(raw, i, false);
        if (j < 0) { add(c); i++; continue; } // "${x:-it's}"
        add(raw.slice(i + 1, j)); i = j + 1; continue;
      }
      if (c === '$' && raw[i + 1] === "'") {
        const j = matchSingle(raw, i + 1, true);
        if (j > 0) { add(unescape(raw.slice(i + 2, j), 'ansi')); i = j + 1; continue; }
      }
      if (c === '$' && raw[i + 1] === '"') { i++; continue; }
      if (c === '"') {
        i++;
        // "$@" without arguments is no word at all, but "" and "$empty" are.
        let any = false, none = false;
        while (i < raw.length && raw[i] !== '"') {
          const q = raw[i];
          if (q === '\\' && i + 1 < raw.length && '"\\$`\n'.includes(raw[i + 1])) { if (raw[i + 1] !== '\n') { st.cur += raw[i + 1]; any = true; } i += 2; }
          else if (q === '$') {
            const [t, n] = this.dollar(raw, i, true);
            i = n;
            if (!Array.isArray(t)) { st.cur += t; any = true; continue; }
            if (!t.length) { none = true; continue; }
            any = true;
            t.forEach((x, k) => { if (k > 0) { if (split) { st.has = true; next(); } else st.cur += ' '; } st.cur += x; });
          } else if (q === '`' && matchTick(raw, i) > 0) { const j = matchTick(raw, i); st.cur += this.capture(tickText(raw.slice(i + 1, j), true)); i = j + 1; any = true; }
          else { st.cur += q; i++; any = true; }
        }
        i++;
        if (any || !none || !split) { st.has = true; st.ws = false; }
        continue;
      }
      if (c === '$') {
        const [t, n] = this.dollar(raw, i);
        i = n;
        if (Array.isArray(t)) t.forEach((x, k) => { if (k > 0) { if (split) next(); else st.cur += ' '; } this.addUnquoted(st, x, split); });
        else if (typeof t === 'object') this.expandInto(t.word, split ? st : Object.assign(st, { has: true }), split);
        else this.addUnquoted(st, t, split);
        continue;
      }
      if (c === '`' && matchTick(raw, i) > 0) { const j = matchTick(raw, i); this.addUnquoted(st, this.capture(tickText(raw.slice(i + 1, j))), split); i = j + 1; continue; }
      if ((c === '<' || c === '>') && raw[i + 1] === '(') {
        const j = matchParen(raw, i + 1);
        if (j > 0) { add(this.procSubst(c, raw.slice(i + 2, j))); i = j + 1; continue; }
      }
      if (c === '~' && i === 0 && !st.cur && (raw.length === 1 || raw[1] === '/')) { add(this.env.HOME || '/'); i++; continue; }
      if (split && ' \t\n'.includes(c)) { next(); i++; continue; } // ${x:-two words}
      add('*?['.includes(c) ? P[c] : c); i++;
    }
  }

  glob(word) {
    this.tick();
    const abs = word.startsWith('/');
    const segs = word.split('/').filter(s => s !== '');
    const trailing = word.endsWith('/') && segs.length;
    const join = (dd, n) => (dd === '' ? n : dd.endsWith('/') ? dd + n : dd + '/' + n);
    let cur = [{ disp: abs ? '/' : '', path: abs ? '/' : this.cwd }];
    for (const seg of segs) {
      const next = [];
      for (const c of cur) {
        if (!HAS_GLOB.test(seg)) {
          const name = restore(seg);
          const p = normalize(name, c.path);
          if (this.fs.tryLookup(p)) next.push({ disp: join(c.disp, name), path: p });
          continue;
        }
        let names;
        try { names = this.fs.readdir(c.path); } catch { continue; }
        const re = segRe(seg);
        const dot = seg[0] === '.';
        for (const n of names) {
          if ((dot || n[0] !== '.') && re.test(n)) next.push({ disp: join(c.disp, n), path: normalize(n, c.path) });
        }
      }
      cur = next;
      if (!cur.length) break;
    }
    if (trailing) cur = cur.filter(c => this.fs.tryLookup(c.path)?.t === 'd');
    return cur.length ? cur.map(c => c.disp + (trailing ? '/' : '')) : [restore(word)];
  }

  pushHistory(src) {
    if (src.trim() && this.history[this.history.length - 1] !== src) this.history.push(src);
  }

  // !! (last command), !$ (its last word), !42, !-2 and !name at the start of a word, outside '...'.
  expandHistory(line) {
    const h = this.history;
    let missing = null;
    const out = line.replace(/'[^']*'|\\[\s\S]|(^|[\s;&|])!(!|\$|-?\d+|[A-Za-z][\w.-]*)/g, (m, pre, ev) => {
      if (ev === undefined) return m;
      const last = h[h.length - 1];
      const hit = ev === '!' ? last : ev === '$' ? /\S*$/.exec(last.trimEnd())[0]
        : /^-?\d/.test(ev) ? h[+ev < 0 ? h.length + +ev : +ev - 1] : h.findLast(x => x.startsWith(ev));
      if (hit === undefined) { missing ??= '!' + ev; return m; }
      return pre + hit;
    });
    return { line: out, missing };
  }

  // Entry point for interactive input. Unfinished input (e.g. `for x in a b; do`) is kept
  // in this.pending and the prompt switches to "> " until the construct is complete.
  run(line) {
    this.cmdLog = [];
    this.request = null;
    let stdout = '', stderr = '';
    const io = {
      in: null, tty: true,
      out: s => {
        if (stdout.length > LIMITS.text) throw new LimitSig(`Aborted: more than ${LIMITS.text} characters of output`);
        stdout += s; this.write(s, 'out');
      },
      err: s => { if (stderr.length < 4096) stderr += s; this.write(s, 'err'); },
    };
    if (this.pending === null && this.history.length) {
      const h = this.expandHistory(line);
      if (h.missing) {
        io.err(`bash: ${h.missing}: event not found\n`);
        this.lastCode = 1;
        return { line, code: 1, cmds: [], stdout: '', stderr };
      }
      if (h.line !== line) { line = h.line; this.write(line + '\n', 'out'); }
    }
    const src = this.pending !== null ? this.pending + '\n' + line : line;
    let tree;
    try { tree = parse(lex(src), src); } catch (e) {
      if (tooDeep(e)) e = new SyntaxErr('input is nested too deeply');
      if (!(e instanceof SyntaxErr)) throw e;
      if (e instanceof Incomplete && src.trim()) {
        this.pending = src;
        return { line, code: this.lastCode, cmds: [], stdout: '', stderr: '', incomplete: true };
      }
      this.pending = null;
      this.pushHistory(src);
      io.err(`bash: ${e.message}\n`);
      this.lastCode = 2;
      return { line: src, code: 2, cmds: [], stdout: '', stderr: stderr.replace(/\x1b\[[\d;]*m/g, '') };
    }
    this.pending = null;
    this.pushHistory(src);
    this.runId++;
    this.budget = { steps: 0, loops: 0, t0: Date.now() };
    let code;
    try { code = this.exec(tree, io); } catch (sig) {
      if (sig instanceof LimitSig) { io.err(`bash: ${sig.msg}\n`); code = 130; }
      else if (sig instanceof ReturnSig) code = sig.n;
      else if (sig instanceof Signal) code = 0;
      else if (tooDeep(sig)) { io.err('bash: Aborted: input is nested too deeply\n'); code = 130; }
      else throw sig;
    } finally {
      this.loopDepth = 0;
      this.funcDepth = 0;
      this.frames = [];
    }
    if (this.exiting) code = this.lastCode;
    this.exiting = this.discard = false;
    this.lastCode = code;
    this.reportJobs(io, j => j.born < this.runId);
    const plain = t => t.replace(/\x1b\[[\d;]*m/g, '');
    return { line: src, code, cmds: this.cmdLog, stdout: plain(stdout), stderr: plain(stderr) };
  }

  // "[1]+  Done   cmd" lines for finished background jobs (the shell prints them before a prompt).
  reportJobs(io, which = () => true, withPid = false, write = io.err) {
    const due = this.jobs.filter(which);
    if (!due.length) return [];
    this.jobs = this.jobs.filter(j => !due.includes(j));
    due.forEach((j, k) => {
      const mark = k === due.length - 1 ? '+' : k === due.length - 2 ? '-' : ' ';
      const status = j.code ? `Exit ${j.code}` : 'Done';
      write(`[${j.n}]${mark}  ${withPid ? j.pid + ' ' : ''}${status.padEnd(24)}${j.cmd}\n`);
    });
    return due;
  }

  // Parse and run source text (used by $(...)); syntax errors are reported, not thrown.
  runLine(src, io) {
    let tree;
    try { tree = parse(lex(src), src); } catch (e) {
      if (!(e instanceof SyntaxErr)) throw e;
      io.err(`bash: ${e.message}\n`);
      return (this.lastCode = 2);
    }
    return this.exec(tree, this.normIo(io));
  }

  // Older callers pass { stdin: string }; the interpreter reads through a shared cursor.
  normIo(io) {
    if (io.in !== undefined) return io;
    return { ...io, in: typeof io.stdin === 'string' ? { text: io.stdin, pos: 0 } : null };
  }

  tick(loop = false) {
    const b = this.budget;
    if (++b.steps > LIMITS.steps) throw new LimitSig(`Aborted: more than ${LIMITS.steps} commands in one input (endless loop?)`);
    if (loop && ++b.loops > LIMITS.loops) throw new LimitSig(`Aborted: more than ${LIMITS.loops} loop iterations (endless loop?)`, true);
    if ((b.steps & 63) === 0 && Date.now() - b.t0 > LIMITS.ms) throw new LimitSig(`Aborted: input ran longer than ${LIMITS.ms / 1000} seconds`);
  }

  exec(node, io) {
    if (node.type === 'list') {
      let code = 0;
      for (const it of node.items) {
        code = it.bg ? this.runBackground(it.node, io) : this.exec(it.node, io);
        if (this.exiting) break;
      }
      return code;
    }
    if (node.type === 'andor') {
      // Only the last pipeline of an && / || chain can trigger set -e or the ERR trap.
      const n = node.rest.length;
      const cond = fn => { this.condDepth++; try { return fn(); } finally { this.condDepth--; } };
      let last = node.first;
      let code = (this.lastCode = n ? cond(() => this.runPipe(node.first, io)) : this.runPipe(node.first, io));
      let lastRan = n === 0;
      node.rest.forEach((r, k) => {
        if (this.exiting || (r.op === '&&') !== (code === 0)) return;
        const isLast = k === n - 1;
        last = r.pipe;
        code = this.lastCode = isLast ? this.runPipe(r.pipe, io) : cond(() => this.runPipe(r.pipe, io));
        lastRan = isLast;
      });
      if (code !== 0 && lastRan && !last.bang && !this.condDepth && !this.exiting) this.onError(code, io);
      return code;
    }
    return this.runCommand(node, io);
  }

  onError(code, io) {
    if (this.traps.ERR && !this.inTrap) {
      this.inTrap = true;
      try { this.runLine(this.traps.ERR, io); } finally { this.inTrap = false; }
      this.lastCode = code;
    }
    if (this.opts.errexit) { this.exiting = true; this.lastCode = code; }
  }

  // Background jobs finish immediately in the simulator; we keep their status for wait/jobs.
  runBackground(node, io) {
    const pid = this.nextPid++;
    const n = Math.max(0, ...this.jobs.map(j => j.n)) + 1;
    const top = this.depth === 0 && this.funcDepth === 0;
    if (top) io.err(`[${n}] ${pid}\n`);
    const sub = { ...io, in: null };
    const code = this.subshell(() => this.exec(node, sub), sub);
    this.lastBg = pid;
    this.jobCodes.set(pid, code);
    if (this.jobCodes.size > 100) this.jobCodes.delete(this.jobCodes.keys().next().value);
    if (top) this.jobs.push({ n, pid, cmd: node.src || '', code, born: this.runId });
    return (this.lastCode = 0);
  }

  runPipe(p, io) {
    if (p.bang) { this.condDepth++; try { return this.runPipe({ ...p, bang: false }, io) ? 0 : 1; } finally { this.condDepth--; } }
    // A single command gets the io object itself, so that `exec > file` can change it.
    if (p.cmds.length === 1) return this.pipeStatus([this.runCommand(p.cmds[0], io)]);
    let input = io.in;
    const codes = p.cmds.map((cmd, idx) => {
      const last = idx === p.cmds.length - 1;
      let buf = '', code;
      const sub = { in: input, out: last ? io.out : s => { buf = grow(buf, s); }, err: io.err, tty: last && io.tty, fds: io.fds };
      // Every part of a pipe is a subshell: `echo x | read v` does not set v.
      try { code = this.subshell(() => this.runCommand(cmd, sub), sub); } catch (sig) {
        // A runaway loop feeding a pipe (while true; do echo y; done | head) is stopped and
        // its output so far is handed on, roughly like SIGPIPE in a real shell.
        if (last || !(sig instanceof LimitSig) || !sig.soft) throw sig;
        io.err(`bash: note: ${sig.msg.replace(/^Aborted: /, '')} - output so far is passed on\n`);
        // Only the loop counter restarts; steps and time keep counting, so nested
        // pipelines cannot renew the budget forever.
        this.budget.loops = 0;
        code = 141;
      }
      input = { text: buf, pos: 0 };
      return code;
    });
    this.pipeStatus(codes);
    const code = codes[codes.length - 1];
    return this.opts.pipefail ? code || codes.findLast(c => c) || 0 : code;
  }

  // Remember the exit codes of a pipe for ${PIPESTATUS[@]}; returns the last one.
  pipeStatus(codes) {
    this.arrays.PIPESTATUS = codes.map(String);
    return codes[codes.length - 1];
  }

  runCommand(node, io) {
    this.tick();
    if (node.type === 'simple') return this.runSimple(node, io);
    if (node.type === 'funcdef') {
      this.funcs[node.name] = node.body;
      this.cmdLog.push({ name: 'function', args: [node.name], code: 0 });
      return 0;
    }
    let code;
    try { code = this.withProcFds(() => this.withRedirs(node.redirs, io, io2 => this.runCompound(node, io2))); } catch (e) {
      if (!(e instanceof ExpandErr)) throw e;
      code = this.expandError(e, io);
      // A bad list in `for` or a readonly loop variable only ends the loop.
      if (this.discard && node.type === 'for') this.exiting = this.discard = false;
    }
    const kw = { if: 'if', for: 'for', cfor: 'for', while: node.until ? 'until' : 'while', case: 'case', dbr: '[[', arith: '((' }[node.type];
    if (kw) this.cmdLog.push({ name: kw, args: [], code });
    return code;
  }

  // Run `body` as a loop body; returns 'break', 'continue' or nothing.
  loopStep(body, io) {
    try { this.lastCode = this.exec(body, io); } catch (sig) {
      if (!(sig instanceof BreakSig || sig instanceof ContinueSig)) throw sig;
      if (sig.n > 1) { sig.n--; throw sig; }
      return sig instanceof BreakSig ? 'break' : 'continue';
    }
    return this.exiting ? 'break' : null;
  }

  loop(fn) {
    this.loopDepth++;
    try { return fn(); } finally { this.loopDepth--; }
  }

  runCompound(node, io) {
    switch (node.type) {
      case 'group': return this.exec(node.body, io);
      case 'subshell': return this.subshell(() => this.exec(node.body, io), io);
      case 'if': {
        for (const cl of node.clauses) {
          this.condDepth++;
          let c;
          try { c = this.exec(cl.cond, io); } finally { this.condDepth--; }
          if (this.exiting) return c;
          if (c === 0) return this.exec(cl.body, io);
        }
        return node.else ? this.exec(node.else, io) : 0;
      }
      case 'for': return this.loop(() => {
        const words = node.words === null ? this.argv.slice(1) : node.words.flatMap(w => this.expand(w));
        this.lastCode = 0;
        for (const v of words) {
          this.tick(true);
          this.setVar(node.name, v);
          if (this.loopStep(node.body, io) === 'break') break;
        }
        return this.lastCode;
      });
      case 'cfor': return this.loop(() => {
        const ev = e => (e.trim() ? this.arithSafe(e, io, '((') : '1');
        if (ev(node.init) === null) return 1;
        this.lastCode = 0;
        for (;;) {
          this.tick(true);
          const c = ev(node.cond);
          if (c === null) return 1;
          if (c === '0' || this.loopStep(node.body, io) === 'break') break;
          if (ev(node.step) === null) return 1;
        }
        return this.lastCode;
      });
      case 'while': return this.loop(() => {
        let code = 0;
        for (;;) {
          this.tick(true);
          this.condDepth++;
          let c;
          try { c = this.exec(node.cond, io); } finally { this.condDepth--; }
          if (this.exiting || (c === 0) === node.until) break;
          const r = this.loopStep(node.body, io);
          code = this.lastCode;
          if (r === 'break') break;
        }
        return code;
      });
      case 'case': {
        let w;
        try { w = this.expand(node.word, false)[0]; } catch (e) { if (e instanceof ExpandErr) return this.expandError(e, io); throw e; }
        // ;; ends the case, ;& falls into the next body, ;;& goes on testing.
        let code = 0, fall = false;
        for (const it of node.items) {
          if (!fall && !it.pats.some(pt => this.patternRe(pt).test(w))) continue;
          code = this.exec(it.body, io);
          if (this.exiting || it.end === ';;') return code;
          fall = it.end === ';&';
        }
        return code;
      }
      case 'arith': { const v = this.arithSafe(node.expr, io, '(('); return v === null || v === '0' ? 1 : 0; }
      case 'dbr': return this.evalDbr(node.expr, io);
      default: throw new Error(`unknown node ${node.type}`);
    }
  }

  // Glob pattern (case, [[ == ]]) as an anchored regex; quoted parts match literally.
  patternRe(raw) {
    const s = this.expand(raw, false, true)[0];
    return segRe(s);
  }

  // [[ ... ]]: no word splitting or globbing; == and != match patterns, =~ a regex.
  evalDbr(src, io) {
    let toks;
    try { toks = lexCond(src); } catch {
      io.err('bash: syntax error in conditional expression\n'); return 2;
    }
    let i = 0;
    const val = t => this.expand(t.v, false)[0];
    const pv = () => toks[i] && toks[i].v;
    const BIN = /^(==|=|!=|=~|-eq|-ne|-lt|-le|-gt|-ge|-nt|-ot|-ef)$/;
    const prim = () => {
      const t = toks[i];
      if (!t) throw new SyntaxErr('unexpected end of expression');
      if (t.t === 'o' && t.v === '(') {
        i++;
        const v = or();
        if (pv() !== ')') throw new SyntaxErr("expected `)'");
        i++;
        return v;
      }
      const a = toks[i + 1];
      if (t.t === 'w' && a && ((a.t === 'w' && BIN.test(a.v)) || (a.t === 'o' && (a.v === '<' || a.v === '>')))) {
        const r = toks[i + 2];
        if (!r || r.t !== 'w') throw new SyntaxErr(`unexpected argument to \`${a.v}'`);
        i += 3;
        const l = val(t), op = a.v;
        if (op === '==' || op === '=' || op === '!=') { const m = this.patternRe(r.v).test(l); return op === '!=' ? !m : m; }
        if (op === '=~') {
          let re;
          try { re = toRegex(this.condRegex(r.v), { ext: true, global: false }); } catch { throw new SyntaxErr('invalid regular expression'); }
          const m = re.exec(l);
          this.arrays.BASH_REMATCH = m ? [...m].map(x => x ?? '') : [];
          return !!m;
        }
        if (op === '<') return l < val(r);
        if (op === '>') return l > val(r);
        if (/^-(eq|ne|lt|le|gt|ge)$/.test(op)) {
          const a1 = BigInt(this.arith(l)), b1 = BigInt(this.arith(val(r)));
          return { '-eq': a1 === b1, '-ne': a1 !== b1, '-lt': a1 < b1, '-le': a1 <= b1, '-gt': a1 > b1, '-ge': a1 >= b1 }[op];
        }
        return this.testQuiet([l, op, val(r)]);
      }
      if (t.t === 'w' && /^-[a-zA-Z]$/.test(t.v) && a && a.t === 'w') { i += 2; return this.testQuiet([t.v, val(a)]); }
      if (t.t === 'w') { i++; return val(t) !== ''; }
      throw new SyntaxErr(`unexpected token \`${t.v}'`);
    };
    const not = () => { if (toks[i] && toks[i].t === 'w' && toks[i].v === '!') { i++; return !not(); } return prim(); };
    const and = () => { let v = not(); while (pv() === '&&') { i++; const r = not(); v = v && r; } return v; };
    const or = () => { let v = and(); while (pv() === '||') { i++; const r = and(); v = v || r; } return v; };
    try {
      const v = or();
      if (i < toks.length) throw new SyntaxErr(`unexpected token \`${toks[i].v}'`);
      return v ? 0 : 1;
    } catch (e) {
      if (e instanceof DiscardLine) { io.err(`bash: [[: ${e.message}\n`); return 1; }
      if (e instanceof FatalExpand) return this.expandError(e, io);
      if (e instanceof SyntaxErr || e instanceof ExpandErr) { io.err(`bash: conditional expression: ${e.message}\n`); return 2; }
      throw e;
    }
  }

  // Right side of =~ as a POSIX regex: quoted parts match literally.
  condRegex(raw) {
    const lit = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let out = '';
    for (let i = 0; i < raw.length;) {
      const c = raw[i];
      let j;
      if (c === '\\') { out += raw.slice(i, i + 2); i += 2; }
      else if (c === "'" && (j = matchSingle(raw, i, false)) > 0) { out += lit(raw.slice(i + 1, j)); i = j + 1; }
      else if (c === '"' && (j = matchQuote(raw, i)) > 0) { out += lit(this.expand(raw.slice(i, j + 1), false)[0]); i = j + 1; }
      else if (c === '$' && raw[i + 1] === "'" && (j = matchSingle(raw, i + 1)) > 0) { out += lit(unescape(raw.slice(i + 2, j), 'ansi')); i = j + 1; }
      else if (c === '$') { const [t, n] = this.dollar(raw, i, true); out += Array.isArray(t) ? t.join(' ') : t; i = n; }
      else { out += c; i++; }
    }
    return out;
  }

  testQuiet(args) {
    const ctx = { name: 'test', args, stdin: null, out: () => {}, err: () => {}, tty: false, io: {}, sh: this, fs: this.fs, p: x => normalize(x, this.cwd), fail: 0 };
    return commands.test(ctx) === 0;
  }

  // Apply redirections, then call fn with the adjusted io.
  // io.fds holds descriptors from 3 on as { out } or { in }.
  withRedirs(redirs, io, fn) {
    const cur = { in: io.in, out: io.out, err: io.err, tty: io.tty, fds: io.fds };
    const setOut = (fd, sink, tty = false) => {
      if (fd === 1) { cur.out = sink; cur.tty = tty; } else if (fd === 2) cur.err = sink; else cur.fds = { ...cur.fds, [fd]: { out: sink } };
    };
    const setIn = (fd, input) => { if (fd === 0) cur.in = input; else cur.fds = { ...cur.fds, [fd]: { in: input } }; };
    const outOf = fd => (fd === 1 ? cur.out : fd === 2 ? cur.err : cur.fds?.[fd]?.out);
    let target = '';
    try {
      for (const r of redirs) {
        const input = r.op[0] === '<', fd = r.fd ?? (input ? 0 : 1);
        if (r.op === '<<') { setIn(fd, { text: r.hd.quoted ? r.hd.body : this.expandText(r.hd.body), pos: 0 }); continue; }
        target = this.expand(r.target, false)[0];
        if (r.op === '<<<') { setIn(fd, { text: target + '\n', pos: 0 }); continue; }
        if ((r.op === '>&' || r.op === '<&') && /^(\d+|-)$/.test(target)) {
          // 2>&1, >&2: a copy of another descriptor; 3>&- closes one.
          if (target === '-') { if (input) setIn(fd, null); else setOut(fd, () => {}); continue; }
          const n = +target, src = input ? (n === 0 ? cur.in : cur.fds?.[n]?.in) : outOf(n);
          if (src === undefined) { io.err(`bash: ${target}: Bad file descriptor\n`); return 1; }
          if (input) setIn(fd, src); else setOut(fd, src, n === 1 && cur.tty);
          continue;
        }
        const both = r.op[0] === '&' || (r.op === '>&' && r.fd === undefined);
        const std = /^\/dev\/(?:std(in|out|err)|tty)$/.exec(target);
        if (input) {
          if (std) { if (std[1] === 'in') setIn(fd, cur.in); continue; }
          setIn(fd, { text: this.fs.readFile(normalize(target, this.cwd)), pos: 0, file: true });
          continue;
        }
        let sink;
        if (std && std[1] !== 'in') sink = std[1] === 'err' ? cur.err : cur.out;
        else {
          const path = normalize(target, this.cwd);
          this.fs.writeFile(path, '', r.op.endsWith('>>'));
          sink = s => { try { this.fs.writeFile(path, s, true); } catch (e) { if (e.code === 'ENOSPC') throw e; /* else: target vanished */ } };
        }
        setOut(both ? 1 : fd, sink);
        if (both) cur.err = sink;
      }
    } catch (e) {
      if (e instanceof ExpandErr) return this.expandError(e, io);
      if (!(e instanceof FsError)) throw e;
      io.err(`bash: ${target}: ${e.message}\n`);
      return 1;
    }
    return fn(cur);
  }

  runSimple(cmd, io) {
    let words = [...cmd.words];
    // Aliases: the first word is replaced, also by another alias, but by each one only once.
    const seen = this.aliasing;
    while (words.length && Object.hasOwn(this.aliases, words[0]) && !seen.includes(words[0])) {
      const name = words[0], text = this.aliases[name];
      let al;
      try { al = lex(text); } catch (e) { if (!(e instanceof SyntaxErr)) throw e; io.err(`bash: ${e.message}\n`); return 2; }
      this.aliasing = [...this.aliasing, name];
      if (al.every(t => t.t === 'w')) { words = [...al.map(t => t.v), ...words.slice(1)]; continue; }
      // An alias with | ; or > in it is run as a line of its own, followed by the other words.
      try {
        return this.withRedirs(cmd.redirs, io, io2 => this.runLine([text, ...words.slice(1)].join(' '), io2));
      } finally { this.aliasing = seen; }
    }
    this.aliasing = seen;
    const captures = this.captures;
    return this.withProcFds(() => this.runWords(cmd, words, io, captures));
  }

  runWords(cmd, words, io, captures) {
    const assigns = [];
    while (words.length && ASSIGN.test(words[0])) assigns.push(words.shift());
    const decl = words.length && DECL.has(words[0]);
    let argv;
    try {
      argv = words.flatMap((w, k) => {
        // declare/local/export x=$y: no word splitting; arrays are handed over unexpanded.
        if (k > 0 && decl && ASSIGN.test(w)) {
          const value = ASSIGN.exec(w)[4];
          return [/^\([\s\S]*\)$/.test(value) ? RAW + w : w.slice(0, w.length - value.length) + this.expand(value, false)[0]];
        }
        return this.expand(w);
      });
    } catch (e) {
      if (e instanceof ExpandErr) return this.expandError(e, io);
      throw e;
    }
    return this.withRedirs(cmd.redirs, io, io2 => {
      const saved = Object.create(null);
      const exported = []; // X=1 cmd: X is in the environment of cmd only
      const traced = [];
      try {
        for (const a of assigns) {
          const [, name, idx, plus, value] = ASSIGN.exec(a);
          if (argv.length && idx === undefined) saved[name] = Object.hasOwn(this.env, name) ? this.env[name] : undefined;
          this.assign(name, idx, plus === '+', value);
          if (argv.length && !this.exported.has(name)) { this.exported.add(name); exported.push(name); }
          if (this.opts.xtrace) traced.push(`${name}${idx !== undefined ? `[${idx}]` : ''}${plus}=${this.paramAt(name, idx) ?? ''}`);
        }
      } catch (e) {
        if (e instanceof ExpandErr) return this.expandError(e, io);
        throw e;
      }
      if (this.opts.xtrace && (traced.length || argv.length)) {
        const q = x => (/^[\w@%+=:,./-]+$/.test(x) ? x : quoteWord(x));
        io.err('+ ' + [...traced.map(q), ...argv.map(x => q(x.replace(RAW, '')))].join(' ') + '\n');
      }
      // x=$(cmd) has the exit code of cmd.
      if (!argv.length) return this.captures === captures ? 0 : this.lastCode;
      if (argv[0] === 'exec' && argv.length === 1) { Object.assign(io, io2); return 0; }
      try {
        return this.execArgv(argv, io2);
      } finally {
        for (const k in saved) { if (saved[k] === undefined) delete this.env[k]; else this.env[k] = saved[k]; }
        for (const k of exported) this.exported.delete(k);
      }
    });
  }

  // Execute an already expanded argument vector.
  // plain: ignore functions (command NAME, builtin NAME).
  execArgv(argv, io, plain = false) {
    const name = argv[0];
    if (name.includes('/')) return this.execFile(name, argv, io);
    if (!plain && Object.hasOwn(this.funcs, name)) return this.callFunc(name, argv, io);
    const fn = commands[name];
    if (!fn) {
      io.err(`bash: ${name}: command not found\n`);
      this.cmdLog.push({ name, args: argv.slice(1), code: 127 });
      return 127;
    }
    // stdin is read lazily: only commands that actually read it consume the shared input
    // (so `while read l; do echo "$l"; done < f` sees every line).
    let stdinVal, stdinRead = false;
    const ctx = {
      name, args: argv.slice(1), out: io.out, err: io.err, tty: io.tty, io,
      sh: this, fs: this.fs, p: x => normalize(x, this.cwd), fail: 0,
    };
    // Not enumerable: a copy like {...ctx} must not consume the input by reading it.
    Object.defineProperty(ctx, 'stdin', {
      enumerable: false,
      get() {
        if (!stdinRead) {
          stdinRead = true;
          if (io.stdin !== undefined) stdinVal = io.stdin;
          else if (!io.in) stdinVal = null;
          else { stdinVal = io.in.text.slice(io.in.pos); io.in.pos = io.in.text.length; }
        }
        return stdinVal;
      },
    });
    let code;
    try { code = fn(ctx); } catch (e) {
      if (e instanceof Signal || tooDeep(e)) throw e;
      if (e instanceof Usage) {
        io.err(`${name}: ${e.message}\n${e.bare ? '' : `Try 'man ${name}' for more information.\n`}`);
        code = e.code ?? (BUILTINS.has(name) || USAGE_2.has(name) ? 2 : 1);
      }
      else if (e instanceof FsError) { io.err(`${name}: ${e.message}\n`); code = 1; }
      else if (e instanceof ExpandErr) code = this.expandError(e, io);
      else { io.err(`${name}: internal error: ${e.message}\n`); code = 70; }
    }
    code = code ?? (ctx.fail ? 1 : 0);
    this.cmdLog.push({ name, args: ctx.args, code });
    return code;
  }

  callFunc(name, argv, io) {
    // Abort the whole input instead of returning: a fork bomb like :(){ :|:& };: would
    // otherwise print thousands of errors before the step limit stops it.
    if (this.funcDepth >= LIMITS.funcDepth) throw new LimitSig(`${name}: maximum function nesting level exceeded (${LIMITS.funcDepth})`);
    const savedArgv = this.argv;
    this.argv = [savedArgv[0], ...argv.slice(1)];
    this.funcDepth++;
    this.frames.push(Object.create(null));
    const names = this.arrays.FUNCNAME;
    this.arrays.FUNCNAME = [name, ...(names ?? [])];
    let code;
    try { code = this.runCommand(this.funcs[name], this.normIo(io)); } catch (sig) {
      if (sig instanceof ReturnSig) code = sig.n; else throw sig;
    } finally {
      const frame = this.frames.pop();
      for (const k of Object.keys(frame)) {
        const f = frame[k];
        if (f.env === undefined) delete this.env[k]; else this.env[k] = f.env;
        if (f.arr === undefined) delete this.arrays[k]; else this.arrays[k] = f.arr;
        if (f.int) this.intVars.add(k); else this.intVars.delete(k);
        if (f.ro) this.readonly.add(k); else this.readonly.delete(k);
      }
      if (names) this.arrays.FUNCNAME = names; else delete this.arrays.FUNCNAME;
      this.funcDepth--;
      this.argv = savedArgv;
    }
    this.cmdLog.push({ name, args: argv.slice(1), code, func: true });
    return code;
  }

  execFile(name, argv, io) {
    const path = normalize(name, this.cwd);
    // Programs that cannot start are recorded like every other failed command.
    const fail = (code, msg) => {
      io.err(`bash: ${name}: ${msg}\n`);
      this.cmdLog.push({ name, args: argv.slice(1), code });
      return code;
    };
    let node;
    try { node = this.fs.lookup(path); } catch (e) { return fail(e.code === 'EACCES' || e.code === 'ENOTDIR' ? 126 : 127, e.message); }
    if (node.t === 'd') return fail(126, 'Is a directory');
    if (!(node.m & 0o111) || !this.fs.can(node, 'x')) return fail(126, 'Permission denied');
    if (node.d.startsWith(ELF)) {
      const base = baseName(path);
      if (commands[base]) return this.execArgv([base, ...argv.slice(1)], io);
      return fail(126, 'cannot execute binary file: Exec format error');
    }
    const code = this.runScript(node.d, argv, io, true);
    this.cmdLog.push({ name, args: argv.slice(1), code, script: true });
    return code;
  }

  // Run a whole script (multi-line constructs allowed) with its own positional parameters.
  // child: started as its own bash process (not `source`), so options and traps start fresh.
  runScript(text, argv, io, child = false, name = argv[0]) {
    if (this.depth >= 40 || this.scripts >= 8) { io.err('bash: maximum script nesting level exceeded\n'); return 1; }
    let tree;
    try { tree = parse(lex(text), text); } catch (e) {
      if (!(e instanceof SyntaxErr)) throw e;
      io.err(`bash: ${name}: ${e.message}\n`);
      return 2;
    }
    if (io.opts?.noexec) return 0;
    const sio = { ...this.normIo(io) }; // a copy: `exec > file` lasts until the script ends
    const source = this.arrays.BASH_SOURCE;
    const go = () => {
      this.arrays.BASH_SOURCE = [name];
      this.getopt = { ind: 1, sub: 1 };
      this.argv = argv;
      this.loopDepth = 0;
      return this.runItems(tree, sio);
    };
    this.scripts++;
    try {
      if (child) {
        return this.subshell(() => {
          // A new process only gets the exported variables.
          for (const k in this.env) if (!this.exported.has(k)) delete this.env[k];
          this.arrays = Object.create(null);
          this.funcs = Object.create(null);
          this.aliases = Object.create(null);
          this.readonly = new Set();
          this.intVars = new Set();
          this.opts = { errexit: false, nounset: false, xtrace: false, pipefail: false, ...io.opts };
          this.dirStack = [];
          this.frames = [];
          this.env.OPTIND = '1';
          return go();
        }, sio);
      }
      const saved = { argv: this.argv, loopDepth: this.loopDepth, getopt: this.getopt };
      this.depth++;
      try {
        let code;
        try { code = go(); } catch (sig) {
          if (sig instanceof ReturnSig) code = sig.n;
          else if (sig instanceof BreakSig || sig instanceof ContinueSig) code = 0;
          else throw sig;
        }
        return this.exiting ? this.lastCode : code;
      } finally {
        this.depth--;
        Object.assign(this, saved);
        if (source) this.arrays.BASH_SOURCE = source; else delete this.arrays.BASH_SOURCE;
        // `exit` in a sourced file also ends the script that sources it, but never the prompt.
        if (!this.depth) this.exiting = this.discard = false;
      }
    } finally { this.scripts--; }
  }

  // Top level of a script: after an error like $((1/0)) it goes on with the next line.
  runItems(tree, io) {
    let code = 0;
    for (let k = 0; k < tree.items.length; k++) {
      const it = tree.items[k];
      code = it.bg ? this.runBackground(it.node, io) : this.exec(it.node, io);
      if (!this.exiting) continue;
      if (!this.discard) break;
      code = 1;
      while (k < tree.items.length && !tree.items[k].nl) k++;
      if (k >= tree.items.length) break;
      this.exiting = this.discard = false;
    }
    return code;
  }

  // Tab completion. Returns { line, options }.
  complete(line) {
    const m = /(?:^|\s)(\S*)$/.exec(line);
    const word = m ? m[1] : '';
    const head = line.slice(0, line.length - word.length);
    const first = !/\S/.test(head) || /[|;&]\s*$/.test(head);
    let options;
    let prefix = '';
    let base = word;
    const dv = /^(.*?)(\$\{?)([A-Za-z_]\w*)?$/.exec(word);
    if (dv && !dv[1].includes('$')) {
      // $VAR / ${VAR completion
      prefix = dv[1] + dv[2];
      base = dv[3] || '';
      const close = dv[2] === '${' ? '}' : '';
      options = [...new Set([...Object.keys(this.env), ...Object.keys(this.arrays), 'RANDOM', 'SECONDS', 'UID', 'PWD'])]
        .filter(n => n.startsWith(base)).sort().map(n => ({ n, suffix: close || ' ', raw: true }));
    } else if (first && !word.includes('/')) {
      options = [...new Set([...Object.keys(commands), ...Object.keys(this.aliases), ...Object.keys(this.funcs)])]
        .filter(n => n.startsWith(word) && n !== '[' && n !== '.').sort().map(n => ({ n, suffix: ' ' }));
    } else {
      const slash = word.lastIndexOf('/');
      prefix = word.slice(0, slash + 1);
      base = word.slice(slash + 1);
      let dir = prefix || '.';
      if (dir.startsWith('~')) dir = (this.env.HOME || '/') + dir.slice(1);
      dir = dir.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, k) => this.param(k) ?? '');
      const abs = normalize(dir, this.cwd);
      let names = [];
      try { names = this.fs.readdir(abs); } catch { /* unreadable */ }
      options = names.filter(n => n.startsWith(base) && (base.startsWith('.') || n[0] !== '.')).map(n => {
        const node = this.fs.tryLookup(normalize(n, abs));
        return { n, suffix: node && node.t === 'd' ? '/' : ' ' };
      });
    }
    if (!options.length) return { line, options: [] };
    const esc = s => s.replace(/([ '"\\$*?()&|;<>])/g, '\\$1');
    if (options.length === 1) return { line: head + prefix + esc(options[0].n) + options[0].suffix, options: [] };
    let common = options[0].n;
    for (const o of options) while (!o.n.startsWith(common)) common = common.slice(0, -1);
    return {
      line: head + prefix + esc(common.length > base.length ? common : base),
      options: options.map(o => o.n + (o.suffix === '/' ? '/' : '')),
    };
  }
}

// ---------- builtins that need the interpreter's control-flow signals ----------

for (const b of ['break', 'continue', 'return', 'local', 'read', 'shift', 'let', ':', 'declare', 'typeset', 'readonly',
  'set', 'mapfile', 'readarray', 'getopts', 'trap', 'pushd', 'popd', 'dirs', 'jobs', 'wait', 'fg', 'bg',
  'eval', 'exec', 'command', 'builtin']) BUILTINS.add(b);

const loopCount = (ctx, name) => {
  const a = ctx.args[0];
  const n = a === undefined ? 1 : Number(a);
  if (!Number.isInteger(n) || n < 1) { ctx.err(`bash: ${name}: ${a}: loop count out of range\n`); return null; }
  return n;
};
commands.break = ctx => {
  const n = loopCount(ctx, 'break');
  if (n === null) return 1;
  if (!ctx.sh.loopDepth) { ctx.err("bash: break: only meaningful in a `for', `while', or `until' loop\n"); return 0; }
  throw new BreakSig(Math.min(n, ctx.sh.loopDepth));
};
commands.continue = ctx => {
  const n = loopCount(ctx, 'continue');
  if (n === null) return 1;
  if (!ctx.sh.loopDepth) { ctx.err("bash: continue: only meaningful in a `for', `while', or `until' loop\n"); return 0; }
  throw new ContinueSig(Math.min(n, ctx.sh.loopDepth));
};
commands.return = ctx => {
  const sh = ctx.sh;
  if (!sh.funcDepth && !sh.depth) { ctx.err("bash: return: can only `return' from a function or sourced script\n"); return 1; }
  const a = ctx.args[0];
  if (a !== undefined && !/^-?\d+$/.test(a)) { ctx.err(`bash: return: ${a}: numeric argument required\n`); throw new ReturnSig(2); }
  throw new ReturnSig(a === undefined ? sh.lastCode : ((+a % 256) + 256) % 256);
};
commands.shift = ctx => {
  const sh = ctx.sh;
  const n = ctx.args[0] === undefined ? 1 : Number(ctx.args[0]);
  if (!Number.isInteger(n) || n < 0) { ctx.err(`bash: shift: ${ctx.args[0]}: numeric argument required\n`); return 1; }
  if (n > sh.argv.length - 1) return 1;
  sh.argv = [sh.argv[0], ...sh.argv.slice(1 + n)];
};
commands.let = ctx => {
  if (!ctx.args.length) { ctx.err('bash: let: expression expected\n'); return 1; }
  let v = '0';
  for (const e of ctx.args) {
    v = ctx.sh.arithSafe(e, ctx, 'let');
    if (v === null) return 1;
  }
  return v === '0' ? 1 : 0;
};
commands[':'] = () => 0;

// eval WORDS...: runs its arguments as a line in the current shell.
commands.eval = ctx => {
  const sh = ctx.sh, src = ctx.args.join(' ');
  if (!src.trim()) return 0;
  if (sh.evals >= 50) { ctx.err('bash: eval: maximum eval nesting level exceeded (50)\n'); return 1; }
  sh.evals = (sh.evals ?? 0) + 1;
  try { return sh.runLine(src, ctx.io); } finally { sh.evals--; }
};
// exec CMD: replaces the shell, so nothing behind it runs. Without a command its redirections stay.
commands.exec = ctx => {
  const code = ctx.sh.execArgv(ctx.args, ctx.io);
  if (ctx.sh.depth) { ctx.sh.exiting = true; ctx.sh.lastCode = code; }
  return code;
};
commands.builtin = ctx => {
  const [n] = ctx.args;
  if (n === undefined) return 0;
  if (!BUILTINS.has(n)) { ctx.err(`bash: builtin: ${n}: not a shell builtin\n`); return 1; }
  return ctx.sh.execArgv(ctx.args, ctx.io, true);
};
// command NAME skips functions and aliases; command -v NAME shows what would run.
commands.command = ctx => {
  const sh = ctx.sh, a = ctx.args, m = /^-[vVp]+$/.exec(a[0] ?? '');
  const names = m ? a.slice(1) : a;
  if (!m || !/v/i.test(m[0])) return names.length ? sh.execArgv(names, ctx.io, true) : 0;
  if (m[0].includes('V')) return commands.type({ ...ctx, args: names });
  let hits = 0;
  for (const n of names) {
    const kind = kindOf(sh, n);
    if (!kind) continue;
    hits++;
    ctx.out(kind === 'alias' ? `alias ${n}='${sh.aliases[n]}'\n` : kind === 'file' && !n.includes('/') ? `/usr/bin/${n}\n` : n + '\n');
  }
  return hits ? 0 : 1;
};
const RESERVED = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'in', 'function', 'select', '{', '}', '!', '[[', ']]', 'time']);
// What a name means to the shell: alias, keyword, function, builtin, file or null.
function kindOf(sh, n) {
  if (Object.hasOwn(sh.aliases, n)) return 'alias';
  if (RESERVED.has(n)) return 'keyword';
  if (Object.hasOwn(sh.funcs, n)) return 'function';
  if (BUILTINS.has(n)) return 'builtin';
  if (commands[n]) return 'file';
  const node = n.includes('/') ? sh.fs.tryLookup(normalize(n, sh.cwd)) : null;
  return node && node.t === 'f' && node.m & 0o111 ? 'file' : null;
}

// read [-r] [-p PROMPT] [NAME...]: reads one line from the shared input cursor.
// Like in bash, the prompt only shows up if the input comes from a terminal, so never here.
commands.read = ctx => {
  const { o, rest } = opts(ctx, 'rse', 'pdanNtui');
  const r = o.u === undefined || o.u === '0' ? ctx.io.in : ctx.io.fds?.[o.u]?.in;
  if (!r && o.u !== undefined && o.u !== '0') { ctx.err(`bash: read: ${o.u}: invalid file descriptor: Bad file descriptor\n`); return 1; }
  if (!r) {
    ctx.err('bash: read: HackTerm cannot wait for keyboard input - pipe data in, e.g.:\n' +
      '  echo "Neo 42" | { read name score; echo $name; }   or   while read l; do ...; done < file\n');
    return 1;
  }
  const max = parseInt(o.n ?? o.N, 10);
  if ((o.n ?? o.N) !== undefined && !(max >= 0)) { ctx.err(`bash: read: ${o.n ?? o.N}: invalid number\n`); return 1; }
  const delim = o.N !== undefined ? null : o.d === undefined ? '\n' : (o.d[0] ?? '\0');
  let end = delim === null ? -1 : r.text.indexOf(delim, r.pos);
  // -n/-N: stop after that many characters.
  const short = max >= 0 && r.pos + max <= r.text.length && (end < 0 || end - r.pos > max);
  if (short) end = r.pos + max;
  const eof = end < 0;
  if (eof) end = r.text.length;
  let line = r.text.slice(r.pos, end);
  r.pos = eof ? r.text.length : short ? end : end + 1;
  if (!o.r) {
    // Without -r a backslash joins the next line and otherwise just disappears.
    while (delim === '\n' && !eof && !short && /(^|[^\\])(\\\\)*\\$/.test(line)) {
      const nl = r.text.indexOf('\n', r.pos);
      line = line.slice(0, -1) + r.text.slice(r.pos, nl < 0 ? r.text.length : nl);
      r.pos = nl < 0 ? r.text.length : nl + 1;
      if (nl < 0) break;
    }
    line = line.replace(/\\([^])/g, '$1');
  }
  const names = rest.length ? rest : ['REPLY'];
  const bad = names.find(n => !/^[A-Za-z_]\w*$/.test(n));
  if (bad) { ctx.err(`bash: read: \`${bad}': not a valid identifier\n`); return 1; }
  const sh = ctx.sh, env = sh.env;
  if (o.a !== undefined && !/^[A-Za-z_]\w*$/.test(o.a)) { ctx.err(`bash: read: \`${o.a}': not a valid identifier\n`); return 1; }
  if (o.a === undefined && !rest.length) { sh.setVar('REPLY', line); return eof ? 1 : 0; }
  const ifs = Object.hasOwn(env, 'IFS') ? env.IFS : ' \t\n';
  const ws = [...ifs].filter(c => ' \t\n'.includes(c)).join('');
  const other = [...ifs].filter(c => !' \t\n'.includes(c)).join('');
  const esc = x => x.replace(/[\]\\^-]/g, '\\$&');
  let s = ws ? line.replace(new RegExp(`^[${esc(ws)}]+|[${esc(ws)}]+$`, 'g'), '') : line;
  const sep = new RegExp(`[${esc(ws)}]*${other ? `[${esc(other)}]` : `[${esc(ws)}]`}[${esc(ws)}]*|[${esc(ws)}]+`);
  if (o.a !== undefined) {
    // read -a NAME: every field becomes an array element.
    if (sh.readonly.has(o.a)) { ctx.err(`bash: ${o.a}: readonly variable\n`); return 1; }
    const items = [];
    while (s) {
      const m = sep.exec(s);
      if (!m) { items.push(s); break; }
      items.push(s.slice(0, m.index));
      s = s.slice(m.index + m[0].length);
    }
    sh.arrays[o.a] = items.slice(0, 10000);
    delete env[o.a];
    return eof ? 1 : 0;
  }
  names.forEach((n, k) => {
    if (k === names.length - 1 || !ifs) { sh.setVar(n, s); s = ''; return; }
    const m = sep.exec(s);
    if (!m) { sh.setVar(n, s); s = ''; return; }
    sh.setVar(n, s.slice(0, m.index));
    s = s.slice(m.index + m[0].length);
  });
  return eof ? 1 : 0;
};

// ---------- variables: declare / typeset / local / readonly / unset ----------

const dq = v => `"${String(v).replace(/(["\\$`])/g, '\\$1')}"`;
const funcText = (name, f) => {
  let src = (f.src || '{ ... }').trim();
  if (!/^[({]/.test(src)) src = src.replace(/^(?:function\s+)?[^\s(]+\s*(?:\(\s*\))?\s*/, '');
  return `${name} () ${src}\n`;
};

// One line of `declare -p` output.
function describeVar(sh, k) {
  const isArr = Object.hasOwn(sh.arrays, k), assoc = sh.isAssoc(k);
  if (!isArr && !Object.hasOwn(sh.env, k)) return null;
  let fl = (assoc ? 'A' : isArr ? 'a' : '') + (sh.intVars.has(k) ? 'i' : '') + (sh.readonly.has(k) ? 'r' : '') + (sh.exported.has(k) && !isArr ? 'x' : '');
  fl = fl ? '-' + fl : '--';
  if (!isArr) return `declare ${fl} ${k}=${dq(sh.env[k])}\n`;
  if (assoc) {
    const q = key => (/^[\w.-]+$/.test(key) ? key : dq(key));
    return `declare ${fl} ${k}=(${Object.entries(sh.arrays[k]).map(([key, v]) => `[${q(key)}]=${dq(v)} `).join('')})\n`;
  }
  const items = sh.arrays[k].map((v, i) => (v === undefined || v === null ? null : `[${i}]=${dq(v)}`)).filter(Boolean);
  return `declare ${fl} ${k}=(${items.join(' ')})\n`;
}

function declare(ctx, mode) {
  const sh = ctx.sh, args = ctx.args;
  const on = new Set(), off = new Set();
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { i++; break; }
    if (!/^[-+][A-Za-z]+$/.test(a)) break;
    for (const c of a.slice(1)) {
      if (!'aAifFgprx'.includes(c)) { ctx.err(`bash: ${mode}: -${c}: invalid option\nusage: ${mode} [-aAifFgprx] [name[=value] ...]\n`); return 2; }
      (a[0] === '-' ? on : off).add(c);
    }
  }
  const names = args.slice(i);
  if (mode === 'readonly') on.add('r');
  if (mode === 'local' && !sh.funcDepth) { ctx.err('bash: local: can only be used in a function\n'); return 1; }
  const scoped = (mode === 'local' || ((mode === 'declare' || mode === 'typeset') && !on.has('g'))) && sh.funcDepth > 0;

  // Functions: declare -f [NAME] prints the source, -F only the names.
  if (on.has('f') || on.has('F')) {
    const list = names.length ? names : Object.keys(sh.funcs).sort();
    for (const n of list) {
      if (!Object.hasOwn(sh.funcs, n)) { ctx.fail = 1; continue; }
      ctx.out(on.has('F') ? `declare -f ${n}\n` : funcText(n, sh.funcs[n]));
    }
    return;
  }
  // Listing: no names (or -p).
  if (!names.length || (on.has('p') && names.every(n => /^[A-Za-z_]\w*$/.test(n)))) {
    const keys = names.length ? names : [...new Set([...Object.keys(sh.env), ...Object.keys(sh.arrays)])].sort();
    for (const k of keys) {
      const want = !names.length && (on.size || off.size) && !(on.size === 1 && on.has('p'));
      if (want && ((on.has('a') && !(Object.hasOwn(sh.arrays, k) && !sh.isAssoc(k))) || (on.has('A') && !sh.isAssoc(k)) || (on.has('r') && !sh.readonly.has(k))
        || (on.has('i') && !sh.intVars.has(k)) || (on.has('x') && !sh.exported.has(k)))) continue;
      const line = describeVar(sh, k);
      if (line) ctx.out(on.has('p') || mode !== 'declare' || want ? line : line.replace(/^declare \S+ /, ''));
      else if (names.length) { ctx.err(`bash: ${mode}: ${k}: not found\n`); ctx.fail = 1; }
    }
    return;
  }
  for (let a of names) {
    const raw = a.startsWith(RAW);
    if (raw) a = a.slice(1);
    const m = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?(?:(\+?)=([\s\S]*))?$/.exec(a);
    if (!m) { ctx.err(`bash: ${mode}: \`${a}': not a valid identifier\n`); ctx.fail = 1; continue; }
    const [, k, idx, plus, value] = m;
    const assigning = value !== undefined;
    if (sh.readonly.has(k) && (assigning || off.has('r') || on.has('a') || on.has('i'))) {
      ctx.err(`bash: ${mode}: ${k}: readonly variable\n`); ctx.fail = 1; continue;
    }
    if (scoped) {
      const fresh = !Object.hasOwn(sh.frames[sh.frames.length - 1], k);
      sh.saveLocal(k);
      // A new local starts empty unless it is assigned right away.
      if (fresh) { delete sh.env[k]; delete sh.arrays[k]; sh.intVars.delete(k); if (!assigning && !on.has('a') && !on.has('A')) sh.env[k] = ''; }
    }
    if (on.has('A') && on.has('a')) { ctx.err(`bash: ${mode}: ${k}: cannot use -a and -A together\n`); ctx.fail = 1; continue; }
    if (on.has('A') && Object.hasOwn(sh.arrays, k) && !sh.isAssoc(k)) { ctx.err(`bash: ${mode}: ${k}: cannot convert indexed to associative array\n`); ctx.fail = 1; continue; }
    if (on.has('a') && sh.isAssoc(k)) { ctx.err(`bash: ${mode}: ${k}: cannot convert associative to indexed array\n`); ctx.fail = 1; continue; }
    if (on.has('A') && !Object.hasOwn(sh.arrays, k)) {
      const map = Object.create(null);
      if (Object.hasOwn(sh.env, k) && sh.env[k] !== '') map['0'] = sh.env[k];
      sh.arrays[k] = map;
      delete sh.env[k];
    }
    if (on.has('a') && !Object.hasOwn(sh.arrays, k)) {
      sh.arrays[k] = Object.hasOwn(sh.env, k) && sh.env[k] !== '' ? [sh.env[k]] : [];
      delete sh.env[k];
    }
    if (on.has('i')) sh.intVars.add(k);
    if (off.has('i')) sh.intVars.delete(k);
    try {
      if (assigning) sh.assign(k, idx, plus === '+', value, !raw);
      else if (!Object.hasOwn(sh.env, k) && !Object.hasOwn(sh.arrays, k) && (on.has('r') || on.has('x'))) sh.env[k] = '';
    } catch (e) {
      ctx.err(`bash: ${mode}: ${e.message}\n`); ctx.fail = 1; continue;
    }
    if (on.has('x')) sh.exported.add(k);
    if (off.has('x')) sh.exported.delete(k);
    if (on.has('r')) sh.readonly.add(k);
  }
}
commands.declare = ctx => declare(ctx, 'declare');
commands.typeset = ctx => declare(ctx, 'typeset');
commands.local = ctx => declare(ctx, 'local');
commands.readonly = ctx => declare(ctx, 'readonly');

commands.unset = ctx => {
  const sh = ctx.sh;
  let mode = '';
  const names = ctx.args.filter(a => {
    if (/^-[fvn]+$/.test(a)) { mode = a.includes('f') ? 'f' : 'v'; return false; }
    return true;
  });
  for (const a of names) {
    const m = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?$/.exec(a);
    if (!m) { ctx.err(`bash: unset: \`${a}': not a valid identifier\n`); ctx.fail = 1; continue; }
    const [, k, idx] = m;
    if (mode === 'f') { delete sh.funcs[k]; continue; }
    const isVar = Object.hasOwn(sh.env, k) || Object.hasOwn(sh.arrays, k);
    if (!isVar && !mode && idx === undefined && Object.hasOwn(sh.funcs, k)) { delete sh.funcs[k]; continue; }
    if (!isVar) continue;
    if (sh.readonly.has(k)) { ctx.err(`bash: unset: ${k}: cannot unset: readonly variable\n`); ctx.fail = 1; continue; }
    if (idx !== undefined && idx !== '@' && idx !== '*') {
      if (sh.isAssoc(k)) { delete sh.arrays[k][sh.assocKey(idx)]; continue; }
      if (!Object.hasOwn(sh.arrays, k)) { if (sh.arrayIndex(k, idx) === 0) delete sh.env[k]; continue; }
      const n = sh.arrayIndex(k, idx);
      if (n < sh.arrays[k].length) sh.arrays[k][n] = null;
      continue;
    }
    delete sh.env[k];
    delete sh.arrays[k];
    sh.exported.delete(k);
    sh.intVars.delete(k);
  }
};

// printf -v VAR FORMAT ...: store the result instead of printing it.
const printfOut = commands.printf;
commands.printf = ctx => {
  if (ctx.args[0] !== '-v') return printfOut(ctx);
  const target = ctx.args[1];
  const m = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?$/.exec(target ?? '');
  if (!m) { ctx.err(`bash: printf: \`${target ?? ''}': not a valid identifier\n`); return 2; }
  let buf = '';
  const sub = { ...ctx, args: ctx.args.slice(2), out: t => { buf += t; }, fail: 0 };
  const code = printfOut(sub) ?? (sub.fail ? 1 : 0);
  ctx.sh.assign(m[1], m[2], false, buf, true);
  return code;
};

// ---------- set ----------

const SET_LONG = { errexit: 'e', nounset: 'u', xtrace: 'x', pipefail: null };
commands.set = ctx => {
  const sh = ctx.sh, args = ctx.args;
  if (!args.length) {
    const keys = [...new Set([...Object.keys(sh.env), ...Object.keys(sh.arrays)])].sort();
    for (const k of keys) {
      if (Object.hasOwn(sh.arrays, k)) ctx.out(describeVar(sh, k).replace(/^declare \S+ /, ''));
      else ctx.out(`${k}='${sh.env[k].replace(/'/g, "'\\''")}'\n`);
    }
    return;
  }
  const short = { e: 'errexit', u: 'nounset', x: 'xtrace' };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--' || a === '-') { sh.argv = [sh.argv[0], ...args.slice(i + 1)]; return; }
    if (a === '-o' || a === '+o') {
      const name = args[i + 1];
      if (name === undefined) {
        for (const k of Object.keys(SET_LONG)) ctx.out(a === '-o' ? `${k.padEnd(15)}\t${sh.opts[k] ? 'on' : 'off'}\n` : `set ${sh.opts[k] ? '-' : '+'}o ${k}\n`);
        return;
      }
      if (!Object.hasOwn(SET_LONG, name)) { ctx.err(`bash: set: ${name}: invalid option name\n`); return 2; }
      sh.opts[name] = a === '-o';
      i++;
      continue;
    }
    if (/^[-+][A-Za-z]+$/.test(a)) {
      for (const c of a.slice(1)) {
        if (c === 'o') {
          // -euo pipefail: the option name is the next argument.
          const name = args[++i];
          if (!Object.hasOwn(SET_LONG, name ?? '')) { ctx.err(`bash: set: ${name ?? ''}: invalid option name\n`); return 2; }
          sh.opts[name] = a[0] === '-';
          continue;
        }
        if (!short[c]) { ctx.err(`bash: set: ${a[0]}${c}: invalid option\nset: usage: set [-eux] [-o errexit|nounset|xtrace|pipefail] [--] [arg ...]\n`); return 2; }
        sh.opts[short[c]] = a[0] === '-';
      }
      continue;
    }
    // Anything else replaces the positional parameters.
    sh.argv = [sh.argv[0], ...args.slice(i)];
    return;
  }
};

// ---------- mapfile / readarray ----------

commands.mapfile = commands.readarray = ctx => {
  const { o, rest } = opts(ctx, 't', 'nsdu');
  const sh = ctx.sh, name = rest[0] ?? 'MAPFILE';
  if (!/^[A-Za-z_]\w*$/.test(name)) { ctx.err(`bash: ${ctx.name}: \`${name}': not a valid identifier\n`); return 1; }
  if (sh.readonly.has(name)) { ctx.err(`bash: ${ctx.name}: ${name}: readonly variable\n`); return 1; }
  const text = ctx.stdin;
  if (text === null) { ctx.err(`bash: ${ctx.name}: HackTerm cannot wait for keyboard input - use: mapfile -t lines < file\n`); return 1; }
  const d = o.d === undefined ? '\n' : (o.d[0] ?? '\0');
  const items = [];
  let pos = 0;
  while (pos < text.length && items.length < 10000) {
    const j = text.indexOf(d, pos);
    const end = j < 0 ? text.length : j + 1;
    const item = text.slice(pos, end);
    items.push(o.t && j >= 0 ? item.slice(0, -1) : item);
    pos = end;
  }
  const skip = parseInt(o.s ?? '0', 10) || 0, max = parseInt(o.n ?? '0', 10) || 0;
  sh.arrays[name] = items.slice(skip, max ? skip + max : undefined);
  delete sh.env[name];
};

// ---------- getopts ----------

commands.getopts = ctx => {
  const sh = ctx.sh;
  const [spec, name, ...given] = ctx.args;
  if (spec === undefined || name === undefined) { ctx.err('bash: getopts: usage: getopts optstring name [arg ...]\n'); return 2; }
  if (!/^[A-Za-z_]\w*$/.test(name)) { ctx.err(`bash: getopts: \`${name}': not a valid identifier\n`); return 1; }
  const args = given.length ? given : sh.argv.slice(1);
  const g = sh.getopt;
  // OPTIND=1 by the user restarts the scan.
  if (String(g.ind) !== String(sh.env.OPTIND ?? '1')) { g.ind = Math.max(1, parseInt(sh.env.OPTIND, 10) || 1); g.sub = 1; }
  const silent = spec.startsWith(':');
  const done = () => { sh.setVar(name, '?'); sh.env.OPTIND = String(g.ind); return 1; };
  const word = args[g.ind - 1];
  if (word === undefined) return done();
  if (g.sub === 1) {
    if (word === '--') { g.ind++; return done(); }
    if (!word.startsWith('-') || word === '-') return done();
  }
  const c = word[g.sub];
  g.sub++;
  const restOfWord = word.slice(g.sub);
  if (g.sub >= word.length) { g.ind++; g.sub = 1; }
  const at = c === ':' ? -1 : spec.indexOf(c);
  delete sh.env.OPTARG;
  if (at < 0) {
    if (silent) sh.env.OPTARG = c;
    else ctx.err(`${sh.argv[0]}: illegal option -- ${c}\n`);
    sh.setVar(name, '?');
  } else if (spec[at + 1] === ':') {
    if (restOfWord) { sh.env.OPTARG = restOfWord; g.ind++; g.sub = 1; sh.setVar(name, c); }
    else if (args[g.ind - 1] !== undefined) { sh.env.OPTARG = args[g.ind - 1]; g.ind++; sh.setVar(name, c); }
    else if (silent) { sh.env.OPTARG = c; sh.setVar(name, ':'); }
    else { ctx.err(`${sh.argv[0]}: option requires an argument -- ${c}\n`); sh.setVar(name, '?'); }
  } else sh.setVar(name, c);
  sh.env.OPTIND = String(g.ind);
  return 0;
};

// ---------- trap ----------

const SIGNALS = ['EXIT', 'HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'BUS', 'FPE', 'KILL', 'USR1', 'SEGV', 'USR2', 'PIPE', 'ALRM', 'TERM'];
const sigName = x => {
  if (/^\d+$/.test(x)) return SIGNALS[+x];
  const n = x.toUpperCase().replace(/^SIG/, '');
  return SIGNALS.includes(n) || n === 'ERR' || n === 'DEBUG' || n === 'RETURN' ? n : undefined;
};
commands.trap = ctx => {
  const sh = ctx.sh;
  let args = ctx.args;
  if (args[0] === '-l') { ctx.out(SIGNALS.slice(1).map((n, i) => `${String(i + 1).padStart(2)}) SIG${n}`).join('\n') + '\n'); return; }
  if (args[0] === '--') args = args.slice(1);
  if (!args.length || args[0] === '-p') {
    const want = args.slice(1).map(sigName);
    for (const k of Object.keys(sh.traps)) if (!want.length || want.includes(k)) ctx.out(`trap -- '${sh.traps[k].replace(/'/g, "'\\''")}' ${k}\n`);
    return;
  }
  // `trap SIG` alone resets it, like `trap - SIG`.
  let action = args[0], sigs = args.slice(1);
  if (!sigs.length) { sigs = [action]; action = '-'; }
  for (const x of sigs) {
    const n = sigName(x);
    if (!n) { ctx.err(`bash: trap: ${x}: invalid signal specification\n`); ctx.fail = 1; continue; }
    if (action === '-') delete sh.traps[n]; else sh.traps[n] = action;
  }
};
// kill for the shell itself ($$) and for job specs (%1).
const killCmd = commands.kill;
commands.kill = ctx => {
  const sh = ctx.sh, args = ctx.args;
  if (args[0] === '-l' || args[0] === '-L') { ctx.out(SIGNALS.slice(1).map((n, i) => `${String(i + 1).padStart(2)}) SIG${n}`).join('\n') + '\n'); return; }
  let sig = 'TERM', i = 0;
  if (args[0] === '-s' || args[0] === '-n') { sig = sigName(args[1] ?? '') ?? args[1]; i = 2; }
  else if (/^-\w+$/.test(args[0] ?? '')) { sig = sigName(args[0].slice(1)) ?? args[0].slice(1); i = 1; }
  const targets = args.slice(i);
  if (!SIGNALS.includes(sig) || sig === 'EXIT') { ctx.err(`bash: kill: ${sig}: invalid signal specification\n`); return 1; }
  if (!targets.some(t => t === '2048' || t.startsWith('%'))) return killCmd(ctx);
  let code = 0;
  const rest = [];
  for (const t of targets) {
    if (t.startsWith('%')) {
      const j = findJob(sh, t);
      ctx.err(j ? `bash: kill: (${j.pid}) - No such process\n` : `bash: kill: ${t}: no such job\n`);
      code = 1;
    } else if (t === '2048') {
      if (!sh.trapSignal(sig, ctx.io) && ['KILL', 'HUP', 'QUIT', 'ABRT', 'SEGV'].includes(sig)) {
        ctx.err('bash: kill: Nice try - the shell you are sitting in cannot be killed in HackTerm. ;)\n');
      }
    } else rest.push(t);
  }
  if (rest.length) {
    const sub = { ...ctx, args: [...args.slice(0, i), ...rest], fail: 0 };
    const r = killCmd(sub) ?? (sub.fail ? 1 : 0);
    if (r) code = r;
  }
  return code;
};

// exit at the prompt still runs the EXIT trap, even if there is no way out of HackTerm.
const exitCmd = commands.exit;
commands.exit = commands.logout = ctx => {
  const sh = ctx.sh;
  if (!sh.depth && sh.traps.EXIT) {
    const t = sh.traps.EXIT;
    delete sh.traps.EXIT;
    sh.runLine(t, ctx.io);
  }
  return exitCmd(ctx);
};

// ---------- directory stack ----------

const tilde = (sh, d) => (sh.env.HOME && (d === sh.env.HOME || d.startsWith(sh.env.HOME + '/')) ? '~' + d.slice(sh.env.HOME.length) : d);
function printDirs(ctx, flags = '') {
  const sh = ctx.sh, all = [sh.cwd, ...sh.dirStack];
  const show = d => (flags.includes('l') ? d : tilde(sh, d));
  if (flags.includes('v')) all.forEach((d, i) => ctx.out(`${String(i).padStart(2)}  ${show(d)}\n`));
  else if (flags.includes('p')) all.forEach(d => ctx.out(show(d) + '\n'));
  else ctx.out(all.map(show).join(' ') + '\n');
}
function changeDir(ctx, d, who) {
  const sub = { ...ctx, args: [d], fail: 0, out: () => {}, err: t => ctx.err(t.replace('bash: cd:', `bash: ${who}:`)) };
  const r = commands.cd(sub);
  return (r ?? (sub.fail ? 1 : 0)) === 0;
}
commands.dirs = ctx => {
  const sh = ctx.sh;
  const flags = ctx.args.filter(a => /^-[clpv]+$/.test(a)).join('');
  if (flags.includes('c')) { sh.dirStack = []; return; }
  printDirs(ctx, flags);
};
commands.pushd = ctx => {
  const sh = ctx.sh, a = ctx.args.filter(x => x !== '-n');
  const from = sh.cwd;
  if (!a.length) {
    if (!sh.dirStack.length) { ctx.err('bash: pushd: no other directory\n'); return 1; }
    const top = sh.dirStack[0];
    if (!changeDir(ctx, top, 'pushd')) return 1;
    sh.dirStack[0] = from;
  } else if (/^[+-]\d+$/.test(a[0])) {
    const all = [sh.cwd, ...sh.dirStack];
    const n = +a[0].slice(1), k = a[0][0] === '+' ? n : all.length - 1 - n;
    if (k < 0 || k >= all.length) { ctx.err(`bash: pushd: ${a[0]}: directory stack index out of range\n`); return 1; }
    const rot = [...all.slice(k), ...all.slice(0, k)];
    if (!changeDir(ctx, rot[0], 'pushd')) return 1;
    sh.dirStack = rot.slice(1);
  } else {
    if (!changeDir(ctx, a[0], 'pushd')) return 1;
    sh.dirStack.unshift(from);
    if (sh.dirStack.length > 100) sh.dirStack.length = 100;
  }
  printDirs(ctx);
};
commands.popd = ctx => {
  const sh = ctx.sh, a = ctx.args.filter(x => x !== '-n');
  if (!sh.dirStack.length) { ctx.err('bash: popd: directory stack empty\n'); return 1; }
  if (/^[+-]\d+$/.test(a[0] ?? '')) {
    const all = [sh.cwd, ...sh.dirStack];
    const n = +a[0].slice(1), k = a[0][0] === '+' ? n : all.length - 1 - n;
    if (k < 0 || k >= all.length) { ctx.err(`bash: popd: ${a[0]}: directory stack index out of range\n`); return 1; }
    if (k === 0) { if (!changeDir(ctx, sh.dirStack[0], 'popd')) return 1; sh.dirStack.shift(); }
    else sh.dirStack.splice(k - 1, 1);
  } else {
    if (!changeDir(ctx, sh.dirStack[0], 'popd')) return 1;
    sh.dirStack.shift();
  }
  printDirs(ctx);
};

// ---------- jobs (background jobs finish at once in HackTerm) ----------

const findJob = (sh, spec) => {
  if (spec === undefined || spec === '%' || spec === '%%' || spec === '%+') return sh.jobs[sh.jobs.length - 1];
  if (/^%\d+$/.test(spec)) return sh.jobs.find(j => j.n === +spec.slice(1));
  if (spec.startsWith('%')) return sh.jobs.find(j => j.cmd.startsWith(spec.slice(1)));
  return undefined;
};
commands.jobs = ctx => {
  const sh = ctx.sh, f = ctx.args.join('');
  if (f.includes('p')) { for (const j of sh.jobs) ctx.out(j.pid + '\n'); return; }
  sh.reportJobs(ctx.io, () => true, f.includes('l'), ctx.out);
};
commands.wait = ctx => {
  const sh = ctx.sh;
  let code = 0;
  for (const a of ctx.args.filter(x => x !== '-n')) {
    if (a.startsWith('%')) {
      const j = findJob(sh, a);
      if (!j) { ctx.err(`bash: wait: ${a}: no such job\n`); code = 127; continue; }
      code = j.code;
    } else if (/^\d+$/.test(a)) {
      if (!sh.jobCodes.has(+a)) { ctx.err(`bash: wait: pid ${a} is not a child of this shell\n`); code = 127; continue; }
      code = sh.jobCodes.get(+a);
    } else { ctx.err(`bash: wait: \`${a}': not a pid or valid job spec\n`); code = 2; }
  }
  return code;
};
commands.fg = commands.bg = ctx => {
  const j = findJob(ctx.sh, ctx.args[0]);
  if (!j) { ctx.err(`bash: ${ctx.name}: ${ctx.args[0] ?? 'current'}: no such job\n`); return 1; }
  ctx.err(`bash: ${ctx.name}: job has terminated\n`);
  ctx.sh.jobs = ctx.sh.jobs.filter(x => x !== j);
  ctx.err(`[${j.n}]+  ${(j.code ? `Exit ${j.code}` : 'Done').padEnd(24)}${j.cmd}\n`);
  return 1;
};

// type shows a function's source.
commands.type = ctx => {
  const sh = ctx.sh, flags = ctx.args.filter(a => /^-[tapf]+$/.test(a)).join('');
  for (const n of ctx.args.filter(a => !/^-[tapf]+$/.test(a))) {
    const kind = kindOf(sh, n);
    if (!kind) { if (!/[tp]/.test(flags)) ctx.err(`bash: type: ${n}: not found\n`); ctx.fail = 1; continue; }
    const path = n.includes('/') ? n : `/usr/bin/${n}`;
    if (flags.includes('t')) ctx.out(kind + '\n');
    else if (flags.includes('p')) { if (kind === 'file') ctx.out(path + '\n'); }
    else {
      ctx.out(kind === 'alias' ? `${n} is aliased to \`${sh.aliases[n]}'\n` : kind === 'function' ? `${n} is a function\n${funcText(n, sh.funcs[n])}`
        : kind === 'file' ? `${n} is ${path}\n` : `${n} is a shell ${kind}\n`);
      if (flags.includes('a') && kind !== 'file' && (DUAL.has(n) || (commands[n] && !BUILTINS.has(n)))) ctx.out(`${n} is /usr/bin/${n}\n`);
    }
  }
};

Object.assign(MAN, {
  declare: ['declare [-aAifFgprx] [NAME[=VALUE]...]', 'Sets variables with attributes: -a array, -A associative array (keys instead of numbers), -i integer (assignments are calculated), -r read-only, -x exported. -p shows variables, -f/-F shows functions. Inside functions the variables are local. typeset is the same thing.', ['declare -i n=5*4; echo $n', 'declare -a targets=(web01 db01); declare -p targets', 'declare -A port=([ssh]=22 [http]=80); echo ${port[ssh]} ${!port[@]}', 'declare -F'], 'Scripting'],
  readonly: ['readonly NAME[=VALUE]...', 'Makes variables read-only - changing them or unset fails.', ['readonly KEY=secret; KEY=new'], 'Scripting'],
  set: ['set [-eux] [-o pipefail] [-- ARG...]', 'Shell options: -e stops at the first error, -u complains about unset variables, -x shows every command (+ ...), -o pipefail makes a pipe fail if any part fails. set -- a b c sets $1 $2 $3. +e etc. turns an option off.', ['set -x; echo $HOME; set +x', 'set -- red green; echo $2', 'set -o pipefail; false | true; echo $?'], 'Scripting'],
  mapfile: ['mapfile [-t] [-n N] [-s N] [ARRAY]', 'Reads all lines from stdin into an array (default: MAPFILE). -t strips the newline. readarray is the same thing.', ['mapfile -t lines < notes.txt; echo ${#lines[@]} lines', 'readarray -t files < <(ls); echo ${files[0]}'], 'Scripting'],
  getopts: ['getopts OPTSTRING NAME [ARG...]', 'Parses options like -v -f file, usually in a while loop. A : after a letter means "takes an argument" ($OPTARG).', ['f() { while getopts "vf:" o; do echo "$o $OPTARG"; done; }; f -v -f log'], 'Scripting'],
  trap: ['trap COMMAND SIGNAL...', 'Runs COMMAND when a signal arrives. EXIT runs at the end of a script, ERR after every failed command, INT on Ctrl-C (^C), TERM/USR1/... on kill -SIG $$. trap \'\' SIG ignores, trap - SIG removes, trap -p shows, trap -l lists signals.', ["trap 'echo Cleaning up' EXIT", "trap 'echo Error: $?' ERR; false", "trap 'echo Nope!' INT   (then press ^C)", "trap 'echo Signal!' USR1; kill -USR1 $$"], 'Scripting'],
  pushd: ['pushd [DIR]   popd   dirs [-v]', 'Directory stack: pushd changes directory and remembers the old one, popd jumps back, dirs shows the stack.', ['pushd /var/log; pushd /etc; dirs -v; popd; popd'], 'Scripting'],
  jobs: ['COMMAND &   jobs   wait [PID]', 'Starts a command in the background ($! is its PID). In HackTerm background jobs finish instantly; jobs shows them, wait returns their exit code.', ['sleep 1 & echo PID $!; wait $!', 'false & wait $!; echo $?'], 'Scripting'],
  eval: ['eval TEXT...', 'Runs its arguments as a command line. Handy for commands stored in variables - never use it on input you do not trust.', ['cmd="ls | wc -l"; eval "$cmd"'], 'Scripting'],
  exec: ['exec COMMAND   exec > FILE', 'Replaces the shell by a command, so nothing behind it runs. With only a redirection, the rest of the script writes there.', [], 'Scripting'],
  command: ['command [-v] NAME [ARG...]', 'Runs NAME and ignores aliases and functions. command -v shows whether a command exists (good in scripts).', ['command -v nmap', 'if ! command -v foo; then echo missing; fi'], 'Scripting'],
  builtin: ['builtin NAME [ARG...]', 'Runs a shell builtin even if a function has the same name.', ['builtin echo hi'], 'Scripting'],
  unset: ['unset [-fv] NAME...', 'Deletes variables, array elements (unset arr[1]) or functions (-f).', ['x=1; unset x; echo "[$x]"', 'a=(1 2 3); unset a[1]; echo ${a[@]}'], 'Shell'],
});
for (const k of ['typeset']) MAN[k] = MAN.declare;
for (const k of ['readarray']) MAN[k] = MAN.mapfile;
for (const k of ['popd', 'dirs']) MAN[k] = MAN.pushd;
for (const k of ['wait', 'fg', 'bg']) MAN[k] = MAN.jobs;

Object.assign(MAN, {
  if: ['if CONDITION; then ...; [elif ...; then ...;] [else ...;] fi', 'Runs commands only if the condition (a command!) returns exit code 0. Usually with [ ... ] or [[ ... ]].', ['if [ -f notes.txt ]; then echo found; else echo missing; fi', 'if grep -q Failed logs/auth.log; then echo attack; fi'], 'Scripting'],
  for: ['for NAME in WORDS; do ...; done', 'Repeats commands for each word. Also: for ((i=0; i<5; i++)); do ...; done', ['for f in *.txt; do wc -l $f; done', 'for i in {1..3}; do echo Round $i; done', 'for ((i=1; i<=3; i++)); do echo $i; done'], 'Scripting'],
  while: ['while CONDITION; do ...; done', 'Repeats as long as the condition is true (until: as long as it is false). Paired with read, ideal for reading files line by line.', ['i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done', 'while read -r line; do echo ">> $line"; done < notes.txt'], 'Scripting'],
  until: ['until CONDITION; do ...; done', 'Like while, but runs until the condition becomes true.', ['n=0; until [ $n -ge 3 ]; do n=$((n+1)); done; echo $n'], 'Scripting'],
  case: ['case WORD in PATTERN) ...;; esac', 'Matches a word against patterns (*, ?, [..], a|b).', ['case $USER in root) echo boss;; hack*) echo operator;; *) echo guest;; esac'], 'Scripting'],
  function: ['NAME() { ...; }   or   function NAME { ...; }', 'Defines your own function. Arguments: $1, $2, $@, $#. local keeps variables inside the function, return sets the exit code.', ['greet() { echo "Hello $1"; }; greet Neo', 'count() { local n=$(wc -l < $1); echo "$1: $n"; }'], 'Scripting'],
  read: ['read [-r] [-p TEXT] NAME...', 'Reads one line from stdin into variables (the last one gets the rest). In HackTerm only with a pipe or redirection.', ['echo "Neo 42" | { read name score; echo $score; }', 'while IFS=, read -r name alias city; do echo $name; done < documents/contacts.csv'], 'Scripting'],
  local: ['local NAME[=VALUE]', 'Makes a variable local to the current function.', ['f() { local x=1; echo $x; }; f; echo "[$x]"'], 'Scripting'],
  return: ['return [N]', 'Ends a function with exit code N.', ['is_root() { [ $(whoami) = root ]; return; }'], 'Scripting'],
  break: ['break [N]', 'Leaves the innermost (or Nth) loop.', ['for i in 1 2 3 4; do [ $i = 3 ] && break; echo $i; done'], 'Scripting'],
  continue: ['continue [N]', 'Jumps to the next loop iteration.', ['for i in 1 2 3; do [ $i = 2 ] && continue; echo $i; done'], 'Scripting'],
  shift: ['shift [N]', 'Shifts the arguments: $2 becomes $1 and so on.', ['f() { shift; echo "$@"; }; f a b c'], 'Scripting'],
  let: ['let EXPRESSION...', 'Does math with variables, like (( ... )).', ['let i=5*2; echo $i', 'x=1; ((x++)); echo $x'], 'Scripting'],
});
