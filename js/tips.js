// Learning mode: turns common beginner mistakes into a short, concrete tip. DOM-free.
import { commands } from './commands.js';
import { normalize } from './vfs.js';

// Windows / DOS habits and their Linux counterpart.
const WINDOWS = {
  dir: 'ls -l', cls: 'clear', copy: 'cp', move: 'mv', del: 'rm', erase: 'rm', ren: 'mv', rename: 'mv',
  md: 'mkdir', rd: 'rmdir', ipconfig: 'ip a', tasklist: 'ps aux', taskkill: 'kill PID', findstr: 'grep',
  more: 'less', tracert: 'traceroute', where: 'which', systeminfo: 'uname -a', ver: 'uname -r', attrib: 'chmod',
  notepad: 'nano', edit: 'nano', shutdown: 'reboot',
};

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
  const budget = word.length <= 3 ? 1 : 2;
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
  const lower = x.toLowerCase();
  if (WINDOWS[lower] && !commands[lower]) return { id: 'win:' + lower, text: `${x} is a Windows command. On Linux it is: ${WINDOWS[lower]}` };
  // cd.. / ls-la: the space between command and argument is missing.
  const glued = all.filter(c => x.startsWith(c) && /^[.\-/~]/.test(x.slice(c.length))).sort((a, b) => b.length - a.length)[0];
  if (glued) return { id: 'space', text: `A command and its argument need a space between them: ${glued} ${x.slice(glued.length)}` };
  const here = sh.fs.tryLookup(normalize(x, sh.cwd));
  if (here && here.t === 'f' && !x.includes('/')) {
    const exec = (here.m & 0o111) !== 0;
    return { id: 'dotslash', text: `Programs in the current directory are started with ./${x}${exec ? '' : `  (make it executable first: chmod +x ${x} - or simply: bash ${x})`}` };
  }
  if (lower !== x && all.includes(lower)) return { id: 'case', text: `Linux is case-sensitive. You probably mean: ${lower}` };
  const near = closest(x, all);
  if (near) return { id: 'typo', text: `Did you mean ${near}?` };
  return { id: 'unknown', once: true, text: 'This command doesn\'t exist here. help lists all commands, TAB completes names.' };
}

function missingPath(sh, p) {
  const abs = normalize(p.replace(/^~(?=\/|$)/, sh.env.HOME || '/'), sh.cwd);
  const slash = abs.lastIndexOf('/');
  const dir = abs.slice(0, slash) || '/', base = abs.slice(slash + 1);
  const shown = p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '';
  let entries = [];
  try { entries = sh.fs.readdir(dir); } catch { /* not readable */ }
  if (!entries.length && sh.fs.tryLookup(dir) === null) return { id: 'nodir', once: true, text: `The directory ${shown || dir} doesn't exist. Use ls and TAB to find your way step by step.` };
  const ci = entries.find(e => e.toLowerCase() === base.toLowerCase());
  const near = ci || closest(base, entries);
  if (near) return { id: 'path', text: `Did you mean ${shown}${near}?` };
  return { id: 'nofile', once: true, text: 'This file doesn\'t exist here. ls shows what is in the directory - and TAB completes file names.' };
}

// Returns { id, text, once?, spoils? } or null. `once` tips are generic and shown only a few times;
// `spoils` names the trick the tip gives away, so it stays quiet while a mission asks for exactly that.
export function tipFor(sh, run) {
  if (run.incomplete) return { id: 'pending', once: true, text: 'The shell is waiting for the rest (prompt "> "): a quote, a bracket or done/fi is still missing. Cancel with ^C.' };
  const err = (run.stderr || '').split('\n');
  for (const line of err) {
    let m;
    if ((m = /^bash: (\S+): command not found$/.exec(line))) return notFound(sh, run, m[1]);
    if ((m = /^bash: cd: (.+): Not a directory$/.exec(line))) return { id: 'cdfile', text: `${m[1]} is a file, not a directory. Show its contents: cat ${m[1]}` };
    if ((m = /^rm: cannot remove '(.+)': Is a directory$/.exec(line))) return { id: 'rmdir', text: `rm only deletes directories with -r: rm -r ${m[1]}  (careful, no trash can!) - empty directories also with rmdir ${m[1]}` };
    if ((m = /^(\w+): (.+): Is a directory$/.exec(line))) return { id: 'isdir', text: `${m[2]} is a directory. Go into it: cd ${m[2]}  - list its contents: ls ${m[2]}` };
    if ((m = /^bash: (\.\/\S+): Permission denied$/.exec(line))) return { id: 'noexec', text: `The script is not executable. First chmod +x ${m[1].slice(2)}, then ${m[1]}  (or: bash ${m[1].slice(2)})` };
    if (/Permission denied/.test(line) && sh.fs.user !== 'root') return { id: 'denied', once: true, spoils: 'sudo', text: 'Permission denied. ls -l shows who owns the file. As an admin, sudo helps - sudo !! repeats the last command with sudo.' };
    if ((m = /: (?:cannot (?:access|open|stat) )?'?([^':]+)'?: No such file or directory$/.exec(line))) return missingPath(sh, m[1].trim());
    if (/syntax error/.test(line)) return { id: 'syntax', once: true, text: 'Syntax error: check quotes, brackets and keywords (if ... then ... fi, for ... do ... done).' };
  }
  return null;
}
