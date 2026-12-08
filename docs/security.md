# Security model

ezAI is a local tool for one user. It listens on loopback only unless you change that, and it sends no telemetry.

## Network

* The daemon binds to `127.0.0.1` only (`config.bind`). Binding to anything but loopback (`127.0.0.1`, `::1`, `localhost`) takes two deliberate steps: changing `bind` in the config and starting with `ezai start --i-know`. Without the flag the daemon refuses to start; with it, it prints a warning. The main token grants full control, including file access and sessions that run tools on your machine, so a tunnel or reverse proxy in front of the daemon exposes all of that.
* The HTTP server serves three things, none of which need the token: the static files of the web app in `web/`, `/healthz` (version and protocol number), and `GET /preview/<token>/<path>`. A preview URL exists only after an authenticated client asked for one with `files.preview`: the token is 12 random bytes, kept in memory, and whoever has the URL can read what it covers without signing in. For an HTML page that is the folder of the page (which lies inside `fileRoots`), so its styles and pictures load, minus hidden files and folders (names starting with a dot, such as `.env` and `.git`); for anything else it is that one file. A token stops working one hour after its last use and at most 24 hours after it was made, and when the daemon stops. Files over 64 MB are refused. Previews are sent with `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals; frame-ancestors 'none'`: the page may run its own scripts, but without `allow-same-origin` it runs in an opaque origin and cannot reach the app's storage or the daemon. All other functionality goes through the WebSocket at `/ws`.
* Every HTTP request and WebSocket upgrade must carry a `Host` header that names the daemon the way it is meant to be reached: `127.0.0.1`, `localhost` or `[::1]` with the port it listens on, the address in `config.bind` with that port, or the host of an entry in `config.allowedOrigins`. Anything else gets HTTP 403. This stops DNS rebinding, where a website points its own name at `127.0.0.1` to read the daemon's responses as if they were its own.
* API accounts make the daemon itself talk to the provider you chose: the model list (`GET …/models`) and chat turns go from the daemon to that account's base URL. Base URLs are yours to choose, so they are checked: `http://` or `https://` only, no user name, password, query or fragment, and a key is sent over plain `http://` only to this computer or a private network address (loopback, `10/8`, `172.16/12`, `192.168/16`, `100.64/10` (carrier-grade NAT, which Tailscale uses), link-local, `fc00::/7`, `fe80::/10`). These requests refuse redirects, so a provider cannot pass the key on to another host. What the provider answers is shown as text, never run.
* The desktop app (`ezai desktop`) opens a Chrome DevTools Protocol (CDP) port on `127.0.0.1` (9339, or `EZAI_DESKTOP_CDP_PORT`), through which the daemon drives the browser views. CDP has no authentication, and the port covers every page of the desktop app, the app window included. Programs on your machine can reach it, web pages cannot; see [Desktop app](#desktop-app) for what that means.

## Authentication

* The **main token** (`~/.ezai/token`, mode 600) is generated on first start (32 random bytes, base64url). `ezai token` shows it, `ezai token --rotate` replaces it. A running daemon reads the file at every sign-in, so the old token is refused from then on; the command then signs in once with the new token, which makes the daemon on the configured port close every connection that was made with the old one. A daemon started on another port (`--port`) closes them at the next sign-in instead. Clients that stored the old token (the web app, the desktop app) have to be given the new one.
* The first WebSocket frame must be `{"op":"auth","token":...}` within 5 seconds, otherwise the socket is closed with code 4001.
* Tokens are compared in constant time (both sides hashed, then `timingSafeEqual`).
* Wrong tokens are rate limited: after 5 failures within a minute from one address, further tokens are refused without being looked at. The main token is exempt. Every connection comes from the same loopback address, so a limit on it would let any local process lock you out, and its 256 bits cannot be guessed.
* The web app stores the token in `localStorage`. `ezai start` prints a `#token=...` URL; the fragment is never sent to the server.

## Origin allowlist and CSP

* A WebSocket upgrade with an `Origin` header is refused with HTTP 403 unless the origin is the daemon's own web app (`http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>`, with the port it actually listens on) or is listed in `config.allowedOrigins`. This stops other websites in your browser from talking to the daemon (cross-site WebSocket hijacking).
* Static responses carry `Content-Security-Policy: default-src 'self'; script-src 'self' 'sha256-<import map>'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://127.0.0.1:<port> ws://localhost:<port> <allowedOrigins as ws/wss>; frame-ancestors 'none'; base-uri 'none'`, plus `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The only inline script is the import map in `index.html`, allowed by its hash. The web app's libraries (marked, DOMPurify, highlight.js) are served under `/vendor/` from the installed packages in `node_modules`; nothing is loaded from a CDN.
* Static file serving rejects path traversal.

## Scopes

Every op declares a required scope (`admin`, `sessions`, `files`, `models`); `admin` passes all. The main token is `admin`, and it is the only token: nothing in ezAI issues a limited one, so the scopes separate nothing yet. The server does enforce them: an op outside a token's scopes answers `forbidden`, and events go only to clients holding the matching scope. The ops that change the software on your machine (`update.apply`, `models.ollamaSetup`) need `admin`, like adding and removing accounts and reading the audit log.

## Secrets

* Claude setup tokens and the keys of API accounts live in the macOS Keychain (service `ezai`, account = profile id). On Linux they live in `~/.ezai/secrets.json` (mode 600, in the private ezAI home), the way Claude Code keeps its own login there. Config files hold only a reference (`"secretRef": "keychain:ezai/<id>"`).
* Secrets never go to sqlite, logs, the audit log, or the client. `profiles.list` returns only `hasSecret: true|false`.
* In the app (Accounts), an `admin` client can add, re-link or remove Claude accounts. The daemon runs `claude setup-token` in a temporary config dir, passes on the login link and the code you paste, and puts the resulting token straight into the secret store. It is never sent back to a client, logged or audited. A token you paste instead goes over the same local WebSocket once.
* An API key is entered in the app (`profiles.addApi`, `profiles.setApiKey`) or used once for `profiles.probeApi`, over the same local WebSocket, and goes straight into the secret store. No op returns it: a client sees only whether one is stored. Audit lines name the account and the provider, never the key, and errors from the provider (shown to the client and written to the daemon log) have the key, and any piece of 8 or more of its characters, replaced by `…`.
* ChatGPT and Google logins are held by the Codex CLI and the Antigravity CLI. ezAI starts their sign-in, passes on the link and records only that the account is linked. It reads no token or key of theirs, and sets no API keys in their environment.
* `ezai profile add` reads the token from stdin (hidden input on a terminal) and never from argv, so it does not show up in shell history or the process list. `ezai profile add` and `ezai profile remove` refuse while ezAI runs, because the daemon saves its own copy of the config; use Accounts in the app then. The Keychain write goes through `security -i` on stdin for the same reason.
* Each Claude Code spawn gets a clean environment built from a small base (`PATH`, `HOME`, `LANG`, `TERM`, ...) plus that profile's own variables (`CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR`). `ANTHROPIC_API_KEY` is set empty so an API key can never override the subscription token. One profile's environment is never visible to another, and the daemon's own `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and other variables never reach a session.
* The key of an API account reaches only the engine of that account:
  * Claude Code (Anthropic-compatible accounts) gets it in its environment as `ANTHROPIC_API_KEY` (Anthropic) or `ANTHROPIC_AUTH_TOKEN` (OpenRouter, DeepSeek), with `ANTHROPIC_BASE_URL` set to the account's code base URL.
  * Codex (OpenAI-compatible accounts) gets it as `EZAI_API_KEY`. The account's `config.toml` in its own `CODEX_HOME` (mode 600, rewritten before every start) names that variable and the base URL, never the key.
  * Chat turns send it from the daemon in the request header the protocol uses (`x-api-key` or `Authorization: Bearer`), to the account's base URL only.
  * Session hosts ask the daemon for the environment at each turn, as for Claude tokens, so the key is not in a host's arguments or files.
* ezAI never reads or writes `~/.claude`. Claude profiles use `claudeConfigDir` (default `~/.ezai/claude`) or their own dir when `isolated`; local-model profiles use `~/.ezai/claude-ollama`, and ChatGPT, Google and API accounts `~/.ezai/<type>-<id>`.
* `EZAI_SECRETS=file` makes macOS use that same `secrets.json` instead of the Keychain; the tests use it so they never touch your Keychain.

## Filesystem

* The `files` module and the cwd of sessions are limited to `fileRoots` (default `~/Projects`). Paths are canonicalised and symlinks pointing outside the roots are refused. Reads are capped at 5 MB.
* A session runs its tools as your user. It can do what your own shell can, which is why the main token must stay private.
* The home dir (`~/.ezai`) is set to mode 700 at every start of the daemon, also when something else created it. The token file and the database are set to mode 600 at every start; `~/.ezai/config.json` is written with mode 600. The socket of a session host is created with mode 600.

## Claude subscriptions

Claude subscriptions are used only through the official Claude Code (Agent SDK / CLI). ezAI does not offer an Anthropic- or OpenAI-compatible endpoint to other software. Tool use is governed by per-session permission modes (`ask` by default; `bypass` needs explicit confirmation in the UI). What a mode lets through without asking is Claude Code's own rule for that mode (in `ask` reading files, in `accept-edits` file edits as well), plus these rules for the side browser:

* `snapshot`, `screenshot`, `scroll`, `wait` and `tabs` only look at the current page and run without asking in every mode.
* In `ask`, every other browser tool asks. Loading a page (`navigate`, `new_tab`) is asked like any other tool, and the pages a tab goes on to are held to the same answer (below), so an agent cannot open a page of a site, or of a service on your network, that you did not allow.
* In `plan`, every other browser tool is refused.
* In `accept-edits`, `back`, `switch_tab` and `close_tab` run without asking. Loading a page asks as in `ask`, unless its origin was allowed for the session; `click`, `type` and `press` ask.
* In `bypass`, nothing asks.
* Before a tab sends the request for a new page, the daemon checks its origin: for a page the agent loads, an HTTP redirect, a script or `<meta http-equiv="refresh">` that moves the page on, a link the agent clicks, and `back`. The request goes out only when the origin is that of the page the tab shows, one the agent was allowed to load in that tab (for as long as the tab is open, also after a mode change), or one the session allows; in `bypass` everything goes out. Otherwise the request is cancelled before it is sent, the tab stays on the page it showed, and the agent's tool call ends in an error that names the origin; when it navigates there itself, you are asked. When the browser does not answer the check within five seconds, the page load is cancelled and the tool call fails. Parts of a page (pictures, scripts, frames, requests a script makes) are not checked and can reach any origin.
* In ezAI's headless browser the check holds all the time, also for a page that moves on by itself between two tool calls; the agent's next tool call reports it in a note and runs as usual.
* A new window a page opens in the headless browser:
  * is held to the same rules as the tab that opened it, for the session of that tab, also when it moves on later and after the window that opened it has closed; only that session is told;
  * may also load the origin of the page that opened it, while it shows no page yet;
  * is closed when it is stopped before it shows a page, and closed with its tab, also when the agent closes the tab or the session is closed.
* A new tab in the headless browser never reuses a window some page opened.
* Preloading ("Preload pages") is turned off in the headless browser's profile at every start, because a page Chrome loads ahead for speculation rules (`<script type="speculationrules">` or a `Speculation-Rules` header) is fetched and shown without a request the check can hold. Should a tab still end up on an origin it may not show without a page load the check let through, the tab is moved to `about:blank` (a window is closed) and the agent's next tool call says so.
* In the desktop app's browser views, where you browse yourself as well, the check holds only while one of the agent's browser tools runs on that view. Your own navigation is not checked, nor is a page that moves on by itself after the tool returned, nor a new window, which the app opens as a new tab and loads itself.
* The desktop app refuses every preload request in its browser views (a request with `Sec-Purpose: prefetch`). With Electron 45 that is `<link rel=prefetch>`, as its views do not load pages ahead for speculation rules; the refusal also covers a later Electron that does. When a view still ends up on an origin it may not show while one of the agent's tools runs on it, it is moved to `about:blank` and the tool call ends in an error that names the origin.
* A browser search (`navigate` or `new_tab` with text that is not a URL or a host) is never remembered: each one asks, except in `bypass`.
* A bare `localhost` or `127.0.0.1` gets `http://`, any other bare host `https://`, and other text becomes a search. The desktop app's address bar adds schemes the same way; it also opens any `about:` page you type, where the agent's tools only open `about:blank`.

"Allow for this session" remembers a rule, not a whole tool. For a shell command it is exactly that command line, and for a command that names its folder (ChatGPT) that command in that folder, with one exception: `ls`, `cat`, `pwd`, `grep`, `rg`, `head`, `tail`, `wc`, `which`, `echo`, `git status`, `git diff` and `git log` only read, so the rule covers that program with any arguments (`git status` does not cover `git push`). The exception does not apply to a command that contains `;`, `&`, `|`, `<`, `>`, parentheses, a backtick, `$` or a line break, nor to the options that write a file or run a program (`--output` and `--ext-diff` for git, `--pre` and `--hostname-bin` for `rg`). For file tools the rule covers only paths inside the session's working folder; for a browser page load, the origin (scheme, host and port), shared by `navigate` and `new_tab` (a browser search is never remembered); other tools (MCP tools, web fetch) are remembered by name. The approval says what the lasting answer would cover, and offers none when nothing would be remembered. The rules live in ezAI's database and are deleted with the session; the permission updates Claude Code suggests are never applied, so an approval does not change a Claude Code settings file. Account transfer between profiles is always a manual choice.

API accounts follow the same rules: their code sessions run through Claude Code (above) or Codex (below) with the same permission modes, allow rules, approvals and side browser checks; the base URL changes only where the model runs. Chat sessions have no tools at all. On a Claude account a chat runs Claude Code with every built-in tool, MCP server, skill and settings file turned off, and a permission callback that refuses any tool call that would still come.

A project's `.claude` settings apply to Claude sessions in that folder, as in Claude Code itself: its allow rules let tools run without ezAI asking, and its hooks run shell commands. Claude Code asks once whether you trust a new folder; ezAI does not, so open sessions only in folders you trust.

In the web app the side browser is a headless Chrome with one profile of ezAI's own (`~/.ezai/browser`), shared by every session and account: a site Claude signed in to in one session is signed in for all of them.

## ChatGPT and Google

Both are used only through their official clients (`codex app-server`, `agy acp`). "Allow for this session" is the same rule in ezAI's database as for Claude: both CLIs get an answer for that one request only.

ezAI's permission modes map to Codex's approval and sandbox policy, also for API accounts whose code runs through Codex:

| Mode | Approval | Sandbox |
| --- | --- | --- |
| `ask` | `untrusted` | read-only |
| `plan` | `never` | read-only |
| `accept-edits` | `untrusted` | workspace-write |
| `bypass` | `never` | full access |

Under `untrusted`, Codex asks for every file change and for every command it does not know to be read-only; it runs commands such as `ls` and `cat` itself. In `accept-edits`, ezAI accepts file changes inside the session's working folder without asking you and asks about the rest, commands included. "Inside" is decided on the path as written, as for file rules: a symlink inside the folder that points outside counts as inside. Codex takes the mode with each message, so a mode change during a turn holds from the next message; until then the session reports the mode the turn still runs in (`turnPermissionMode`).

For Google, ezAI answers each permission request of the Antigravity CLI itself, so a mode change holds from the next request, also during a turn. The CLI only ever gets a one-off allow, also in `bypass`: a lasting one would stay with the CLI after you switch back to `ask`. When it offers no one-off allow, the request is cancelled, in `bypass` too. In `accept-edits`, ezAI accepts an edit without asking you only when every file it names lies inside the session's working folder (the path as written, as for ChatGPT), and asks about the rest, including an edit whose input names its files in a form ezAI cannot read. ezAI can only decide about actions the CLI actually asks permission for: what the CLI allows by its own settings runs without a question, also in plan mode.

## Memory

Memory blocks ([protocol](protocol.md), section 4.10) are instructions: every session of the accounts in a block's scope gets its text in the system prompt (Codex: developer instructions; Google: in front of the first prompt), in every permission mode, `bypass` included, also for routines, agents and tasks. The text goes to whatever provider runs those accounts, so keep secrets out of it. Editing memory needs scope `sessions`, like sending a prompt, since a client that can send prompts can already tell a session anything. The audit log records the title of a block that is made and the id of one that changes, never its text. For Codex, a session that has memory gets it instead of any `developer_instructions` set in that account's `config.toml`.

## Skills and saved prompts

Skills ([protocol](protocol.md), section 4.11) are instructions and often scripts that Claude Code and Codex may run, under the session's permission mode like any other command: in `bypass` without asking. The skills folder is shared with other tools (`~/.agents/skills`), so a skill a tool put there reaches the accounts in its scope too, and deleting a skill in ezAI deletes its folder for every tool. Creating, editing and switching skills needs scope `sessions`, like sending a prompt. Importing one needs `files` as well, because it copies a folder from the file roots; the copy leaves out symbolic links (one could point outside the roots), `.git` and `node_modules`, and is limited to 500 files and 20 MB. Switching a skill off or scoping it away removes ezAI's link from an account's config dir and, for Codex, switches it off by path, but a Claude Code or Codex run outside ezAI on the same config dir follows the same links; a skill folder an account has of its own is never touched. The audit log records the name of a skill and the import path, never the text.

Skills from skills.sh or GitHub are code from strangers: a skill can hold scripts the agent may run, in `bypass` without asking. So ezAI shows the folder first (`skills.preview`: every file with its size and the whole `SKILL.md`, read from one commit) and installs it switched off, from that same commit: nothing reaches a session until the user turns it on. The download takes only the skill's folder, leaves out symbolic links, `.git` and `node_modules`, writes each file by a path checked to stay inside the new folder (any path with `..` refuses the whole install), counts bytes as they arrive rather than trusting the sizes GitHub reports, and stops at 500 files or 20 MB. Requests to skills.sh, `api.github.com` and `raw.githubusercontent.com` send no cookies or tokens, follow no redirects and time out after 15 seconds; an answer whose shape ezAI does not know is refused rather than half-read. The search term goes to skills.sh; a pasted repository and the skill's name go to GitHub.

Saved prompts (section 4.12) are text the app puts in a message before sending; they add nothing a client that can send prompts could not send itself, so they need scope `sessions` too. The audit log records a prompt's name, never its text.

## MCP servers

An MCP server from ezAI's MCP page ([protocol](protocol.md), section 4.13) is a program ezAI's engines start, or a URL they send its headers to, for every code session of the accounts in its scope, also routines, agents and tasks. Adding, changing and testing one needs scope `admin` (testing starts the program right away, without a session or an approval); listing needs `sessions`.

* **Secrets.** The values of a server's environment variables and headers are kept in the secret store (the Keychain on macOS, `secrets.json` with mode 600 elsewhere), one entry per server, and never sent to a client: the app gets their names and shows a stored value as "Stored". They are not in the database, `config.json`, the audit log, events or logs. ezAI reads them when an engine starts and hands them to that engine only: to Claude Code in its MCP configuration, to Codex in its environment (its `config.toml` names variables, not values), to an ACP agent in `session/new`, and to a session host in the answer to its request, which it keeps nowhere. The engine passes them on to the server, which is the point. Codex passes its environment on to the commands it runs as well, so a command in a Codex session can read them, as it can the key of an API account; a stdio server's command and arguments are not secret, so put tokens in the environment. An error a server prints during `mcp.test` has any stored value replaced by `***`. Over the older SSE transport, ezAI's test sends the headers only to the origin of the server's URL.
* **Tool calls.** Calls of their tools go through the session's permission mode and allow rules like any other tool, so in `bypass` they run without asking. Claude Code and Codex name them `mcp__<server>__<tool>`, so "allow for this session" remembers that tool. For Codex ezAI sets `default_tools_approval_mode = "prompt"` on each of its servers and answers the approvals itself. An ACP agent asks for them as for its own tools, by kind.
* **What a server can do.** A stdio server runs as you with the rights of your user account; an http server gets whatever the model sends its tools. Add only servers you would run yourself.

## Desktop app

* **Permissions.** Electron grants a page every permission it asks for unless the app answers, so both kinds of page go through one policy (`allowPermission` in `desktop/guards.cjs`, installed as the request and the check handler in `desktop/main.cjs`). There is no prompt: what the policy does not allow is refused.
  * The app window gets `clipboard-sanitized-write` (the copy buttons) and `notifications` ("turn finished"), and only for pages on the daemon's own origin.
  * The browser views, where any site can be open and Claude clicks around, get `clipboard-sanitized-write` and nothing else. Camera, microphone, location, notifications, devices, external protocols and requests from a public site to the local network (where the daemon and the CDP port listen) are refused.
* **The debugging port.** The daemon reaches the browser views through Chromium's remote debugging port (Playwright over CDP). An Electron app is one browser process with one such port for all its pages, so the port cannot be limited to the browser views: it lists the app window too, and whoever attaches to that window can read the access token the web app keeps there.
  * *Web pages cannot reach it*, neither in your own browser nor in a browser view. The port listens on `127.0.0.1` only. Chromium refuses a WebSocket to it that carries an `Origin` header, which every WebSocket from a page does (also from a page on `localhost`); the switch that would lift this, `--remote-allow-origins`, is removed at start, also when it was given on the command line, and an address given there is replaced by `127.0.0.1` (`cdpSwitches` in `desktop/guards.cjs`). Its HTTP endpoints (`/json/...`) answer only requests whose `Host` is an IP address or `localhost`, which stops DNS rebinding, and they send no CORS headers, so a page cannot read them. The end-to-end test in `e2e/desktop.spec.ts` checks all of this against the running app.
  * *A program running as you can reach it*, and CDP asks for no password: while the desktop app runs, such a program can control the browser views, including the sites you are logged in to there, and read the token from the app window. That program can also read `~/.ezai/token` and the cookies of the browser views straight from disk, so the port gives it nothing it could not already take.
  * *A program of another user account on the same machine can reach it too*, because a loopback port is not tied to an account, while the token file (mode 600) is closed to it. This is what the port adds. On a computer that other people have accounts on, do not run the desktop app; use the web app in a browser instead, where no debugging port is open.
  * A port that changes at every start would not help: the port is not a secret (any local program can list listening ports), and the protection above does not depend on it.
* **One instance per profile folder.** The app takes Electron's single-instance lock at start. A second copy would share the CDP port and the browser partition (the logins of the browser views) with the first, so it quits and the first one comes to the front instead.
* **`EZAI_DESKTOP_USER_DATA`** points the app at another profile folder (Electron's `userData`: the cookies and logins of the browser views, and the single-instance lock). It is meant for a second copy that must not meet the first, such as the end-to-end tests next to the app you use; give that copy its own `EZAI_DESKTOP_CDP_PORT` as well. Whoever can set this variable decides which stored logins the browser views use, so treat the folder it names like the default one.

## Audit log

An append-only table records time, client id, op, profile and a short summary for state-changing ops. It never contains tokens, secrets or file contents. It is visible to `admin` clients via `audit.list` and in the settings page.

## Themes

Theme tokens end up in a `<style>` element, so theme files are validated: ids and token names must match `[a-z0-9-]+`, and values may not contain `;`, `{`, `}`, `<` or `>`. Invalid theme files are ignored. A theme's optional `css` must be a relative path without `..`. The web app applies the same filter again before injecting tokens.

## Reporting

ezAI has no telemetry. If you find a vulnerability, open a private security advisory on the repository.
