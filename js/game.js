// Gamification: missions, XP, ranks and achievements. DOM-free.
import { commands, C } from './commands.js';
import { ACCESS_CODE, FLAG, MAN, buildWorld } from './world.js';
import { child, normalize, now, setChild } from './vfs.js';
import { tipFor } from './tips.js';

const HOME = '/home/hacker';
const ran = (run, name) => run.cmds.some(c => c.name === name && c.code === 0);
const used = (run, name) => run.cmds.some(c => c.name === name);
const node = (sh, p) => sh.fs.tryLookup(p);
const isAllFlag = a => /^-\w*[aA]/.test(a) || a === '--all' || a === '--almost-all';
// True if an ls listing contains a dot entry other than "." and "..".
const showsHidden = out => out.split(/\s+/).some(w => /^\.[^.\s/]/.test(w) || /^\.\.[^\s/]/.test(w));

// Checks look at the result, so any way to get there counts. Expected values come from the
// player's own files, which may have been edited.
const words = out => out.split(/\s+/).filter(Boolean);
const outLines = out => out.split('\n').map(l => l.trim()).filter(Boolean);
const text = (sh, p) => { const n = node(sh, p); return n && n.t === 'f' ? n.d : null; };
const linesOf = (sh, p) => (text(sh, p) ?? '').split('\n').filter(l => l.trim());
const AUTH = HOME + '/logs/auth.log', ACCESS = HOME + '/logs/access.log';
const failedLines = sh => linesOf(sh, AUTH).filter(l => l.includes('Failed'));
const otherLines = sh => linesOf(sh, AUTH).filter(l => !l.includes('Failed'));
// True if the output shows every line of `part` and no other line of `all`.
const showsOnly = (out, all, part) => part.length > 0 && part.every(l => out.includes(l))
  && !all.some(l => !part.includes(l) && out.includes(l));
// True if `n` is printed on its own, not only as a part of the lines of `all` (the day in the log is 12, too).
const showsCount = (out, all, n) => words(all.reduce((o, l) => o.split(l).join(' '), out)).includes(String(n));
const TARGETS = ['localhost', 'darknode.local', 'example.com'];
const targetList = sh => (Array.isArray(sh.arrays.targets) ? sh.arrays.targets.filter(v => v !== null && v !== undefined) : []);
// The typed line plus the source of every script and function it ran.
const source = (sh, r) => [r.line, ...r.cmds.map(c => {
  if (c.func) return sh.funcs[c.name]?.src ?? '';
  const file = c.script ? c.name : ['bash', 'sh', 'source', '.'].includes(c.name) ? c.args[0] : null;
  return file ? text(sh, normalize(file, sh.cwd)) ?? '' : '';
})].join('\n');
// The right file in the wrong directory.
const misplaced = (sh, r, name) => (sh.cwd !== HOME && /mkdir|touch|cp|>/.test(r.line) && r.line.includes(name)
  && node(sh, `${sh.cwd}/${name}`) && !node(sh, `${HOME}/${name}`)
  ? `${name} is now in ${sh.cwd}, but it belongs in your home directory. Type cd and try again there, or use the path ~/${name}` : null);

export const RANKS = [
  [0, 'Script Kiddie'], [150, 'Rookie'], [450, 'Operator'], [800, 'Sysadmin'],
  [1200, 'Hacker'], [1700, 'Elite'], [2000, 'Root'], [2600, 'Ghost'], [3300, 'Legend'],
];

// Text inside a mission box, wrapped here so that every line gets the frame on narrow screens.
function framed(text, cols) {
  const lines = [''];
  for (const w of text.split(' ')) {
    const cur = lines[lines.length - 1];
    if (cur && cur.length + 1 + w.length > cols - 2) lines.push(w);
    else lines[lines.length - 1] = cur ? `${cur} ${w}` : w;
  }
  return lines.map(l => `${C.bcyan}│${C.r} ${l}\n`).join('');
}

export const CHAPTERS = ['Orientation', 'Files', 'Reading & Searching', 'Pipes & Redirection', 'Permissions & System', 'Automation & Defense', 'Script Pro'];

