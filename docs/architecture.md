# Architecture

ezAI runs as three layers of processes. The split exists so the daemon can restart, for an update or after a crash, without losing a turn that is running. This page describes the processes, what a restart does, and where the limits are.

## Processes

```text
supervisor            ezai start: starts the daemon, starts it again, rolls back a failed update
└─ daemon             HTTP and WebSocket, the database, accounts, everything a client talks to
   ├─ session host    one process per code session: the engine (Claude Code, Codex, an ACP agent) and its turn
   ├─ session host
   └─ …
```

* The **supervisor** (`daemon/src/supervisor.ts`) is small and rarely changes. It restarts the daemon when the daemon asks for it (an update), when the daemon exits on its own (a crash), and goes back to the previous commit when a new daemon does not come up. It passes SIGINT and SIGTERM on to the daemon as they came.
* The **daemon** holds no engine. For a code session it starts a **session host** (`daemon/src/host/`) and talks to it over a unix socket in `~/.ezai/hosts/` (or a short folder under the temporary directory when that path is too long for a socket).
* A session host is started detached, so it does not end with the daemon. It numbers everything it reports (messages, tool calls, usage, the end of the turn) and keeps each event until the daemon has confirmed it.

One daemon runs per ezAI home. Before it opens the database a daemon takes `~/.ezai/daemon.lock`, a JSON file with its pid, its start time, a random id and the pid of its supervisor, and removes it when it stops. A second start on the same home, with or without the supervisor, exits with a message and a non-zero code and changes nothing. A lock whose process is gone (a crash, a kill) is taken over by the next start. The daemon holds the lock, not the supervisor, so a restart is the old daemon releasing it and the new one taking it.

Chat sessions run inside the daemon and have no tools that could be half done. A chat on Ollama or an API account is one streaming request per turn, with the whole history in it (`ollama-chat-runtime.ts`, `api-chat-runtime.ts`). A chat on a Claude subscription runs Claude Code through the Agent SDK with no tools, settings, MCP servers or skills, in `~/.ezai/chat`; that process stays in the daemon for 15 idle minutes like a code session's, so a daemon restart cuts its turn off and continues it on the same Claude session. ChatGPT and Google accounts have no chat: neither client can run a turn without tools.

