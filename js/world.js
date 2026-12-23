// Initial world: filesystem contents, process table, fake network and man pages.
import { now } from './vfs.js';

const T0 = now() - 3 * 86400;
const f = (d, m = 0o644, o = 'root', age = 0) => ({ t: 'f', d, m, o, g: o, mt: T0 + age });
const d = (c, m = 0o755, o = 'root', age = 0) => ({ t: 'd', c, m, o, g: o, mt: T0 + age });
const l = (to, o = 'root') => ({ t: 'l', to, m: 0o777, o, g: o, mt: T0 });
const h = (data, m = 0o644, age = 86400) => f(data, m, 'hacker', age);
const hd = (c, m = 0o755, age = 86400) => d(c, m, 'hacker', age);

export const ACCESS_CODE = '4815162342';
export const FLAG = 'FLAG{r00t_4cc3ss_gr4nt3d}';

const AUTH_LOG = `Nov 12 08:13:55 box sshd[811]: Accepted password for hacker from 192.168.1.10 port 50122 ssh2
Nov 12 08:20:11 box sshd[902]: Failed password for root from 10.0.0.66 port 41022 ssh2
Nov 12 08:20:14 box sshd[902]: Failed password for root from 10.0.0.66 port 41022 ssh2
Nov 12 08:20:19 box sshd[904]: Failed password for admin from 10.0.0.66 port 41030 ssh2
Nov 12 09:02:41 box sudo: hacker : TTY=pts/0 ; PWD=/home/hacker ; COMMAND=/usr/bin/apt update
Nov 12 09:45:03 box sshd[1004]: Failed password for invalid user oracle from 172.16.4.20 port 33810 ssh2
Nov 12 10:11:27 box sshd[1010]: Accepted publickey for hacker from 192.168.1.10 port 50340 ssh2
Nov 12 11:30:52 box sshd[1102]: Failed password for root from 10.0.0.66 port 41188 ssh2
Nov 12 11:30:55 box sshd[1102]: Failed password for root from 10.0.0.66 port 41188 ssh2
Nov 12 12:00:01 box CRON[1200]: pam_unix(cron:session): session opened for user root
Nov 12 13:37:00 box sshd[1337]: Failed password for hacker from 203.0.113.7 port 60001 ssh2
Nov 12 13:37:42 box sshd[1340]: Accepted password for hacker from 192.168.1.10 port 50911 ssh2
`;

const ACCESS_LOG = `192.168.1.10 - - [12/Nov/2026:08:14:02 +0100] "GET /index.html HTTP/1.1" 200 1043
10.0.0.66 - - [12/Nov/2026:08:19:40 +0100] "GET /admin HTTP/1.1" 403 199
10.0.0.66 - - [12/Nov/2026:08:19:44 +0100] "POST /login HTTP/1.1" 401 87
192.168.1.23 - - [12/Nov/2026:08:25:10 +0100] "GET /style.css HTTP/1.1" 200 5120
10.0.0.66 - - [12/Nov/2026:08:31:02 +0100] "POST /login HTTP/1.1" 401 87
172.16.4.20 - - [12/Nov/2026:09:44:51 +0100] "GET /robots.txt HTTP/1.1" 404 153
192.168.1.10 - - [12/Nov/2026:10:12:00 +0100] "GET /dashboard HTTP/1.1" 200 8841
10.0.0.66 - - [12/Nov/2026:11:30:40 +0100] "GET /.env HTTP/1.1" 404 153
192.168.1.23 - - [12/Nov/2026:11:58:13 +0100] "GET /index.html HTTP/1.1" 304 0
10.0.0.66 - - [12/Nov/2026:11:59:59 +0100] "POST /login HTTP/1.1" 200 412
203.0.113.7 - - [12/Nov/2026:13:36:48 +0100] "GET /wp-login.php HTTP/1.1" 404 153
192.168.1.10 - - [12/Nov/2026:13:38:05 +0100] "GET /logout HTTP/1.1" 302 0
`;

