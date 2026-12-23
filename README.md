# HackTerm

Learn Linux/Unix commands on your iPhone in a simulated hacker terminal.
Pure HTML/CSS/JavaScript web app (PWA), no build step and no dependencies.

**Play it: <https://m0l0k0plv5.github.io/hackterm/>** - on an iPhone, tap Share → *Add to Home Screen*
for fullscreen, offline use and a save that Safari doesn't clear.

<img src="docs/iphone.png" alt="HackTerm on an iPhone: a completed mission and the cheat sheet" width="320">

## Features

- **Real shell semantics**: pipes `|`, redirections `> >> < 2> 2>&1 &>`, `&& || ;`,
  variables, `$(...)`, backticks, `$((...))`, globs `* ? [..]`, brace expansion `{a,b} {1..5}`,
  quoting, aliases, history `!!`, tab completion, scripts with `$1`, `./script.sh` and the execute bit.
- **Scripting**: `if/elif/else`, `for` (also `for ((i=0; i<3; i++))`), `while`, `until`, `case`, functions
  with `local`/`return`, `break`/`continue`, `read` (`while read ...; done < file`), here-documents `<<EOF`,
  here-strings `<<<`, process substitution `<(...)`, `[[ ... ]]`, `(( ... ))`, subshells `( ... )` and groups `{ ...; }`. Unfinished input
  continues on a `> ` prompt; runaway loops and recursion are stopped by a step, loop and time budget.
- **Parameter expansion & arrays**: `${v:-default}` `${v:=x}` `${v:?msg}` `${v:+x}`, `${f%.gz}` `${p##*/}`,
  `${v/old/new}` `${v:1:3}` `${v^^}` `${#v}` `${!ref}`; indexed arrays `a=(x y)`, `a+=(z)`, `"${a[@]}"`,
  `${#a[@]}`, `${!a[@]}`, `unset a[1]`, `a=([3]=x)`; associative arrays `declare -A m=([ssh]=22)`, `${m[$k]}`.
  Builtins `declare`/`typeset` (`-a -A -i -r -x -p -f`), `readonly`,
  `set -e -u -x -o pipefail` and `set --`, `printf -v`, `mapfile`/`readarray`, `read -a`, `getopts`,
  `trap` (`EXIT`, `ERR`, `INT` on Ctrl-C, `kill -USR1 $$`), `pushd`/`popd`/`dirs`, background jobs `cmd &` with `$!`, `jobs`, `wait`.
- **Simulated filesystem** with Unix permissions (rwx, owner/group), symlinks, `/etc`, `/var/log`,
  `/root` (root only), `/proc` ... Saved in `localStorage`.
- **~170 commands** with real options and real error messages: `ls cd cat grep sed awk find sort uniq
  cut tr wc head tail xargs tee diff tar chmod sudo ps kill base64 curl ping nano` and more.
  awk is a real little interpreter (arrays, `for`, `if`, `printf`, `BEGIN/END`, regex).
- **Text, hashes and archives**: `paste comm column fold shuf expr factor`, `md5sum sha1sum sha256sum`
  (with `-c`), `xxd hexdump`, `gzip gunzip zcat`, `grep -A/-B/-C`, `stat -c`, `umask`, `mktemp`, `chgrp`.
- **System and services**: `systemctl journalctl crontab pstree dmesg who w last lscpu lsblk mount time`.
  Stopping a service really removes its process and its listening port.
- **Simulated network toolbox**: `nmap nc host nslookup dig traceroute netstat ss lsof`. Nothing leaves
  the browser; the hosts, ports and sockets match the story (e.g. the miner's connection to darknode).
- **Gamification**: 43 missions in 7 chapters with a story (attacker in the logs, crypto miner,
  root flag, then scanning back, automating and locking the attacker out, finally a scripting toolkit), XP, 9 ranks, 14 achievements, `hint`, `stats`, `missions`.
- **Learning mode**: typical mistakes get a concrete tip right in the terminal: typos (`grpe` -> grep), Windows
  commands (`dir`, `ipconfig`), `cd` into a file, missing `./` or `chmod +x`, `x = 5`, `[-f x]`, misspelt paths,
  missing permissions. Generic tips stop after three showings; `tips off` turns it off. `cheat` shows a cheat sheet
  of every chapter reached so far.
- **Practice**: `practice` gives short random tasks from the missions already finished; any solution counts.
  `recover` puts back files the current mission needs if they were deleted or damaged.
- **Progress that survives**: the save is stored locally and the browser is asked to keep it. `backup` prints your
  progress as a short code (and copies it), `restore CODE` brings it back on another device. Missions are saved by id,
  so new missions can be added without breaking existing saves. Two open tabs share one save without overwriting each other.
- **Hacker look**: CRT scanlines, glow, boot sequence, `cmatrix`, themes (`theme amber|cyan|red|mono`),
  text size (`font small|medium|large|10-20`). Text wraps at word boundaries, and the logo adapts to narrow screens.
- **iPhone**: special-key bar (TAB, arrows, `| > ~ * $` ..., plus a `#+=` set with `${} [@] { } [ ] ( ) ; # % =` that wraps a selection in pairs), which also works in `nano`, keyboard-aware layout, safe areas,
  "Add to Home Screen" for fullscreen and offline use. The service worker serves the cached app first and updates it
  in the background, so it starts instantly even on a bad connection.
- **Screen readers**: only the output of each command is announced, not the boot sequence or old output.

## Run

```sh
python3 -m http.server 8765
# Mac:    http://localhost:8765
# iPhone: http://<Mac-IP>:8765  (same Wi-Fi)
```

Offline mode/service worker needs HTTPS (e.g. GitHub Pages); everything else also works over plain HTTP.

## Security

Everything runs inside the page. Commands are interpreted by the simulator; there is no `eval`,
no `new Function` and no network access. All terminal output is HTML-escaped, and a strict
Content-Security-Policy (`script-src 'self'`, no inline code) is set in `index.html`. Maps that are
indexed with user input (directory entries, variables, aliases, lookup tables) have no prototype,
so names like `__proto__` or `constructor` behave like any other name. Archives created by `tar`
are plain files the user can edit and are validated before extraction. Output sizes and recursion
are capped so that a command cannot freeze the tab. A pathological regular expression in `grep`/`sed`
can still make the own tab slow, as in any browser regex engine.

## Tests

```sh
node test/test.mjs            # shell, commands, security fixes, full playthrough of all missions
node test/missions.mjs        # accepted and rejected solutions per mission, recover, practice, tips
node test/shell-fidelity.mjs  # behaviour checked against real bash and GNU tools
```

## Structure

| File | Purpose |
| --- | --- |
| `js/vfs.js` | in-memory filesystem with permissions |
| `js/shell.js` | lexer, parser, expansion, pipelines, completion |
| `js/commands.js` | command implementations |
| `js/more.js` | additional commands: text, hashes, gzip, services, cron, network |
| `js/awk.js` | awk interpreter, also used for `$((...))` and `bc` |
| `js/world.js` | initial filesystem, processes, man pages |
| `js/game.js` | missions, XP, ranks, achievements |
| `js/app.js` | UI: rendering, input, nano editor, effects, storage |

## License

MIT, see [LICENSE](LICENSE).
