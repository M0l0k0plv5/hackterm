// Mission, practice and tip tests, run with: node test/missions.mjs
import { Shell } from '../js/shell.js';
import { Game, MISSIONS, TASKS } from '../js/game.js';

let pass = 0, fail = 0;
const plain = s => s.replace(/\x1b\[[\d;]*m/g, '');
function check(name, ok, info = '') {
  if (ok) pass++; else { fail++; console.log(`FAIL ${name}${info === '' ? '' : `\n  ${typeof info === 'string' ? info : JSON.stringify(info)}`}`); }
}
function mk(state = { idx: MISSIONS.length }) {
  const sh = new Shell();
  sh.game = new Game(state);
  sh.shown = '';
  sh.write = t => { sh.shown += plain(t); };
  return sh;
}
// Runs a line like the UI does. Returns the events and everything the player sees.
function play(sh, line) {
  sh.shown = '';
  const run = sh.run(line);
  const ev = sh.game.afterRun(sh, run);
  return { run, ev, out: sh.shown, says: ev.map(e => plain(sh.game.eventText(e))).join(''), solved: ev.some(e => e.type === 'mission') };
}
const at = id => ({ idx: MISSIONS.findIndex(m => m.id === id) });

// What earlier missions leave behind.
const LEFT = ["mkdir tools; echo 'echo Scanning...' > tools/scan.sh", 'targets=(localhost darknode.local example.com)'];
const PRE = { 'mkdir-tools': [], 'touch-scan': ['mkdir tools'], 'first-script': ['mkdir tools; touch tools/scan.sh'],
  rename: ['cp notes.txt notes.bak'], rm: ['cp notes.txt archive.txt'], targets: [] };

// --- every mission: what counts and what does not ---
const CASES = {
  whoami: { yes: ['whoami', 'id', 'id -un; whoami', 'echo $USER'], no: ['pwd', 'ls -l', 'sudo whoami', 'man whoami'] },
  pwd: { yes: ['pwd', 'cd /etc; pwd', 'echo $PWD'], no: ['ls', 'cd'] },
  ls: { yes: ['ls', 'ls -la', 'll', 'ls ~'], no: ['ls nope', 'pwd'] },
  hidden: { yes: ['ls -a', 'ls -la', 'ls -A', 'll', 'la', 'cd /; ls -a ~', 'ls --all'], no: ['ls', 'ls -l', 'cd logs; ls -la', 'echo .bashrc'] },
  readme: { yes: ['cat readme.txt', 'cat ~/readme.txt', 'cat ./readme.txt', 'less readme.txt', 'cd logs; cat ../readme.txt', 'head readme.txt'], no: ['ls readme.txt', 'cat notes.txt', 'wc readme.txt'] },
  'cd-documents': { yes: ['cd documents', 'cd documents/', 'cd ~/documents && ls', 'cd documents; ls; cd ..', 'pushd documents'], no: ['ls documents', 'cd logs', 'cd documentz'] },
  'cd-home': { pre: ['cd documents'], yes: ['cd', 'cd ..', 'cd ~', 'cd /home/hacker', 'cd $HOME', 'cd /etc; cd'], no: ['cd /', 'pwd', 'cd nope'] },
  'mkdir-tools': { yes: ['mkdir tools', 'mkdir -p ~/tools', 'cd logs; mkdir ../tools', 'mkdir tools/ && ls'], no: ['mkdir tool', 'touch tools', 'cd documents; mkdir tools'] },
  'touch-scan': { yes: ['touch tools/scan.sh', 'cd tools; touch scan.sh', '> tools/scan.sh', 'echo x > tools/scan.sh'], no: ['touch scan.sh', 'mkdir tools/scan.sh'] },
  'first-script': { yes: ["echo 'echo hi' > tools/scan.sh", 'cd tools; echo ls >> scan.sh', 'echo ls | tee tools/scan.sh', 'printf "ls\\n" > ~/tools/scan.sh'], no: ['echo > tools/scan.sh', 'cat tools/scan.sh', 'echo ls'] },
  copy: { yes: ['cp notes.txt notes.bak', 'cp ~/notes.txt ~/notes.bak', 'cat notes.txt > notes.bak', 'cp notes.{txt,bak}', 'cd documents; cp ../notes.txt ../notes.bak'], no: ['touch notes.bak', 'mv notes.txt notes.bak', 'cp readme.txt notes.bak', 'cp notes.txt documents/notes.bak'] },
  rename: { yes: ['mv notes.bak archive.txt', 'cp notes.bak archive.txt; rm notes.bak', 'mv ~/notes.bak ~/archive.txt'], no: ['cp notes.bak archive.txt', 'mv notes.bak archiv.txt', 'ls'] },
  rm: { yes: ['rm archive.txt', 'rm -f ~/archive.txt', 'rm a*.txt', 'find . -name archive.txt -delete', 'touch notes.bak; rm archive.txt'], no: ['rm notes.txt', 'mv archive.txt x', 'rm nope'] },
  head: { yes: ['head -n 3 logs/access.log', 'head -3 logs/access.log', 'cat logs/access.log | head -n3', 'cd logs; head -n 3 access.log', 'sed -n 1,3p logs/access.log', 'head -n 3 logs/*.log'], no: ['head readme.txt', 'head logs/access.log', 'head -n 3 logs/auth.log', 'cat logs/access.log', 'head -n 2 logs/access.log'] },
  tail: { yes: ['tail -n 3 logs/auth.log', 'tail -3 ~/logs/auth.log', 'cat logs/auth.log | tail -n 3'], no: ['tail notes.txt', 'tail logs/auth.log', 'tail -n 3 logs/access.log', 'head -n 3 logs/auth.log'] },
  grep: { yes: ['grep Failed logs/auth.log', 'grep -i failed logs/auth.log', 'grep -n "Failed" logs/auth.log', 'cat logs/auth.log | grep Failed', 'grep -r Failed logs', 'grep Failed logs/*', 'sudo grep Failed /var/log/auth.log', "awk '/Failed/' logs/auth.log"],
    no: ['grep password logs/auth.log', 'grep failed logs/auth.log', 'cat logs/auth.log', 'grep root logs/auth.log', 'grep -c Failed logs/auth.log', 'grep -v Accepted logs/auth.log'] },
  wc: { yes: ['wc -l logs/auth.log', 'wc -l < logs/auth.log', 'cat logs/auth.log | wc -l', 'wc logs/auth.log', 'wc -l logs/*', 'cd logs; wc -l auth.log', 'grep -c "" logs/auth.log', 'cat -n logs/auth.log'],
    no: ['ls | wc -l', 'wc -l notes.txt', 'wc -l logs/access.log', 'wc -c logs/auth.log', 'cat logs/auth.log', 'grep Failed logs/auth.log'] },
  'find-key': { yes: ['find / -name "*.key" 2>/dev/null', 'find / -name "*.key"', 'find / -name *.key', 'find / | grep key', 'sudo find / -name "*.key"', 'cd /; find . -iname "*.KEY"'], no: ['find . -name "*.key"', 'ls /var/backups', 'cat notes.txt'] },
  pipe: { yes: ['grep Failed logs/auth.log | wc -l', 'cat logs/auth.log | grep Failed | wc -l', 'echo "Count: $(grep Failed logs/auth.log | wc -l)"', 'grep -i failed logs/auth.log | wc'], no: ['grep -c Failed logs/auth.log', 'wc -l logs/auth.log', 'grep Accepted logs/auth.log | wc -l', 'ls | wc -l'] },
  evidence: { yes: ['grep Failed logs/auth.log > failed.txt', 'cat logs/auth.log | grep Failed | tee failed.txt', 'cd logs; grep Failed auth.log > ~/failed.txt', 'grep -n Failed logs/auth.log > failed.txt'], no: ['cp logs/auth.log failed.txt', 'grep Failed logs/auth.log', 'touch failed.txt', 'grep root logs/auth.log > failed.txt', 'cd logs; grep Failed auth.log > failed.txt'] },
  'top-ip': { yes: ["cut -d' ' -f1 logs/access.log | sort | uniq -c | sort -nr", "awk '{print $1}' logs/access.log | sort | uniq -c | sort -n | tail -1", "awk '{c[$1]++} END {for (k in c) print c[k], k}' logs/access.log | sort -nr", "cut -d' ' -f1 logs/access.log | sort | uniq -c | sort -nr | head -1 | awk '{print $2}'"],
    no: ["cut -d' ' -f1 logs/access.log | uniq -c", "cut -d' ' -f1 logs/access.log | sort", 'cat logs/access.log'] },
  base64: { yes: ['base64 -d downloads/payload.b64', 'cat downloads/payload.b64 | base64 --decode', 'cd downloads; base64 -d payload.b64 > x; cat x'], no: ['cat downloads/payload.b64', 'base64 downloads/payload.b64'] },
  chmod: { yes: ['chmod +x tools/scan.sh', 'chmod 755 tools/scan.sh', 'cd tools; chmod u+x scan.sh; ./scan.sh', 'sudo chmod +x tools/scan.sh'], no: ['chmod +x notes.txt', 'bash tools/scan.sh', './tools/scan.sh', 'chmod 644 tools/scan.sh'] },
  sudo: { yes: ['sudo cat /etc/shadow', 'sudo head -1 /etc/shadow', 'sudo grep hacker /etc/shadow', 'cd /etc; sudo cat shadow'], no: ['cat /etc/shadow', 'sudo cat /etc/passwd', 'sudo ls -l /etc/shadow'] },
  'kill-miner': { yes: ['kill 1337', 'kill -9 1337', 'pkill xmrig', 'killall xmrig', 'sudo kill 1337', 'kill $(pgrep xmrig)'], no: ['ps aux | grep xmrig', 'kill 2048', 'kill 811'] },
  flag: { yes: ['sudo cat /root/flag.txt', 'sudo grep FLAG /root/flag.txt', 'sudo cp /root/flag.txt x; sudo cat x'], no: ['echo FLAG{', 'cat /root/flag.txt', 'sudo ls /root', 'sudo cat /root/*'] },
  ports: { yes: ['ss -tulpn', 'ss -tuln', 'netstat -tulpen', 'netstat -an | grep LISTEN', 'ss -l', 'nmap localhost', 'sudo ss -tulpn'], no: ['ss -t', 'nmap darknode.local', 'ps aux', 'ls -l'] },
  nmap: { yes: ['nmap -sV darknode.local', 'nmap -sV 10.0.0.66', 'nmap -A darknode.local'], no: ['nmap darknode.local', 'nmap -sV localhost', 'curl darknode.local'] },
  'ping-loop': { yes: ['for h in localhost darknode.local example.com; do ping -c 1 $h; done', 'for h in localhost 10.0.0.66 example.com; do ping -c1 "$h" > /dev/null && echo $h up; done', 'for h in "${targets[@]}"; do ping -c 1 $h; done'],
    no: ['ping -c 1 localhost; ping -c 1 darknode.local; ping -c 1 example.com', 'for i in 1 2 3; do ping -c 1 localhost; done', 'for h in localhost example.com; do ping $h; done'] },
  'if-key': { yes: ['if [ -f /var/backups/master.key ]; then echo EXPOSED; else echo SAFE; fi', 'if [[ -e /var/backups/master.key ]]; then echo EXPOSED; else echo SAFE; fi', 'if test -f /var/backups/master.key; then echo EXPOSED; else echo SAFE; fi', 'cd /var/backups; if [ ! -f master.key ]; then echo SAFE; else echo EXPOSED; fi',
    'sudo rm /var/backups/master.key; if [ -f /var/backups/master.key ]; then echo EXPOSED; else echo SAFE; fi'],
    no: ['if [ -f master.key ]; then echo EXPOSED; else echo SAFE; fi', 'if [ -f nope ]; then echo EXPOSED; else echo SAFE; fi', 'echo EXPOSED', '[ -f /var/backups/master.key ] && echo EXPOSED'] },
  'while-read': { yes: ['grep Failed logs/auth.log | while read month day time rest; do echo $time; done', 'while read m d t r; do case $r in *Failed*) echo $t;; esac; done < logs/auth.log', 'cat logs/auth.log | grep Failed | while read -r _ _ t _; do echo "$t"; done'],
    no: ['while read m d t r; do echo $t; done < logs/auth.log', "grep Failed logs/auth.log | awk '{print $3}'", 'grep Failed logs/auth.log | while read l; do echo $l; done'] },
  portscan: { yes: ['portscan() { nmap "$1"; }; portscan darknode.local', 'function portscan { nmap -sV $1; }; portscan darknode.local'], no: ['portscan() { nmap "$1"; }', 'nmap darknode.local', 'portscan() { nmap $1; }; portscan localhost'] },
  checksum: { yes: ['sha256sum tools/scan.sh > tools.sha256 && sha256sum -c tools.sha256', 'cd tools; sha256sum scan.sh > ../tools.sha256; sha256sum --check ../tools.sha256'], no: ['sha256sum tools/scan.sh', 'sha256sum notes.txt > n; sha256sum -c n', 'sha256sum tools/scan.sh > t; echo x >> tools/scan.sh; sha256sum -c t'] },
  cron: { yes: ['echo "*/5 * * * * $HOME/tools/scan.sh" > job.txt && crontab job.txt', 'echo "*/5 * * * * ~/tools/scan.sh" | crontab -', 'echo "0,5,10,15,20,25,30,35,40,45,50,55 * * * * bash tools/scan.sh" | crontab -'],
    no: ['echo "*/5 1 * * * ~/tools/scan.sh" | crontab -', 'echo "5 * * * * ~/tools/scan.sh" | crontab -', 'echo "#*/5 * * * * ~/tools/scan.sh" | crontab -', 'echo "*/5 * * * * ~/tools/scan.sh" | sudo crontab -', 'crontab -l'] },
  'stop-nginx': { yes: ['sudo systemctl stop nginx && ss -tln', 'sudo service nginx stop', 'sudo kill 902', 'sudo killall nginx'], no: ['systemctl stop nginx', 'kill 902', 'sudo systemctl stop ssh', 'sudo systemctl restart nginx'] },
  'strip-ext': { yes: ['for f in logs/*.log; do n=${f##*/}; echo ${n%.log}; done', 'cd logs; for f in *.log; do echo ${f%.log}; done', "echo 'for f in logs/*.log; do n=${f##*/}; echo ${n%.*}; done' > s.sh; bash s.sh", 'for f in logs/*.log; do n=${f#logs/}; printf "%s " ${n%%.*}; done'], no: ['ls logs', 'for f in logs/*.log; do basename $f .log; done', 'for f in logs/*.log; do echo ${f%.log}; done'] },
  targets: { yes: ['targets=(localhost darknode.local example.com); echo ${#targets[@]}', 'declare -a targets=(example.com localhost darknode.local); echo "n=" ${#targets[*]}'], no: ['targets=(localhost darknode.local example.com)', 'targets=(localhost example.com); echo ${#targets[@]}', 'echo 3'] },
  'ssh-sweep': { yes: ['for t in "${targets[@]}"; do nc -zv $t 22; done', 'for i in ${!targets[@]}; do nc -z -v ${targets[$i]} 22; done', 'for t in ${targets[*]}; do nmap -p 22 $t; done'], no: ['for t in "${targets[@]}"; do nc -zv $t 80; done', 'for t in "${targets[@]}"; do nc -zv localhost 22; done', 'nc -zv localhost 22'] },
  mapfile: { yes: ['mapfile -t lines < logs/auth.log; echo ${#lines[@]}; echo "${lines[-1]}"', 'readarray -t l < logs/auth.log; echo "${#l[@]} ${l[-1]}"'], no: ['mapfile -t lines < logs/auth.log; echo "${lines[-1]}"', 'mapfile -t lines < logs/auth.log; echo ${#lines[@]}', 'wc -l logs/auth.log; tail -1 logs/auth.log'] },
  getopts: { yes: ['scan() { local OPTIND p=80; while getopts "p:" o; do p=$OPTARG; done; shift $((OPTIND-1)); nmap -p $p "$1"; }; scan -p 22 darknode.local'], no: ['scan() { nmap -p 22 darknode.local; }; scan -p 22 darknode.local', 'nmap -p 22 darknode.local'] },
  trap: { yes: [`bash -c "trap 'rm -f /tmp/trace; echo cleaned up' EXIT; touch /tmp/trace; ls /tmp"`, `bash -c "trap 'rm /tmp/trace' EXIT; echo x > /tmp/trace; false"`], no: [`bash -c "trap 'rm -f /tmp/trace' EXIT"`, 'touch /tmp/trace; rm /tmp/trace', `bash -c "trap 'echo bye' EXIT; touch /tmp/trace"`] },
  strict: { yes: [`bash -c 'set -euo pipefail; echo start; echo $NOTSET; echo NEVER'`, `bash -c 'set -o errexit -o nounset -o pipefail; echo $NOTSET; echo NEVER'`, `printf 'set -euo pipefail\\necho $NOPE\\necho NEVER\\n' > s.sh; bash s.sh`], no: [`bash -c 'set -euo pipefail; false; echo NEVER'`, `bash -c "set -euo pipefail; echo $NOTSET; echo NEVER"`, `bash -c 'set -u; echo $NOTSET'`] },
  report: { yes: ['{ echo "Targets: ${targets[*]}"; echo "Attacks: $(grep -c Failed logs/auth.log)"; } > report.txt', 'echo "Targets: ${targets[@]}" > report.txt; echo "Attacks: $(grep Failed logs/auth.log | wc -l)" >> report.txt'], no: ['echo "Targets: ${targets[*]}" > report.txt', 'printf "Targets: darknode.local\\nAttacks: 7\\n" > report.txt', 'printf "Targets: ${targets[*]}\\nAttacks: 8\\n" > report.txt', 'cat documents/report.txt'] },
};
check('a case for every mission', MISSIONS.every(m => CASES[m.id]?.yes.length && CASES[m.id].no.length), MISSIONS.filter(m => !CASES[m.id]).map(m => m.id));
const start = id => {
  const sh = mk(at(id));
  const early = MISSIONS.findIndex(m => m.id === id) < MISSIONS.findIndex(m => m.id === 'mkdir-tools');
  for (const line of CASES[id].pre ?? PRE[id] ?? (early ? [] : LEFT)) sh.run(line);
  return sh;
};
for (const [id, c] of Object.entries(CASES)) {
  const hint = MISSIONS.find(m => m.id === id).hint;
  for (const [list, want] of [[c.yes, true], [c.no, false]]) for (const line of list) {
    const r = play(start(id), line);
    check(`${id}: ${line}`, r.solved === want, `solved: ${r.solved}, output: ${JSON.stringify(r.out.slice(-300))}`);
  }
  check(`${id} is not solved by unrelated commands`, !['ls /etc', 'man man', 'date', 'echo hello', 'mission', 'hint'].some(l => id !== 'ls' && play(start(id), l).solved));
  check(`${id} has a hint`, typeof hint === 'string' && hint.length > 0);
}

// --- a changed log changes the expected answer, too ---
{
  const sh = start('pipe');
  sh.run('echo "Nov 12 14:00:00 box sshd[1]: Failed password for x" >> logs/auth.log');
  check('count follows the edited log', play(sh, 'grep Failed logs/auth.log | wc -l').solved);
}

// --- nudges ---
for (const [id, line, want] of [
  ['mkdir-tools', 'cd documents; mkdir tools', /belongs in your home directory/], ['mkdir-tools', 'touch tools', /it is a file/],
  ['grep', 'grep failed logs/auth.log', /case-sensitive/], ['grep', 'grep password logs/auth.log', /exactly the word Failed/],
  ['head', 'head readme.txt', /first 3 lines/], ['pipe', 'grep -c Failed logs/auth.log', /use a pipe/], ['nmap', 'nmap darknode.local', /-sV/],
  ['evidence', 'cp logs/auth.log failed.txt', /nothing else/], ['portscan', 'portscan() { nmap $1; }', /Now call it/],
  ['targets', 'targets=(localhost darknode.local example.com)', /how many entries/], ['cron', 'echo "5 * * * * ~/tools/scan.sh" | crontab -', /not every 5 minutes/],
  ['strict', 'bash -c "set -euo pipefail; echo $NOTSET; echo NEVER"', /single quotes/], ['flag', 'sudo cat /root/*', /expands the \*/],
]) {
  const r = play(start(id), line);
  check(`nudge ${id}: ${line}`, want.test(r.says), r.says);
}
check('no nudge for unrelated commands', !play((() => { const sh = start('copy'); sh.run('touch notes.bak'); return sh; })(), 'date').says);

// --- lost files: the game says so once, recover puts them back, then the hint works ---
const HINT = { ...Object.fromEntries(Object.entries(CASES).map(([id, c]) => [id, c.yes[0]])) };
for (const [id, line] of [
  ['hidden', 'rm .bashrc .secret .bash_history'], ['readme', 'rm readme.txt'], ['readme', 'echo x > readme.txt'], ['readme', 'chmod 000 readme.txt'],
  ['cd-documents', 'rm -r documents'], ['touch-scan', 'rm -r tools'], ['first-script', 'rm -r tools; touch tools'], ['copy', 'mv notes.txt notes.bak'],
  ['rename', 'rm notes.bak'], ['rm', 'mv archive.txt documents/'], ['head', 'rm -r logs'], ['tail', 'echo > logs/auth.log'], ['grep', 'mv logs old'],
  ['find-key', 'sudo rm /var/backups/master.key'], ['top-ip', 'rm logs/access.log'], ['base64', 'echo x > downloads/payload.b64'],
  ['chmod', 'rm tools/scan.sh'], ['sudo', 'sudo rm /etc/shadow'], ['flag', 'sudo rm -r /root'], ['checksum', 'rm -r tools'], ['ssh-sweep', 'unset targets'],
  ['mapfile', 'chmod 0 logs'], ['report', 'unset targets; rm logs/*'], ['mkdir-tools', 'sudo rm -rf /home/hacker'], ['wc', 'sudo rm -rf /home'],
]) {
  const sh = start(id);
  const first = play(sh, line), again = play(sh, 'true');
  check(`${id} reports: ${line}`, /Put it back with: recover/.test(first.says) && !/recover/.test(again.says), [first.says, again.says]);
  check(`${id} hint mentions recover`, /recover/.test(play(sh, 'hint').out) && /recover/.test(play(sh, 'mission').out));
  const rec = play(sh, 'recover');
  const after = play(sh, `cd; ${HINT[id]}`);
  check(`${id} can be solved after recover: ${line}`, /Recovered/.test(rec.out) && after.solved, [rec.out, after.out]);
}
{
  const sh = start('wc');
  const was = JSON.stringify(sh.fs.root);
  check('recover without a loss changes nothing', /in place/.test(play(sh, 'recover').out) && JSON.stringify(sh.fs.root) === was);
  play(sh, 'echo mine > logs/auth.log; echo keep > notes.txt; recover');
  check('recover keeps the damaged file and leaves others alone', /mine[\s\S]*keep/.test(play(sh, 'cat logs/auth.log.old notes.txt').out));
  const owner = play(sh, 'sudo rm -rf /root; ls -ld /root').out;
  const sh2 = start('flag');
  play(sh2, 'sudo rm -rf /root'); play(sh2, 'recover');
  check('recover restores owner and mode', /No such/.test(owner) && /^drwx------ \d+ root root/.test(play(sh2, 'ls -ld /root').out));
  // A backup restored on a new device has no player-made files.
  const code = start('chmod').game.backupCode(), fresh = mk({});
  play(fresh, `restore ${code}`);
  play(fresh, 'recover');
  check('mission is solvable after restore on a new device', play(fresh, 'chmod +x tools/scan.sh').solved);
}

// --- the shown hints work as typed ---
{
  const sh = mk({});
  const line = { whoami: 'whoami', pwd: 'pwd', ls: 'ls', hidden: 'ls -la', readme: 'cat readme.txt', 'find-key': null, chmod: 'chmod +x tools/scan.sh', 'kill-miner': 'kill 1337', ports: 'ss -tulpn', nmap: 'nmap -sV darknode.local', 'strip-ext': HINT['strip-ext'], 'cd-home': 'cd' };
  let ok = true;
  for (const m of MISSIONS) if (!play(sh, line[m.id] ?? m.hint).solved) { ok = false; console.log(`  hint of ${m.id} does not solve it`); break; }
  check('playthrough with the hints', ok && !sh.game.mission);
}

// --- practice ---
{
  check('task ids are unique and point to missions', new Set(TASKS.map(t => t.id)).size === TASKS.length && TASKS.every(t => MISSIONS.some(m => m.id === t.after)));
  let seed = 1;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  // Every kind of task with many seeds: open at the start, not solved by looking around, solved by its hint.
  for (const def of TASKS) {
    let bad = null;
    for (let i = 0; i < 40 && !bad; i++) {
      const sh = mk();
      sh.game.random = rnd;
      sh.game.s.prac = Object.fromEntries(TASKS.map(t => [t.id, t === def ? 0 : 1]));
      play(sh, 'practice');
      const task = sh.game.task;
      for (const line of ['true', 'x=1', 'ls -laR /tmp/practice', 'cd /tmp/practice', 'cat /tmp/practice/*', 'ps aux', 'echo 5']) {
        // cat really is the answer for the hidden word only when the name is given; for the rest it must not be enough.
        if (play(sh, line).ev.some(e => e.type === 'practice')) bad = `solved by ${line}: ${task.ask}`;
      }
      const hint = play(sh, 'hint').out;
      const r = play(sh, task.solve);
      if (!bad && (task.id !== def.id || !hint.includes(task.solve) || !r.ev.some(e => e.type === 'practice') || sh.game.task)) bad = `${task.ask}\n  ${task.solve}\n  ${r.out}`;
    }
    check(`practice ${def.id}`, !bad, bad ?? '');
  }
  // Only finished missions, all kinds before a repeat, XP and the counter.
  const early = mk({ idx: 2 });
  check('practice needs finished missions', /Finish the first few/.test(play(early, 'practice').out) && !early.game.task);
  const sh = mk({ ...at('grep'), xp: 0 });
  sh.game.random = rnd;
  const open = TASKS.filter(t => MISSIONS.findIndex(m => m.id === t.after) < sh.game.s.idx).map(t => t.id), seen = [];
  for (let i = 0; i < open.length; i++) { play(sh, 'practice'); seen.push(sh.game.task.id); play(sh, sh.game.task.solve); }
  check('every open kind comes up once', seen.sort().join() === open.sort().join(), seen);
  check('practice does not move the missions', sh.game.mission.id === 'grep');
  check('stats show the solved tasks', new RegExp(`Practice +${open.length} tasks`).test(play(sh, 'stats').out));
  // Save and reload in the middle of a task.
  play(sh, 'practice');
  const back = new Shell(JSON.parse(JSON.stringify(sh.serialize())));
  back.game = new Game(JSON.parse(JSON.stringify(sh.game.s)));
  back.shown = ''; back.write = t => { back.shown += plain(t); };
  check('a task survives a reload', back.game.task.ask === sh.game.task.ask && play(back, back.game.task.solve).ev.some(e => e.type === 'practice'));
  // skip changes the task, stop ends it; a process of a task does not stay behind.
  const s2 = mk();
  s2.game.random = rnd;
  play(s2, 'practice');
  const a = s2.game.task.id;
  play(s2, 'practice skip');
  check('practice skip', s2.game.task && s2.game.task.id !== a);
  s2.game.s.prac = Object.fromEntries(TASKS.map(t => [t.id, t.id === 'p-kill' ? 0 : 1]));
  s2.game.s.task = null;
  const procs = s2.procs.length;
  play(s2, 'practice');
  const more = s2.procs.length;
  play(s2, 'practice stop');
  check('practice stop', more === procs + 1 && s2.procs.length === procs && !s2.game.task && /mission/.test(s2.shown));
  check('practice usage', play(s2, 'practice x').run.code === 2);
  // A strange save must not break the game.
  for (const s of [{ task: { id: '__proto__', seed: 1 } }, { task: { id: 'p-rm', seed: 'x' } }, { task: 5, prac: null }, { prac: { 'p-rm': 'x' } }]) {
    const x = mk({ idx: MISSIONS.length, ...s });
    check(`odd save ${JSON.stringify(s)}`, /PRACTICE/.test(play(x, 'practice').out) && /tasks solved/.test(play(x, 'stats').out));
  }
  const old = mk({ idx: 20, mid: 'evidence', xp: 900, ach: [], cmds: 5, hints: 0, dirs: [], used: [] });
  check('an older save works', old.game.mission.id === 'evidence' && /PRACTICE/.test(play(old, 'practice').out));
}

// --- tips ---
for (const [line, want] of [
  ['constructor', /doesn't exist here/], ['x', /doesn't exist here/], ['x= 5', /x=5$/], ['logs', /cd logs/],
  ['cat notes', 'Did you mean notes.txt?'], ['cat lgs/auth.log', 'Did you mean logs/auth.log?'], ['cat ~/Logs/auth.log', 'Did you mean /home/hacker/logs/auth.log?'],
  ['cat auth.log', /here: logs\/auth\.log$/], ['cd logs; cat readme.txt', /here: ~\/readme\.txt$/], ['cat nope.xyz', /doesn't exist here/],
  ['touch s.sh; mkdir t; mv s.sh t; t/s.sh', /chmod \+x t\/s\.sh, then t\/s\.sh/], ['sudo echo x > /etc/motd', /sudo tee \/etc\/motd/],
  ['cd /root', /sudo ls \/root/], ['cat /etc/shadow', /sudo !!/], ['kill 811', /Put sudo in front/], ['systemctl stop nginx', /Put sudo in front/],
  ['mkdir a/b/c', /mkdir -p a\/b\/c$/], ['echo \u201chi\u201d', /curly quotes/], ['echo hi', null], ['A= 5; ls', /A=5;?$/],
]) {
  const tip = play(mk(), line).ev.find(e => e.type === 'tip')?.text ?? null;
  check(`tip for ${line}`, want === null ? tip === null : typeof want === 'string' ? tip === want : want.test(tip ?? ''), tip ?? 'no tip');
}
check('man find shows the backslash', play(mk(), 'man find').out.includes('{} \\;'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