const README = `=== OPERATION NIGHTFALL ===

Welcome to the system, Operator.

This terminal behaves like a real Linux shell.
Everything you learn here works the same way on a
real server.

Key commands to get started:
  mission    show the current mission
  hint       get a hint for the mission
  help       overview of all commands
  man <cmd>  manual for a command
  practice   repeat what you have learned

Good luck. Trust no one. Read the logs.
`;

export function buildWorld() {
  const home = hd({
    '.bashrc': h(`# ~/.bashrc\nalias ll='ls -la'\nalias la='ls -A'\nexport EDITOR=nano\n`),
    '.bash_history': h('', 0o600),
    '.secret': h(`If you can read this, you understand 'ls -a'.\nHidden files start with a dot.\n`, 0o600),
    'readme.txt': h(README),
    'notes.txt': h(`TODO\n- check the logs in ~/logs\n- who is 10.0.0.66 ???\n- there is a *.key file somewhere on the system\n- /etc/shadow is readable by root only\n`),
    documents: hd({
      'todo.txt': h(`buy milk\npatch server\nchange password\ncheck backup\npatch server\n`),
      'contacts.csv': h(`name,alias,city\nTrinity,tr1n,Berlin\nNeo,the_one,Hamburg\nMorpheus,morph,Cologne\nCypher,cyph3r,Berlin\nTank,operator,Munich\n`),
      'report.txt': h(`Status report\n\nThe target server was accessed via SSH.\nMultiple failed logins were observed.\nThe attacker is probably using a wordlist.\nRecommendation: enable Fail2ban, disable root login.\n`),
    }),
    logs: hd({
      'auth.log': h(AUTH_LOG),
      'access.log': h(ACCESS_LOG),
    }),
    downloads: hd({
      'payload.b64': h(btoa(`ACCESS CODE: ${ACCESS_CODE}\n`) + '\n'),
      'words.txt': h(`banana\napple\ncherry\napple\nbanana\napple\ndate\n`),
      'numbers.txt': h(`42\n7\n1337\n100\n7\n9\n`),
    }),
  }, 0o755, 0);

  const root = d({
    bin: l('usr/bin'),
    sbin: l('usr/sbin'),
    boot: d({ 'vmlinuz-6.8.0-hackterm': f('\x7fELF', 0o600) }),
    dev: d({ null: f('', 0o666), zero: f('', 0o666), random: f('', 0o666), tty: f('', 0o666) }),
    etc: d({
      passwd: f(`root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nwww-data:x:33:33:www-data:/var/www:/usr/sbin/nologin\nsshd:x:105:65534::/run/sshd:/usr/sbin/nologin\nhacker:x:1000:1000:Operator:/home/hacker:/bin/bash\n`),
      shadow: f(`root:$6$nightfall$9aK2xQmW7vB1/:19700:0:99999:7:::\ndaemon:*:19700:0:99999:7:::\nhacker:$6$operator$Xk3mP0zL8rT5/:19700:0:99999:7:::\n`, 0o600),
      group: f(`root:x:0:\nsudo:x:27:hacker\nwww-data:x:33:\nhacker:x:1000:\n`),
      hostname: f('box\n'),
      hosts: f(`127.0.0.1\tlocalhost\n127.0.1.1\tbox\n10.0.0.66\tdarknode.local\n`),
      'os-release': f(`PRETTY_NAME="HackTerm Linux 1.0 (Nightfall)"\nNAME="HackTerm Linux"\nVERSION_ID="1.0"\nID=hackterm\nID_LIKE=debian\n`),
      motd: f(`Unauthorized access is strictly encouraged.\n`),
      sudoers: f(`root\tALL=(ALL:ALL) ALL\n%sudo\tALL=(ALL:ALL) NOPASSWD: ALL\n`, 0o440),
      ssh: d({ sshd_config: f(`Port 22\nPermitRootLogin yes\nPasswordAuthentication yes\n`) }),
      crontab: f(`# m h dom mon dow user command\n0 12 * * * root /usr/local/bin/backup.sh\n`),
    }),
    home: d({ hacker: home }),
    lib: l('usr/lib'),
    mnt: d({}),
    opt: d({}),
    proc: d({
      version: f('Linux version 6.8.0-hackterm (gcc 13.2.0) #1 SMP PREEMPT_DYNAMIC\n', 0o444),
      cpuinfo: f(`processor\t: 0\nmodel name\t: HackTerm Virtual CPU @ 3.20GHz\ncpu cores\t: 4\n`, 0o444),
      meminfo: f(`MemTotal:        8048576 kB\nMemFree:         5120000 kB\nMemAvailable:    6400000 kB\n`, 0o444),
    }, 0o555),
    root: d({
      'flag.txt': f(`${FLAG}\n\nCongratulations, Operator. You have reached root.\n`, 0o600),
      '.bash_history': f(`cat /var/backups/master.key\npasswd hacker\nrm -rf /tmp/*\n`, 0o600),
    }, 0o700),
    run: d({}),
    srv: d({}),
    tmp: d({ 'session.tmp': h('pid=2048\n') }, 0o777),
    usr: d({
      bin: d({}),
      sbin: d({}),
      lib: d({}),
      local: d({ bin: d({ 'backup.sh': f(`#!/bin/bash\n# nightly backup\ntar -czf /var/backups/home.tar.gz /home\n`, 0o755) }) }),
      share: d({ dict: d({ words: f(`access\nadmin\nbackdoor\ncipher\ndaemon\nexploit\nfirewall\nkernel\npassword\nroot\nshell\n`) }) }),
    }),
    var: d({
      backups: d({ 'master.key': f('KEY-7F3A-9C21-E0B4\n', 0o644) }),
      log: d({
        syslog: f(`Nov 12 08:00:01 box systemd[1]: Started Daily apt download activities.\nNov 12 08:13:55 box sshd[811]: Server listening on 0.0.0.0 port 22.\nNov 12 12:00:01 box CRON[1200]: (root) CMD (/usr/local/bin/backup.sh)\nNov 12 13:37:01 box kernel: [ 1337.000] xmrig[1337]: high CPU usage detected\n`, 0o640),
        'auth.log': f(AUTH_LOG, 0o640),
      }),
      www: d({ html: d({ 'index.html': f(`<html><body><h1>It works!</h1></body></html>\n`) }) }),
      tmp: d({}, 0o777),
    }),
  });
  return root;
}

