// Shell and command behaviour checked against real bash and GNU tools, run with: node test/shell-fidelity.mjs
import { Shell } from '../js/shell.js';
import '../js/more.js';
import { MAN } from '../js/world.js';

let pass = 0, fail = 0;
function run(line, pre = []) {
  const sh = new Shell();
  const buf = { out: '', err: '' };
  sh.write = (s, kind) => { if (kind === 'err') buf.err += s; else if (kind === 'out') buf.out += s; };
  for (const p of ['mkdir w; cd w', ...pre]) sh.run(p);
  buf.out = buf.err = '';
  const r = sh.run(line);
  const plain = s => s.replace(/\x1b\[[\d;]*m/g, '');
  return { out: plain(buf.out), err: plain(buf.err), code: r.code, cmds: r.cmds };
}
function check(name, ok, detail) {
  if (ok) pass++; else { fail++; console.log(`FAIL ${name}\n  ${detail}`); }
}
// expected: stdout; opts.err: stderr instead; opts.code: exit code; opts.pre: lines to run before.
function t(line, expected, { err = false, code, pre } = {}) {
  const r = run(line, pre), got = err ? r.err : r.out;
  check(line, (typeof expected === 'string' ? got === expected : expected.test(got)) && (code === undefined || r.code === code),
    `expected ${JSON.stringify(String(expected))} code ${code}\n  got      ${JSON.stringify(got)} code ${r.code}\n  stderr   ${JSON.stringify(r.err)}`);
}

// --- quoting and expansion ---
t(`echo $'a\\tb' "\`echo \\\`echo x\\\`\`"`, 'a\tb x\n');
t('l=(a b); echo "${l[${#l[@]}-1]}"', 'b\n');
t('n=3; echo {1..$n} {01..03} {1..7..3} a{,b}', '{1..3} 01 02 03 1 4 7 a ab\n');
t('touch a.txt b.txt; x="*.txt"; echo $x "$x"', 'a.txt b.txt *.txt\n');
t('IFS=,; y="a,,b"; for i in $y; do echo "[$i]"; done; a=(1 2); echo "${a[*]}"', '[a]\n[]\n[b]\n1,2\n');
t('set -- 1 "2 3" 4; for i in "${@:2}"; do echo "<$i>"; done', '<2 3>\n<4>\n');
t('unset x; echo ${x:-"a  b"} "${x:-\'c\'}"', "a  b 'c'\n");
t('mkdir d; touch f; echo */', 'd/\n');

// --- arithmetic ---
t('echo $((0x1f)) $((010)) $((5&3)) $((1<<4)) $((~5)) $((2**10)) $((-7%3))', '31 8 1 16 -6 1024 -1\n');
t('a=(1 2 3); echo $((a[1]+${#a[@]})); let i=5*2; echo $i', '5\n10\n');
t('((1/0)); echo $?', '1\n');
t('echo $((1/0)); echo no', '', { code: 1 });

// --- [[ ]], test, case ---
t('[[ ab12 =~ ^([a-z]+)([0-9]+)$ ]] && echo ${BASH_REMATCH[1]} ${BASH_REMATCH[2]}', 'ab 12\n');
t('[ a \\< b ] && [ \\( 1 = 1 \\) -a ! -f nope ] && echo y', 'y\n');
t('[ x -eq 1 ]', 'bash: [: x: integer expression expected\n', { err: true, code: 2 });
t('x=; [ $x = y ]', 'bash: [: =: unary operator expected\n', { err: true, code: 2 });
t('case ab in a*) echo 1;;& *b) echo 2;& z) echo 3;; *) echo 4;; esac', '1\n2\n3\n');

// --- subshells ---
t('mkdir d; x=$(cd d; pwd); echo hi | read v; (y=1); echo "$PWD|$v|$y"', '/home/hacker/w||\n');
t('x=$(false); echo $?; false | true; echo ${PIPESTATUS[@]}', '1\n1 0\n');
t('x=$(exit 3); echo $?', '3\n');
t('x=1; export y=2; bash -c \'echo "[$x][$y] $0 $1"\' a b', '[][2] a b\n');
t("printf 'echo $((1/0))\\necho next\\n' > s.sh; bash s.sh", 'next\n', { code: 0 });

// --- redirections and process substitution ---
t('echo e >&2 2>/dev/null; { echo a; echo b >&2; } 2>&1 | wc -l', '2\n');
t('exec 3> f; echo hey >&3; exec 3>&-; cat f; ls nope |& wc -l', 'hey\n1\n');
t("printf 'a 1\\nb 2\\n' > z; while read x y; do t=$x; done < <(grep . z); echo $t; cat <(echo hi)", 'b\nhi\n');
t('cat <(echo hi) > /dev/null; ls /dev/fd', /No such file/, { err: true });

// --- builtins ---
t('alias c="ls | wc -l"; touch a b; c', '2\n', {});
t('type -t cd ls if; command -v nope; echo $?', 'builtin\nfile\nkeyword\n1\n');
t('cmd="echo a | wc -l"; eval "$cmd"', '1\n');
t("read -n 2 x <<< abcd; echo $x", 'ab\n');
t('echo !$', 'echo b\nb\n', { pre: ['echo a b'] });
t('id -u; id -un', '1000\nhacker\n');
t('sudo cd /root; pwd', '/home/hacker/w\n');
t('sudo cd /root', /sudo: cd: command not found\n$/, { err: true, code: 1 });
for (const [line, code] of [['./nofile', 127], ['touch x; ./x', 126]]) {
  const r = run(line), last = r.cmds[r.cmds.length - 1];
  check('failed start is recorded: ' + line, last?.code === code && last.name.startsWith('./'), JSON.stringify(r.cmds));
}

// --- commands ---
t("printf '%05.2f|%-4s|%x|%b|%q\\n' 3.14159 ab 255 'a\\tb' 'c d'", '03.14|ab  |ff|a\tb|c\\ d\n');
t("printf '%d\\n' abc", 'bash: printf: abc: invalid number\n', { err: true, code: 1 });
t("printf 'a1\\nb22\\n' | grep -oE '[0-9]+'; echo abc | grep -o .", '1\n22\na\nb\nc\n');
t("printf 'foo\\nfoobar\\n' | grep -x foo; printf 'a\\nb\\n' | grep -m1 .", 'foo\na\n');
t("printf '1\\n2\\n3\\n' | sed '1!G;h;$!d'; echo 'a b' | sed -E 's/(\\w) (\\w)/\\2 \\1/;s/b/\\U&/'", '3\n2\n1\nB a\n');
t("echo aXa > f; sed -i.bak -e 's/a/b/2' -e '1a\\new' f; cat f f.bak", 'aXb\nnew\naXa\n');
t("printf 'b 2\\na 10\\nc 2\\n' | sort -k2,2nr -k1", 'a 10\nb 2\nc 2\n');
t("printf 'a b\\n\"c d\"\\n' | xargs -n1 echo; echo | xargs echo x", 'a\nb\nc d\nx\n');
t("touch a.txt b.md c.sh; find . -name '*.txt' -o -name '*.md'; find . -type f ! -name '*.txt' -exec echo {} + | wc -w", './a.txt\n./b.md\n2\n');
t("printf 'a\\nb\\n' > a; printf 'a\\nc\\n' > b; diff -u a b | tail -n +3", '@@ -1,2 +1,2 @@\n a\n-b\n+c\n');
t("date -d '2024-02-28 +2 days' +%F; date -ud @0 +%FT%T", '2024-03-01\n1970-01-01T00:00:00\n');
t("awk -v n=2 'BEGIN{printf \"%5.2f\\n\", n/3}'; printf 'a:1\\nb:2\\n' | awk -F: '{s+=$2}END{print s, $NF}'", ' 0.67\n3 2\n');
t('echo "scale=3; 1/3; 2^70" | bc', '.333\n1180591620717411303424\n');
t('printf a | wc -c; printf "x\\ny" | tail -n 1; seq -s, 3; seq -w 9 10', '1\ny1,2,3\n09\n10\n');
t('env A=1 bash -c \'echo $A\'; touch f; chmod 4755 f; stat -c %A f', '1\n-rwsr-xr-x\n');
t('tr -dc a-z0-9 < /dev/urandom | head -c 16 | wc -c', '16\n');
t('ping -c 1 93.184.215.14 | head -n 1', 'PING 93.184.215.14 (93.184.215.14) 56(84) bytes of data.\n');
t('cut -f0 x', /numbered from 1/, { err: true, code: 1 });

// --- nothing may hang or exhaust the memory ---
for (const line of ['x=aa; while :; do x=$x$x; done', 'echo a > f; while :; do cat f f > g; cat g > f; done', 'echo {1..9999}{1..9999}',
  'x=\'eval "$x"\'; eval "$x"', 'a() { a | a; }; a', "echo a | sed ':a;s/a/aa/;ta'", "awk 'BEGIN{while(1)x=x \"aaaaaaaa\"}'", 'printf "%999999999d" 1',
  'echo "2^999999999" | bc', 'echo $((' + '('.repeat(30000) + '1' + ')'.repeat(30000) + '))', "[[ aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa! =~ ^(a+)+$ ]]",
  'seq 10000 > a; seq 2 3 30000 > b; diff a b | wc -l']) {
  const t0 = performance.now();
  let error = null;
  try { run(line); } catch (e) { error = e; }
  const ms = performance.now() - t0;
  check('ends in time: ' + line.slice(0, 60), !error && ms < 5000, `${error ?? ''} ${Math.round(ms)} ms`);
}

// --- man pages: every example works, every listed option of a command is accepted ---
for (const [name, m] of Object.entries(MAN)) {
  if (!m[4]) continue;
  for (const x of m[2]) {
    const sh = new Shell();
    let err = '';
    sh.write = (s, kind) => { if (kind === 'err') err += s; };
    sh.run('echo a > a.txt; echo b > b.txt');
    err = '';
    sh.run(x);
    check(`man ${name}: ${x}`, !err.replace(/.*Permission denied\n/g, ''), err);
  }
}
const accepts = {
  ls: o => `ls ${o}`, cat: o => `cat ${o} f`, wc: o => `wc ${o} f`, uniq: o => `uniq ${o.replace('N', '1')} f`, diff: o => `diff ${o} f f`,
  grep: o => (/^-[ef]/.test(o) ? `grep ${o.replace('PAT', 'a').replace('FILE', 'f')} f` : `grep ${o.replace('N', '1').replace('GLOB', '"*"')} a f`),
  sort: o => `sort ${o.replace(/N/g, '1').replace('SEP', ':').replace('FILE', 'out')} f`, xargs: o => `xargs ${o.replace('N', '1').replace('SEP', ',')} echo < f`,
  find: o => `find . ${o.replace('f|d|l', 'f').replace('PAT', 'f').replace('FILE', 'f').replace('NAME', 'hacker').replace('N', '1').replace('CMD', 'echo').replace('FMT', '%p').replace('TEST', '-empty').replace('T1', '-empty').replace('T2', '-empty')}`,
};
for (const [name, make] of Object.entries(accepts)) {
  for (const [o] of MAN[name][4]) {
    const r = run(make(o), ['echo a > f']);
    check(`man ${name} ${o}`, !r.err || (name === 'xargs' && o === '-t'), `${make(o)}: ${r.err}`); // xargs -t writes to stderr
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
