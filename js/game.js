// Gamification: missions, XP, ranks and achievements. DOM-free.
import { commands, C } from './commands.js';
import { ACCESS_CODE, MAN } from './world.js';
import { tipFor } from './tips.js';

const HOME = '/home/hacker';
const ran = (run, name) => run.cmds.some(c => c.name === name && c.code === 0);
const used = (run, name) => run.cmds.some(c => c.name === name);
const node = (sh, p) => sh.fs.tryLookup(p);
const isAllFlag = a => /^-\w*[aA]/.test(a) || a === '--all' || a === '--almost-all';
// True if an ls listing contains a dot entry other than "." and "..".
const showsHidden = out => out.split(/\s+/).some(w => /^\.[^.\s/]/.test(w) || /^\.\.[^\s/]/.test(w));

export const RANKS = [
  [0, 'Script Kiddie'], [150, 'Rookie'], [450, 'Operator'], [800, 'Sysadmin'],
  [1200, 'Hacker'], [1700, 'Elite'], [2000, 'Root'], [2600, 'Ghost'], [3300, 'Legend'],
];

export const CHAPTERS = ['Orientation', 'Files', 'Reading & Searching', 'Pipes & Redirection', 'Permissions & System', 'Automation & Defense', 'Script Pro'];

// Every mission has a fixed id: saves store the id, so missions can be inserted or reordered later.
export const MISSIONS = [
  // --- Chapter 1 ---
  { id: 'whoami', ch: 0, xp: 30, title: 'Who am I?',
    brief: 'You are logged in to a foreign system. First find out which user you are working as.',
    hint: 'Type: whoami', check: (sh, r) => ran(r, 'whoami') },
  { id: 'pwd', ch: 0, xp: 30, title: 'Get your bearings',
    brief: 'Every shell has a current directory. Show where you are right now (print working directory).',
    hint: 'Type: pwd', check: (sh, r) => ran(r, 'pwd') },
  { id: 'ls', ch: 0, xp: 30, title: 'Look around',
    brief: 'What is lying around here? List the contents of the current directory.',
    hint: 'Type: ls', check: (sh, r) => ran(r, 'ls') },
  { id: 'hidden', ch: 0, xp: 30, title: 'Hidden files',
    brief: 'Files whose names start with a dot are hidden. Your home directory has some - show ALL files, including the hidden ones.',
    hint: 'ls has the option -a (all). In your home directory: cd ~ and then ls -la',
    // Only counts if a hidden entry (other than . and ..) actually appeared in the output.
    check: (sh, r) => used(r, 'ls') && showsHidden(r.stdout),
    nudge: (sh, r) => (r.cmds.some(c => c.name === 'ls' && c.args.some(isAllFlag)) && !showsHidden(r.stdout)
      ? 'Right option! But there are no hidden files here. Go to your home with "cd ~" and try again there.' : null) },
  { id: 'readme', ch: 0, xp: 30, title: 'Read the briefing',
    brief: 'There is a readme.txt in your home directory. Print its contents.',
    hint: 'cat prints files: cat readme.txt', check: (sh, r) => r.stdout.includes('OPERATION NIGHTFALL') },
  { id: 'cd-documents', ch: 0, xp: 30, title: 'Change directory',
    brief: 'Change into the directory documents and look around there.',
    hint: 'cd documents', check: sh => sh.cwd === HOME + '/documents' },
  { id: 'cd-home', ch: 0, xp: 30, title: 'Back home',
    brief: 'Return to your home directory. There are several ways: "cd ..", "cd ~" or just "cd".',
    hint: 'cd without an argument always takes you home.', check: (sh, r) => used(r, 'cd') && sh.cwd === HOME },
  // --- Chapter 2 ---
  { id: 'mkdir-tools', ch: 1, xp: 50, title: 'Toolbox',
    brief: 'Create a new directory called tools in your home directory.',
    hint: 'mkdir tools', check: sh => node(sh, HOME + '/tools')?.t === 'd' },
  { id: 'touch-scan', ch: 1, xp: 50, title: 'Empty file',
    brief: 'Create an empty file scan.sh in the directory tools.',
    hint: 'touch tools/scan.sh', check: sh => node(sh, HOME + '/tools/scan.sh')?.t === 'f' },
  { id: 'first-script', ch: 1, xp: 50, title: 'First script',
    brief: 'Write a line into tools/scan.sh. With ">" you redirect the output of a command into a file.',
    hint: 'echo \'echo Scanning...\' > tools/scan.sh', check: sh => (node(sh, HOME + '/tools/scan.sh')?.d ?? '').trim().length > 0 },
  { id: 'copy', ch: 1, xp: 50, title: 'Backup copy',
    brief: 'Copy notes.txt to notes.bak (in your home directory).',
    hint: 'cp notes.txt notes.bak', check: sh => node(sh, HOME + '/notes.bak')?.t === 'f' },
  { id: 'rename', ch: 1, xp: 50, title: 'Rename',
    brief: 'Rename notes.bak to archive.txt. On Unix, renaming means moving.',
    hint: 'mv notes.bak archive.txt', check: sh => !!node(sh, HOME + '/archive.txt') && !node(sh, HOME + '/notes.bak') },
  { id: 'rm', ch: 1, xp: 50, title: 'Cover your tracks',
    brief: 'Delete archive.txt again. Careful: rm has no trash can.',
    hint: 'rm archive.txt', check: (sh, r) => used(r, 'rm') && !node(sh, HOME + '/archive.txt') && !node(sh, HOME + '/notes.bak') },
  // --- Chapter 3 ---
  { id: 'head', ch: 2, xp: 70, title: 'Headlines',
    brief: 'Logs can be huge. Show only the first 3 lines of logs/access.log.',
    hint: 'head -n 3 logs/access.log', check: (sh, r) => ran(r, 'head') },
  { id: 'tail', ch: 2, xp: 70, title: 'The end counts',
    brief: 'The newest entries are at the end. Show the last 3 lines of logs/auth.log.',
    hint: 'tail -n 3 logs/auth.log', check: (sh, r) => ran(r, 'tail') },
  { id: 'grep', ch: 2, xp: 70, title: 'Needle in a haystack',
    brief: 'Someone is trying passwords. Search logs/auth.log for all lines that contain "Failed".',
    hint: 'grep Failed logs/auth.log', check: (sh, r) => ran(r, 'grep') && r.stdout.includes('Failed password') },
  { id: 'wc', ch: 2, xp: 70, title: 'Count the lines',
    brief: 'How many lines does logs/auth.log have? Let the computer count them.',
    hint: 'wc -l logs/auth.log', check: (sh, r) => r.cmds.some(c => c.name === 'wc' && c.code === 0 && c.args.some(a => /^-\w*l/.test(a))) },
  { id: 'find-key', ch: 2, xp: 70, title: 'Key hunt',
    brief: 'Somewhere on the system there is a file ending in .key. Search the whole filesystem starting at /. You can hide error messages with 2>/dev/null.',
    hint: 'find / -name "*.key" 2>/dev/null', check: (sh, r) => used(r, 'find') && r.stdout.includes('master.key') },
  // --- Chapter 4 ---
  { id: 'pipe', ch: 3, xp: 100, title: 'The pipe',
    brief: 'With | the output of one command becomes the input of the next. Count the failed logins: filter with grep and count with wc.',
    hint: 'grep Failed logs/auth.log | wc -l', check: (sh, r) => used(r, 'grep') && used(r, 'wc') && r.stdout.trim() === '7' },
  { id: 'evidence', ch: 3, xp: 100, title: 'Secure the evidence',
    brief: 'Save all "Failed" lines from logs/auth.log to the file failed.txt in your home directory.',
    hint: 'grep Failed logs/auth.log > failed.txt', check: sh => (node(sh, HOME + '/failed.txt')?.d ?? '').includes('Failed password') },
  { id: 'top-ip', ch: 3, xp: 100, title: 'Who knocks loudest?',
    brief: 'Find out which IP shows up most often in logs/access.log. Cut out the first column (cut or awk), sort, count duplicates (uniq -c) and sort numerically.',
    hint: "cut -d' ' -f1 logs/access.log | sort | uniq -c | sort -nr",
    check: (sh, r) => used(r, 'sort') && used(r, 'uniq') && /\b5 10\.0\.0\.66/.test(r.stdout) },
  { id: 'base64', ch: 3, xp: 100, title: 'Encoded cargo',
    brief: 'downloads/payload.b64 holds a Base64-encoded message. Decode it.',
    hint: 'base64 -d downloads/payload.b64', check: (sh, r) => r.stdout.includes(ACCESS_CODE) },
  // --- Chapter 5 ---
  { id: 'chmod', ch: 4, xp: 150, title: 'Make it executable',
    brief: 'Your script tools/scan.sh is not allowed to run yet. Give it the execute permission and then start it with ./tools/scan.sh',
    hint: 'chmod +x tools/scan.sh   (if the file is missing: mkdir -p tools; echo "echo Scanning..." > tools/scan.sh)',
    check: sh => !!((node(sh, HOME + '/tools/scan.sh')?.m ?? 0) & 0o100) },
  { id: 'sudo', ch: 4, xp: 150, title: 'Superuser',
    brief: '/etc/shadow holds the password hashes and only root can read it. Try it normally first - then with sudo.',
    hint: 'sudo cat /etc/shadow', check: (sh, r) => used(r, 'sudo') && r.stdout.includes('root:$6$') },
  { id: 'kill-miner', ch: 4, xp: 150, title: 'The parasite',
    brief: 'The CPU is glowing: a crypto miner is running on the box. Find the process with ps aux (hint: | grep xmrig) and stop it by its PID.',
    hint: 'ps aux | grep xmrig   ->   kill 1337', check: sh => !sh.procs.some(p => p.pid === 1337) },
  { id: 'flag', ch: 4, xp: 300, title: 'Capture the Flag', finale: 'SYSTEM PWNED',
    brief: 'Grand finale: flag.txt is in /root. The directory belongs to root - by now you know what to do.',
    hint: 'sudo cat /root/flag.txt', check: (sh, r) => r.stdout.includes('FLAG{') },
  // --- Chapter 6: after root, secure the box and automate the work ---
  { id: 'ports', ch: 5, xp: 60, title: 'Open doors',
    intro: 'The flag is yours, the miner is dead. But darknode.local is still online - and the attacker knows the way in. Time to secure the system and automate your work.',
    brief: 'Which ports are listening on this system? Show all listening TCP and UDP ports.',
    hint: 'ss (or netstat) with -tulpn: t=TCP, u=UDP, l=listening, p=process, n=numeric. Try: ss -tulpn',
    check: (sh, r) => r.cmds.some(c => ['netstat', 'ss'].includes(c.name) && c.code === 0 && c.args.some(a => /^-\w*l/.test(a)))
      || r.cmds.some(c => c.name === 'nmap' && c.code === 0 && c.args.some(a => /^(localhost|box|127\.0\.[01]\.1)$/.test(a))) },
  { id: 'nmap', ch: 5, xp: 70, title: 'Counter-recon',
    brief: 'The attacker sits on darknode.local. Scan the machine and find out which services run there - including versions.',
    hint: 'nmap -sV darknode.local  (in real life: only scan systems you have permission to scan!)',
    check: (sh, r) => used(r, 'nmap') && /XMRig/.test(r.stdout) },
  { id: 'ping-loop', ch: 5, xp: 70, title: 'Roll call',
    brief: 'Use ONE for loop to check which machines answer: localhost, darknode.local and example.com - a single ping each.',
    hint: 'for h in localhost darknode.local example.com; do ping -c 1 $h; done',
    check: (sh, r) => used(r, 'for') && r.cmds.filter(c => c.name === 'ping').length >= 3,
    nudge: (sh, r) => (r.cmds.filter(c => c.name === 'ping').length && !used(r, 'for') ? 'Good ping - but do it with a for loop, all three at once.' : null) },
  { id: 'if-key', ch: 5, xp: 70, title: 'If, then',
    brief: 'The master key /var/backups/master.key is lying around in the open. Write an if statement that prints EXPOSED if the file exists, and SAFE otherwise.',
    hint: 'if [ -f /var/backups/master.key ]; then echo EXPOSED; else echo SAFE; fi',
    check: (sh, r) => used(r, 'if') && ['[', 'test', '[['].some(n => used(r, n)) && /EXPOSED|SAFE/.test(r.stdout) },
  { id: 'while-read', ch: 5, xp: 80, title: 'Line by line',
    brief: 'Read the failed logins from logs/auth.log with a while read loop and print ONLY the time of each one.',
    hint: 'grep Failed logs/auth.log | while read month day time rest; do echo $time; done',
    check: (sh, r) => used(r, 'while') && used(r, 'read') && /08:20:11/.test(r.stdout) && !/sshd|Failed/.test(r.stdout) },
  { id: 'portscan', ch: 5, xp: 80, title: 'Your own tool',
    brief: 'Build a function called portscan that runs nmap on its first argument ($1), and call it with darknode.local.',
    hint: 'portscan() { nmap "$1"; }; portscan darknode.local',
    check: (sh, r) => r.cmds.some(c => c.func && c.name === 'portscan' && c.code === 0) && r.cmds.some(c => c.name === 'nmap' && c.args.includes('darknode.local')) },
  { id: 'checksum', ch: 5, xp: 70, title: 'Fingerprint',
    brief: 'The attacker could tamper with your tools. Save the SHA-256 checksum of tools/scan.sh to tools.sha256 and then verify it with sha256sum -c.',
    hint: 'sha256sum tools/scan.sh > tools.sha256 && sha256sum -c tools.sha256',
    check: (sh, r) => r.cmds.some(c => c.name === 'sha256sum' && c.code === 0 && c.args.some(a => a === '-c' || a === '--check')) },
  { id: 'cron', ch: 5, xp: 80, title: 'Watchdog',
    brief: 'From now on your scan script should run by itself: set up a cron job that starts tools/scan.sh every 5 minutes.',
    hint: 'echo "*/5 * * * * $HOME/tools/scan.sh" > job.txt && crontab job.txt && crontab -l',
    check: sh => {
      const n = node(sh, '/var/spool/cron/crontabs/hacker');
      return !!n && n.d.split('\n').some(l => /^\s*\*\/5\s/.test(l) && /scan\.sh/.test(l));
    } },
  { id: 'stop-nginx', ch: 5, xp: 100, title: 'Shut the door', finale: 'SYSTEM SECURED',
    brief: 'The attacker came in through the web login (logs/access.log: "POST /login" with status 200). Stop the nginx web server and check that port 80 is no longer listening.',
    hint: 'sudo systemctl stop nginx && ss -tln',
    check: sh => !sh.procs.some(p => p.pid === 902) },
  // --- Chapter 7: parameter expansion, arrays and robust scripts ---
  { id: 'strip-ext', ch: 6, xp: 70, title: 'Trim the endings',
    intro: 'The box is locked down. But the next job is coming - and then every second counts. Time for a toolkit like the pros have: scripts that take names apart, work through lists and fail cleanly.\nTip: the #+= key in the bar below shows ${} [@] { } [ ] ( ) ; # % =.',
    brief: 'Pros don\'t retype file names, they trim them. For every file in logs/*.log print only the bare name - without "logs/" and without ".log". Use ${variable##pattern} and ${variable%pattern}.',
    hint: 'for f in logs/*.log; do n=${f##*/}; echo ${n%.log}; done   (## cuts the longest match from the front, % the shortest from the end)',
    check: (sh, r) => /\$\{\w+(%|#)/.test(r.line) && ['auth', 'access'].every(n => r.stdout.split(/\s+/).includes(n)) && !/\.log|logs\//.test(r.stdout),
    nudge: (sh, r) => (used(r, 'basename') && !/\$\{\w+(%|#)/.test(r.line) ? 'basename works too - but can you do it with just ${f##*/} and ${f%.log}?' : null) },
  { id: 'targets', ch: 6, xp: 70, title: 'Target list',
    brief: 'Instead of typing machines one by one, you put them in an array. Store localhost, darknode.local and example.com in the array targets and print how many entries it has.',
    hint: 'targets=(localhost darknode.local example.com); echo ${#targets[@]}',
    check: (sh, r) => {
      const items = (sh.arrays.targets || []).filter(v => v !== null && v !== undefined);
      return ['localhost', 'darknode.local', 'example.com'].every(h => items.includes(h))
        && /\$\{#targets\[[@*]\]\}/.test(r.line) && r.stdout.split(/\s+/).includes(String(items.length));
    } },
  { id: 'ssh-sweep', ch: 6, xp: 80, title: 'Full sweep',
    brief: 'Now use ONE loop over "${targets[@]}" to check on which targets port 22 (SSH) is open - with nc -zv.',
    hint: 'for t in "${targets[@]}"; do nc -zv $t 22; done',
    check: (sh, r) => used(r, 'for') && /\$\{targets\[[@*]\]\}/.test(r.line) && r.cmds.filter(c => c.name === 'nc' || c.name === 'nmap').length >= 3,
    nudge: (sh, r) => (used(r, 'nc') && !/\$\{targets\[[@*]\]\}/.test(r.line) ? 'Let the loop run over "${targets[@]}" instead of typing the machines.' : null) },
  { id: 'mapfile', ch: 6, xp: 80, title: 'All at once',
    brief: 'mapfile reads a whole file into an array, one line per element. Read logs/auth.log into the array lines and print how many lines there are and what the last one says.',
    hint: 'mapfile -t lines < logs/auth.log; echo ${#lines[@]}; echo "${lines[-1]}"',
    check: (sh, r) => {
      if (!used(r, 'mapfile') && !used(r, 'readarray')) return false;
      const f = node(sh, `${HOME}/logs/auth.log`);
      if (!f || f.t !== 'f') return false;
      const lines = f.d.split('\n').filter((l, i, a) => i < a.length - 1 || l);
      return r.stdout.split(/\s+/).includes(String(lines.length)) && r.stdout.includes(lines[lines.length - 1]);
    } },
  { id: 'getopts', ch: 6, xp: 90, title: 'Tool with options',
    brief: 'Real tools have options. Build a function scan that uses getopts to understand the option -p PORT and then runs nmap -p PORT on its target. Test it: scan -p 22 darknode.local',
    hint: 'scan() { local OPTIND p=80; while getopts "p:" o; do p=$OPTARG; done; shift $((OPTIND-1)); nmap -p $p "$1"; }; scan -p 22 darknode.local',
    check: (sh, r) => ran(r, 'getopts') && r.cmds.some(c => c.func && c.code === 0)
      && r.cmds.some(c => c.name === 'nmap' && c.args.includes('darknode.local') && c.args.some(a => /^(-p)?22$/.test(a))) },
  { id: 'trap', ch: 6, xp: 80, title: 'Leave no trace',
    brief: 'A clean script tidies up after itself, even when it aborts. Use bash -c to start a mini script that creates /tmp/trace and deletes it again on exit with trap ... EXIT.',
    hint: `bash -c "trap 'rm -f /tmp/trace; echo cleaned up' EXIT; touch /tmp/trace; ls /tmp"`,
    check: (sh, r) => {
      const t = r.cmds.findIndex(c => c.name === 'trap' && c.code === 0 && c.args.some(a => /^(EXIT|SIGEXIT|0)$/i.test(a)));
      if (t < 0 || !r.cmds.some((c, i) => i > t && c.name === 'rm' && c.code === 0)) return false;
      const touched = r.cmds.filter(c => c.name === 'touch').flatMap(c => c.args);
      return touched.every(a => !node(sh, a.startsWith('/') ? a : `${sh.cwd}/${a}`));
    } },
  { id: 'strict', ch: 6, xp: 80, title: 'Strict mode',
    brief: 'With set -euo pipefail a script stops at the first error instead of carrying on with garbage. Prove it: start bash -c with set -euo pipefail, use a variable that is not set and print something afterwards - that must not appear anymore.',
    hint: `bash -c 'set -euo pipefail; echo start; echo $NOTSET; echo NEVER'`,
    check: (sh, r) => {
      const flags = r.cmds.filter(c => c.name === 'set' && c.code === 0).flatMap(c => c.args);
      const has = ch => flags.some(a => new RegExp(`^-\\w*${ch}`).test(a));
      return has('e') && has('u') && flags.includes('pipefail') && r.cmds.some(c => (c.name === 'bash' || c.name === 'sh' || c.script) && c.code !== 0);
    },
    nudge: (sh, r) => (sh.opts.errexit && !r.cmds.some(c => c.name === 'bash' || c.script)
      ? "Careful: set -e now applies to your whole shell (turn it off: set +euo pipefail). For the mission: bash -c '...'" : null) },
  { id: 'report', ch: 6, xp: 120, title: 'The report', finale: 'MISSION ACCOMPLISHED',
    brief: 'Last job: write a report to report.txt (in your home directory). Line 1: "Targets: " and all entries of targets. Line 2: "Attacks: " and the number of Failed logins in logs/auth.log.',
    hint: '{ echo "Targets: ${targets[*]}"; echo "Attacks: $(grep -c Failed logs/auth.log)"; } > report.txt; cat report.txt',
    check: sh => {
      const f = node(sh, `${HOME}/report.txt`);
      if (!f || f.t !== 'f') return false;
      const log = node(sh, `${HOME}/logs/auth.log`);
      const n = log && log.t === 'f' ? log.d.split('\n').filter(l => l.includes('Failed')).length : null;
      const m = /Attacks:\s*(\d+)/.exec(f.d);
      return /Targets:.*darknode\.local/.test(f.d) && !!m && (n === null || +m[1] === n);
    } },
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
const META = new Set(['mission', 'hint', 'missions', 'stats', 'help', 'theme', 'reset', 'tips', 'cheat', 'backup', 'restore', 'font']);
const TIP_REPEAT = 3; // generic tips stop after this many showings

export class Game {
  constructor(saved) {
    this.s = Object.assign({ xp: 0, idx: 0, ach: [], cmds: 0, hints: 0, dirs: [], used: [], tips: true, tipSeen: {} }, saved);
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
    if (!run.cmds.length) return tip ? [tip] : events;
    const before = this.rank().i;
    this.s.cmds++;
    for (const c of run.cmds) if (c.code !== 127 && !this.s.used.includes(c.name)) this.s.used.push(c.name);
    if (!this.s.dirs.includes(sh.cwd)) this.s.dirs.push(sh.cwd);
    const m = this.mission;
    if (m && !run.cmds.every(c => META.has(c.name))) {
      let ok = false;
      try { ok = !!m.check(sh, run); } catch { ok = false; }
      if (ok) {
        this.s.xp += m.xp;
        this.s.idx++;
        this.s.mid = this.mission ? this.mission.id : null;
        events.push({ type: 'mission', mission: m, number: this.s.idx, next: this.mission });
      } else if (m.nudge) {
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
    const after = this.rank();
    if (after.i > before) events.push({ type: 'rank', rank: after.name });
    if (tip && !events.some(e => e.type === 'mission' || e.type === 'nudge')) events.unshift(tip);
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

  // Text renderings (ANSI coloured) shared by commands and UI.
  missionText() {
    const m = this.mission;
    if (!m) return `${C.bgreen}All missions complete.${C.r} The system is yours - free play.\nTry: help, man <command>, stats\n`;
    const n = String(this.s.idx + 1).padStart(2, '0');
    return `${C.bcyan}┌─ MISSION ${n}/${MISSIONS.length} · Chapter ${m.ch + 1}: ${CHAPTERS[m.ch]}${C.r}\n` +
      `${C.bcyan}│${C.r} ${C.b}${m.title}${C.r}\n${C.bcyan}│${C.r} ${m.brief}\n` +
      `${C.bcyan}└─${C.r} ${C.yellow}+${m.xp} XP${C.r} ${C.gray}· Hint: hint · Cheat sheet: cheat${C.r}\n`;
  }
  eventText(e) {
    if (e.type === 'mission') {
      return `\n${C.bgreen}✔ MISSION ${String(e.number).padStart(2, '0')} COMPLETE: ${e.mission.title}${C.r}  ${C.byellow}+${e.mission.xp} XP${C.r}\n` +
        (e.next && e.next.ch !== e.mission.ch ? `${C.bcyan}★ Chapter ${e.mission.ch + 1} "${CHAPTERS[e.mission.ch]}" mastered!${C.r}\n` : '') +
        (e.next?.intro ? `\n${C.byellow}${e.next.intro}${C.r}\n` : '') +
        '\n' + this.missionText();
    }
    if (e.type === 'ach') return `${C.byellow}🏆 ACHIEVEMENT: ${e.ach.name}${C.r} ${C.gray}- ${e.ach.desc}${C.r}  ${C.byellow}+${e.xp} XP${C.r}\n`;
    if (e.type === 'nudge') return `${C.yellow}» ${e.text}${C.r}\n`;
    if (e.type === 'tip') return `${C.cyan}💡 ${e.text}${C.r}\n`;
    if (e.type === 'rank') return `${C.bred}▲ RANK UP:${C.r} ${C.b}${e.rank.toUpperCase()}${C.r}\n`;
    return '';
  }
}

// ---- game commands ----

commands.mission = ctx => { ctx.out(ctx.sh.game.missionText()); };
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
  const m = g.mission;
  if (!m) { ctx.out('No open mission.\n'); return; }
  g.s.hints++;
  ctx.out(`${C.yellow}HINT:${C.r} ${m.hint}\n`);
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
