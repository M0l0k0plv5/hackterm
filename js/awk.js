// A small awk interpreter (tokenizer, recursive-descent parser, tree-walking evaluator), plus the
// shared pieces around it: POSIX regular expressions, C number formats, shell arithmetic and bc.
// No dynamic code evaluation is used.

export class AwkError extends Error {}

// Longest string and field count a program may build, so doubling loops cannot exhaust the memory.
const MAX_STR = 4000000;
const MAX_FIELDS = 10000;

// ---------- POSIX regular expressions ----------

export const POSIX = Object.assign(Object.create(null), {
  digit: '0-9', alpha: 'A-Za-z', alnum: 'A-Za-z0-9', upper: 'A-Z', lower: 'a-z',
  space: ' \\t\\n\\r\\v\\f', blank: ' \\t', xdigit: '0-9A-Fa-f', punct: '!-\\/:-@\\[-`{-~',
  cntrl: '\\x00-\\x1f\\x7f', graph: '!-~', print: ' -~',
});

// JS source of the bracket expression at i and the index of its `]`, or null if it is not closed.
// escapes: characters that may follow a backslash as an escape (POSIX itself knows none in here).
function bracket(s, i, escapes) {
  let j = i + 1, out = '[';
  if (s[j] === '^') { out += '^'; j++; }
  for (let first = true; ; first = false) {
    if (j >= s.length) return null;
    const c = s[j];
    if (c === ']' && !first) return { src: out + ']', end: j };
    const k = c === '[' && s[j + 1] === ':' ? s.indexOf(':]', j + 2) : -1;
    if (k > 0) {
      const cls = POSIX[s.slice(j + 2, k)];
      if (cls === undefined) throw new SyntaxError('Invalid character class name');
      out += cls; j = k + 2;
    } else if (c === '\\' && j + 1 < s.length && escapes.includes(s[j + 1])) {
      out += s[j + 1] === '"' ? '"' : '\\' + s[j + 1]; j += 2;
    } else { out += '\\[]^'.includes(c) ? '\\' + c : c; j++; }
  }
}

// Translate a POSIX regular expression (basic, or extended with ext) into JS syntax.
// mode: '' (grep), 'sed' or 'awk' - they differ in the backslash escapes they know.
export function posixRe(s, ext = false, mode = '') {
  const inSet = mode === 'awk' ? '\\]/-^."ntrfv' : mode === 'sed' ? 'nt' : '';
  let out = '', groups = 0;
  let start = true; // nothing to repeat yet
  let atom = 0, repeated = false; // where the last atom begins, and whether it has a quantifier
  const open = [];
  const add = x => { atom = out.length; out += x; start = false; repeated = false; };
  const lit = c => add(/[.*+?^${}()|[\]\\]/.test(c) ? '\\' + c : c);
  const quant = q => {
    // a+? is "optional a+" here, not a lazy quantifier as in JS.
    if (repeated) out = out.slice(0, atom) + '(?:' + out.slice(atom) + ')';
    out += q; repeated = true;
  };
  for (let i = 0; i < s.length; i++) {
    let c = s[i], esc = false;
    if (c === '\\') {
      c = s[++i];
      if (c === undefined) throw new SyntaxError('Trailing backslash');
      esc = true;
    } else if (c === '[') {
      const b = bracket(s, i, inSet);
      if (!b) throw new SyntaxError('Unmatched [, [^, [:, [., or [=');
      add(b.src); i = b.end; continue;
    } else if (c === '.') { add('[^]'); continue; }
    else if (c === '*') { if (!start) quant('*'); else if (!ext) add('\\*'); continue; }
    else if (c === '^') { if (ext || start) out += '^'; else add('\\^'); continue; }
    else if (c === '$') {
      if (ext || i === s.length - 1 || /^\\[)|]/.test(s.slice(i + 1))) out += '$'; else add('\\$');
      continue;
    }
    // ( ) { } | + ? are operators plain in extended and with a backslash in basic expressions.
    if ('(){}|+?'.includes(c) && esc !== ext) {
      if (c === '(') { open.push(out.length); out += '('; groups++; start = true; }
      else if (c === ')') {
        if (!open.length) throw new SyntaxError('Unmatched ) or \\)');
        atom = open.pop(); out += ')'; start = false; repeated = false;
      } else if (c === '|') { out += '|'; start = true; }
      else if (c === '{') {
        const m = (ext ? /^\{(\d*)(,?)(\d*)\}/ : /^\{(\d*)(,?)(\d*)\\\}/).exec(s.slice(i));
        if (!m || start || !(m[1] || m[2])) { if (!ext) throw new SyntaxError('Unmatched \\{'); lit('{'); continue; }
        if (+m[1] > 32767 || +m[3] > 32767) throw new SyntaxError('Regular expression too big');
        quant(`{${m[1] || 0}${m[2]}${m[3]}}`); i += m[0].length - 1;
      } else if (c === '}') lit(c);
      else if (!start) quant(c);
      else if (!ext) lit(c);
      continue;
    }
    if (!esc) lit(c);
    else if (c === '<') out += '\\b(?=\\w)';
    else if (c === '>') out += '\\b(?!\\w)';
    else if (c === '`') out += '^';
    else if (c === "'") out += '$';
    else if (c === (mode === 'awk' ? 'y' : 'b')) out += '\\b';
    else if (c === 'B') out += '\\B';
    else if (/[wWsS]/.test(c)) add('\\' + c);
    else if (/[1-9]/.test(c) && mode !== 'awk') {
      if (+c > groups) throw new SyntaxError('Invalid back reference');
      add(`(?:\\${c})`);
    } else if (mode && /[ntrfv]/.test(c)) add('\\' + c);
    else lit(c);
  }
  if (open.length) throw new SyntaxError('Unmatched ( or \\(');
  return out;
}

// Replace matches of a global regex like sed and awk do: no empty match right behind another match.
// fn gets the match array; matches count from number `from` on, all of them or just that one.
export function replaceMatches(s, re, fn, from = 1, all = true) {
  let out = '', pos = 0, count = 0, end = -1;
  re.lastIndex = 0;
  for (let m; (m = re.exec(s));) {
    const empty = m[0] === '';
    if (!(empty && m.index === end)) {
      end = m.index + m[0].length;
      if (++count >= from) {
        out += s.slice(pos, m.index) + fn(m);
        pos = end;
        if (out.length > MAX_STR) throw new AwkError('string too long for this simulator');
        if (!all) break;
      }
    }
    if (empty) re.lastIndex++;
    if (re.lastIndex > s.length) break;
  }
  return { text: out + s.slice(pos), count: Math.max(0, count - from + 1) };
}

// ---------- C number formats ----------

// toFixed() rounds exact ties up, C rounds them to the even digit (2.5 -> 2, 0.125 -> 0.12).
function fixed(x, prec) {
  if (Math.abs(x) >= 1e21) return BigInt(x) + (prec ? '.' + '0'.repeat(prec) : '');
  const s = x.toFixed(prec);
  if (prec > 70) return s;
  const long = x.toFixed(prec + 30);
  if (!/^50+$/.test(long.slice(-30))) return s;
  const cut = long.slice(0, prec ? -30 : -31);
  return '02468'.includes(cut[cut.length - 1]) ? cut : s;
}
const expo = (x, prec) => x.toExponential(prec).replace(/e([+-])(\d)$/, 'e$10$2');