export const initialProcs = () => [
  { pid: 1, user: 'root', cpu: 0.0, mem: 0.1, tty: '?', time: '0:02', cmd: '/sbin/init' },
  { pid: 2, user: 'root', cpu: 0.0, mem: 0.0, tty: '?', time: '0:00', cmd: '[kthreadd]' },
  { pid: 412, user: 'root', cpu: 0.0, mem: 0.3, tty: '?', time: '0:01', cmd: '/usr/sbin/cron -f' },
  { pid: 811, user: 'root', cpu: 0.1, mem: 0.4, tty: '?', time: '0:03', cmd: 'sshd: /usr/sbin/sshd -D' },
  { pid: 902, user: 'www-data', cpu: 0.2, mem: 1.1, tty: '?', time: '0:07', cmd: 'nginx: worker process' },
  { pid: 1337, user: 'hacker', cpu: 97.3, mem: 12.4, tty: '?', time: '133:37', cmd: './xmrig --donate-level 0 -o darknode.local:3333' },
  { pid: 2048, user: 'hacker', cpu: 0.0, mem: 0.2, tty: 'pts/0', time: '0:00', cmd: '-bash' },
];

export const HOSTS = {
  localhost: '127.0.0.1', box: '127.0.1.1', '127.0.0.1': '127.0.0.1', '127.0.1.1': '127.0.1.1',
  'darknode.local': '10.0.0.66', '10.0.0.66': '10.0.0.66',
  'example.com': '93.184.215.14', 'google.com': '142.250.185.78',
  '8.8.8.8': '8.8.8.8', '1.1.1.1': '1.1.1.1', 'kernel.org': '139.178.84.217',
};