// Every mission has a fixed id: saves store the id, so missions can be inserted or reordered later.
// needs: what must exist to solve the mission. If it is gone, the game says so and `recover` puts it back.
export const MISSIONS = [
  // --- Chapter 1 ---
  { id: 'whoami', ch: 0, xp: 30, title: 'Who am I?',
    brief: 'You are logged in to a foreign system. First find out which user you are working as.',
    hint: 'Type: whoami',
    check: (sh, r) => (ran(r, 'whoami') || ran(r, 'id') || /\$\{?(USER|LOGNAME)\b/.test(r.line)) && /\bhacker\b/.test(r.stdout) },
  { id: 'pwd', ch: 0, xp: 30, title: 'Get your bearings',
    brief: 'Every shell has a current directory. Show where you are right now (print working directory).',
    hint: 'Type: pwd', check: (sh, r) => ran(r, 'pwd') || (/\$\{?PWD\b/.test(r.line) && outLines(r.stdout).includes(sh.cwd)) },
  { id: 'ls', ch: 0, xp: 30, title: 'Look around',
    brief: 'What is lying around here? List the contents of the current directory.',
    hint: 'Type: ls', check: (sh, r) => ran(r, 'ls') },
  { id: 'hidden', ch: 0, xp: 30, needs: ['.secret'], title: 'Hidden files',
    brief: 'Files whose names start with a dot are hidden. Your home directory has some - show ALL files, including the hidden ones.',
    hint: 'ls has the option -a (all). In your home directory: cd ~ and then ls -la',
    // Only counts if a hidden entry (other than . and ..) actually appeared in the output.
    check: (sh, r) => used(r, 'ls') && showsHidden(r.stdout),
    nudge: (sh, r) => (r.cmds.some(c => c.name === 'ls' && c.args.some(isAllFlag)) && !showsHidden(r.stdout)
      ? 'Right option! But there are no hidden files here. Go to your home with "cd ~" and try again there.' : null) },
  { id: 'readme', ch: 0, xp: 30, needs: ['readme.txt'], title: 'Read the briefing',
    brief: 'There is a readme.txt in your home directory. Print its contents.',
    hint: 'cat prints files: cat readme.txt', check: (sh, r) => r.stdout.includes('OPERATION NIGHTFALL') },
  { id: 'cd-documents', ch: 0, xp: 30, needs: ['documents'], title: 'Change directory',
    brief: 'Change into the directory documents and look around there.',
    hint: 'cd documents',
    // Also counts if the same line already went back again.
    check: (sh, r) => sh.cwd === HOME + '/documents' || r.cmds.some(c => c.name === 'cd' && c.code === 0 && /(^|\/)documents\/?$/.test(c.args[0] ?? '')) },
  { id: 'cd-home', ch: 0, xp: 30, title: 'Back home',
    brief: 'Return to your home directory. There are several ways: "cd ..", "cd ~" or just "cd".',
    hint: 'cd without an argument always takes you home.', check: (sh, r) => ['cd', 'popd', 'pushd'].some(n => ran(r, n)) && sh.cwd === HOME },
  // --- Chapter 2 ---
  { id: 'mkdir-tools', ch: 1, xp: 50, title: 'Toolbox',
    brief: 'Create a new directory called tools in your home directory.',
    hint: 'mkdir tools', check: sh => node(sh, HOME + '/tools')?.t === 'd',
    nudge: (sh, r) => (r.line.includes('tools') && node(sh, HOME + '/tools') ? 'tools exists, but it is a file, not a directory. Delete it (rm ~/tools) and create the directory with mkdir.' : misplaced(sh, r, 'tools')) },
  { id: 'touch-scan', ch: 1, xp: 50, needs: ['tools'], title: 'Empty file',
    brief: 'Create an empty file scan.sh in the directory tools.',
    hint: 'touch tools/scan.sh', check: sh => node(sh, HOME + '/tools/scan.sh')?.t === 'f' },
  { id: 'first-script', ch: 1, xp: 50, needs: ['tools'], title: 'First script',
    brief: 'Write a line into tools/scan.sh. With ">" you redirect the output of a command into a file.',
    hint: 'echo \'echo Scanning...\' > tools/scan.sh', check: sh => (node(sh, HOME + '/tools/scan.sh')?.d ?? '').trim().length > 0 },
  { id: 'copy', ch: 1, xp: 50, needs: ['notes.txt'], title: 'Backup copy',
    brief: 'Copy notes.txt to notes.bak (in your home directory).',
    hint: 'cp notes.txt notes.bak',
    check: sh => text(sh, HOME + '/notes.bak') !== null && text(sh, HOME + '/notes.bak') === text(sh, HOME + '/notes.txt'),
    nudge: (sh, r) => (r.line.includes('notes') && text(sh, HOME + '/notes.bak') !== null && text(sh, HOME + '/notes.txt') !== null
      ? 'notes.bak exists, but its contents differ from notes.txt. Copy the file with cp.' : misplaced(sh, r, 'notes.bak')) },
  { id: 'rename', ch: 1, xp: 50, needs: ['notes.bak'], title: 'Rename',
    brief: 'Rename notes.bak to archive.txt. On Unix, renaming means moving.',
    hint: 'mv notes.bak archive.txt', check: sh => !!node(sh, HOME + '/archive.txt') && !node(sh, HOME + '/notes.bak'),
    nudge: (sh, r) => (r.line.includes('archive') && node(sh, HOME + '/archive.txt') ? 'archive.txt is there, but notes.bak still exists too. mv does both at once: mv notes.bak archive.txt' : null) },
  { id: 'rm', ch: 1, xp: 50, needs: ['archive.txt'], title: 'Cover your tracks',
    brief: 'Delete archive.txt again. Careful: rm has no trash can.',
    hint: 'rm archive.txt',
    check: (sh, r) => r.cmds.some(c => (c.name === 'rm' || c.name === 'find') && c.args.some(a => /(^|\/)archive\.txt$/.test(a))) && !node(sh, HOME + '/archive.txt') },
  // --- Chapter 3 ---
  { id: 'head', ch: 2, xp: 70, needs: ['logs/access.log'], title: 'Headlines',
    brief: 'Logs can be huge. Show only the first 3 lines of logs/access.log.',
    hint: 'head -n 3 logs/access.log',
    check: (sh, r) => showsOnly(r.stdout, linesOf(sh, ACCESS), linesOf(sh, ACCESS).slice(0, 3)),
    nudge: (sh, r) => (ran(r, 'head') ? 'head works. Now exactly the first 3 lines of logs/access.log: -n sets the number of lines (default 10).' : null) },
  { id: 'tail', ch: 2, xp: 70, needs: ['logs/auth.log'], title: 'The end counts',
    brief: 'The newest entries are at the end. Show the last 3 lines of logs/auth.log.',
    hint: 'tail -n 3 logs/auth.log',
    check: (sh, r) => showsOnly(r.stdout, linesOf(sh, AUTH), linesOf(sh, AUTH).slice(-3)),
    nudge: (sh, r) => (ran(r, 'tail') ? 'tail works. Now exactly the last 3 lines of logs/auth.log: -n sets the number of lines (default 10).' : null) },
  { id: 'grep', ch: 2, xp: 70, needs: ['logs/auth.log'], title: 'Needle in a haystack',
    brief: 'Someone is trying passwords. Search logs/auth.log for all lines that contain "Failed".',
    hint: 'grep Failed logs/auth.log',
    check: (sh, r) => showsOnly(r.stdout, linesOf(sh, AUTH), failedLines(sh)),
    nudge: (sh, r) => (!used(r, 'grep') ? null
      : !r.stdout.trim() && r.cmds.some(c => c.name === 'grep' && c.code === 1) ? 'No match. grep is case-sensitive: search for Failed with a capital F (or ignore case with -i).'
        : r.stdout.includes('Accepted') ? 'That shows other lines too. Search for exactly the word Failed.' : null) },
  { id: 'wc', ch: 2, xp: 70, needs: ['logs/auth.log'], title: 'Count the lines',
    brief: 'How many lines does logs/auth.log have? Let the computer count them.',
    hint: 'wc -l logs/auth.log',
    check: (sh, r) => ['wc', 'grep', 'awk', 'sed', 'nl', 'cat'].some(n => ran(r, n)) && showsCount(r.stdout, linesOf(sh, AUTH), linesOf(sh, AUTH).length)
      && /auth|logs\/\*/.test(r.line + r.stdout),
    nudge: (sh, r) => (ran(r, 'wc') ? 'wc works. Now count the lines (-l) of logs/auth.log.' : null) },
  { id: 'find-key', ch: 2, xp: 70, needs: ['/var/backups/master.key'], title: 'Key hunt',
    brief: 'Somewhere on the system there is a file ending in .key. Search the whole filesystem starting at /. You can hide error messages with 2>/dev/null.',
    hint: 'find / -name "*.key" 2>/dev/null', check: (sh, r) => used(r, 'find') && r.stdout.includes('master.key') },
  // --- Chapter 4 ---
  { id: 'pipe', ch: 3, xp: 100, needs: ['logs/auth.log'], title: 'The pipe',
    brief: 'With | the output of one command becomes the input of the next. Count the failed logins: filter with grep and count with wc.',
    hint: 'grep Failed logs/auth.log | wc -l',
    check: (sh, r) => r.line.includes('|') && used(r, 'wc') && ['grep', 'awk', 'sed'].some(n => used(r, n))
      && words(r.stdout).includes(String(failedLines(sh).length)),
    nudge: (sh, r) => (used(r, 'grep') && !used(r, 'wc') && r.stdout.trim() === String(failedLines(sh).length)
      ? 'Right number - grep -c can count too. For the mission use a pipe: let grep find the lines and wc -l count them.' : null) },
  { id: 'evidence', ch: 3, xp: 100, needs: ['logs/auth.log'], title: 'Secure the evidence',
    brief: 'Save all "Failed" lines from logs/auth.log to the file failed.txt in your home directory.',
    hint: 'grep Failed logs/auth.log > failed.txt',
    check: sh => showsOnly(text(sh, HOME + '/failed.txt') ?? '', linesOf(sh, AUTH), failedLines(sh)),
    nudge: (sh, r) => (text(sh, HOME + '/failed.txt') && r.line.includes('failed.txt')
      ? 'failed.txt should hold all "Failed" lines and nothing else. > replaces the old contents, >> only appends.' : misplaced(sh, r, 'failed.txt')) },
  { id: 'top-ip', ch: 3, xp: 100, needs: ['logs/access.log'], title: 'Who knocks loudest?',
    brief: 'Find out which IP shows up most often in logs/access.log. Cut out the first column (cut or awk), sort, count duplicates (uniq -c) and sort numerically.',
    hint: "cut -d' ' -f1 logs/access.log | sort | uniq -c | sort -nr",
    check: (sh, r) => {
      const n = new Map();
      for (const l of linesOf(sh, ACCESS)) { const ip = l.split(' ')[0]; n.set(ip, (n.get(ip) ?? 0) + 1); }
      const [ip, count] = [...n].sort((a, b) => b[1] - a[1])[0] ?? [];
      return (used(r, 'uniq') || used(r, 'awk')) && outLines(r.stdout).some((l, i, all) => {
        const w = l.split(/\s+/).join(' ');
        return w === `${count} ${ip}` || w === `${ip} ${count}` || (w === ip && all.length === 1);
      });
    } },
  { id: 'base64', ch: 3, xp: 100, needs: ['downloads/payload.b64'], title: 'Encoded cargo',
    brief: 'downloads/payload.b64 holds a Base64-encoded message. Decode it.',
    hint: 'base64 -d downloads/payload.b64', check: (sh, r) => r.stdout.includes(ACCESS_CODE) },
  // --- Chapter 5 ---
  { id: 'chmod', ch: 4, xp: 150, needs: ['tools/scan.sh'], title: 'Make it executable',
    brief: 'Your script tools/scan.sh is not allowed to run yet. Give it the execute permission. After that you can start it with ./tools/scan.sh',
    hint: 'chmod +x tools/scan.sh   (ls -l tools shows the permissions: x means execute)',
    check: sh => !!((node(sh, HOME + '/tools/scan.sh')?.m ?? 0) & 0o100) },
  { id: 'sudo', ch: 4, xp: 150, needs: ['/etc/shadow'], title: 'Superuser',
    brief: '/etc/shadow holds the password hashes and only root can read it. Try it normally first - then with sudo.',
    hint: 'sudo cat /etc/shadow', check: (sh, r) => used(r, 'sudo') && /^\w+:\$6\$/m.test(r.stdout) },
  { id: 'kill-miner', ch: 4, xp: 150, title: 'The parasite',
    brief: 'The CPU is glowing: a crypto miner is running on the box. Find the process with ps aux (hint: | grep xmrig) and stop it by its PID.',
    hint: 'ps aux | grep xmrig   ->   kill 1337', check: sh => !sh.procs.some(p => p.pid === 1337) },
  { id: 'flag', ch: 4, xp: 300, needs: ['/root/flag.txt'], title: 'Capture the Flag', finale: 'SYSTEM PWNED',
    brief: 'Grand finale: flag.txt is in /root. The directory belongs to root - by now you know what to do.',
    hint: 'sudo cat /root/flag.txt', check: (sh, r) => used(r, 'sudo') && r.stdout.includes(FLAG),
    nudge: (sh, r) => (/sudo .*\/root\/\S*\*/.test(r.line) ? 'Your own shell expands the * before sudo starts - and it cannot look into /root. List the directory first: sudo ls /root' : null) },
  // --- Chapter 6: after root, secure the box and automate the work ---
  { id: 'ports', ch: 5, xp: 60, title: 'Open doors',
    intro: 'The flag is yours, the miner is dead. But darknode.local is still online - and the attacker knows the way in. Time to secure the system and automate your work.',
    brief: 'Which ports are listening on this system? Show all listening TCP and UDP ports.',
    hint: 'ss (or netstat) with -tulpn: t=TCP, u=UDP, l=listening, p=process, n=numeric. Try: ss -tulpn',
    check: (sh, r) => r.cmds.some(c => ['netstat', 'ss'].includes(c.name) && c.code === 0 && c.args.some(a => /^-\w*l/.test(a)))
      || (['netstat', 'ss', 'lsof'].some(n => used(r, n)) && /LISTEN/.test(r.stdout))
      || r.cmds.some(c => c.name === 'nmap' && c.code === 0 && c.args.some(a => /^(localhost|box|127\.0\.[01]\.1)$/.test(a))) },
  { id: 'nmap', ch: 5, xp: 70, title: 'Counter-recon',
    brief: 'The attacker sits on darknode.local. Scan the machine and find out which services run there - including versions.',
    hint: 'nmap -sV darknode.local  (in real life: only scan systems you have permission to scan!)',
    check: (sh, r) => used(r, 'nmap') && /XMRig/.test(r.stdout),
    nudge: (sh, r) => (ran(r, 'nmap') && /3333/.test(r.stdout) ? 'Those are the open ports. For the versions behind them nmap needs the option -sV.' : null) },
  { id: 'ping-loop', ch: 5, xp: 70, title: 'Roll call',
    brief: 'Use ONE for loop to check which machines answer: localhost, darknode.local and example.com - a single ping each.',
    hint: 'for h in localhost darknode.local example.com; do ping -c 1 $h; done',
    check: (sh, r) => used(r, 'for') && [['localhost', '127.0.0.1'], ['darknode.local', '10.0.0.66'], ['example.com']]
      .every(names => r.cmds.some(c => c.name === 'ping' && c.args.some(a => names.includes(a)))),
    nudge: (sh, r) => (r.cmds.filter(c => c.name === 'ping').length && !used(r, 'for') ? 'Good ping - but do it with a for loop, all three at once.' : null) },
  { id: 'if-key', ch: 5, xp: 70, title: 'If, then',
    brief: 'The master key /var/backups/master.key is lying around in the open. Write an if statement that prints EXPOSED if the file exists, and SAFE otherwise.',
    hint: 'if [ -f /var/backups/master.key ]; then echo EXPOSED; else echo SAFE; fi',
    check: (sh, r) => {
      if (!used(r, 'if') || !source(sh, r).includes('master.key')) return false;
      const w = words(r.stdout), there = !!node(sh, '/var/backups/master.key');
      return w.includes('EXPOSED') === there && w.includes('SAFE') === !there;
    },
    nudge: (sh, r) => (used(r, 'if') && /EXPOSED|SAFE/.test(r.stdout) ? 'The if works, but the answer is wrong. Test the full path with -f: /var/backups/master.key' : null) },
  { id: 'while-read', ch: 5, xp: 80, needs: ['logs/auth.log'], title: 'Line by line',
    brief: 'Read the failed logins from logs/auth.log with a while read loop and print ONLY the time of each one.',
    hint: 'grep Failed logs/auth.log | while read month day time rest; do echo $time; done',
    check: (sh, r) => {
      const time = l => l.split(/\s+/)[2];
      return used(r, 'while') && used(r, 'read') && words(r.stdout).join() === failedLines(sh).map(time).join();
    },
    nudge: (sh, r) => (used(r, 'while') && otherLines(sh).some(l => r.stdout.includes(l.split(/\s+/)[2]))
      ? 'Those are the times of all lines. Let grep pick the Failed lines first and pipe them into the loop.' : null) },
  { id: 'portscan', ch: 5, xp: 80, title: 'Your own tool',
    brief: 'Build a function called portscan that runs nmap on its first argument ($1), and call it with darknode.local.',
    hint: 'portscan() { nmap "$1"; }; portscan darknode.local',
    check: (sh, r) => r.cmds.some(c => c.func && c.name === 'portscan' && c.code === 0 && c.args.includes('darknode.local')) && r.cmds.some(c => c.name === 'nmap' && c.args.includes('darknode.local')),
    nudge: (sh, r) => (r.cmds.some(c => c.name === 'function' && c.args[0] === 'portscan') && !r.cmds.some(c => c.func) ? 'The function is defined. Now call it: portscan darknode.local' : null) },
  { id: 'checksum', ch: 5, xp: 70, needs: ['tools/scan.sh'], title: 'Fingerprint',
    brief: 'The attacker could tamper with your tools. Save the SHA-256 checksum of tools/scan.sh to tools.sha256 and then verify it with sha256sum -c.',
    hint: 'sha256sum tools/scan.sh > tools.sha256 && sha256sum -c tools.sha256',
    check: (sh, r) => /scan\.sh: OK/.test(r.stdout) && r.cmds.some(c => c.name === 'sha256sum' && c.code === 0 && c.args.some(a => a === '-c' || a === '--check')) },
  { id: 'cron', ch: 5, xp: 80, needs: ['tools/scan.sh'], title: 'Watchdog',
    brief: 'From now on your scan script should run by itself: set up a cron job that starts tools/scan.sh every 5 minutes.',
    hint: 'echo "*/5 * * * * $HOME/tools/scan.sh" > job.txt && crontab job.txt && crontab -l',
    check: sh => {
      const every5 = Array.from({ length: 12 }, (_, i) => i * 5).join(',');
      return linesOf(sh, '/var/spool/cron/crontabs/hacker').some(l => {
        const f = l.trim().split(/\s+/);
        return ['*/5', '0-59/5', every5].includes(f[0]) && f.slice(1, 5).join('') === '****' && /scan\.sh/.test(l);
      });
    },
    nudge: (sh, r) => {
      if (!ran(r, 'crontab') && !ran(r, 'nano')) return null;
      if (used(r, 'sudo')) return 'With sudo that is the crontab of root. Set the job up as yourself, without sudo.';
      return linesOf(sh, '/var/spool/cron/crontabs/hacker').some(l => /scan\.sh/.test(l))
        ? 'The job is there, but not every 5 minutes. The five fields are minute, hour, day, month, weekday: */5 * * * *' : null;
    } },
  { id: 'stop-nginx', ch: 5, xp: 100, title: 'Shut the door', finale: 'SYSTEM SECURED',
    brief: 'The attacker came in through the web login (logs/access.log: "POST /login" with status 200). Stop the nginx web server and check that port 80 is no longer listening.',
    hint: 'sudo systemctl stop nginx && ss -tln',
    check: sh => !sh.procs.some(p => p.pid === 902) },
  // --- Chapter 7: parameter expansion, arrays and robust scripts ---
  { id: 'strip-ext', ch: 6, xp: 70, needs: ['logs/auth.log', 'logs/access.log'], title: 'Trim the endings',
    intro: 'The box is locked down. But the next job is coming - and then every second counts. Time for a toolkit like the pros have: scripts that take names apart, work through lists and fail cleanly.\nTip: the #+= key in the bar below shows ${} [@] { } [ ] ( ) ; # % =.',
    brief: 'Pros don\'t retype file names, they trim them. For every file in logs/*.log print only the bare name - without "logs/" and without ".log". Use ${variable##pattern} and ${variable%pattern}.',
    hint: 'for f in logs/*.log; do n=${f##*/}; echo ${n%.log}; done   (## cuts the longest match from the front, % the shortest from the end)',
    check: (sh, r) => /\$\{\w+(%|#)/.test(source(sh, r)) && ['auth', 'access'].every(n => r.stdout.split(/\s+/).includes(n)) && !/\.log|logs\//.test(r.stdout),
    nudge: (sh, r) => (used(r, 'basename') && !/\$\{\w+(%|#)/.test(r.line) ? 'basename works too - but can you do it with just ${f##*/} and ${f%.log}?' : null) },
  { id: 'targets', ch: 6, xp: 70, title: 'Target list',
    brief: 'Instead of typing machines one by one, you put them in an array. Store localhost, darknode.local and example.com in the array targets and print how many entries it has.',
    hint: 'targets=(localhost darknode.local example.com); echo ${#targets[@]}',
    check: (sh, r) => {
      const items = targetList(sh);
      return TARGETS.every(h => items.includes(h)) && /\$\{#targets\[[@*]\]\}/.test(source(sh, r)) && r.stdout.split(/\s+/).includes(String(items.length));
    },
    nudge: (sh, r) => (/targets\+?=/.test(r.line) && TARGETS.every(h => targetList(sh).includes(h)) ? 'The array is complete. Now print how many entries it has: echo ${#targets[@]}' : null) },
  { id: 'ssh-sweep', ch: 6, xp: 80, needs: ['$targets'], title: 'Full sweep',
    brief: 'Now use ONE loop over "${targets[@]}" to check on which targets port 22 (SSH) is open - with nc -zv.',
    hint: 'for t in "${targets[@]}"; do nc -zv $t 22; done',
    check: (sh, r) => used(r, 'for') && /\$\{!?targets\[[@*]\]\}/.test(source(sh, r)) && targetList(sh).length >= 3
      && targetList(sh).every(t => r.cmds.some(c => (c.name === 'nc' || c.name === 'nmap') && c.args.includes(t) && c.args.some(a => /^(-p)?22$/.test(a)))),
    nudge: (sh, r) => (used(r, 'nc') && !/\$\{!?targets\[[@*]\]\}/.test(source(sh, r)) ? 'Let the loop run over "${targets[@]}" instead of typing the machines.' : null) },
  { id: 'mapfile', ch: 6, xp: 80, needs: ['logs/auth.log'], title: 'All at once',
    brief: 'mapfile reads a whole file into an array, one line per element. Read logs/auth.log into the array lines and print how many lines there are and what the last one says.',
    hint: 'mapfile -t lines < logs/auth.log; echo ${#lines[@]}; echo "${lines[-1]}"',
    check: (sh, r) => {
      if (!used(r, 'mapfile') && !used(r, 'readarray')) return false;
      const f = node(sh, `${HOME}/logs/auth.log`);
      if (!f || f.t !== 'f') return false;
      const lines = f.d.split('\n').filter((l, i, a) => i < a.length - 1 || l);
      return showsCount(r.stdout, lines.filter(Boolean), lines.length) && r.stdout.includes(lines[lines.length - 1]);
    } },
  { id: 'getopts', ch: 6, xp: 90, title: 'Tool with options',
    brief: 'Real tools have options. Build a function scan that uses getopts to understand the option -p PORT and then runs nmap -p PORT on its target. Test it: scan -p 22 darknode.local',
    hint: 'scan() { local OPTIND p=80; while getopts "p:" o; do p=$OPTARG; done; shift $((OPTIND-1)); nmap -p $p "$1"; }; scan -p 22 darknode.local',
    check: (sh, r) => ran(r, 'getopts') && r.cmds.some(c => c.func && c.code === 0 && c.args.some(a => /^-p/.test(a)))
      && r.cmds.some(c => c.name === 'nmap' && c.args.includes('darknode.local') && c.args.some(a => /^(-p)?22$/.test(a))) },
  { id: 'trap', ch: 6, xp: 80, title: 'Leave no trace',
    brief: 'A clean script tidies up after itself, even when it aborts. Use bash -c to start a mini script that creates /tmp/trace and deletes it again on exit with trap ... EXIT.',
    hint: `bash -c "trap 'rm -f /tmp/trace; echo cleaned up' EXIT; touch /tmp/trace; ls /tmp"`,
    check: (sh, r) => {
      const t = r.cmds.findIndex(c => c.name === 'trap' && c.code === 0 && c.args.some(a => /^(EXIT|SIGEXIT|0)$/i.test(a)));
      if (t < 0 || !r.cmds.some((c, i) => i > t && c.name === 'rm' && c.code === 0 && c.args.some(a => /trace/.test(a)))) return false;
      if (!/touch|>|tee|cp /.test(source(sh, r)) || node(sh, '/tmp/trace')) return false;
      const touched = r.cmds.filter(c => c.name === 'touch').flatMap(c => c.args);
      return touched.every(a => !node(sh, a.startsWith('/') ? a : `${sh.cwd}/${a}`));
    } },
  { id: 'strict', ch: 6, xp: 80, title: 'Strict mode',
    brief: 'With set -euo pipefail a script stops at the first error instead of carrying on with garbage. Prove it: start bash -c with set -euo pipefail, use a variable that is not set and print something afterwards - that must not appear anymore.',
    hint: `bash -c 'set -euo pipefail; echo start; echo $NOTSET; echo NEVER'`,
    check: (sh, r) => {
      const flags = r.cmds.filter(c => c.name === 'set' && c.code === 0).flatMap(c => c.args);
      const has = (ch, name) => flags.some(a => a === name || new RegExp(`^-\\w*${ch}`).test(a));
      return has('e', 'errexit') && has('u', 'nounset') && flags.includes('pipefail') && r.cmds.some(c => (c.name === 'bash' || c.name === 'sh' || c.script) && c.code !== 0)
        && (/unbound variable/.test(r.stderr ?? '') || /2>|&>/.test(r.line));
    },
    nudge: (sh, r) => (sh.opts.errexit && !r.cmds.some(c => c.name === 'bash' || c.script)
      ? "Careful: set -e now applies to your whole shell (turn it off: set +euo pipefail). For the mission: bash -c '...'"
      : /-c\s+"[^"]*\$\w/.test(r.line) ? 'Use single quotes around the script. Inside "..." your own shell fills in the variable before bash even starts.' : null) },
  { id: 'report', ch: 6, xp: 120, needs: ['$targets', 'logs/auth.log'], title: 'The report', finale: 'MISSION ACCOMPLISHED',
    brief: 'Last job: write a report to report.txt (in your home directory). Line 1: "Targets: " and all entries of targets. Line 2: "Attacks: " and the number of Failed logins in logs/auth.log.',
    hint: '{ echo "Targets: ${targets[*]}"; echo "Attacks: $(grep -c Failed logs/auth.log)"; } > report.txt; cat report.txt',
    check: sh => {
      const f = text(sh, `${HOME}/report.txt`) ?? '';
      const t = /Targets:(.*)/.exec(f), a = /Attacks:\s*(\d+)/.exec(f);
      return !!t && targetList(sh).length > 0 && targetList(sh).every(h => words(t[1]).includes(h)) && !!a && +a[1] === failedLines(sh).length;
    },
    nudge: (sh, r) => misplaced(sh, r, 'report.txt') },
];

export const CHEATS = [
  [['whoami', 'who am I?'], ['pwd', 'where am I?'], ['ls -la', 'contents, hidden files too'], ['cat FILE', 'show a file'],
    ['cd DIR  cd ..  cd', 'change dir, one up, home']],
  [['mkdir DIR', 'create a directory'], ['touch FILE', 'create an empty file'], ["echo 'text' > FILE", 'write to a file'],
    ['cp SRC DEST', 'copy'], ['mv OLD NEW', 'move / rename'], ['rm FILE', 'delete (no trash can!)']],
  [['head -n 3 FILE', 'first lines'], ['tail -n 3 FILE', 'last lines'], ['grep PATTERN FILE', 'search lines'],
    ['wc -l FILE', 'count lines'], ['find / -name "*.key" 2>/dev/null', 'find files']],
  [['A | B', 'output of A becomes input of B'], ['> FILE  >> FILE', 'overwrite / append'], ['2>/dev/null', 'discard errors'],
    ["cut -d' ' -f1", 'cut out a column'], ['sort | uniq -c | sort -nr', 'count and rank'], ['base64 -d FILE', 'decode']],
  [['ls -l', 'permissions rwx, owner, group'], ['chmod +x FILE', 'make executable'], ['sudo COMMAND', 'run as root'],
    ['ps aux | grep NAME', 'find a process'], ['kill PID', 'stop a process']],
  [['ss -tulpn', 'listening ports'], ['nmap -sV HOST', 'scan services'], ['for x in a b; do ...; done', 'loop'],
    ['if [ -f FILE ]; then ...; else ...; fi', 'condition'], ['while read a b rest; do ...; done < FILE', 'read line by line'],
    ['name() { ...; }', 'own function, arguments $1 $2 $@'], ['sha256sum -c LIST', 'verify checksums'], ['crontab FILE', 'set a schedule']],
  [['${f##*/}  ${f%.log}', 'cut from the front / end'], ['a=(x y z)  ${a[@]}  ${#a[@]}', 'array, all elements, count'],
    ['declare -A m=([k]=v)  ${m[k]}', 'associative array'], ['mapfile -t lines < FILE', 'file into array'],
    ['while getopts "p:" o; do ...; done', 'parse options'], ["trap '...' EXIT", 'clean up on exit'],
    ['set -euo pipefail', 'strict mode']],
];

export const ACHIEVEMENTS = [
  { id: 'pipe', name: 'Pipe Dream', desc: 'Built your first pipe', test: (g, sh, r) => r.line.includes('|') && r.cmds.length >= 2 },
  { id: 'man', name: 'RTFM', desc: 'Read the manual', test: (g, sh, r) => ran(r, 'man') },
  { id: 'sudo', name: 'Great Power', desc: 'Used sudo for the first time', test: (g, sh, r) => used(r, 'sudo') },
  { id: 'explorer', name: 'Cartographer', desc: 'Visited 8 different directories', test: g => g.s.dirs.length >= 8 },
  { id: 'toolbox', name: 'Toolbox', desc: 'Used 20 different commands', test: g => g.s.used.length >= 20 },
  { id: 'rmrf', name: 'Agent of Chaos', desc: 'Tried rm -rf /', test: (g, sh, r) => r.cmds.some(c => c.name === 'rm' && c.args.includes('/')) },
  { id: 'matrix', name: 'White Rabbit', desc: 'Started cmatrix', test: (g, sh, r) => used(r, 'cmatrix') },
  { id: 'script', name: 'Automator', desc: 'Ran a script of your own', test: (g, sh, r) => r.cmds.some(c => c.script && c.code === 0) },
  { id: 'century', name: 'Keyboard Hero', desc: 'Entered 100 commands', test: g => g.s.cmds >= 100 },
  { id: 'loop', name: 'Loop Master', desc: 'Wrote a loop', test: (g, sh, r) => r.cmds.some(c => ['for', 'while', 'until'].includes(c.name)) },
  { id: 'func', name: 'Toolmaker', desc: 'Called a function of your own', test: (g, sh, r) => r.cmds.some(c => c.func && c.code === 0) },
  { id: 'array', name: 'List Pro', desc: 'Created an array', test: (g, sh, r) => /(^|[\s;&|({])[A-Za-z_]\w*\+?=\(/.test(r.line) && Object.keys(sh.arrays).length > 0 },
  { id: 'expand', name: 'Scalpel', desc: 'Used parameter expansion', test: (g, sh, r) => r.cmds.length > 0 && /\$\{[A-Za-z_]\w*(\[[^\]]*\])?(:?[-=?+]|##?|%%?|\/|\^|,|:-?\d)/.test(r.line) },
  { id: 'strict', name: 'Bulletproof', desc: 'Turned on set -e', test: (g, sh, r) => r.cmds.some(c => c.name === 'set' && c.code === 0 && c.args.some(a => /^-\w*e/.test(a) || a === 'errexit')) },
];
const ACH_XP = 25;
const META = new Set(['mission', 'hint', 'missions', 'stats', 'help', 'theme', 'reset', 'tips', 'cheat', 'backup', 'restore', 'font', 'practice', 'recover']);
const TIP_REPEAT = 3; // generic tips stop after this many showings

// ---- mission files that can get lost ----

// Some missions build on files or an array from earlier ones. These are the ones the player made.
const MADE = Object.assign(Object.create(null), {
  tools: null, 'tools/scan.sh': 'echo Scanning...\n', 'notes.bak': 'TODO\n', 'archive.txt': 'TODO\n',
});
// What a file must still contain to be of any use.
const USABLE = Object.assign(Object.create(null), {
  'readme.txt': d => d.includes('OPERATION NIGHTFALL'),
  'logs/auth.log': d => d.includes('Failed password') && d.split('\n').length > 4,
  'logs/access.log': d => d.split('\n').length > 4,
  'downloads/payload.b64': d => { try { return atob(d.replace(/\s/g, '')).includes(ACCESS_CODE); } catch { return false; } },
  '/etc/shadow': d => /^\w+:\$6\$/m.test(d),
  '/root/flag.txt': d => d.includes(FLAG),
});
const fullPath = p => (p === '~' ? HOME : p.startsWith('/') ? p : `${HOME}/${p}`);
function intact(sh, p) {
  if (p === '$targets') return targetList(sh).length >= 3;
  const fs = sh.fs, user = fs.user, full = fullPath(p);
  if (!full.startsWith(HOME)) fs.user = 'root';
  try {
    const n = fs.tryLookup(full);
    if (p === '.secret') return Object.keys(node(sh, HOME)?.c ?? {}).some(k => k[0] === '.'); // any hidden file will do
    if (!n || !fs.can(n, 'r')) return false;
    if (p === '~' || p === 'documents' || p === 'tools') return n.t === 'd' && fs.can(n, 'x') && fs.can(n, 'w');
    return n.t === 'f' && (!USABLE[p] || USABLE[p](n.d));
  } finally { fs.user = user; }
}
const lost = (sh, m) => (m ? ['~', ...(m.needs || [])].filter(p => !intact(sh, p)) : []);

// Puts `n` at `path`, whatever the permissions say. Missing directories are created (like in the
// original world `orig`, if given); something else in the way is kept as NAME.old.
function plant(sh, path, n, orig) {
  const parts = path.split('/').filter(Boolean), name = parts.pop();
  const aside = (dir, k) => { const old = child(dir, k); if (old && (old.t !== 'f' || old.d)) setChild(dir, k + '.old', old); };
  let dir = sh.fs.root;
  for (const k of parts) {
    orig = orig && child(orig, k);
    let next = child(dir, k);
    if (!next || next.t !== 'd') {
      aside(dir, k);
      next = { t: 'd', c: {}, m: 0o755, o: 'hacker', g: 'hacker', mt: now() };
      setChild(dir, k, next);
    }
    if (orig) Object.assign(next, { m: orig.m, o: orig.o, g: orig.g });
    dir = next;
  }
  const old = child(dir, name);
  // Only the permissions were wrong: keep the contents.
  if (old && old.t === n.t && (n.t === 'd' || old.d === n.d)) { Object.assign(old, { m: n.m, o: n.o, g: n.g }); return; }
  aside(dir, name);
  setChild(dir, name, n);
}
const fileNode = (d, m = 0o644, o = 'hacker') => (d === null
  ? { t: 'd', c: {}, m: 0o755, o, g: o, mt: now() } : { t: 'f', d, m, o, g: o, mt: now() });

function recover(sh, p) {
  if (p === '$targets') { sh.arrays.targets = [...TARGETS]; return; }
  const world = buildWorld();
  const n = p in MADE ? fileNode(MADE[p]) : fullPath(p).split('/').filter(Boolean).reduce((d, k) => child(d, k), world);
  plant(sh, fullPath(p), n, world);
}

// ---- practice: short random tasks over finished missions ----

const ROOM = '/tmp/practice'; // wiped for every task
const PRACTICE_XP = 5;
const WORDS = ['atlas', 'bishop', 'comet', 'delta', 'ember', 'falcon', 'glacier', 'harbor', 'ibis', 'jupiter', 'krypton', 'lotus', 'meteor', 'nebula', 'orbit', 'pulsar'];
const CITIES = ['Berlin', 'Hamburg', 'Cologne', 'Munich', 'Vienna', 'Zurich', 'Oslo', 'Lisbon'];

// A task is rebuilt from its seed (mulberry32), so a save only has to keep { id, seed }.
function dice(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const some = (list, n) => { // n different entries in random order
    const pool = [...list];
    return Array.from({ length: n }, () => pool.splice(int(0, pool.length - 1), 1)[0]);
  };
  return { int, some };
}
const inRoom = (sh, name) => node(sh, `${ROOM}/${name}`);
const roomText = (sh, name) => text(sh, `${ROOM}/${name}`);
const roomLog = d => Array.from({ length: 14 }, (_, i) => `10:${String(i + 10)}:${d.int(10, 59)} ${d.some(WORDS, 1)[0]} ${
  i < 2 ? 'ERROR' : i < 4 ? 'WARN' : d.some(['ERROR', 'WARN', 'INFO', 'INFO'], 1)[0]}`);
const asFile = list => list.join('\n') + '\n';

// after: the mission that taught it. make(dice) returns ask, solve (a line that works, shown as the hint),
// check, and optionally files (null = directory), proc (a process to start) and array (a name to clear first).
export const TASKS = [
  { id: 'p-hidden', after: 'readme', make: d => {
    const [name, word] = d.some(WORDS, 2);
    return { files: { [`.${name}`]: `The word is ${word}\n`, 'nothing.txt': 'Not here. Look closer.\n' },
      ask: `A hidden file in ${ROOM} holds a secret word. Print it.`,
      solve: `ls -A ${ROOM}; cat ${ROOM}/.${name}`, check: (sh, r) => r.stdout.includes(`The word is ${word}`) };
  } },
  { id: 'p-cd', after: 'cd-home', make: d => {
    const [a, b, c] = d.some(WORDS, 3);
    return { files: { [`${a}/${b}`]: null, [`${a}/${c}`]: null }, ask: `Change into the directory ${ROOM}/${a}/${b}`,
      solve: `cd ${ROOM}/${a}/${b}`, check: sh => sh.cwd === `${ROOM}/${a}/${b}` };
  } },
  { id: 'p-mkdir', after: 'touch-scan', make: d => {
    const [a, b] = d.some(WORDS, 2);
    return { files: {}, ask: `In ${ROOM} create a directory ${a} with an empty file ${b}.txt in it.`,
      solve: `mkdir ${ROOM}/${a}; touch ${ROOM}/${a}/${b}.txt`, check: sh => roomText(sh, `${a}/${b}.txt`) === '' };
  } },
  { id: 'p-write', after: 'first-script', make: d => {
    const [a, b] = d.some(WORDS, 2);
    return { files: {}, ask: `Write the word ${b} into the new file ${ROOM}/${a}.txt`,
      solve: `echo ${b} > ${ROOM}/${a}.txt`, check: sh => roomText(sh, `${a}.txt`)?.trim() === b };
  } },
  { id: 'p-copy', after: 'copy', make: d => {
    const [a, b] = d.some(WORDS, 2);
    return { files: { [`in/${a}.txt`]: `${b}\n`, out: null }, ask: `Copy ${a}.txt from ${ROOM}/in to ${ROOM}/out. The original stays where it is.`,
      solve: `cp ${ROOM}/in/${a}.txt ${ROOM}/out/`, check: sh => ['in', 'out'].every(x => roomText(sh, `${x}/${a}.txt`) === `${b}\n`) };
  } },
  { id: 'p-rename', after: 'rename', make: d => {
    const [a, b, c] = d.some(WORDS, 3);
    return { files: { [`${a}.txt`]: `${c}\n` }, ask: `Rename ${ROOM}/${a}.txt to ${b}.txt`,
      solve: `mv ${ROOM}/${a}.txt ${ROOM}/${b}.txt`, check: sh => !inRoom(sh, `${a}.txt`) && roomText(sh, `${b}.txt`) === `${c}\n` };
  } },
  { id: 'p-rm', after: 'rm', make: d => {
    const names = d.some(WORDS, 5), keep = names.slice(0, 2).map(n => `${n}.txt`), junk = names.slice(2).map(n => `${n}.tmp`);
    return { files: Object.fromEntries([...keep, ...junk].map(n => [n, 'data\n'])), ask: `Delete all files ending in .tmp in ${ROOM} - and only those.`,
      solve: `rm ${ROOM}/*.tmp`, check: sh => keep.every(n => inRoom(sh, n)) && !junk.some(n => inRoom(sh, n)) };
  } },
  { id: 'p-ends', after: 'tail', make: d => {
    const all = Array.from({ length: 20 }, (_, i) => `entry ${i + 10} ${d.some(WORDS, 1)[0]}`), n = d.int(2, 6), first = d.int(0, 1) === 1;
    return { files: { 'list.txt': asFile(all) }, ask: `Print only the ${first ? 'first' : 'last'} ${n} lines of ${ROOM}/list.txt`,
      solve: `${first ? 'head' : 'tail'} -n ${n} ${ROOM}/list.txt`, check: (sh, r) => showsOnly(r.stdout, all, first ? all.slice(0, n) : all.slice(-n)) };
  } },
  { id: 'p-grep', after: 'grep', make: d => {
    const log = roomLog(d), [w] = d.some(['ERROR', 'WARN'], 1);
    return { files: { 'app.log': asFile(log) }, ask: `Print only the lines of ${ROOM}/app.log that contain ${w}`,
      solve: `grep ${w} ${ROOM}/app.log`, check: (sh, r) => showsOnly(r.stdout, log, log.filter(l => l.includes(w))) };
  } },
  { id: 'p-find', after: 'find-key', make: d => {
    const [a, b, c, k, x] = d.some(WORDS, 5);
    return { files: { [`${a}/${b}/${k}.key`]: 'KEY\n', [`${c}/${x}.txt`]: 'no key\n', [`${a}/${x}.txt`]: 'no key\n' },
      ask: `Somewhere below ${ROOM} there is a file ending in .key. Print its path and nothing else.`,
      solve: `find ${ROOM} -name "*.key"`, check: (sh, r) => outLines(r.stdout).length === 1 && r.stdout.trim().endsWith(`${b}/${k}.key`) };
  } },
  { id: 'p-count', after: 'pipe', make: d => {
    const log = roomLog(d), [w] = d.some(['ERROR', 'WARN'], 1), n = log.filter(l => l.includes(w)).length;
    return { files: { 'app.log': asFile(log) }, ask: `How many lines of ${ROOM}/app.log contain ${w}? Let the computer count and print only the number.`,
      solve: `grep ${w} ${ROOM}/app.log | wc -l`, check: (sh, r) => r.stdout.trim() === String(n) && r.cmds.some(c => c.name !== 'echo') };
  } },
  { id: 'p-save', after: 'evidence', make: d => {
    const log = roomLog(d), [w] = d.some(['ERROR', 'WARN'], 1);
    return { files: { 'app.log': asFile(log) }, ask: `Save all lines of ${ROOM}/app.log that contain ${w} to ${ROOM}/found.txt`,
      solve: `grep ${w} ${ROOM}/app.log > ${ROOM}/found.txt`, check: sh => showsOnly(roomText(sh, 'found.txt') ?? '', log, log.filter(l => l.includes(w))) };
  } },
  { id: 'p-rank', after: 'top-ip', make: d => {
    const [a, b, c] = d.some(WORDS, 3), n = d.int(5, 8);
    const list = [...Array(n).fill(a), ...Array(n - 2).fill(b), ...Array(n - 3).fill(c)];
    return { files: { 'visits.txt': asFile(d.some(list, list.length)) }, ask: `${ROOM}/visits.txt has one name per line. Count how often each name occurs, most frequent first.`,
      solve: `sort ${ROOM}/visits.txt | uniq -c | sort -nr`,
      check: (sh, r) => [`${n} ${a}`, `${a} ${n}`].includes((outLines(r.stdout)[0] ?? '').split(/\s+/).join(' ')) };
  } },
  { id: 'p-column', after: 'top-ip', make: d => {
    const names = d.some(WORDS, 5), rows = names.map((n, i) => [n, d.int(20, 60), CITIES[(i + d.int(0, 7)) % CITIES.length]]);
    return { files: { 'crew.csv': asFile(rows.map(x => x.join(','))) }, ask: `${ROOM}/crew.csv holds name,age,city. Print only the cities.`,
      solve: `cut -d, -f3 ${ROOM}/crew.csv`, check: (sh, r) => outLines(r.stdout).join() === rows.map(x => x[2]).join() };
  } },
  { id: 'p-base64', after: 'base64', make: d => {
    const msg = `${d.some(WORDS, 2).join(' ')} ${d.int(100, 999)}`;
    return { files: { 'message.b64': btoa(msg + '\n') + '\n' }, ask: `Decode the Base64 message in ${ROOM}/message.b64`,
      solve: `base64 -d ${ROOM}/message.b64`, check: (sh, r) => r.stdout.includes(msg) };
  } },
  { id: 'p-chmod', after: 'chmod', make: d => {
    const [name] = d.some(WORDS, 1), a = d.int(12, 99), b = d.int(3, 9);
    return { files: { [`${name}.sh`]: `#!/bin/bash\necho "Result: $((${a} * ${b}))"\n` }, ask: `Make the script ${ROOM}/${name}.sh executable and run it.`,
      solve: `chmod +x ${ROOM}/${name}.sh; ${ROOM}/${name}.sh`,
      check: (sh, r) => !!((inRoom(sh, `${name}.sh`)?.m ?? 0) & 0o100) && r.stdout.includes(`Result: ${a * b}`) };
  } },
  { id: 'p-sudo', after: 'sudo', make: d => {
    const [name, word] = d.some(WORDS, 2);
    return { files: { [`${name}.txt`]: `The word is ${word}\n` }, rootOnly: true, ask: `Only root may read ${ROOM}/${name}.txt. Print it anyway.`,
      solve: `sudo cat ${ROOM}/${name}.txt`, check: (sh, r) => r.stdout.includes(`The word is ${word}`) };
  } },
  { id: 'p-kill', after: 'kill-miner', make: d => {
    const [name] = d.some(WORDS, 1), pid = d.int(3000, 9000);
    return { files: {}, proc: { pid, user: 'hacker', cpu: 88.8, mem: 1.5, tty: '?', time: '9:59', cmd: `./${name} --loop` },
      ask: `A process called ${name} is stuck in an endless loop. Find its PID and stop it.`,
      solve: `ps aux | grep ${name}; kill ${pid}`, check: sh => !sh.procs.some(p => p.pid === pid) };
  } },
  { id: 'p-loop', after: 'ping-loop', make: d => {
    const [name] = d.some(WORDS, 1), n = d.int(4, 7), nums = Array.from({ length: n }, (_, i) => i + 1);
    return { files: {}, ask: `Create the files ${name}1.txt to ${name}${n}.txt in ${ROOM} with a single line, for example with a loop.`,
      solve: `for i in ${nums.join(' ')}; do touch ${ROOM}/${name}$i.txt; done`, check: sh => nums.every(i => inRoom(sh, `${name}${i}.txt`)) };
  } },
  { id: 'p-func', after: 'portscan', make: d => {
    const [name] = d.some(WORDS, 1);
    return { files: {}, ask: `Write a function greet that prints Hello and its first argument. Call it with ${name}.`,
      solve: `greet() { echo "Hello $1"; }; greet ${name}`,
      check: (sh, r) => r.cmds.some(c => c.func && c.name === 'greet' && c.args[0] === name) && /\$\{?[1@*]/.test(source(sh, r)) && r.stdout.includes(`Hello ${name}`) };
  } },
  { id: 'p-strip', after: 'strip-ext', make: d => {
    const names = d.some(WORDS, 4).sort();
    return { files: Object.fromEntries(names.map(n => [`${n}.log`, 'data\n'])), ask: `Print the names of all .log files in ${ROOM} without the path and without .log`,
      solve: `for f in ${ROOM}/*.log; do n=\${f##*/}; echo \${n%.log}; done`, check: (sh, r) => words(r.stdout).sort().join() === names.join() };
  } },
  { id: 'p-array', after: 'targets', make: d => {
    const list = d.some(WORDS, 3);
    return { files: {}, array: 'crew', ask: `Create an array called crew with the entries ${list.join(', ')} - in this order.`,
      solve: `crew=(${list.join(' ')})`, check: sh => Array.isArray(sh.arrays.crew) && sh.arrays.crew.join() === list.join() };
  } },
];

export class Game {
  constructor(saved) {
    this.s = Object.assign({ xp: 0, idx: 0, ach: [], cmds: 0, hints: 0, dirs: [], used: [], tips: true, tipSeen: {}, prac: {}, task: null }, saved);
    this.random = Math.random; // tests replace it
    this.cols = Infinity; // the UI sets the terminal width
    this.warned = null; // lost files already reported, see afterRun
    // The mission id wins over the position (older saves only have the position).
    if (typeof this.s.mid === 'string') {
      const i = MISSIONS.findIndex(m => m.id === this.s.mid);
      if (i >= 0) this.s.idx = i;
    } else if (this.s.mid === null) {
      this.s.idx = MISSIONS.length;
    }
    if (!Number.isInteger(this.s.idx) || this.s.idx < 0) this.s.idx = 0;
    this.s.idx = Math.min(this.s.idx, MISSIONS.length);
    this.s.mid = this.mission ? this.mission.id : null;
  }
  get mission() { return MISSIONS[this.s.idx] || null; }

  // ---- practice ----
  // The open practice task, rebuilt from the save, or null.
  get task() {
    const t = this.s.task, def = t && TASKS.find(x => x.id === t.id);
    return def && Number.isInteger(t.seed) ? { id: def.id, after: def.after, ...def.make(dice(t.seed)) } : null;
  }
  practised(id) { const p = this.s.prac; return p && Object.hasOwn(p, id) && Number.isInteger(p[id]) ? p[id] : 0; }
  // Starts a task from the finished missions, the least practised kinds first. False if there is none yet.
  startTask(sh) {
    const last = this.s.task?.id;
    this.stopTask(sh);
    let pool = TASKS.filter(t => MISSIONS.findIndex(m => m.id === t.after) < this.s.idx);
    if (!pool.length) return false;
    if (pool.length > 1) pool = pool.filter(t => t.id !== last);
    const least = Math.min(...pool.map(t => this.practised(t.id)));
    pool = pool.filter(t => this.practised(t.id) === least);
    this.s.task = { id: pool[Math.floor(this.random() * pool.length)].id, seed: Math.floor(this.random() * 0x7fffffff) };
    const t = this.task;
    const tmp = child(sh.fs.root, 'tmp');
    if (tmp?.t === 'd' && child(tmp, 'practice')) delete tmp.c.practice;
    plant(sh, ROOM, fileNode(null));
    for (const [name, d] of Object.entries(t.files)) plant(sh, `${ROOM}/${name}`, t.rootOnly ? fileNode(d, 0o600, 'root') : fileNode(d));
    if (t.proc) sh.procs = [...sh.procs.filter(p => p.pid !== t.proc.pid), t.proc];
    if (t.array) { delete sh.arrays[t.array]; delete sh.env[t.array]; }
    if (sh.cwd.startsWith(ROOM + '/')) sh.cwd = ROOM;
    return true;
  }
  stopTask(sh) {
    const t = this.task;
    if (t?.proc) sh.procs = sh.procs.filter(p => p.pid !== t.proc.pid);
    this.s.task = null;
  }
  taskText() {
    const t = this.task;
    return `${C.bcyan}┌─ PRACTICE${C.r} ${C.gray}· from mission: ${MISSIONS.find(m => m.id === t.after).title}${C.r}\n${framed(t.ask, this.cols)}` +
      `${C.bcyan}└─${C.r} ${C.yellow}+${PRACTICE_XP} XP${C.r} ${C.gray}· Hint: hint · Another task: practice skip · Quit: practice stop${C.r}\n`;
  }

  // Progress as a short code the player can keep (backup) and paste back (restore).
  // Only the game progress, not the filesystem: missions re-check the files when they need them.
  backupCode() {
    const { xp, mid, ach, cmds, hints, dirs, used, tips } = this.s;
    const json = JSON.stringify({ v: 1, xp, mid, ach, cmds, hints, dirs, used, tips });
    return 'HT1:' + btoa(String.fromCharCode(...new TextEncoder().encode(json)));
  }
  restoreCode(code) {
    const m = /^HT1:([A-Za-z0-9+/=]+)$/.exec(String(code).trim());
    if (!m) throw new Error('not a HackTerm backup code');
    let d;
    try {
      d = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(m[1]), c => c.charCodeAt(0))));
    } catch {
      throw new Error('the code is damaged');
    }
    if (!d || d.v !== 1 || typeof d !== 'object') throw new Error('unknown backup version');
    const int = (v, max) => (Number.isInteger(v) && v >= 0 ? Math.min(v, max) : 0);
    const strings = (a, max) => (Array.isArray(a) ? a.filter(x => typeof x === 'string' && x.length < 200).slice(0, max) : []);
    const ids = new Set(ACHIEVEMENTS.map(a => a.id));
    if (d.mid !== null && !MISSIONS.some(x => x.id === d.mid)) throw new Error('unknown mission in the code');
    const idx = d.mid === null ? MISSIONS.length : MISSIONS.findIndex(x => x.id === d.mid);
    Object.assign(this.s, {
      xp: int(d.xp, 1e6), mid: d.mid, idx,
      ach: strings(d.ach, 100).filter(a => ids.has(a)),
      cmds: int(d.cmds, 1e9), hints: int(d.hints, 1e9),
      dirs: strings(d.dirs, 500), used: strings(d.used, 500),
      tips: d.tips !== false,
    });
  }
  rank(xp = this.s.xp) {
    let i = 0;
    while (i + 1 < RANKS.length && xp >= RANKS[i + 1][0]) i++;
    const next = RANKS[i + 1]?.[0] ?? null;
    return { i, name: RANKS[i][1], min: RANKS[i][0], next, progress: next ? (xp - RANKS[i][0]) / (next - RANKS[i][0]) : 1 };
  }

  // Evaluate a finished command line; returns a list of events for the UI.
  afterRun(sh, run) {
    const events = [];
    const tip = this.tip(sh, run);
    // a=(x y) or > file runs no command, but can still be the solution.
    const bare = !run.cmds.length && !run.incomplete && run.code === 0 && /\S/.test(run.line ?? '');
    if (!run.cmds.length && !bare) return tip ? [tip] : events;
    const before = this.rank().i;
    this.s.cmds++;
    const played = bare || !run.cmds.every(c => META.has(c.name));
    const task = this.task;
    if (task && played) {
      let ok = false;
      try { ok = !!task.check(sh, run); } catch { ok = false; }
      if (ok) {
        this.s.prac = { ...this.s.prac, [task.id]: this.practised(task.id) + 1 };
        this.s.task = null;
        this.s.xp += PRACTICE_XP;
        events.push({ type: 'practice', xp: PRACTICE_XP });
      }
    }
    for (const c of run.cmds) if (c.code !== 127 && !this.s.used.includes(c.name)) this.s.used.push(c.name);
    if (!this.s.dirs.includes(sh.cwd)) this.s.dirs.push(sh.cwd);
    const m = this.mission;
    if (m && played) {
      let ok = false;
      try { ok = !!m.check(sh, run); } catch { ok = false; }
      if (ok) {
        this.s.xp += m.xp;
        this.s.idx++;
        this.s.mid = this.mission ? this.mission.id : null;
        events.push({ type: 'mission', mission: m, number: this.s.idx, next: this.mission });
      } else if (m.nudge && !task) {
        let text = null;
        try { text = m.nudge(sh, run); } catch { text = null; }
        if (text) events.push({ type: 'nudge', text });
      }
    }
    for (const a of ACHIEVEMENTS) {
      if (this.s.ach.includes(a.id)) continue;
      let ok = false;
      try { ok = !!a.test(this, sh, run); } catch { ok = false; }
      if (ok) { this.s.ach.push(a.id); this.s.xp += ACH_XP; events.push({ type: 'ach', ach: a, xp: ACH_XP }); }
    }
    // Say it once when something the mission needs is gone.
    const gone = lost(sh, this.mission), key = gone.length ? `${this.s.mid} ${gone.join()}` : null;
    if (key && key !== this.warned) {
      for (let i = events.length - 1; i >= 0; i--) if (events[i].type === 'nudge') events.splice(i, 1);
      events.push({ type: 'nudge', text: this.lostText(gone) });
    }
    this.warned = key;
    const after = this.rank();
    if (after.i > before) events.push({ type: 'rank', rank: after.name });
    if (tip && !events.some(e => ['mission', 'nudge', 'practice'].includes(e.type))) events.unshift(tip);
    return events;
  }

  // Learning mode: a tip for a typical mistake in this command line, if any.
  tip(sh, run) {
    if (!this.s.tips) return null;
    let t = null;
    try { t = tipFor(sh, run); } catch { t = null; }
    if (!t || (t.spoils && this.mission?.hint.includes(t.spoils))) return null;
    const seen = this.s.tipSeen;
    if (t.once) {
      const n = Object.hasOwn(seen, t.id) ? seen[t.id] : 0;
      if (n >= TIP_REPEAT) return null;
      seen[t.id] = n + 1;
    }
    return { type: 'tip', text: t.text };
  }

  lostText(gone) {
    const names = gone.map(p => (p === '$targets' ? 'the array targets' : p === '~' || p.startsWith('/') ? p : `~/${p}`)).join(' and ');
    return `The mission needs ${names}, but it is missing or broken. Put it back with: recover`;
  }

  // Text renderings (ANSI coloured) shared by commands and UI.
  missionText() {
    const m = this.mission;
    if (!m) return `${C.bgreen}All missions complete.${C.r} The system is yours - free play.\nTry: practice, help, man <command>, stats\n`;
    const n = String(this.s.idx + 1).padStart(2, '0');
    return `${C.bcyan}┌─ MISSION ${n}/${MISSIONS.length} · Chapter ${m.ch + 1}: ${CHAPTERS[m.ch]}${C.r}\n` +
      `${C.bcyan}│${C.r} ${C.b}${m.title}${C.r}\n${framed(m.brief, this.cols)}` +
      `${C.bcyan}└─${C.r} ${C.yellow}+${m.xp} XP${C.r} ${C.gray}· Hint: hint · Cheat sheet: cheat${C.r}\n`;
  }
  eventText(e) {
    if (e.type === 'mission') {
      return `\n${C.bgreen}✔ MISSION ${String(e.number).padStart(2, '0')} COMPLETE: ${e.mission.title}${C.r}  ${C.byellow}+${e.mission.xp} XP${C.r}\n` +
        (e.next && e.next.ch !== e.mission.ch ? `${C.bcyan}★ Chapter ${e.mission.ch + 1} "${CHAPTERS[e.mission.ch]}" mastered!${C.r} ${C.gray}Repeat it any time: practice${C.r}\n` : '') +
        (e.next?.intro ? `\n${C.byellow}${e.next.intro}${C.r}\n` : '') +
        '\n' + this.missionText();
    }
    if (e.type === 'practice') return `${C.bgreen}✔ SOLVED${C.r}  ${C.byellow}+${e.xp} XP${C.r}  ${C.gray}Next task: practice${C.r}\n`;
    if (e.type === 'ach') return `${C.byellow}🏆 ACHIEVEMENT: ${e.ach.name}${C.r} ${C.gray}- ${e.ach.desc}${C.r}  ${C.byellow}+${e.xp} XP${C.r}\n`;
    if (e.type === 'nudge') return `${C.yellow}» ${e.text}${C.r}\n`;
    if (e.type === 'tip') return `${C.cyan}💡 ${e.text}${C.r}\n`;
    if (e.type === 'rank') return `${C.bred}▲ RANK UP:${C.r} ${C.b}${e.rank.toUpperCase()}${C.r}\n`;
    return '';
  }
}

// ---- game commands ----

// Something the current mission needs is gone: say so below the mission or hint.
const lostNote = ctx => {
  const g = ctx.sh.game, gone = lost(ctx.sh, g.mission);
  if (gone.length) ctx.out(`${C.yellow}» ${g.lostText(gone)}${C.r}\n`);
};
commands.mission = ctx => { ctx.out(ctx.sh.game.missionText()); lostNote(ctx); };
commands.recover = ctx => {
  const gone = lost(ctx.sh, ctx.sh.game.mission);
  if (!gone.length) { ctx.out('Everything the mission needs is in place.\n'); return; }
  for (const p of gone) recover(ctx.sh, p);
  ctx.out(`${C.bgreen}Recovered.${C.r} Your other files are untouched.\n`);
};
MAN.recover = ['recover', 'Puts back files the current mission needs if you deleted or damaged them. A damaged file is kept as NAME.old, your progress stays.', ['recover'], 'Game'];

commands.practice = ctx => {
  const g = ctx.sh.game, a = ctx.args[0];
  if (a === 'stop') {
    ctx.out(g.task ? 'Practice ended. mission shows where you left off.\n' : 'No open practice task.\n');
    g.stopTask(ctx.sh);
    return;
  }
  if (a !== undefined && a !== 'skip') { ctx.err('usage: practice [skip|stop]\n'); return 2; }
  if ((a === 'skip' || !g.task) && !g.startTask(ctx.sh)) {
    ctx.out('Practice repeats what you have already learned. Finish the first few missions, then come back.\n');
    return;
  }
  ctx.out(g.taskText());
};
MAN.practice = ['practice [skip|stop]', `Short random tasks from the missions you have finished. Any solution counts. Uses the directory ${ROOM}, which is wiped for every task. skip: another task, stop: quit.`, ['practice', 'practice skip'], 'Game'];

commands.cheat = ctx => {
  const g = ctx.sh.game;
  const reached = g.mission ? g.mission.ch : CHAPTERS.length - 1;
  const a = ctx.args[0];
  let list = [...CHEATS.keys()].filter(i => i <= reached);
  if (a !== undefined) {
    const n = parseInt(a, 10);
    if (!(n >= 1 && n <= CHAPTERS.length)) { ctx.err(`usage: cheat [1-${CHAPTERS.length}]\n`); return 2; }
    if (n - 1 > reached) { ctx.out(`${C.gray}Chapter ${n} is still locked - keep playing!${C.r}\n`); return; }
    list = [n - 1];
  }
  let out = `${C.bcyan}CHEAT SHEET${C.r}${a === undefined ? ` ${C.gray}(cheat N shows only chapter N)${C.r}` : ''}\n`;
  for (const i of list) {
    out += `\n${C.bcyan}Chapter ${i + 1}: ${CHAPTERS[i]}${C.r}\n`;
    const w = Math.max(...CHEATS[i].map(([c]) => c.length));
    // Narrow screens (iPhone portrait): description on its own line instead of a second column.
    const narrow = ctx.sh.cols < w + 30;
    for (const [cmd, what] of CHEATS[i]) {
      out += narrow ? `  ${C.green}${cmd}${C.r}\n      ${C.gray}${what}${C.r}\n` : `  ${C.green}${cmd.padEnd(w)}${C.r}  ${what}\n`;
    }
  }
  if (a === undefined && reached < CHAPTERS.length - 1) out += `\n${C.gray}${CHAPTERS.length - 1 - reached} more chapters unlock as you get there.${C.r}\n`;
  ctx.out(out);
};
MAN.cheat = ['cheat [CHAPTER]', 'Cheat sheet: the key commands of every chapter you have reached so far.', ['cheat', 'cheat 3'], 'Game'];

commands.tips = ctx => {
  const g = ctx.sh.game, a = ctx.args[0];
  if (a === 'on') g.s.tips = true;
  else if (a === 'off') g.s.tips = false;
  else if (a === 'reset') g.s.tipSeen = {};
  else if (a !== undefined) { ctx.err('usage: tips [on|off|reset]\n'); return 2; }
  ctx.out(`Learning mode (tips on mistakes): ${g.s.tips ? 'ON' : 'OFF'}\n`);
};
MAN.tips = ['tips [on|off|reset]', 'Learning mode: typical mistakes (typos, Windows commands, missing permissions, wrong path ...) get a short tip. tips off turns it off, reset shows the general tips again.', ['tips', 'tips off'], 'Game'];
commands.hint = ctx => {
  const g = ctx.sh.game;
  const m = g.mission, task = g.task;
  if (task) {
    g.s.hints++;
    ctx.out(`${C.yellow}HINT:${C.r} ${task.solve}\n${C.gray}(for the practice task - practice stop returns to the missions)${C.r}\n`);
    return;
  }
  if (!m) { ctx.out('No open mission. practice gives you a random task.\n'); return; }
  g.s.hints++;
  ctx.out(`${C.yellow}HINT:${C.r} ${m.hint}\n`);
  if (m.ch > 0 && ctx.sh.cwd !== HOME) ctx.out(`${C.gray}You are in ${ctx.sh.cwd}. The paths in the missions start in your home directory: type cd first.${C.r}\n`);
  lostNote(ctx);
};
commands.missions = ctx => {
  const g = ctx.sh.game;
  let s = '';
  MISSIONS.forEach((m, i) => {
    if (i === 0 || MISSIONS[i - 1].ch !== m.ch) s += `\n${C.bcyan}Chapter ${m.ch + 1}: ${CHAPTERS[m.ch]}${C.r}\n`;
    const mark = i < g.s.idx ? `${C.green}[x]${C.r}` : i === g.s.idx ? `${C.byellow}[>]${C.r}` : `${C.gray}[ ]${C.r}`;
    const title = i <= g.s.idx ? m.title : `${C.gray}???${C.r}`;
    s += ` ${mark} ${String(i + 1).padStart(2, '0')} ${title}\n`;
  });
  ctx.out(s.slice(1));
};
commands.stats = ctx => {
  const g = ctx.sh.game;
  const r = g.rank();
  const bar = n => '█'.repeat(Math.round(n * 20)).padEnd(20, '░');
  let s = `${C.bcyan}OPERATOR PROFILE${C.r}\n`;
  s += ` Rank      ${C.b}${r.name}${C.r}\n`;
  s += ` XP        ${g.s.xp}${r.next ? ` / ${r.next}` : ''}\n`;
  s += ` Progress  ${C.green}${bar(r.progress)}${C.r}\n`;
  s += ` Missions  ${g.s.idx}/${MISSIONS.length}\n`;
  s += ` Commands  ${g.s.cmds} entered, ${g.s.used.length} different\n`;
  s += ` Practice  ${TASKS.reduce((n, t) => n + g.practised(t.id), 0)} tasks solved\n`;
  s += ` Hints     ${g.s.hints}\n\n${C.bcyan}ACHIEVEMENTS${C.r} ${g.s.ach.length}/${ACHIEVEMENTS.length}\n`;
  for (const a of ACHIEVEMENTS) {
    const got = g.s.ach.includes(a.id);
    s += got ? ` ${C.byellow}🏆 ${a.name}${C.r} - ${a.desc}\n` : ` ${C.gray}🔒 ???${C.r}\n`;
  }
  ctx.out(s);
};
commands.font = ctx => {
  const a = ctx.args[0];
  const names = { small: 12, medium: 14, large: 16 };
  if (a === undefined) { ctx.out('usage: font [small|medium|large|10-20|reset]  - text size of the terminal\n'); return 0; }
  const size = a === 'reset' ? null : Object.hasOwn(names, a) ? names[a] : /^\d+$/.test(a) ? +a : NaN;
  if (size !== null && !(size >= 10 && size <= 20)) { ctx.err('font: use small, medium, large, a size from 10 to 20, or reset\n'); return 2; }
  ctx.sh.request = { type: 'font', size };
};
MAN.font = ['font [small|medium|large|10-20|reset]', 'Changes the text size of the terminal. Smaller text fits more characters per line, so long output wraps less.', ['font small', 'font 13', 'font reset'], 'Game'];

commands.backup = ctx => {
  const code = ctx.sh.game.backupCode();
  ctx.out(`Your progress as a code. Keep it somewhere safe (notes, password manager):\n\n${code}\n\nTo restore: restore ${code.slice(0, 8)}...\n`);
  ctx.sh.request = { type: 'backup', code };
};
MAN.backup = ['backup', 'Prints your progress (missions, XP, achievements) as a code and copies it to the clipboard. restore CODE brings it back, e.g. on a new phone.', ['backup'], 'Game'];
commands.restore = ctx => {
  if (!ctx.args[0]) { ctx.err('usage: restore CODE   (get the code with: backup)\n'); return 2; }
  try {
    ctx.sh.game.restoreCode(ctx.args[0]);
  } catch (e) {
    ctx.err(`restore: ${e.message}\n`);
    return 1;
  }
  ctx.out(`${C.bgreen}Progress restored.${C.r}\n\n${ctx.sh.game.missionText()}`);
};
MAN.restore = ['restore CODE', 'Restores progress from a code made with backup. Your files stay as they are.', ['restore HT1:eyJ2Ijox...'], 'Game'];

commands.reset = ctx => {
  if (ctx.args[0] !== '--hard') {
    ctx.out('Resets the filesystem AND your progress. To confirm: reset --hard\n');
    return 1;
  }
  ctx.sh.request = { type: 'reset' };
};