// One conversion of printf: val is a string for s/c, a BigInt for integers and a number otherwise.
export function cfmt(flags, width, prec, conv, val) {
  const has = f => flags.includes(f);
  width = Math.min(width, 10000);
  const p = prec === undefined ? undefined : Math.min(prec, 100);
  const int = 'diuxXo'.includes(conv);
  let sign = '', s;
  if (conv === 's') s = prec === undefined ? val : [...val].slice(0, prec).join('');
  else if (conv === 'c') s = val;
  else {
    if ('di'.includes(conv)) { if (val < 0n) { sign = '-'; val = -val; } s = String(val); }
    else if (int) {
      s = BigInt.asUintN(64, val).toString(conv === 'o' ? 8 : conv === 'u' ? 10 : 16);
      if (has('#') && val && conv !== 'u') s = (conv === 'o' ? '0' : '0x') + s;
    } else {
      if (val < 0 || Object.is(val, -0)) { sign = '-'; val = -val; }
      const k = conv.toLowerCase();
      if (!Number.isFinite(val)) s = Number.isNaN(val) ? 'nan' : 'inf';
      else if (k === 'f') s = fixed(val, p ?? 6);
      else if (k === 'e') s = expo(val, p ?? 6);
      else {
        const P = p === undefined ? 6 : p || 1;
        const x = val === 0 ? 0 : +val.toExponential(P - 1).split('e')[1];
        s = x < -4 || x >= P ? expo(val, P - 1) : fixed(val, Math.min(100, P - 1 - x));
        if (!has('#') && s.includes('.')) s = s.replace(/\.?0+(?=e|$)/, '');
      }
    }
    if (/[XEG]/.test(conv)) s = s.toUpperCase();
    if (p !== undefined && int) s = s.padStart(p, '0');
    if (!sign && !'uxXo'.includes(conv)) sign = has('+') ? '+' : has(' ') ? ' ' : '';
    if (has('0') && !has('-') && !(p !== undefined && int)) s = s.padStart(width - sign.length, '0');
  }
  s = sign + s;
  return has('-') ? s.padEnd(width) : s.padStart(width);
}

// ---------- awk ----------

const ESC = Object.assign(Object.create(null), { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', '"': '"', '/': '/' });
// Backslash escapes of awk strings (also applied to -v and -F values). Regex escapes stay as they are.
export const awkUnescape = s => s.replace(/\\([0-7]{1,3}|[^])/g, (m, c) => (
  /^[0-7]/.test(c) ? String.fromCharCode(parseInt(c, 8)) : ESC[c] ?? (/[A-Za-z]/.test(c) && !/[wWsSyB]/.test(c) ? c : m)));

const LVALUE = ['var', 'index', 'field'];
const KEYWORDS = new Set(['if', 'else', 'while', 'for', 'in', 'print', 'printf', 'next', 'nextfile', 'exit', 'break', 'continue',
  'delete', 'BEGIN', 'END', 'do', 'function', 'func', 'return', 'getline']);
const FUNCS = new Set(['length', 'substr', 'index', 'toupper', 'tolower', 'int', 'sqrt', 'exp', 'log', 'sin', 'cos', 'atan2', 'rand',
  'srand', 'sprintf', 'split', 'sub', 'gsub', 'gensub', 'match', 'system', 'close', 'fflush', 'systime', 'strftime']);

function tokenize(src) {
  const toks = [];
  let i = 0;
  const isVal = () => {
    const t = toks[toks.length - 1];
    return !!t && (t.t === 'num' || t.t === 'str' || (t.t === 'id' && !KEYWORDS.has(t.v)) || t.v === ')' || t.v === ']');
  };
  const num = /(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/y;
  const id = /[A-Za-z_]\w*/y;
  const op = /\*\*=|\*\*|\+\+|--|&&|\|\||>>|[-+*/%^]=|==|!=|<=|>=|!~|[-+*/%^!<>=~?:,;(){}[\]$|]/y;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '\\' && src[i + 1] === '\n') { i += 2; continue; }
    if (c === '#') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '\n') { toks.push({ t: 'nl', v: '\n' }); i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      if (j >= src.length) throw new AwkError('unterminated string');
      toks.push({ t: 'str', v: awkUnescape(src.slice(i + 1, j)) });
      i = j + 1;
      continue;
    }
    if (c === '/' && !isVal()) {
      let j = i + 1, set = false;
      for (; j < src.length && src[j] !== '\n' && (set || src[j] !== '/'); j++) {
        if (src[j] === '\\') j++;
        else if (src[j] === '[' && !set) { set = true; if (src[j + 1] === '^') j++; if (src[j + 1] === ']') j++; }
        else if (src[j] === '[' && src[j + 1] === ':') { const k = src.indexOf(':]', j); if (k > 0) j = k + 1; }
        else if (src[j] === ']') set = false;
      }
      if (src[j] !== '/') throw new AwkError('unterminated regexp');
      toks.push({ t: 're', v: src.slice(i + 1, j) });
      i = j + 1;
      continue;
    }
    let m;
    num.lastIndex = id.lastIndex = op.lastIndex = i;
    if ((m = num.exec(src))) {
      toks.push({ t: 'num', v: /^0[0-7]+$/.test(m[0]) ? parseInt(m[0], 8) : Number(m[0]) });
      i = num.lastIndex; continue;
    }
    if ((m = id.exec(src))) { i = id.lastIndex; toks.push({ t: 'id', v: m[0], call: src[i] === '(' }); continue; }
    if ((m = op.exec(src))) { toks.push({ t: 'op', v: m[0] }); i = op.lastIndex; continue; }
    throw new AwkError(`syntax error: unexpected character '${c}'`);
  }
  return toks;
}

class Parser {
  constructor(toks) { this.t = toks; this.i = 0; this.noGt = false; this.funcs = Object.create(null); }
  peek() { return this.t[this.i]; }
  isOp(v) { const t = this.t[this.i]; return !!t && t.t === 'op' && t.v === v; }
  isId(v) { const t = this.t[this.i]; return !!t && t.t === 'id' && t.v === v; }
  eat(v) { if (this.isOp(v)) { this.i++; return true; } return false; }
  expect(v) { if (!this.eat(v)) throw new AwkError(`syntax error: expected '${v}'${this.peek() ? ` near '${this.peek().v}'` : ''}`); }
  skipNl() { while (this.peek() && this.peek().t === 'nl') this.i++; }
  skipTerm() { while (this.peek() && (this.peek().t === 'nl' || this.isOp(';'))) this.i++; }
  atEnd() { const t = this.peek(); return !t || t.t === 'nl' || this.isOp(';') || this.isOp('}'); }
  // noGt: inside print's arguments a > is a redirection, not a comparison.
  within(noGt, fn) {
    const saved = this.noGt;
    this.noGt = noGt;
    try { return fn(); } finally { this.noGt = saved; }
  }

  program() {
    const rules = [];
    for (;;) {
      this.skipTerm();
      if (!this.peek()) break;
      if (this.isId('function') || this.isId('func')) { this.funcDef(); continue; }
      const rule = { kind: 'main', pat: null, end: null, act: null, active: false };
      if (this.isId('BEGIN') || this.isId('END')) rule.kind = this.t[this.i++].v;
      else if (!this.isOp('{')) {
        rule.pat = this.expr();
        if (this.eat(',')) { this.skipNl(); rule.end = this.expr(); }
      }
      if (this.isOp('{')) rule.act = this.block();
      else if (rule.kind !== 'main') throw new AwkError(`syntax error: ${rule.kind} needs an action`);
      else if (!this.atEnd()) throw new AwkError(`syntax error near '${this.peek().v}'`);
      rules.push(rule);
    }
    return rules;
  }

  funcDef() {
    this.i++;
    const name = this.t[this.i++];
    if (!name || name.t !== 'id' || KEYWORDS.has(name.v) || FUNCS.has(name.v)) throw new AwkError('syntax error: bad function name');
    const params = [];
    this.expect('(');
    while (!this.eat(')')) {
      const p = this.t[this.i++];
      if (!p || p.t !== 'id') throw new AwkError('syntax error in parameter list');
      params.push(p.v);
      if (this.eat(',')) this.skipNl();
    }
    this.skipNl();
    const body = this.block();
    // Parameters used as arrays are passed by reference, even if the caller has not filled them yet.
    const arrays = new Set();
    const scan = n => {
      if (!Array.isArray(n)) return;
      if (n[0] === 'index' || n[0] === 'delete') arrays.add(n[1]);
      else if (n[0] === 'in' || n[0] === 'forin') arrays.add(n[2]);
      else if (n[0] === 'call' && n[1] === 'split' && n[2][1]?.[0] === 'var') arrays.add(n[2][1][1]);
      n.forEach(scan);
    };
    scan(body);
    this.funcs[name.v] = { params, body, arrays };
  }