export const SITES = {
  'example.com': `<!doctype html>\n<html>\n<head><title>Example Domain</title></head>\n<body>\n<h1>Example Domain</h1>\n<p>This domain is for use in illustrative examples in documents.</p>\n</body>\n</html>\n`,
  'darknode.local': `<html><body><pre>\n  D A R K N O D E\n  mining pool :3333 -- status: ONLINE\n  workers: 1 (box / pid 1337)\n</pre></body></html>\n`,
  localhost: `<html><body><h1>It works!</h1></body></html>\n`,
};

// Manual pages: name -> [synopsis, description, examples[], category]
export const MAN = {
  pwd: ['pwd', 'Shows the current working directory.', ['pwd'], 'Navigation'],
  cd: ['cd [DIR]', 'Changes the directory. No argument: go home. "cd -" jumps back.', ['cd documents', 'cd ..', 'cd ~', 'cd -'], 'Navigation'],
  ls: ['ls [OPTION]... [FILE]...', 'Lists directory contents. -l long, -a include hidden, -h readable sizes, -R recursive, -t by time.', ['ls -la', 'ls -lh /etc', 'ls *.txt'], 'Navigation'],
  tree: ['tree [-a] [-d] [-L N] [DIR]', 'Shows directories as a tree.', ['tree', 'tree -L 2 /etc'], 'Navigation'],
  cat: ['cat [-nbsA] [FILE]...', 'Prints files (or stdin). -n numbers the lines.', ['cat readme.txt', 'cat a.txt b.txt > c.txt'], 'Reading files'],
  head: ['head [-n N] [FILE]...', 'Shows the first N lines (default 10).', ['head -n 3 logs/access.log'], 'Reading files'],
  tail: ['tail [-n N] [FILE]...', 'Shows the last N lines. "-n +N" starts at line N.', ['tail -n 5 logs/auth.log'], 'Reading files'],
  less: ['less [FILE]', 'Views a file (no scrolling in the simulation).', ['less notes.txt'], 'Reading files'],
  nl: ['nl [FILE]', 'Numbers lines.', ['nl notes.txt'], 'Reading files'],
  tac: ['tac [FILE]', 'Like cat, but backwards (last line first).', ['tac notes.txt'], 'Reading files'],
  wc: ['wc [-lwmcL] [FILE]...', 'Counts lines (-l), words (-w), bytes (-c).', ['wc -l logs/auth.log', 'ls | wc -l'], 'Reading files'],
  file: ['file FILE...', 'Guesses the file type.', ['file readme.txt'], 'Reading files'],
  stat: ['stat FILE...', 'Shows metadata: size, permissions, owner, time.', ['stat notes.txt'], 'Reading files'],
  touch: ['touch FILE...', 'Creates empty files or updates the timestamp.', ['touch new.txt'], 'Managing files'],
  mkdir: ['mkdir [-p] DIR...', 'Creates directories. -p also creates missing parents.', ['mkdir tools', 'mkdir -p a/b/c'], 'Managing files'],
  rmdir: ['rmdir DIR...', 'Deletes empty directories.', ['rmdir old'], 'Managing files'],
  rm: ['rm [-rf] FILE...', 'Deletes files. -r recursive (directories), -f no prompts or errors. There is no trash can!', ['rm old.txt', 'rm -r dir'], 'Managing files'],
  cp: ['cp [-r] SRC... DEST', 'Copies files. -r for directories.', ['cp notes.txt notes.bak', 'cp -r logs backup'], 'Managing files'],
  mv: ['mv SRC... DEST', 'Moves or renames.', ['mv old.txt new.txt', 'mv *.log logs/'], 'Managing files'],
  ln: ['ln [-s] TARGET LINK', 'Creates links. -s for symbolic links.', ['ln -s logs/auth.log auth'], 'Managing files'],
  nano: ['nano FILE', 'Simple text editor.', ['nano notes.txt'], 'Managing files'],
  tar: ['tar -c|-x|-t [-v] [-z] -f ARCHIVE [FILE]...', 'Creates (-c), extracts (-x) or lists (-t) archives.', ['tar -czf logs.tar.gz logs', 'tar -tf logs.tar.gz', 'tar -xf logs.tar.gz'], 'Managing files'],
  echo: ['echo [-n] [-e] [TEXT]...', 'Prints text. -n no newline, -e interprets \\n, \\t.', ['echo Hello', 'echo "text" > file.txt', 'echo $HOME'], 'Text'],
  printf: ['printf FORMAT [ARG]...', 'Formatted output. The format repeats until all arguments are used.', ['printf "%s has %d points\\n" Neo 42', 'printf "%-8s|%5.2f\\n" pi 3.14159'], 'Text'],
  grep: ['grep [OPTION]... PATTERN [FILE]...', 'Finds lines that match a pattern.', ['grep Failed logs/auth.log', 'grep -ri password /etc', 'ps aux | grep ssh', "grep -oE '[0-9.]+' logs/access.log", 'grep -A 2 Accepted logs/auth.log'], 'Text'],
  sort: ['sort [OPTION]... [FILE]...', 'Sorts lines.', ['sort notes.txt', 'du -h logs | sort -rh', 'sort -t: -k3,3n /etc/passwd', 'sort -k1,1 -k9,9nr logs/access.log'], 'Text'],
  uniq: ['uniq [-cdui] [FILE]', 'Removes adjacent duplicates. Sort first!', ['sort notes.txt | uniq -c'], 'Text'],
  cut: ['cut -d SEP -f LIST [FILE]...', 'Cuts out columns. -d delimiter, -f fields, -c characters.', ["cut -d' ' -f1 logs/access.log", 'cut -d: -f1 /etc/passwd'], 'Text'],
  tr: ['tr [-dsc] SET1 [SET2]', 'Replaces or deletes characters from stdin.', ['echo hello | tr a-z A-Z', "tr -d '\\n' < notes.txt", "tr -s ' ' < notes.txt"], 'Text'],
  sed: ["sed [-nEi] [-e] 'SCRIPT' [FILE]...", 'Stream editor: changes text line by line.', ["sed 's/root/admin/g' /etc/passwd", "sed -n '2,4p' notes.txt", "sed '/^#/d' /etc/hosts", "sed -E 's/([0-9]+)/<\\1>/g' notes.txt", "sed -i.bak 's/a/b/' notes.txt"], 'Text'],
  awk: ["awk [-F SEP] 'PROGRAM' [FILE]", 'Column-based text processing. $1 = first field, NR = line number, NF = number of fields.', ["awk '{print $1}' logs/access.log", "awk -F: '{print $1, $3}' /etc/passwd", "awk '$9 == 404' logs/access.log"], 'Text'],
  rev: ['rev [FILE]', 'Reverses each line.', ['echo hello | rev'], 'Text'],
  tee: ['tee [-a] FILE...', 'Writes stdin to a file AND to stdout.', ['ls | tee list.txt'], 'Text'],
  xargs: ['xargs [OPTION]... [CMD]', 'Builds arguments for a command from stdin.', ['find . -name "*.bak" | xargs -r rm', 'ls | xargs -n 1 echo File:', 'ls | xargs -I {} echo "<{}>"', 'find . -name "*.log" -print0 | xargs -0 wc -l'], 'Text'],
  diff: ['diff [-uqriwB] FILE1 FILE2', 'Shows the differences between two files.', ['diff a.txt b.txt', 'diff -u a.txt b.txt', 'diff <(ls logs) <(ls documents)'], 'Text'],
  base64: ['base64 [-d] [FILE]', 'Encodes/decodes Base64.', ['echo secret | base64', 'base64 -d downloads/payload.b64'], 'Text'],
  seq: ['seq [FIRST [STEP]] LAST', 'Prints sequences of numbers.', ['seq 5', 'seq 2 2 10'], 'Text'],
  bc: ['bc', 'Calculator; reads expressions from stdin.', ['echo "6*7" | bc'], 'Text'],
  find: ['find [PATH]... [TEST]... [ACTION]', 'Searches for files in the directory tree.', ['find . -name "*.txt"', 'find / -name "*.key" 2>/dev/null', 'find . -type d', 'find . -type f -size +1k -exec ls -l {} +', 'find . -name "*.txt" -o -name "*.log"'], 'Searching'],
  which: ['which CMD...', 'Shows the path of a program.', ['which ls'], 'Searching'],
  type: ['type CMD...', 'Shows what a command is (alias, builtin, program).', ['type cd', 'type ll'], 'Searching'],
  chmod: ['chmod [-R] MODE FILE...', 'Changes permissions. Octal (755) or symbolic (u+x, go-w).', ['chmod +x script.sh', 'chmod 600 secret.txt'], 'Permissions'],
  chown: ['chown [-R] USER[:GROUP] FILE...', 'Changes the owner (root only).', ['sudo chown root file'], 'Permissions'],
  sudo: ['sudo CMD', 'Runs a command as root.', ['sudo cat /etc/shadow'], 'Permissions'],
  su: ['su [USER]', 'Switches user (locked in the simulation - use sudo).', [], 'Permissions'],
  whoami: ['whoami', 'Shows the current user name.', ['whoami'], 'System'],
  id: ['id', 'Shows user and group IDs.', ['id'], 'System'],
  hostname: ['hostname', 'Shows the machine name.', [], 'System'],
  uname: ['uname [-a]', 'Shows system information.', ['uname -a'], 'System'],
  date: ['date [-u] [-d TEXT] [-r FILE] [+FORMAT]', 'Shows the date and time.', ['date', 'date +%Y-%m-%d', 'date -d "3 days ago" +%A', 'date -d @0'], 'System'],
  cal: ['cal', 'Shows a calendar.', [], 'System'],
  uptime: ['uptime', 'Shows uptime and load.', [], 'System'],
  free: ['free [-h]', 'Shows memory usage.', ['free -h'], 'System'],
  df: ['df [-h]', 'Shows used disk space per filesystem.', ['df -h'], 'System'],
  du: ['du [-sh] [FILE]...', 'Shows the disk usage of directories.', ['du -sh *', 'du -h logs'], 'System'],
  ps: ['ps [aux]', 'Lists processes. "ps aux" shows all of them.', ['ps aux', 'ps aux | grep xmrig'], 'Processes'],
  top: ['top', 'Shows processes by CPU load (snapshot).', [], 'Processes'],
  kill: ['kill [-9] PID...', 'Ends processes by PID.', ['kill 1337', 'kill -9 1337'], 'Processes'],
  killall: ['killall NAME', 'Ends processes by name.', ['killall xmrig'], 'Processes'],
  sleep: ['sleep N', 'Waits N seconds (instant in the simulation).', [], 'Processes'],
  ping: ['ping [-c N] HOST', 'Checks whether a host is reachable.', ['ping -c 3 darknode.local'], 'Network'],
  curl: ['curl [-I] [-o FILE] URL', 'Fetches a URL.', ['curl example.com', 'curl -o page.html example.com'], 'Network'],
  wget: ['wget URL', 'Downloads a URL into a file.', ['wget example.com'], 'Network'],
  ip: ['ip a | ip r', 'Shows network interfaces and routes.', ['ip a'], 'Network'],
  ifconfig: ['ifconfig', 'Shows network interfaces (old).', [], 'Network'],
  ssh: ['ssh USER@HOST', 'Connects to a remote machine.', [], 'Network'],
  env: ['env', 'Shows environment variables.', ['env | grep HOME'], 'Shell'],
  export: ['export NAME=VALUE', 'Sets an environment variable.', ['export TARGET=10.0.0.66', 'echo $TARGET'], 'Shell'],
  unset: ['unset NAME', 'Deletes a variable.', [], 'Shell'],
  alias: ["alias NAME='CMD'", 'Defines shortcuts. No argument: show all.', ["alias ll='ls -la'"], 'Shell'],
  unalias: ['unalias NAME', 'Removes an alias.', [], 'Shell'],
  history: ['history [-c]', 'Shows the command history. "!!" repeats the last command.', ['history | tail'], 'Shell'],
  clear: ['clear', 'Clears the screen (also Ctrl+L).', [], 'Shell'],
  man: ['man CMD', 'Shows the manual for a command.', ['man grep'], 'Shell'],
  help: ['help', 'Overview of all commands.', [], 'Shell'],
  bash: ['bash SCRIPT', 'Runs a shell script.', ['bash tools/scan.sh'], 'Shell'],
  source: ['source FILE', 'Runs a script in the current shell.', ['source ~/.bashrc'], 'Shell'],
  test: ['test EXPR  or  [ EXPR ]', 'Checks conditions. The spaces inside [ ] are required.', ['[ -f notes.txt ] && echo found', '[ 3 -gt 2 ] && echo yes'], 'Shell'],
  basename: ['basename PATH [SUFFIX]', 'Strips the directory part.', ['basename /etc/passwd'], 'Shell'],
  dirname: ['dirname PATH', 'Strips the file name.', ['dirname /etc/passwd'], 'Shell'],
  realpath: ['realpath PATH', 'Shows the absolute path.', ['realpath ../x'], 'Shell'],
  mission: ['mission', 'Shows the current mission.', [], 'Game'],
  hint: ['hint', 'Gives a hint for the current mission or practice task.', [], 'Game'],
  missions: ['missions', 'List of all missions and chapters.', [], 'Game'],
  stats: ['stats', 'Rank, XP and achievements.', [], 'Game'],
  theme: ['theme [green|amber|cyan|red|mono]', 'Changes the color scheme.', ['theme amber'], 'Game'],
  reset: ['reset --hard', 'Fully resets the filesystem and game progress.', [], 'Game'],
  neofetch: ['neofetch', 'System info with logo.', [], 'Game'],
  cmatrix: ['cmatrix', 'Follow the white rabbit.', [], 'Game'],
};

