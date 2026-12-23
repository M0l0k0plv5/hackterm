// Learning mode: turns common beginner mistakes into a short, concrete tip. DOM-free.
import { commands } from './commands.js';
import { normalize } from './vfs.js';

// Windows / DOS habits and their Linux counterpart.
const WINDOWS = Object.assign(Object.create(null), {
  dir: 'ls -l', cls: 'clear', copy: 'cp', move: 'mv', del: 'rm', erase: 'rm', ren: 'mv', rename: 'mv',
  md: 'mkdir', rd: 'rmdir', ipconfig: 'ip a', tasklist: 'ps aux', taskkill: 'kill PID', findstr: 'grep',
  more: 'less', tracert: 'traceroute', where: 'which', systeminfo: 'uname -a', ver: 'uname -r', attrib: 'chmod',
  notepad: 'nano', edit: 'nano', shutdown: 'reboot',
});

// Edit distance with adjacent swaps (grpe -> grep counts as one typo). Names are short, so a full table is fine.
function dist(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

// Closest candidate within a typo budget that depends on the word length.
function closest(word, candidates) {
  const budget = word.length <= 1 ? 0 : word.length <= 3 ? 1 : 2;
  let best = null, bestD = budget + 1;
  for (const c of candidates) {
    if (c === word) continue;
    if (Math.abs(c.length - word.length) > budget) continue;
    const d = dist(word.toLowerCase(), c.toLowerCase());
    if (d < bestD || (d === bestD && best && c.length < best.length)) { best = c; bestD = d; }
  }
  return bestD <= budget ? best : null;
}

const names = sh => [...new Set([...Object.keys(commands), ...Object.keys(sh.aliases), ...Object.keys(sh.funcs)])]
  .filter(n => /^[a-z][\w.-]*$/i.test(n));

function notFound(sh, run, x) {
  const all = names(sh);
  const call = run.cmds.find(c => c.name === x && c.code === 127);
  if (x.startsWith('[')) return { id: 'bracket', text: '[ is a command itself and needs spaces around it: [ -f file ]  (also before the closing ])' };
  if (call && (call.args[0] === '=' || call.args[0]?.startsWith('='))) {
    return { id: 'assign', text: `No spaces around the = in an assignment: ${x}=${(call.args[0] === '=' ? call.args[1] : call.args[0].slice(1)) ?? 'value'}` };
  }
  // x= 5: the shell sees an empty assignment followed by the command 5.
  const gap = [...(run.line ?? '').matchAll(/(?:^|[\s;&|])([A-Za-z_]\w*)=[ \t]+([^\s;&|]+)/g)].find(m => m[2].replace(/["']/g, '') === x);
  if (gap) return { id: 'assign', text: `No spaces around the = in an assignment: ${gap[1]}=${gap[2]}` };
  const lower = x.toLowerCase();
  if (WINDOWS[lower] && !commands[lower]) return { id: 'win:' + lower, text: `${x} is a Windows command. On Linux it is: ${WINDOWS[lower]}` };
  // cd.. / ls-la: the space between command and argument is missing.
  const glued = all.filter(c => x.startsWith(c) && /^[.\-/~]/.test(x.slice(c.length))).sort((a, b) => b.length - a.length)[0];
  if (glued) return { id: 'space', text: `A command and its argument need a space between them: ${glued} ${x.slice(glued.length)}` };
  const here = sh.fs.tryLookup(normalize(x, sh.cwd));
  if (here && here.t === 'd') return { id: 'isdir', text: `${x} is a directory. Go into it: cd ${x}  - list its contents: ls ${x}` };
  if (here && here.t === 'f' && !x.includes('/')) {
    const exec = (here.m & 0o111) !== 0;
    return { id: 'dotslash', text: `Programs in the current directory are started with ./${x}${exec ? '' : `  (make it executable first: chmod +x ${x} - or simply: bash ${x})`}` };
  }
  if (lower !== x && all.includes(lower)) return { id: 'case', text: `Linux is case-sensitive. You probably mean: ${lower}` };
  const near = closest(x, all);
  if (near) return { id: 'typo', text: `Did you mean ${near}?` };
  return { id: 'unknown', once: true, text: 'This command doesn\'t exist here. help lists all commands, TAB completes names.' };
}

// Repairs a path from left to right: wrong case, typos, a forgotten ending (notes -> notes.txt).
// Returns the corrected path as the user would type it, or null.
function repair(sh, p) {
  const parts = p.split('/');
  let abs = p.startsWith('/') ? '/' : sh.cwd;
  let changed = false;
  for (let i = 0; i < parts.length; i++) {
    const w = parts[i];
    if (!w || w === '.') continue;
    if (i === 0 && w === '~') { abs = sh.env.HOME || '/'; continue; }
    const next = normalize(w, abs);
    if (w !== '..' && !sh.fs.tryLookup(next, false)) {
      let entries = [];
      try { entries = sh.fs.readdir(abs); } catch { /* not readable */ }
      const near = entries.find(e => e.toLowerCase() === w.toLowerCase()) || entries.find(e => e.startsWith(w + '.')) || closest(w, entries);
      if (!near) return null;
      parts[i] = near;
      changed = true;
    }
    abs = normalize(parts[i], abs);
  }
  return changed ? parts.join('/') : null;
}

// Looks for a plain file name one level away: at home and in the directories there.
function elsewhere(sh, name) {
  const home = sh.env.HOME || '/';
  const list = dir => { try { return sh.fs.readdir(dir); } catch { return []; } };
  if (sh.cwd !== home && list(home).includes(name)) return `~/${name}`;
  const dir = list(home).find(d => d[0] !== '.' && normalize(d, home) !== sh.cwd
    && sh.fs.tryLookup(normalize(d, home))?.t === 'd' && list(normalize(d, home)).includes(name));
  return dir ? `${sh.cwd === home ? '' : '~/'}${dir}/${name}` : null;
}

function missingPath(sh, p) {
  const there = p.includes('/') ? null : elsewhere(sh, p);
  if (there) return { id: 'elsewhere', text: `${p} is not in this directory, but here: ${there}` };
  const near = repair(sh, p);
  if (near) return { id: 'path', text: `Did you mean ${near}?` };
  const abs = normalize(p.replace(/^~(?=\/|$)/, sh.env.HOME || '/'), sh.cwd);
  const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
  if (sh.fs.tryLookup(dir) === null) return { id: 'nodir', once: true, text: `The directory ${p.slice(0, p.lastIndexOf('/') + 1) || dir} doesn't exist. Use ls and TAB to find your way step by step.` };
  return { id: 'nofile', once: true, text: 'This file doesn\'t exist here. ls shows what is in the directory - and TAB completes file names.' };
}

// Permission problems: sudo is not always the answer.
function denied(sh, run, line) {
  let m;
  if ((m = /^bash: cd: (.+): Permission denied$/.exec(line))) {
    return { id: 'cddenied', once: true, spoils: 'sudo', text: `You may not enter ${m[1]}. cd belongs to your own shell, so sudo cd doesn't help on a real system. Look inside with: sudo ls ${m[1]}` };
  }
  if ((m = /^bash: (.+): Permission denied$/.exec(line))) {
    const n = m[1].includes('/') ? sh.fs.tryLookup(normalize(m[1], sh.cwd)) : null;
    if (new RegExp(`>\\s*["']?${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(run.line ?? '')) {
      return { id: 'sudoredirect', once: true, spoils: 'sudo', text: `Your own shell opens the file for > , so sudo in front doesn't help. This works: COMMAND | sudo tee ${m[1]}  (tee -a appends)` };
    }
    if (n && n.t === 'f' && n.o === sh.fs.user) {
      const name = m[1].replace(/^\.\//, '');
      return { id: 'noexec', text: `The script is not executable. First chmod +x ${name}, then ${m[1]}  (or: bash ${name})` };
    }
    if (n && n.t === 'f') return { id: 'notprog', text: `${m[1]} is not a program you can start. To read it: cat ${m[1]}` };
  }
  if (sh.fs.user === 'root') return null;
  return { id: 'denied', once: true, spoils: 'sudo', text: 'Permission denied. ls -l shows who owns the file. As an admin, sudo helps - sudo !! repeats the last command with sudo.' };
}

// Returns { id, text, once?, spoils? } or null. `once` tips are generic and shown only a few times;
// `spoils` names the trick the tip gives away, so it stays quiet while a mission asks for exactly that.
export function tipFor(sh, run) {
  if (run.incomplete) return { id: 'pending', once: true, text: 'The shell is waiting for the rest (prompt "> "): a quote, a bracket or done/fi is still missing. Cancel with ^C.' };
  if (/[\u2018\u2019\u201c\u201d]/.test(run.line ?? '')) {
    return { id: 'curly', once: true, text: 'Your keyboard typed curly quotes. The shell only knows the straight ones: " and \'  (hold the quote key to pick them, or turn off Smart Punctuation in the keyboard settings).' };
  }
  const err = (run.stderr || '').split('\n');
  for (const line of err) {
    let m;
    if ((m = /^bash: (\S+): command not found$/.exec(line))) return notFound(sh, run, m[1]);
    if ((m = /^bash: cd: (.+): Not a directory$/.exec(line))) return { id: 'cdfile', text: `${m[1]} is a file, not a directory. Show its contents: cat ${m[1]}` };
    if ((m = /^rm: cannot remove '(.+)': Is a directory$/.exec(line))) return { id: 'rmdir', text: `rm only deletes directories with -r: rm -r ${m[1]}  (careful, no trash can!) - empty directories also with rmdir ${m[1]}` };
    if ((m = /^(\w+): (.+): Is a directory$/.exec(line))) return { id: 'isdir', text: `${m[2]} is a directory. Go into it: cd ${m[2]}  - list its contents: ls ${m[2]}` };
    if (/Permission denied/.test(line)) return denied(sh, run, line);
    if (/Operation not permitted$|Interactive authentication required/.test(line) && sh.fs.user !== 'root') {
      return { id: 'needroot', once: true, spoils: 'sudo', text: 'Only root (or the owner) may do that. Put sudo in front of the command.' };
    }
    if ((m = /^mkdir: cannot create directory '(.+\/.+)': No such file or directory$/.exec(line))) return { id: 'mkdirp', text: `mkdir creates only the last directory of a path. -p also creates the ones before it: mkdir -p ${m[1]}` };
    if ((m = /: (?:cannot (?:access|open|stat) )?'?([^':]+)'?: No such file or directory$/.exec(line))) return missingPath(sh, m[1].trim());
    if (/syntax error/.test(line)) return { id: 'syntax', once: true, text: 'Syntax error: check quotes, brackets and keywords (if ... then ... fi, for ... do ... done).' };
  }
  return null;
}