  block() {
    this.expect('{');
    const stmts = [];
    for (;;) {
      this.skipTerm();
      if (!this.peek()) throw new AwkError("syntax error: missing '}'");
      if (this.eat('}')) break;
      const compound = this.isOp('{') || ['if', 'while', 'for', 'do'].some(k => this.isId(k));
      stmts.push(this.stmt());
      if (!compound && !this.atEnd()) throw new AwkError(`syntax error near '${this.peek().v}'`);
    }
    return ['block', stmts];
  }

  exprList(end) {
    const args = [];
    if (this.eat(end)) return args;
    do { this.skipNl(); args.push(this.expr()); this.skipNl(); } while (this.eat(','));
    this.expect(end);
    return args;
  }

  simple() {
    if (this.isId('print') || this.isId('printf')) {
      const kind = this.t[this.i++].v;
      let args = null;
      const redir = () => this.isOp('>') || this.isOp('>>') || this.isOp('|');
      if (this.isOp('(')) {
        // print (a, b) > "file": the parentheses may enclose the whole list.
        const at = this.i++;
        try { args = this.within(false, () => this.exprList(')')); } catch (e) { if (!(e instanceof AwkError)) throw e; }
        if (!args || !(this.atEnd() || redir())) { this.i = at; args = null; }
      }
      if (!args) {
        args = [];
        if (!this.atEnd() && !redir()) this.within(true, () => { do { this.skipNl(); args.push(this.expr()); } while (this.eat(',')); });
      }
      if (!redir()) return [kind, args];
      const op = this.t[this.i++].v;
      return [kind, args, op, this.within(true, () => this.concat())];
    }
    if (this.isId('delete')) {
      this.i++;
      const name = this.t[this.i++];
      if (!name || name.t !== 'id') throw new AwkError('syntax error: delete needs an array');
      return ['delete', name.v, this.eat('[') ? this.subscript() : null];
    }
    for (const k of ['next', 'nextfile', 'break', 'continue']) if (this.isId(k)) { this.i++; return [k]; }
    for (const k of ['exit', 'return']) if (this.isId(k)) { this.i++; return [k, this.atEnd() ? null : this.expr()]; }
    return ['expr', this.expr()];
  }

  // Body of a control statement; a lone ; is an empty one.
  body() { this.skipNl(); return this.eat(';') ? ['block', []] : this.stmt(); }
  paren() { this.expect('('); const e = this.within(false, () => this.expr()); this.expect(')'); return e; }
  stmt() {
    if (this.isOp('{')) return this.block();
    if (this.isId('if')) {
      this.i++;
      const cond = this.paren();
      const then = this.body();
      const save = this.i;
      this.skipTerm();
      if (this.isId('else')) { this.i++; return ['if', cond, then, this.body()]; }
      this.i = save;
      return ['if', cond, then, null];
    }
    if (this.isId('while')) { this.i++; const cond = this.paren(); return ['while', cond, this.body()]; }
    if (this.isId('do')) {
      this.i++;
      const body = this.body();
      this.skipTerm();
      if (!this.isId('while')) throw new AwkError("syntax error: expected 'while' after do");
      this.i++;
      return ['do', body, this.paren()];
    }
    if (this.isId('for')) {
      this.i++;
      this.expect('(');
      const a = this.t[this.i], b = this.t[this.i + 1], c = this.t[this.i + 2], d = this.t[this.i + 3];
      if (a && a.t === 'id' && b && b.t === 'id' && b.v === 'in' && c && c.t === 'id' && d && d.v === ')') {
        this.i += 4;
        return ['forin', a.v, c.v, this.body()];
      }
      const init = this.isOp(';') ? null : this.simple();
      this.expect(';'); this.skipNl();
      const cond = this.isOp(';') ? null : this.expr();
      this.expect(';'); this.skipNl();
      const step = this.isOp(')') ? null : this.simple();
      this.expect(')');
      return ['for', init, cond, step, this.body()];
    }
    return this.simple();
  }

  expr() { return this.assign(); }
  assign() {
    const left = this.ternary();
    const t = this.peek();
    if (t && t.t === 'op' && /^([-+*/%^]|\*\*)?=$/.test(t.v)) {
      if (!LVALUE.includes(left[0])) throw new AwkError('syntax error: invalid assignment target');
      this.i++;
      this.skipNl();
      return ['assign', t.v.slice(0, -1), left, this.assign()];
    }
    return left;
  }
  ternary() {
    const c = this.or();
    if (this.eat('?')) { this.skipNl(); const a = this.assign(); this.skipNl(); this.expect(':'); this.skipNl(); return ['cond', c, a, this.assign()]; }
    return c;
  }
  or() { let l = this.and(); while (this.eat('||')) { this.skipNl(); l = ['or', l, this.and()]; } return l; }
  and() { let l = this.inOp(); while (this.eat('&&')) { this.skipNl(); l = ['and', l, this.inOp()]; } return l; }
  inOp() {
    let l = this.match();
    while (this.isId('in')) {
      this.i++;
      const name = this.t[this.i++];
      if (!name || name.t !== 'id') throw new AwkError("syntax error near 'in'");
      l = ['in', l, name.v];
    }
    return l;
  }
  match() {
    let l = this.cmp();
    while (this.isOp('~') || this.isOp('!~')) {
      const neg = this.t[this.i++].v === '!~';
      l = ['match', l, this.cmp(), neg];
    }
    return l;
  }
  cmp() {
    let l = this.concat();
    while (this.isOp('|') && this.t[this.i + 1]?.v === 'getline') { this.i += 2; l = ['getline', 'cmd', this.target(), l]; }
    const t = this.peek();
    if (t && t.t === 'op' && ['<', '<=', '==', '!=', '>', '>='].includes(t.v) && !(t.v === '>' && this.noGt)) {
      this.i++;
      return ['cmp', t.v, l, this.concat()];
    }
    return l;
  }
  concat() {
    let l = this.add();
    for (;;) {
      const t = this.peek();
      if (!t) break;
      const starts = t.t === 'num' || t.t === 'str' || (t.t === 'id' && !KEYWORDS.has(t.v)) || (t.t === 'op' && ['$', '(', '!', '++', '--'].includes(t.v));
      if (!starts) break;
      l = ['concat', l, this.add()];
    }
    return l;
  }
  add() {
    let l = this.mul();
    while (this.isOp('+') || this.isOp('-')) { const o = this.t[this.i++].v; l = ['bin', o, l, this.mul()]; }
    return l;
  }
  mul() {
    let l = this.unary();
    while (this.isOp('*') || this.isOp('/') || this.isOp('%')) { const o = this.t[this.i++].v; l = ['bin', o, l, this.unary()]; }
    return l;
  }
  unary() {
    if (this.eat('!')) return ['not', this.unary()];
    if (this.eat('-')) return ['neg', this.unary()];
    if (this.eat('+')) return ['pos', this.unary()];
    return this.pow();
  }
  pow() {
    const b = this.postfix();
    if (this.eat('^') || this.eat('**')) return ['bin', '^', b, this.unary()];
    return b;
  }
  postfix() {
    if (this.isOp('++') || this.isOp('--')) {
      const o = this.t[this.i++].v;
      const target = this.postfix();
      if (!LVALUE.includes(target[0])) throw new AwkError(`syntax error near '${o}'`);
      return ['pre', o, target];
    }
    const p = this.primary();
    if ((this.isOp('++') || this.isOp('--')) && LVALUE.includes(p[0])) return ['post', this.t[this.i++].v, p];
    return p;
  }
  // Optional variable behind getline.
  target() {
    const t = this.peek();
    if (this.isOp('$') || (t && t.t === 'id' && !KEYWORDS.has(t.v) && !FUNCS.has(t.v) && !t.call)) return this.primary();
    return null;
  }
  // a[i] or a[i, j] (joined by SUBSEP); the [ is already consumed.
  subscript() {
    const keys = this.within(false, () => this.exprList(']'));
    if (!keys.length) throw new AwkError("syntax error near ']'");
    return keys.length === 1 ? keys[0] : ['subsep', keys];
  }
  primary() {
    const t = this.t[this.i++];
    if (!t) throw new AwkError('syntax error: unexpected end of program');
    if (t.t === 'num') return ['num', t.v];
    if (t.t === 'str') return ['str', t.v];
    if (t.t === 're') return ['re', t.v];
    if (t.t === 'op' && t.v === '$') {
      if (this.isOp('++') || this.isOp('--')) return ['field', this.postfix()];
      if (this.eat('-')) return ['field', ['neg', this.primary()]];
      return ['field', this.primary()];
    }
    if (t.t === 'op' && t.v === '(') {
      const list = this.within(false, () => this.exprList(')'));
      if (list.length === 1) return ['group', list[0]];
      if (!list.length || !this.isId('in')) throw new AwkError("syntax error near ')'");
      return ['subsep', list];
    }
    if (t.t === 'id' && t.v === 'getline') {
      const target = this.target();
      return this.eat('<') ? ['getline', 'file', target, this.postfix()] : ['getline', 'main', target, null];
    }
    if (t.t === 'id' && !KEYWORDS.has(t.v)) {
      if (FUNCS.has(t.v) || t.call) {
        if (this.eat('(')) return ['call', t.v, this.within(false, () => this.exprList(')'))];
        if (t.v === 'length') return ['call', 'length', []];
        throw new AwkError(`syntax error: ${t.v} needs arguments in ( )`);
      }
      if (this.eat('[')) return ['index', t.v, this.subscript()];
      return ['var', t.v];
    }
    throw new AwkError(`syntax error near '${t.v === '\n' ? 'newline' : t.v}'`);
  }
}