// Lookup tables are indexed with user input (host names, command names), so they must
// not inherit keys like "constructor" or "__proto__" from Object.prototype.
// OPTIONS section of the man pages: [option, meaning]. Kept short for narrow screens.
const OPTIONS = {
  ls: [['-l', 'long format'], ['-a', 'include hidden files'], ['-A', 'same, without . and ..'], ['-h', 'readable sizes (with -l)'], ['-t', 'newest first'],
    ['-S', 'largest first'], ['-r', 'reverse the order'], ['-R', 'include subdirectories'], ['-d', 'the directory itself'], ['-1', 'one name per line'], ['-F', 'mark directories with /'], ['-i', 'show inode numbers']],
  cat: [['-n', 'number all lines'], ['-b', 'number non-empty lines'], ['-s', 'squeeze empty lines'], ['-A', 'show tabs and line ends']],
  wc: [['-l', 'lines'], ['-w', 'words'], ['-c', 'bytes'], ['-m', 'characters'], ['-L', 'length of the longest line']],
  grep: [['-i', 'ignore case'], ['-v', 'lines that do NOT match'], ['-n', 'line numbers'], ['-c', 'count the lines'], ['-o', 'only the matching part'], ['-w', 'whole words'], ['-x', 'whole lines'],
    ['-E', 'extended regex: + ? | ( )'], ['-F', 'plain text, no regex'], ['-r', 'search directories'], ['-l', 'only file names'], ['-L', 'files without a match'], ['-q', 'no output, exit code only'],
    ['-m N', 'stop after N lines'], ['-A N', 'N lines after the match'], ['-B N', 'N lines before'], ['-C N', 'N lines around'], ['-e PAT', 'several patterns'], ['-f FILE', 'patterns from a file'], ['--include=GLOB', 'only these files (with -r)']],
  sort: [['-n', 'by number'], ['-r', 'reverse'], ['-u', 'no duplicates'], ['-h', 'sizes like 2K, 1M'], ['-V', 'version numbers'], ['-M', 'month names'], ['-f', 'ignore case'], ['-t SEP', 'field separator'],
    ['-k N', 'from field N to the end'], ['-k N,N', 'only field N'], ['-k N,Nnr', 'field N, by number, reversed'], ['-s', 'keep the order of equal lines'], ['-c', 'only check if sorted'], ['-o FILE', 'write to FILE']],
  uniq: [['-c', 'count'], ['-d', 'only duplicates'], ['-u', 'only unique lines'], ['-i', 'ignore case'], ['-f N', 'skip N fields']],
  tr: [['-d', 'delete characters'], ['-s', 'squeeze repeats'], ['-c', 'all characters NOT in SET1'], ['[:digit:]', 'classes, also [:alpha:] [:upper:] [:lower:] [:space:]']],
  sed: [['-n', 'print only with p'], ['-E', 'extended regex: + ? | ( )'], ['-i', 'change the file itself'], ['-i.bak', 'same, keeps a copy'], ['-e SCRIPT', 'several scripts'],
    ['s/A/B/', 'replace the first A per line'], ['s/A/B/g', 'replace all'], ['s/A/B/I', 'ignore case'], ['& \\1', 'the match, the 1st group'], ['d  p  q', 'delete, print, quit'],
    ['a i c TEXT', 'add after, before, replace'], ['y/abc/xyz/', 'swap characters'], ['3d  $d', 'line 3, the last line'], ['2,4p', 'lines 2 to 4'], ['/RE/d', 'matching lines'], ['/RE/!d', 'all others']],
  xargs: [['-n N', 'N arguments per call'], ['-I {}', 'put each line where {} is'], ['-0', 'input from find -print0'], ['-d SEP', 'input separator'], ['-r', 'do nothing without input'], ['-t', 'show each command']],
  diff: [['-u', 'unified format, as in git'], ['-q', 'only say if they differ'], ['-r', 'compare directories'], ['-i', 'ignore case'], ['-w', 'ignore spaces'], ['-B', 'ignore empty lines']],
  find: [['-name PAT', 'name, quote the pattern!'], ['-iname PAT', 'same, ignore case'], ['-path PAT', 'whole path'], ['-type f|d|l', 'file, directory, link'], ['-size +1k', 'larger than 1k (- smaller)'],
    ['-mtime -1', 'changed in the last day'], ['-mmin -5', 'in the last 5 minutes'], ['-newer FILE', 'changed after FILE'], ['-user NAME', 'owner'], ['-perm 644', 'permissions'], ['-empty', 'empty files, directories'],
    ['-maxdepth N', 'levels to go down'], ['! TEST', 'not'], ['T1 -o T2', 'or'], ['-print0', 'output for xargs -0'], ['-printf FMT', 'own format: %p %f %s %m'], ['-delete', 'delete the matches'],
    ['-exec CMD {} \\;', 'run CMD once per file'], ['-exec CMD {} +', 'once for all files']],
  date: [['-d TEXT', 'another date: tomorrow, "3 days ago", 2026-12-24'], ['-d @SEC', 'from Unix seconds'], ['-r FILE', 'when FILE was changed'], ['-u', 'UTC'], ['-I', 'short for +%Y-%m-%d'],
    ['%Y %m %d', 'year, month, day'], ['%H %M %S', 'hour, minute, second'], ['%F  %T', 'date, time'], ['%A %B', 'weekday, month name'], ['%s', 'Unix seconds'], ['%j  %V', 'day, week of the year']],
  printf: [['%s', 'text'], ['%d', 'whole number'], ['%.2f', '2 decimal places'], ['%x', 'hexadecimal'], ['%5s', 'at least 5 wide'], ['%-5s', 'same, left-aligned'], ['%05d', 'filled with zeros'], ['%q', 'quoted for the shell'], ['%%', 'a percent sign'], ['\\n  \\t', 'new line, tab']],
  test: [['-f -d -e', 'file, directory, exists'], ['-s', 'not empty'], ['-r -w -x', 'readable, writable, executable'], ['-L', 'symbolic link'], ['-z -n', 'text is empty, not empty'], ['=  !=', 'compare text'],
    ['-eq -ne', 'numbers: equal, not equal'], ['-lt -le', 'less, less or equal'], ['-gt -ge', 'greater, greater or equal'], ['-nt -ot', 'file is newer, older'], ['!', 'not']],
};
for (const [name, list] of Object.entries(OPTIONS)) MAN[name][4] = list;
for (const table of [HOSTS, SITES, MAN]) Object.setPrototypeOf(table, null);