Code sessions on API accounts use the engines that already exist: Anthropic-compatible endpoints run Claude Code with the account's base URL and key, OpenAI-compatible ones that speak the Responses API run Codex with a custom model provider in the account's own `CODEX_HOME/config.toml` (with `stream_idle_timeout_ms` at 30 minutes, since a server on your own hardware streams nothing while it reads a long prompt, and Codex's own 5 minutes would retry it from the start); those that only speak Chat Completions (`wireApi: 'chat'`) have no code sessions (`lib/capabilities.ts`). The key is in the environment of that session's engine only, which the host asks the daemon for on every turn.

Every code session's engine also starts ezAI's session tools (`daemon/src/sessions/session-tools-main.ts`) as an MCP server over stdio, wherever the engine runs. It is a client of the daemon like the web app, over the WebSocket with a token of that session ([protocol](protocol.md), section 4.14), so it works the same from a session host and survives a daemon restart, as long as the port stays the same.

`EZAI_SESSION_HOSTS=0` switches session hosts off: code sessions then run inside the daemon as well, and a restart cuts their turns off (see "When a turn is cut off").

## Starting at login

The Startup switch in Settings (or `ezai service install` on macOS) has the service manager run `ezai start`, the supervisor above. On macOS that is a launchd agent, `~/Library/LaunchAgents/nl.ezai.daemon.plist`, with `KeepAlive` for an exit other than 0. On Linux it is a systemd user unit, `~/.config/systemd/user/ezai.service`, with `WorkingDirectory` set to the ezAI folder, `ExecStart` the node and CLI the service code picks, `Environment=EZAI_SERVICE=systemd` (so the supervisor knows something starts it again and may exit with code 75 to get its own new code running; it exits 0 when it was stopped, which neither manager restarts), `Restart=on-failure`, and `KillMode=process`, which stops only the supervisor on a restart so session hosts live on; it is enabled with `systemctl --user enable` and not started at once. Switching it off only unregisters it, so a daemon running under it keeps running. With "Open the desktop app too" the supervisor opens the app after the first daemon of a login is ready, and not again after an update or a crash.

## On a busy computer

ezAI asks for little, so it has to keep answering when the agents' builds and tests take every core. A session host, and everything its engine starts, runs below the daemon and the app: on macOS in the utility class (`taskpolicy -c utility`), on Linux with a nice value of 5 (`lib/priority.ts`). The launchd agent has `ProcessType` `Interactive`, since launchd holds a job without it below every other program, and the desktop app it opens as well. `ezai start` adds it to the plist of an older version; launchd reads it at the next login, or at once with `ezai service install`.

The web app keeps the newest page of the last 40 sessions and updates it from the events (`web/core/session-cache.js`). Opening one draws that copy, and the answer of `sessions.get` only when it differs.

## Starting on a phone

From far away each of the app's many small files costs a round trip, and any of them can get lost. So the page for a remote browser names all modules the app starts with, and the browser asks for them at once and keeps them (`daemon/src/core/web-files.ts`). The script in `web/index.html` stands apart from the app: it shows the name of the app and a spinner before anything else is in, and when a file does not arrive, the app fails to start or the app is not there after 25 seconds, it waits until `/healthz` answers and loads the page again. After five times it says so and shows a button. A daemon that does not answer never costs the sign-in: the app keeps its token and keeps trying, a socket that does not open in 8 seconds is given up, and a page that comes back to the front checks at once whether its connection is still there.

## What survives what

| What happens | A running turn of a code session | A waiting approval |
| --- | --- | --- |
| Update with a restart, daemon crash, `kill -9` of the daemon, SIGTERM (launchd or systemd stopping or restarting the service) | goes on in its host; the next daemon picks it up | stays open; the next daemon asks it again |
| The daemon is away for a long time | goes on in its host, unless its unconfirmed output passes 128 MiB, which stops the turn; 30 minutes after the turn ends with no daemon, the host exits and leaves unconfirmed events in its spill file | stays open; the next daemon asks it again |
| The session host crashes or is killed, also by shutting the machine down | cut off: noted and continued at the next start | lost with the turn |
| An update changed the host protocol | the old host is stopped; the turn is noted and continued | lost with the turn |
| Stopping for good: Ctrl-C (SIGINT), `ezai stop` or `ezai service uninstall` (below) | ended: the hosts are stopped with the daemon | dropped |

A host that has nothing left to do (no turn, no engine process, no background task) exits after 10 seconds and is started again for the next message.

## Stopping for good

The supervisor passes the signal it gets on to the daemon: SIGINT stops it for good, SIGTERM leaves running turns in their hosts for the next daemon.

* Started in a terminal: Ctrl-C.
* Any way it was started: `ezai stop`. It sends SIGINT to the supervisor named in `daemon.lock` (to the daemon itself under `--foreground`) and waits until both are gone. The supervisor exits 0, so launchd and systemd do not start it again; with Startup on, ezAI starts at the next login. A service from before `ezai stop` restarts ezAI after any exit, so `ezai stop` refuses then: on macOS it asks launchd how the running job was loaded and says to run `ezai service install`, which loads the job again (writing the plist alone, as Startup off and on does, changes nothing until then); on Linux it reads the unit and says to turn Startup off and on, which reloads it.
* For good, also at the next login: on macOS `ezai service uninstall`, which sends the supervisor SIGINT and has launchd remove the job; on Linux `ezai stop`, then `systemctl --user disable ezai.service` (or Startup off in Settings).

`systemctl --user stop` and `launchctl bootout` send SIGTERM, as a restart does, so they leave running turns for the next daemon.

## Picking a host up again

The daemon keeps one row per host in the table `session_hosts`: its pid, its socket, its version, and the number of the last event that was applied.

1. A daemon that stops for a restart closes its connections and leaves the sessions `running` in the database.
2. The next daemon connects to every host in the table before it accepts clients, and says which event it applied last. The host sends everything after that again.
3. Each event is applied in one database transaction together with the new number in `session_hosts`. Clients are told after the commit, and the host gets the confirmation after that. An event that arrives twice is recognised by its number, so a message or a usage record is never stored twice, also when the daemon dies between two of these steps.
4. Requests the host was waiting for (an approval, the credentials of the account, the user's MCP servers with their secrets, a browser tool) are asked again under the same id and answered once.
5. Streaming text is not stored event by event. After a reconnect the host sends what the message has so far, and the daemon passes on the part its clients have not seen. A client that connects in the middle of a message gets the text up to that point with `sessions.get` and the rest as `session.delta` (see [protocol.md](protocol.md)).

Tasks and agent jobs follow their session: after a restart a task whose session is still at work is followed to its end, the others are recorded as "interrupted by daemon restart".

A host that was started by an older version keeps working until its session is idle. With the next message it is replaced by one of the current version.

## When a turn is cut off

A turn is cut off when its host is gone (crashed, killed, another protocol version), or when it ran inside the daemon (a chat, or a code session with session hosts switched off) and the daemon restarted.

1. If the host left a spill file (the events the daemon had not confirmed yet), those are applied first.
2. The session gets a system note: "ezAI restarted while this turn was running. The session continues where it was."
3. A new turn starts on the same provider session, so the engine has the whole conversation. A message that had no answer at all is sent again; otherwise the engine is asked to continue where it stopped.

A turn that is cut off again while it is being continued is not continued a second time: the session gets a second note and waits for the next message. This keeps a session that brings the daemon down from doing so in a loop.

## Going back to an earlier message

`sessions.undoTo` takes a conversation back to before a user message (see [protocol.md](protocol.md)). ezAI's history loses that message and what came after; Claude Code's transcript is not changed. Instead the session remembers a fork (`session_forks`): the last transcript entry before the message, and what ezAI took out. The live process, which has the whole conversation in memory, is closed, and the next turn starts Claude Code on the same session with `resumeSessionAt` at that entry (and `resumeDropsTurn` when one turn goes), so the turn starts from there. The fork is dropped once Claude Code answers on it. If Claude Code refuses it, the messages that were taken out come back and the next turn resumes the whole transcript. A fork that is still pending survives a daemon restart.

## Limits

* A chat on Ollama or an API account has no provider session: its new turn sends the stored history again, and the text that had streamed before the cut is not in it.
* What the engine was doing at the moment it was cut off may be half done (a command that was running, a file half written). The engine is told it was interrupted, not what completed.
* A message that is sent again after a cut-off turn is a new turn for the engine: rewinding to that message is not possible.
* Stopping ezAI for good (see [Stopping for good](#stopping-for-good)) ends running turns. They are not continued at the next start.
* Session hosts are per machine and per ezAI home; they do not survive a reboot.

## Files

| Path | What |
| --- | --- |
| `~/.ezai/daemon.lock` | pid, start time and a random id of the daemon that runs on this home, and the pid of its supervisor |
| `~/.ezai/desktop-opened` | when the supervisor of a login opened the desktop app; removed when it is stopped by a signal |
| `~/.ezai/hosts/*.sock` | the socket of a session host; in `$TMPDIR/ezh-<hash>/` (or `/tmp/ezh-<hash>/`) instead when the path is too long for a socket |
| `~/.ezai/hosts/*.outbox.ndjson` | the spill file of a host that stopped with unconfirmed events, next to its socket; read once by the next daemon and removed |
| `~/.ezai/chat/` | the folder Claude chats run in |
| `~/.ezai/tool-token.key` | the key the tokens of the session tools are made with; mode 600, replaced by `ezai token --rotate` |
| `~/.ezai/secrets.json` | the secret store on Linux, and on macOS with `EZAI_SECRETS=file`; mode 600 |
| `~/.ezai/<type>-<id>/` | the config dir of a ChatGPT, Google or API account; for Codex its `config.toml` |
| `~/.ezai/logs/hosts/<session>.log` | the log of the hosts of one session; removed with the session |
| `~/.ezai/open-*.html` | the page `ezai open` hands the browser, which redirects to the app with the token; removed after 10 seconds |
| `~/.ezai/images/` | the image engine (`engine/`), its models (`models/`) and the pictures made (`pictures/`) |
| `~/.agents/skills/` | the shared skills folder (`skills` in `EZAI_HOME` when that is set, or `EZAI_SKILLS_DIR`) |
| `~/.ezai/skills-staged/<name>` | a skill installed from skills.sh or GitHub that was never turned on; moved into the skills folder when it is |