const NUM_RE = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;
const NUM_PREFIX = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/;

// A string from the input that looks like a number: compares as a number, prints as it was written.
class StrNum { constructor(s) { this.s = s; this.n = parseFloat(s); } }
const input = s => (NUM_RE.test(s) ? new StrNum(s) : s);
const isArr = v => v != null && typeof v === 'object' && !(v instanceof StrNum);

class AwkExit { constructor(code) { this.code = code; } }
class AwkNext { constructor(file) { this.file = file; } }

// Splits a text into records as RS asks for.
class Reader {
  constructor(text) { this.text = text; this.pos = 0; }
  next(it) {
    const { text } = this;
    const RS = it.str(it.vars.RS);
    if (RS === '') while (text[this.pos] === '\n') this.pos++; // paragraph mode
    if (this.pos >= text.length) return null;
    let at, len = 1;
    if (RS.length === 1) at = text.indexOf(RS, this.pos);
    else {
      const re = it.regex(RS === '' ? '\n\n+' : RS, 'g');
      re.lastIndex = this.pos;
      const hit = re.exec(text);
      at = hit && hit[0] ? hit.index : -1;
      len = hit ? hit[0].length : 0;
    }
    const rec = text.slice(this.pos, at < 0 ? text.length : at);
    this.pos = at < 0 ? text.length : at + len;
    return at < 0 && RS === '' ? rec.replace(/\n$/, '') : rec;
  }
}

class Interp {
  constructor({ out = () => {}, FS = ' ', vars = {}, env = {}, files = () => null, host = {}, funcs = {} } = {}) {
    this.out = out;
    this.files = files;
    this.host = host;
    this.funcs = funcs;
    this.vars = Object.assign(Object.create(null), {
      NR: 0, FNR: 0, NF: 0, FS, OFS: ' ', ORS: '\n', RS: '\n', SUBSEP: '\x1c', CONVFMT: '%.6g', OFMT: '%.6g', FILENAME: '', RSTART: 0, RLENGTH: -1,
    });
    for (const k in vars) this.vars[k] = input(vars[k]);
    this.vars.ENVIRON = Object.create(null);
    for (const k in env) this.vars.ENVIRON[k] = input(env[k]);
    this.frame = null; // locals of the running function
    this.depth = 0;
    this.line = '';
    this.fields = [];
    this.steps = 0;
    this.reCache = new Map();
    this.reader = null; // main input
    this.readers = new Map(); // getline < file, cmd | getline
    this.writers = new Map(); // print > file, print | cmd
  }
  tick() { if (++this.steps > 500000) throw new AwkError('step limit exceeded (endless loop?)'); }
  num(v) {
    if (typeof v === 'number') return v;
    if (v == null) return 0;
    if (v instanceof StrNum) return v.n;
    const m = NUM_PREFIX.exec(v);
    return m ? parseFloat(m[0]) : 0;
  }
  str(v, fmt = 'CONVFMT') {
    if (v == null) return '';
    if (typeof v === 'number') {
      if (Number.isInteger(v)) return Math.abs(v) < 1e16 ? String(v) : String(BigInt(v));
      if (!Number.isFinite(v)) return Number.isNaN(v) ? 'nan' : v < 0 ? '-inf' : 'inf';
      const f = this.vars[fmt];
      return f === '%.6g' ? cfmt('', 0, 6, 'g', v) : this.format(this.str(f), [v]);
    }
    return v instanceof StrNum ? v.s : v;
  }
  truthy(v) {
    if (v == null) return false;
    if (typeof v === 'number') return v !== 0;
    return v instanceof StrNum ? v.n !== 0 : v !== '';
  }
  regex(src, flags = '') {
    if (this.truthy(this.vars.IGNORECASE)) flags += 'i';
    const key = flags + '/' + src;
    let re = this.reCache.get(key);
    if (!re) {
      try { re = new RegExp(posixRe(src, true, 'awk'), flags); } catch { throw new AwkError(`invalid regular expression /${src}/`); }
      if (this.reCache.size > 500) this.reCache.clear();
      this.reCache.set(key, re);
    }
    return re;
  }
  // Regex of an argument: /literal/ or any expression used as a dynamic regex.
  reOf(node, flags) { return this.regex(node[0] === 're' ? node[1] : this.str(this.ev(node)), flags); }
  split(s, FS) {
    if (FS === ' ') { const t = s.replace(/^[ \t\n]+|[ \t\n]+$/g, ''); return t ? t.split(/[ \t\n]+/) : []; }
    if (s === '') return [];
    if (FS === '') return [...s];
    if (typeof FS === 'string' && FS.length === 1 && FS !== '\\') return s.split(FS);
    const re = typeof FS === 'string' ? this.regex(FS, 'g') : FS;
    const parts = [];
    let pos = 0;
    re.lastIndex = 0;
    for (let m; (m = re.exec(s));) {
      if (!m[0]) { if (++re.lastIndex > s.length) break; continue; }
      parts.push(s.slice(pos, m.index));
      pos = m.index + m[0].length;
    }
    parts.push(s.slice(pos));
    return parts;
  }
  setLine(l) {
    this.line = l;
    this.fields = this.split(l, this.str(this.vars.FS));
    this.vars.NF = this.fields.length;
  }
  rebuild() { this.vars.NF = this.fields.length; this.line = this.fields.join(this.str(this.vars.OFS)); }
  getField(n) {
    if (n < 0) throw new AwkError(`fatal: attempt to access field ${n}`);
    return input(n === 0 ? this.line : this.fields[n - 1] ?? '');
  }
  setField(n, v) {
    if (n < 0) throw new AwkError(`fatal: attempt to access field ${n}`);
    if (n === 0) { this.setLine(this.str(v)); return; }
    this.resize(Math.max(n, this.fields.length));
    this.fields[n - 1] = this.str(v);
    this.rebuild();
  }
  resize(n) {
    if (n > MAX_FIELDS) throw new AwkError(`too many fields (max ${MAX_FIELDS})`);
    while (this.fields.length < n) this.fields.push('');
    this.fields.length = n;
  }
  scope(name) { return this.frame && name in this.frame ? this.frame : this.vars; }
  arr(name) {
    const sc = this.scope(name);
    if (sc[name] == null) sc[name] = Object.create(null);
    if (!isArr(sc[name])) throw new AwkError(`can't use scalar ${name} as array`);
    return sc[name];
  }
  get(node) {
    if (node[0] === 'var') {
      const v = this.scope(node[1])[node[1]];
      if (isArr(v)) throw new AwkError(`attempt to use array ${node[1]} in a scalar context`);
      return v ?? null;
    }
    // Reading an element creates it, so `a["x"]; "x" in a` is true.
    if (node[0] === 'index') { const a = this.arr(node[1]), k = this.str(this.ev(node[2])); if (!(k in a)) a[k] = null; return a[k]; }
    return this.getField(Math.trunc(this.num(this.ev(node[1]))));
  }
  set(node, v) {
    if (typeof v === 'string' && v.length > MAX_STR) throw new AwkError('string too long for this simulator');
    if (node[0] === 'var') {
      const sc = this.scope(node[1]);
      if (isArr(sc[node[1]])) throw new AwkError(`attempt to use array ${node[1]} in a scalar context`);
      if (node[1] === 'NF' && sc === this.vars) { this.resize(Math.max(0, Math.trunc(this.num(v)))); this.rebuild(); }
      sc[node[1]] = v;
    } else if (node[0] === 'index') { const a = this.arr(node[1]); a[this.str(this.ev(node[2]))] = v; }
    else this.setField(Math.trunc(this.num(this.ev(node[1]))), v);
    return v;
  }
  arith(o, a, b) {
    a = this.num(a); b = this.num(b);
    if (b === 0 && (o === '/' || o === '%')) throw new AwkError('fatal: division by zero attempted');
    switch (o) {
      case '+': return a + b;
      case '-': return a - b;
      case '*': return a * b;
      case '/': return a / b;
      case '%': return a % b;
      default: return a ** b;
    }
  }
  ev(n) {
    this.tick();
    switch (n[0]) {
      case 'num': case 'str': return n[1];
      case 're': return this.regex(n[1]).test(this.line) ? 1 : 0;
      case 'group': return this.ev(n[1]);
      case 'var': case 'index': case 'field': return this.get(n);
      case 'subsep': return n[1].map(x => this.str(this.ev(x))).join(this.str(this.vars.SUBSEP));
      case 'assign': {
        const right = this.ev(n[3]);
        return this.set(n[2], n[1] ? this.arith(n[1] === '**' ? '^' : n[1], this.get(n[2]), right) : right);
      }
      case 'cond': return this.truthy(this.ev(n[1])) ? this.ev(n[2]) : this.ev(n[3]);
      case 'or': return this.truthy(this.ev(n[1])) || this.truthy(this.ev(n[2])) ? 1 : 0;
      case 'and': return this.truthy(this.ev(n[1])) && this.truthy(this.ev(n[2])) ? 1 : 0;
      case 'not': return this.truthy(this.ev(n[1])) ? 0 : 1;
      case 'neg': return -this.num(this.ev(n[1]));
      case 'pos': return this.num(this.ev(n[1]));
      case 'in': return this.str(this.ev(n[1])) in this.arr(n[2]) ? 1 : 0;
      case 'match': {
        const s = this.str(this.ev(n[1]));
        return this.reOf(n[2]).test(s) !== n[3] ? 1 : 0;
      }
      case 'cmp': {
        const a = this.ev(n[2]), b = this.ev(n[3]);
        let d;
        // Numbers and numeric-looking input compare as numbers, string constants as strings.
        if (typeof a !== 'string' && typeof b !== 'string') d = this.num(a) - this.num(b);
        else { const x = this.str(a), y = this.str(b); d = x < y ? -1 : x > y ? 1 : 0; }
        const r = { '<': d < 0, '<=': d <= 0, '==': d === 0, '!=': d !== 0, '>': d > 0, '>=': d >= 0 }[n[1]];
        return r ? 1 : 0;
      }
      case 'concat': {
        const s = this.str(this.ev(n[1])) + this.str(this.ev(n[2]));
        if (s.length > MAX_STR) throw new AwkError('string too long for this simulator');
        return s;
      }
      case 'bin': { const a = this.ev(n[2]); return this.arith(n[1], a, this.ev(n[3])); }
      case 'pre': return this.set(n[2], this.num(this.get(n[2])) + (n[1] === '++' ? 1 : -1));
      case 'post': {
        const old = this.num(this.get(n[2]));
        this.set(n[2], old + (n[1] === '++' ? 1 : -1));
        return old;
      }
      case 'call': return this.call(n[1], n[2]);
      case 'getline': return this.getline(n);
      default: throw new AwkError('internal: unknown node ' + n[0]);
    }
  }
  // Next record of the main input, or null at its end.
  nextMain() {
    for (;;) {
      if (!this.reader) {
        const f = this.files((k, v) => { this.vars[k] = input(v); });
        if (!f) return null;
        this.reader = new Reader(f.text);
        this.vars.FILENAME = f.name;
        this.vars.FNR = 0;
      }
      const rec = this.reader.next(this);
      if (rec !== null) {
        this.vars.NR = this.num(this.vars.NR) + 1;
        this.vars.FNR = this.num(this.vars.FNR) + 1;
        return rec;
      }
      this.reader = null;
    }
  }
  getline([, kind, target, from]) {
    let rec;
    if (kind === 'main') rec = this.nextMain();
    else {
      const name = this.str(this.ev(from)), key = kind + name;
      let r = this.readers.get(key);
      if (!r) {
        const text = kind === 'file' ? this.host.read?.(name) : this.host.run?.(name, '')?.out;
        if (typeof text !== 'string') return -1;
        this.readers.set(key, r = new Reader(text));
      }
      rec = r.next(this);
      if (rec !== null && kind === 'cmd') this.vars.NR = this.num(this.vars.NR) + 1;
    }
    if (rec === null) return 0;
    if (target) this.set(target, input(rec)); else this.setLine(rec);
    return 1;
  }
  // Output of print/printf, optionally redirected (op is >, >> or |).
  emit(text, op, dest) {
    if (!op) { this.out(text); return; }
    const name = this.str(this.ev(dest)), key = (op === '|' ? 'cmd' : 'file') + name;
    let w = this.writers.get(key);
    if (!w) {
      this.writers.set(key, w = { name, cmd: op === '|', buf: '' });
      if (op === '>') this.host.write?.(name, '', false);
    }
    if (op !== '|') { this.host.write?.(name, text, true); return; }
    w.buf += text;
    if (w.buf.length > MAX_STR) throw new AwkError('output too long for this simulator');
  }
  close(name) {
    let r = -1;
    for (const kind of ['cmd', 'file']) {
      if (this.readers.delete(kind + name)) r = 0;
      const w = this.writers.get(kind + name);
      if (!w) continue;
      this.writers.delete(kind + name);
      const res = w.cmd ? this.host.run?.(name, w.buf) : null;
      if (res) this.out(res.out);
      r = res ? res.code : 0;
    }
    return r;
  }
  finish() { for (const w of [...this.writers.values()]) this.close(w.name); }
  format(fmt, args) {
    let i = 0;
    return fmt.replace(/%([-+ 0#']*)(\*|\d*)(?:\.(\*|\d*))?([sdiufFxXcoeEgG%])/g, (m, flags, w, prec, t) => {
      if (t === '%') return '%';
      if (w === '*') { w = Math.trunc(this.num(args[i++])); if (w < 0) { flags += '-'; w = -w; } }
      if (prec === '*') prec = Math.trunc(this.num(args[i++]));
      if (prec !== undefined) prec = Math.max(0, +prec || 0);
      const v = args[i++];
      let val;
      if (t === 's') val = this.str(v);
      else if (t === 'c') {
        val = typeof v === 'number' || v instanceof StrNum
          ? String.fromCodePoint(Math.min(0x10ffff, Math.max(0, Math.trunc(this.num(v)) || 0))) : [...this.str(v)][0] ?? '';
      } else {
        val = this.num(v);
        if ('diuxXo'.includes(t)) { if (Number.isFinite(val)) val = BigInt(Math.trunc(val)); else t = 'f'; }
      }
      return cfmt(flags, +w || 0, prec, t, val);
    });
  }
  call(name, a) {
    if (name in this.funcs) return this.callUser(this.funcs[name], name, a);
    const s = k => this.str(this.ev(a[k]));
    const n = k => this.num(this.ev(a[k]));
    const need = k => { if (a.length < k) throw new AwkError(`${name}: not enough arguments`); };
    const fill = (node, items, from) => {
      if (node[0] !== 'var') throw new AwkError(`${name}: argument must be an array`);
      const arr = this.arr(node[1]);
      for (const k in arr) delete arr[k];
      items.forEach((x, i) => { if (x !== undefined) arr[i + from] = input(x); });
    };
    switch (name) {
      case 'length': {
        if (!a.length) return [...this.line].length;
        const v = a[0][0] === 'var' ? this.scope(a[0][1])[a[0][1]] : null;
        return isArr(v) ? Object.keys(v).length : [...s(0)].length;
      }
      case 'substr': {
        need(2);
        const str = [...s(0)];
        const from = Math.round(n(1));
        const end = a[2] ? from + Math.round(n(2)) : Infinity;
        return str.slice(Math.max(0, from - 1), Math.max(0, end - 1)).join('');
      }
      case 'index': need(2); return s(0).indexOf(s(1)) + 1;
      case 'toupper': need(1); return s(0).toUpperCase();
      case 'tolower': need(1); return s(0).toLowerCase();
      case 'int': need(1); return Math.trunc(n(0));
      case 'sqrt': case 'exp': case 'log': case 'sin': case 'cos': need(1); return Math[name](n(0));
      case 'atan2': need(2); return Math.atan2(n(0), n(1));
      case 'rand': return Math.random();
      case 'srand': { const old = this.seed ?? 0; this.seed = a.length ? n(0) : Math.floor(Date.now() / 1000); return old; }
      case 'systime': return Math.floor(Date.now() / 1000);
      case 'strftime': return this.host.strftime?.(a.length ? s(0) : '%a %b %e %H:%M:%S %Z %Y', a[1] ? n(1) : Date.now() / 1000) ?? '';
      case 'sprintf': need(1); return this.format(s(0), a.slice(1).map(x => this.ev(x)));
      case 'system': { need(1); const r = this.host.run?.(s(0), null); if (r) this.out(r.out); return r ? r.code : -1; }
      case 'close': need(1); return this.close(s(0));
      case 'fflush': return 0;
      case 'split': {
        need(2);
        const str = s(0);
        const sep = a[2] ? (a[2][0] === 're' ? this.regex(a[2][1], 'g') : s(2)) : this.str(this.vars.FS);
        const parts = this.split(str, sep);
        fill(a[1], parts, 1);
        return parts.length;
      }
      case 'sub': case 'gsub': {
        need(2);
        const re = this.reOf(a[0], 'g');
        const rep = s(1);
        const target = a[2] ?? ['field', ['num', 0]];
        if (!LVALUE.includes(target[0])) throw new AwkError(`${name}: third argument must be assignable`);
        const r = replaceMatches(this.str(this.get(target)), re, m => rep.replace(/\\&|&/g, x => (x === '&' ? m[0] : '&')), 1, name === 'gsub');
        if (r.count) this.set(target, r.text);
        return r.count;
      }
      case 'gensub': {
        need(3);
        const re = this.reOf(a[0], 'g'), rep = s(1), how = s(2), all = /^[gG]/.test(how);
        const by = m => rep.replace(/\\([^])|&/g, (x, d) => (d === undefined || d === '0' ? m[0] : /\d/.test(d) ? m[+d] ?? '' : d));
        return replaceMatches(a[3] ? s(3) : this.line, re, by, all ? 1 : Math.max(1, parseInt(how, 10) || 1), all).text;
      }
      case 'match': {
        need(2);
        const str = s(0);
        const m = this.reOf(a[1]).exec(str);
        this.vars.RSTART = m ? m.index + 1 : 0;
        this.vars.RLENGTH = m ? m[0].length : -1;
        if (a[2]) fill(a[2], m ? [...m] : [], 0);
        return this.vars.RSTART;
      }
      default: throw new AwkError(`function ${name} not defined`);
    }
  }
  callUser(f, name, a) {
    if (a.length > f.params.length) throw new AwkError(`function ${name} called with too many arguments`);
    if (this.depth >= 200) throw new AwkError(`function ${name}: maximum nesting level exceeded (200)`);
    const frame = Object.create(null);
    f.params.forEach((p, i) => {
      const x = a[i];
      if (x && x[0] === 'var') {
        const v = this.scope(x[1])[x[1]];
        frame[p] = v == null && f.arrays.has(p) ? this.arr(x[1]) : v;
      } else frame[p] = x ? this.ev(x) : undefined;
    });
    const saved = this.frame;
    this.frame = frame;
    this.depth++;
    try {
      const r = this.exec(f.body);
      return r && typeof r === 'object' ? r.ret : null;
    } finally { this.frame = saved; this.depth--; }
  }
  // Statement execution; returns 'break', 'continue', { ret: value } or undefined.
  exec(n) {
    this.tick();
    // One loop round: true ends the loop, an object is a return on its way out.
    const round = body => { const r = this.exec(body); return r === 'break' ? true : r && r !== 'continue' ? r : false; };
    switch (n[0]) {
      case 'block':
        for (const s of n[1]) { const r = this.exec(s); if (r) return r; }
        return;
      case 'expr': this.ev(n[1]); return;
      case 'print':
        this.emit((n[1].length ? n[1].map(e => this.str(this.ev(e), 'OFMT')).join(this.str(this.vars.OFS)) : this.line) + this.str(this.vars.ORS), n[2], n[3]);
        return;
      case 'printf':
        if (!n[1].length) throw new AwkError('printf: no format');
        this.emit(this.format(this.str(this.ev(n[1][0])), n[1].slice(1).map(e => this.ev(e))), n[2], n[3]);
        return;
      case 'if':
        if (this.truthy(this.ev(n[1]))) return this.exec(n[2]);
        return n[3] ? this.exec(n[3]) : undefined;
      case 'while':
        while (this.truthy(this.ev(n[1]))) { const r = round(n[2]); if (r) return r === true ? undefined : r; }
        return;
      case 'do':
        do { const r = round(n[1]); if (r) return r === true ? undefined : r; } while (this.truthy(this.ev(n[2])));
        return;
      case 'for':
        if (n[1]) this.exec(n[1]);
        while (!n[2] || this.truthy(this.ev(n[2]))) {
          const r = round(n[4]);
          if (r) return r === true ? undefined : r;
          if (n[3]) this.exec(n[3]);
        }
        return;
      case 'forin':
        for (const k of Object.keys(this.arr(n[2]))) {
          this.set(['var', n[1]], input(k));
          const r = round(n[3]);
          if (r) return r === true ? undefined : r;
        }
        return;
      case 'delete': {
        const a = this.arr(n[1]);
        if (n[2]) delete a[this.str(this.ev(n[2]))]; else for (const k in a) delete a[k];
        return;
      }
      case 'exit': throw new AwkExit(n[1] ? Math.trunc(this.num(this.ev(n[1]))) & 255 : undefined);
      case 'return': return { ret: n[1] ? this.ev(n[1]) : null };
      case 'next': case 'nextfile': throw new AwkNext(n[0] === 'nextfile');
      default: return n[0]; // break | continue
    }
  }
}

// Run an awk program and return its exit code. options: out, FS, vars (-v), env, files (a function
// returning the next { name, text } or null) and host { read, write, run, strftime }.
export function awkRun(program, options) {
  const p = new Parser(tokenize(program));
  const rules = p.program();
  const it = new Interp({ ...options, funcs: p.funcs });
  let code = 0;
  // Returns true if the program called exit.
  const guard = fn => {
    try { fn(); return false; } catch (e) {
      if (e instanceof AwkNext) throw new AwkError('next used in BEGIN or END');
      if (!(e instanceof AwkExit)) throw e;
      if (e.code !== undefined) code = e.code;
      return true;
    }
  };
  const runKind = kind => { for (const r of rules) if (r.kind === kind) it.exec(r.act); };
  const wanted = r => {
    if (!r.pat) return true;
    if (!r.end) return it.truthy(it.ev(r.pat));
    if (!r.active && !it.truthy(it.ev(r.pat))) return false;
    r.active = !it.truthy(it.ev(r.end));
    return true;
  };
  const main = () => {
    for (let rec; (rec = it.nextMain()) !== null;) {
      it.setLine(rec);
      try {
        for (const r of rules) {
          if (r.kind !== 'main' || !wanted(r)) continue;
          if (r.act) it.exec(r.act); else it.out(it.line + it.str(it.vars.ORS));
        }
      } catch (e) {
        if (!(e instanceof AwkNext)) throw e;
        if (e.file) it.reader = null;
      }
    }
  };
  try {
    if (!guard(() => runKind('BEGIN')) && rules.some(r => r.kind !== 'BEGIN')) guard(main);
    guard(() => runKind('END'));
  } finally { it.finish(); }
  return code;
}

// ---------- shell arithmetic ----------

export class ArithError extends Error {}

const ARITH_TOK = /\s*(?:(\d[\w#@]*)|([A-Za-z_]\w*)|(<<=|>>=|\*\*|\+\+|--|<<|>>|<=|>=|==|!=|&&|\|\||[-+*/%&^|]=|[-+*/%<>=!~&^|?:,()]))/y;
const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@_';
const ASSIGN_OP = /^(<<|>>|[-+*/%&^|])?=$/;
const wrap = v => BigInt.asIntN(64, v);
const LEVELS = [['||'], ['&&'], ['|'], ['^'], ['&'], ['==', '!='], ['<', '<=', '>', '>='], ['<<', '>>'], ['+', '-'], ['*', '/', '%']];

// 64-bit integer expression as in $((...)): C operators, bases (0x1f, 010, 2#101), variables without $.
// vars: { get(name, index), set(name, index, value) } on strings; index is the raw subscript or undefined.
export function shellArith(src, vars, depth = 0) {
  if (depth > 50) throw new ArithError(`${src}: expression recursion level exceeded`);
  const toks = [];
  const size = src.trimEnd().length;
  for (let i = 0; i < size;) {
    ARITH_TOK.lastIndex = i;
    const m = ARITH_TOK.exec(src);
    if (!m) throw new ArithError(`${src}: syntax error: invalid arithmetic operator (error token is "${src.slice(i).trimStart()}")`);
    i = ARITH_TOK.lastIndex;
    const tok = { num: m[1], id: m[2], op: m[3], at: i - (m[1] ?? m[2] ?? m[3]).length };
    if (tok.id && src[i] === '[') {
      let d = 0, j = i;
      for (; j < src.length; j++) { if (src[j] === '[') d++; else if (src[j] === ']' && --d === 0) break; }
      if (j >= src.length) throw new ArithError(`${src}: bad array subscript (error token is "${src.slice(tok.at)}")`);
      tok.idx = src.slice(i + 1, j);
      i = j + 1;
    }
    toks.push(tok);
  }
  if (!toks.length) return 0n;
  let p = 0;
  const near = (k = p) => src.slice(toks[Math.min(k, toks.length - 1)].at);
  const fail = msg => new ArithError(`${src}: syntax error: ${msg} (error token is "${near()}")`);
  const isOp = v => toks[p]?.op === v;
  const number = s => {
    let base = 10, digits = s;
    if (/^0[xX]/.test(s)) { base = 16; digits = s.slice(2); }
    else if (s.includes('#')) { base = +s.split('#')[0]; digits = s.slice(s.indexOf('#') + 1); }
    else if (s[0] === '0' && s.length > 1) { base = 8; digits = s.slice(1); }
    if (!(base >= 2 && base <= 64)) throw new ArithError(`${src}: invalid arithmetic base (error token is "${s}")`);
    let v = 0n;
    for (const c of digits) {
      let d = DIGITS.indexOf(c);
      if (base <= 36 && d >= 36) d -= 26;
      if (d < 0 || d >= base) throw new ArithError(`${src}: value too great for base (error token is "${s}")`);
      v = wrap(v * BigInt(base) + BigInt(d));
    }
    return v;
  };
  const read = t => {
    const s = (vars.get(t.id, t.idx) ?? '').trim();
    return s === '' ? 0n : /^-?(0|[1-9]\d{0,30})$/.test(s) ? wrap(BigInt(s)) : shellArith(s, vars, depth + 1);
  };
  const store = (t, v) => { v = wrap(v); vars.set(t.id, t.idx, String(v)); return v; };
  // at: token index of the right operand, for the error message.
  const apply = (op, a, b, at) => {
    switch (op) {
      case '+': return wrap(a + b);
      case '-': return wrap(a - b);
      case '*': return wrap(a * b);
      case '/': case '%':
        if (b === 0n) throw new ArithError(`${src}: division by 0 (error token is "${near(at)}")`);
        return wrap(op === '/' ? a / b : a % b);
      case '**': {
        if (b < 0n) throw new ArithError(`${src}: exponent less than 0 (error token is "${near(at)}")`);
        let r = 1n;
        for (; b; b >>= 1n) { if (b & 1n) r = wrap(r * a); a = wrap(a * a); }
        return r;
      }
      case '<<': return wrap(a << (b & 63n));
      case '>>': return a >> (b & 63n);
      case '&': return a & b;
      case '|': return a | b;
      case '^': return a ^ b;
      default: return { '==': a === b, '!=': a !== b, '<': a < b, '<=': a <= b, '>': a > b, '>=': a >= b }[op] ? 1n : 0n;
    }
  };
  // live is false in the branch that && || ?: skip: it is parsed but has no effect.
  const comma = live => { let v = assign(live); while (isOp(',')) { p++; v = assign(live); } return v; };
  const assign = live => {
    const t = toks[p], o = toks[p + 1]?.op;
    if (t?.id && o && ASSIGN_OP.test(o)) {
      p += 2;
      const at = p, right = assign(live);
      if (!live) return 0n;
      return store(t, o === '=' ? right : apply(o.slice(0, -1), read(t), right, at));
    }
    const c = binary(0, live);
    if (!isOp('?')) {
      if (toks[p]?.op && ASSIGN_OP.test(toks[p].op)) throw new ArithError(`${src}: attempted assignment to non-variable (error token is "${near()}")`);
      return c;
    }
    p++;
    const a = comma(live && c !== 0n);
    if (!isOp(':')) throw fail("`:' expected for conditional expression");
    p++;
    const b = assign(live && c === 0n);
    return c !== 0n ? a : b;
  };
  const binary = (lv, live) => {
    if (lv === LEVELS.length) return power(live);
    let l = binary(lv + 1, live);
    while (toks[p]?.op && LEVELS[lv].includes(toks[p].op)) {
      const op = toks[p++].op, at = p;
      if (op === '&&') { const r = binary(lv + 1, live && l !== 0n); l = l !== 0n && r !== 0n ? 1n : 0n; }
      else if (op === '||') { const r = binary(lv + 1, live && l === 0n); l = l !== 0n || r !== 0n ? 1n : 0n; }
      else { const r = binary(lv + 1, live); l = live ? apply(op, l, r, at) : 0n; }
    }
    return l;
  };
  const power = live => {
    const b = unary(live);
    if (!isOp('**')) return b;
    const at = ++p, e = power(live);
    return live ? apply('**', b, e, at) : 0n;
  };
  const unary = live => {
    const t = toks[p];
    if (!t) { p--; throw fail('operand expected'); }
    if (t.op === '++' || t.op === '--') {
      p++;
      const v = toks[p];
      if (!v?.id) return unary(live); // --5 is just two signs
      p++;
      return live ? store(v, read(v) + (t.op === '++' ? 1n : -1n)) : 0n;
    }
    if (t.op === '-') { p++; return wrap(-unary(live)); }
    if (t.op === '+') { p++; return unary(live); }
    if (t.op === '!') { p++; return unary(live) === 0n ? 1n : 0n; }
    if (t.op === '~') { p++; return ~unary(live); }
    if (t.op === '(') {
      p++;
      const v = comma(live);
      if (!isOp(')')) throw fail("missing `)'");
      p++;
      return v;
    }
    if (t.num) { p++; return number(t.num); }
    if (!t.id) throw fail('operand expected');
    p++;
    const o = toks[p]?.op, behind = toks[p + 1];
    if ((o === '++' || o === '--') && !(behind && (behind.num || behind.id || behind.op === '('))) {
      p++;
      if (!live) return 0n;
      const old = read(t);
      store(t, old + (o === '++' ? 1n : -1n));
      return old;
    }
    return live ? read(t) : 0n;
  };
  const v = comma(true);
  if (p < toks.length) throw new ArithError(`${src}: syntax error in expression (error token is "${near()}")`);
  return v;
}

// ---------- bc ----------

const BC_TOK = /\s*(?:([0-9A-F]+\.?[0-9A-F]*|\.[0-9A-F]+)|([a-z]\w*)|(\+\+|--|[-+*/%^]=|[<>=!]=|&&|\|\||[-+*/%^<>=!()]))/y;
const ONE = { v: 1n, s: 0 };
const SPECIAL = ['scale', 'obase', 'ibase'];

// Decimal numbers { v: BigInt, s: digits after the point }, calculated with bc's rules for scale.
export class Bc {
  constructor(scale = 0) { this.vars = Object.assign(Object.create(null), { scale, obase: 10, ibase: 10 }); }
  // Value scaled to s digits, truncated.
  static to(x, s) { return s >= x.s ? x.v * 10n ** BigInt(s - x.s) : x.v / 10n ** BigInt(x.s - s); }
  op(o, a, b) {
    const { scale } = this.vars, s = Math.max(a.s, b.s);
    if (o === '+') return { v: Bc.to(a, s) + Bc.to(b, s), s };
    if (o === '-') return { v: Bc.to(a, s) - Bc.to(b, s), s };
    if (o === '*') { const k = Math.min(a.s + b.s, Math.max(scale, s)); return { v: Bc.to({ v: a.v * b.v, s: a.s + b.s }, k), s: k }; }
    if (o === '/' || o === '%') {
      if (b.v === 0n) throw new AwkError('Divide by zero');
      const q = { v: (a.v * 10n ** BigInt(scale + b.s)) / (b.v * 10n ** BigInt(a.s)), s: scale };
      if (o === '/') return q;
      const k = Math.max(scale + b.s, a.s);
      return { v: Bc.to(a, k) - Bc.to({ v: q.v * b.v, s: q.s + b.s }, k), s: k };
    }
    if (o === '^') {
      const n = Bc.to(b, 0), k = n < 0n ? -n : n;
      if (k * BigInt(String(a.v).length) > 20000n) throw new AwkError('exponent too large for this simulator');
      const r = { v: a.v ** k, s: a.s * Number(k) };
      if (n < 0n) return this.op('/', ONE, r);
      const rs = Math.min(r.s, Math.max(scale, a.s));
      return { v: Bc.to(r, rs), s: rs };
    }
    const d = Bc.to(a, s) - Bc.to(b, s);
    return { v: { '<': d < 0n, '<=': d <= 0n, '==': d === 0n, '!=': d !== 0n, '>': d > 0n, '>=': d >= 0n }[o] ? 1n : 0n, s: 0 };
  }
  sqrt(a) {
    if (a.v < 0n) throw new AwkError('Square root of a negative number');
    const s = Math.max(this.vars.scale, a.s), n = Bc.to(a, 2 * s);
    if (n < 2n) return { v: n, s };
    // Newton's method from above.
    let r = 10n ** BigInt(Math.ceil(String(n).length / 2));
    for (;;) { const q = (r + n / r) >> 1n; if (q >= r) return { v: r, s }; r = q; }
  }
  show(x) {
    if (x.v === 0n) return '0';
    const { obase } = this.vars, abs = x.v < 0n ? -x.v : x.v;
    let d = String(abs);
    if (obase !== 10) d = Bc.to({ v: abs, s: x.s }, 0).toString(obase).toUpperCase();
    else if (x.s) { d = d.padStart(x.s + 1, '0'); d = d.slice(0, -x.s).replace(/^0$/, '') + '.' + d.slice(-x.s); }
    return (x.v < 0n ? '-' : '') + d;
  }
  number(s) {
    const b = this.vars.ibase, [w, f = ''] = s.split('.');
    if (b === 10) return { v: BigInt((w + f).replace(/[A-F]/g, '9') || '0'), s: f.length };
    let v = 0n;
    for (const c of w) v = v * BigInt(b) + BigInt(Math.min(parseInt(c, 16), b - 1));
    return { v, s: 0 };
  }
  get(n) { return SPECIAL.includes(n) ? { v: BigInt(this.vars[n]), s: 0 } : this.vars[n] ?? { v: 0n, s: 0 }; }
  set(n, x) {
    if (!SPECIAL.includes(n)) this.vars[n] = x;
    else {
      const k = Number(Bc.to(x, 0));
      this.vars[n] = n === 'scale' ? Math.min(Math.max(k, 0), 1000) : Math.min(Math.max(k, 2), n === 'obase' ? 36 : 16);
    }
    return x;
  }
  // Run one statement; returns the text to print or null.
  run(src) {
    const t = [];
    for (let i = 0; i < src.trimEnd().length; i = BC_TOK.lastIndex) {
      BC_TOK.lastIndex = i;
      const m = BC_TOK.exec(src);
      if (!m) throw new AwkError('syntax error');
      t.push({ num: m[1], id: m[2], op: m[3] });
    }
    if (!t.length) return null;
    let p = 0;
    const op = () => t[p]?.op ?? '';
    const closing = () => { if (t[p++]?.op !== ')') throw new AwkError('syntax error'); };
    const bool = b => ({ v: b ? 1n : 0n, s: 0 });
    const prim = () => {
      const x = t[p++];
      if (!x) throw new AwkError('syntax error');
      if (x.num) return this.number(x.num);
      if (x.op === '-') { const v = pow(); return { v: -v.v, s: v.s }; }
      if (x.op === '!') return bool(prim().v === 0n);
      if (x.op === '(') { const v = expr(); closing(); return v; }
      if ((x.op === '++' || x.op === '--') && t[p]?.id) { const n = t[p++].id; return this.set(n, this.op(x.op[0], this.get(n), ONE)); }
      if (!x.id) throw new AwkError('syntax error');
      if (op() === '(') {
        p++;
        const a = expr();
        closing();
        if (x.id === 'length') return { v: BigInt(String(a.v).replace('-', '').length), s: 0 };
        if (x.id === 'scale') return { v: BigInt(a.s), s: 0 };
        if (x.id === 'sqrt') return this.sqrt(a);
        throw new AwkError(`Function ${x.id} not defined.`);
      }
      if (op() === '++' || op() === '--') { const old = this.get(x.id); this.set(x.id, this.op(t[p++].op[0], old, ONE)); return old; }
      return this.get(x.id);
    };
    const pow = () => { const b = prim(); if (op() !== '^') return b; p++; return this.op('^', b, pow()); };
    const level = (ops, next) => () => { let l = next(); while (ops.includes(op())) { const o = t[p++].op; l = this.op(o, l, next()); } return l; };
    const cmp = level(['<', '<=', '==', '!=', '>', '>='], level(['+', '-'], level(['*', '/', '%'], pow)));
    const and = () => { let l = cmp(); while (op() === '&&') { p++; const r = cmp(); l = bool(l.v && r.v); } return l; };
    const or = () => { let l = and(); while (op() === '||') { p++; const r = and(); l = bool(l.v || r.v); } return l; };
    const isAssign = k => !!t[k]?.id && /^[-+*/%^]?=$/.test(t[k + 1]?.op ?? '');
    const expr = () => {
      if (!isAssign(p)) return or();
      const n = t[p].id, o = t[p + 1].op;
      p += 2;
      const r = expr();
      return this.set(n, o === '=' ? r : this.op(o[0], this.get(n), r));
    };
    const silent = isAssign(0);
    const v = expr();
    if (p < t.length) throw new AwkError('syntax error');
    return silent ? null : this.show(v);
  }
}
