# WebSocket protocol

Source of truth: [`protocol/index.ts`](../protocol/index.ts) (types), [`protocol/ops.ts`](../protocol/ops.ts) (`OpResults`: the result of every op), [`protocol/events.ts`](../protocol/events.ts) (`EventPayloads`: the payload of every event) and [`protocol/schema.ts`](../protocol/schema.ts) (param validation).
The daemon, its tests and the web app are type-checked against `OpResults` and `EventPayloads`.

The daemon serves protocol version 1 at `ws://127.0.0.1:7777/ws` (port from `~/.ezai/config.json`). The web app is one client; any other client can use the same API.

## 1. Connecting and authenticating

1. Open `ws://127.0.0.1:<port>/ws`. The `Host` header must name the daemon (see §7). If the `Origin` header is present it must be the daemon's own loopback origin (`http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>`) or listed in `config.allowedOrigins`, otherwise the upgrade is refused with **HTTP 403**. Clients without an `Origin` header, such as CLI tools, are accepted; the token still applies.
2. The **first frame must be** `{"op":"auth","token":"<token>"}`, or `{"op":"auth","pair":"<pairing code>"}` (below), within **5 seconds**. A wrong token or code, a different first frame or a timeout closes the socket with code **4001**. After 5 wrong tokens or codes within a minute from one address (an IPv6 address counts as its /64), further ones are refused unseen; the main token is exempt. A socket refused before sign-in that does not answer the close frame is cut off 1 s later. Frames sent right behind the auth frame are handled once the token is accepted. Until then a frame may be at most **4 KiB**; a larger one closes the socket with **1009**.
3. On success the server sends `{"ev":"auth.ok","scopes":["admin"],"clientId":"c_ab12cd34_..."}`.
4. Every later frame is a request. The main token (`~/.ezai/token`, see `ezai token`) grants scope `admin`, which passes every scope check. A device token (below) grants `admin` too. The token of a code session's session tools (section 4.14) grants `session-tools` only, and is accepted only on a direct local connection (§7).

**Pairing.** `devices.pair` (section 4.1) makes a one-time pairing code: 16 random bytes (base64url), good once, for 10 minutes, kept in memory as a hash (at most 10 open; a new one pushes out the oldest; a restart drops them). The sign-in code in Settings is `<url>/#pair=<code>`. A client signs in with `{"op":"auth","pair":"<code>"}` and gets `{"ev":"auth.ok","scopes":["admin"],"clientId":"…","token":"ezd_<id>_<secret>"}`: a device token of its own, which it keeps and signs in with from then on. The daemon stores only a sha256 of the secret, with the device's name and user agent (from the upgrade request), when it was added and last seen. `devices.remove` ends one (its connections close with 4001 `device removed`); `ezai token --rotate` ends all of them, also while the daemon is not running (a device token is tied to a hash of the main token it was made under), and every open pairing code with them. The daemon watches the token file, so a rotation or a hand edit closes the connections of the old main token, of device and of session-tools tokens within seconds.

The auth frame has no `id` and no reply other than `auth.ok`.

### Close codes

| Code | Meaning |
| --- | --- |
| 4001 | Authentication failed, auth timeout (5 s), auth rate limit, the main token was rotated or edited while connected (reason `token rotated`, also for session-tools and device connections), or the device was removed (reason `device removed`) (`CLOSE_AUTH_TIMEOUT_OR_FAILED`) |
| 1009 | A frame over 4 KiB before sign-in, or over 8 MiB after |
| 4002 | Protocol error: frame is not valid JSON or not a JSON object (an array too) (`CLOSE_PROTOCOL_ERROR`) |
| HTTP 403 | Upgrade refused: Origin is neither the daemon's own nor in `allowedOrigins`, the Host header does not name the daemon, or path is not `/ws` |
| HTTP 503 | Upgrade refused: a remote client (§7) already has 10 sockets that have not signed in from its address, or remote clients have 200 in all |

Maximum frame size is 4 KiB until sign-in, 8 MiB after.

## 2. Frames

```jsonc
// request  (client -> server): params are nested under "params"
{ "id": 7, "op": "store.get", "params": { "key": "ui.sidebar" } }
// success  (server -> client)
{ "id": 7, "ok": true, "result": { "value": { "open": true } } }
// error (`details` only where an op documents it)
{ "id": 7, "ok": false, "error": { "code": "bad_request", "message": "params.key: expected string" } }
{ "id": 8, "ok": false, "error": { "code": "bad_request", "message": "…", "details": { "reason": "no_tools" } } }
// event    (server -> client, no id)
{ "ev": "session.delta", "sid": "…", "messageId": "…", "part": "text", "text": "Echo: " }
```

* `id` is a number chosen by the client, unique per connection; the reply carries the same `id`.
* Params live in the nested `params` object (optional when an op takes none). Any other top-level field besides `id`, `op` and `params` is rejected with `bad_request`, so ops may freely use a param called `id`.
* Params are validated against a strict schema: a missing or unknown property is `bad_request`.
* A request without a numeric `id` or string `op` gets `{"ev":"error","message":"frame needs numeric id and op"}`.
* `hello` is handled before scope checks: `{"id":1,"op":"hello"}` returns `{ "protocol": 1, "version": "0.1.0", "rev": "eea2804…", "capabilities": ["audit.list", "profiles.list", …] }`. `capabilities` is the sorted list of registered op names, so clients can feature-detect. `rev` is the git commit the daemon serves (`null` when ezAI does not run from a git checkout): a client that sees another `rev` after a reconnect is running old web code and reloads.

### Errors

| Code | Meaning |
| --- | --- |
| `bad_request` | Malformed frame or schema violation |
| `unauthorized` | Not authenticated |
| `forbidden` | Token lacks the op's scope, or path outside `fileRoots` |
| `not_found` | Unknown op, session, profile, theme, ... |
| `conflict` | State conflict (for example a routine already running) |
| `unavailable` | Dependency down (Ollama, claude binary, API provider, missing token or API key), or a local model server's port held by another OS user ([security](security.md#network)) |
| `limit_reached` | Subscription usage limit hit, or an API provider's rate limit or credit |
| `internal` | Unexpected failure (details only in the daemon log) |

## 3. Scopes

`admin`, `sessions`, `files`, `models`, `session-tools`. The main token and device tokens (section 1) have `admin`; the only other token is the one each code session's session tools sign in with, which has `session-tools` and nothing else (section 4.14). Every op declares one required scope; `admin` always passes. Events are broadcast only to clients holding the event's scope (or `admin`): session, task, routine, memory, skill, prompt, MCP, voice and settings events use `sessions`, `models.pull`, `models.setup` and the `images.*` events use `models`, `tailscale.updated` and the master's events use `admin`. The tables below show the scope each op requires.

## 4. Operations

Types (`Profile`, `SessionInfo`, `SessionMessage`, `FileEntry`, ...) are defined in `protocol/index.ts`.

### 4.1 Core

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `hello` | none | | `{protocol, version, rev, capabilities}` |
| `store.get` | sessions | `key` (1..200 chars) | `{value}` (`null` if absent) |
| `store.set` | sessions | `key`, `value` (any JSON, < 1 MB) | `{}` |
| `store.delete` | sessions | `key` | `{}` |
| `store.list` | sessions | `prefix?` | `string[]` of keys |
| `settings.get` | sessions | | `Settings` `{language:'nl'\|'en', theme, approvalTimeoutSec?, autoCompact, autoCompactPercent}` |
| `settings.update` | sessions | any subset of Settings (`approvalTimeoutSec` is `null` or an integer >= 10; `autoCompactPercent` an integer from 50 to 95) | updated `Settings`; emits `settings.updated` |
| `folders.get` | admin | | `FolderRoot[]` `{path, abs, exists}`: the folders ezAI may open (`fileRoots` in `config.json`), the default first. `path` is as stored (absolute or `~/…`), `abs` expanded, `exists` whether it is a folder now |
| `folders.set` | admin | `roots: string[]` (1..50, each 1..4096 chars) | `FolderRoot[]`. Replaces the whole list and saves `config.json`; the first is where a new code session starts. Each path must be absolute or start with `~/`, and a trailing separator is dropped; a folder given twice counts once. A folder not in the list yet must exist; one already in it may be missing, so a missing default does not block other changes. `bad_request` for an empty list or a bad or missing path, `conflict` when an account's `additionalDirectories` would lie outside every folder. Files, previews and new sessions follow at once; a session that runs keeps its folder |
| `folders.browse` | admin | `path?` (absolute or `~/…`; default the home folder) | `FolderListing` `{path, dirs: {name, path}[]}`: the subfolders of any folder on this computer, to pick a new folder from in Settings. `path` is real; links to folders count, hidden folders (a name starting with `.`) and files are left out; at most 2000, by name. `not_found` for a path that does not exist, `bad_request` for a file or a relative path, `forbidden` when it cannot be read |
| `folders.create` | admin | `path` | `FolderRoot[]`. Creates a folder of the list that does not exist (with its parents), such as the default `~/Projects` on a first start. `bad_request` for a path that is not in the list, `unavailable` when it cannot be made |
| `startup.get` | admin | | `StartupStatus` `{manager: 'launchd'\|'systemd'\|null, atLogin, service, openDesktop}`: what starts ezAI at login on this system (null: nothing), whether it is set up, whether this daemon runs under it, and whether the desktop app opens with it |
| `startup.set` | admin | `atLogin?`, `openDesktop?` | `StartupStatus`. `atLogin` writes or removes the launchd agent (`~/Library/LaunchAgents/nl.ezai.daemon.plist`, not loaded now: it starts at the next login) or the systemd user unit (`ezai.service`, `systemctl --user enable`, not started now). Turned off while this daemon runs under it, it is only unregistered (the plist is removed but the job stays loaded; `systemctl --user disable` without `--now`, the unit file stays), so the daemon keeps running. `openDesktop` is saved in `config.json`; the supervisor of `ezai start` opens the desktop app after the first daemon of a login is ready, keeping a `desktop-opened` marker in the ezAI home so restarts after an update or a crash open nothing; a stop by signal (logout) removes it. Error `unavailable` where there is no service manager or it refused |
| `tailscale.status` | admin | | `TailscaleStatus` `{installed, version, state, loggedIn, online, url, served, funneled, loginUrl, settings: {serve, funnel}, error}`: the Tailscale CLI (`EZAI_TAILSCALE`, else `tailscale` on the PATH and the usual install folders, else `/Applications/Tailscale.app/Contents/MacOS/Tailscale`), read with `tailscale status --json` and `tailscale serve status --json`. `url` is `https://<Self.DNSName>`; `served` and `funneled` say whether the handler at `/` of that name's port 443 proxies to this daemon, without and with Funnel. `loginUrl` is Tailscale's `AuthURL` while it asks for a sign-in. `error` (`TailscaleError` `{reason, message, url?}`) is why the last `tailscale.set` or the re-apply at start failed, null after one that worked. While ezAI serves the name, a changed name moves the origin ezAI added (below) |
| `tailscale.set` | admin | `serve`, `funnel` (booleans) | `TailscaleStatus`; emits `tailscale.updated`. Funnel implies serve. Runs only what it takes, in the background mode of the CLI: `tailscale serve --bg --yes --https=443 http://127.0.0.1:<port>`, `tailscale funnel --bg --yes --https=443 http://127.0.0.1:<port>`, and for off `tailscale serve --https=443 off` (Funnel off but serve on: `tailscale funnel --https=443 off`, then serve again), never `serve reset`. Off removes only a handler that proxies to this daemon. On adds `https://<name>` to `allowedOrigins` at once (saved in `config.json` with the choice, under `tailscale`); off removes it again, but only when ezAI added it. Each command gets 20 s; one that prints a `login.tailscale.com` link and waits for the tailnet admin is ended once the link is out. Errors, with a `TailscaleError` as `details`: `unavailable` with reason `not_installed`, `logged_out` (`url`: where to sign in), `serve_disabled` or `funnel_disabled` (`url`: where the tailnet allows it), or `failed`; `conflict` (`taken`) when port 443 of the name already serves something else at `/` or by TCP, or when Funnel would also open other paths served there. A failed change to on saves nothing; off is saved even when Tailscale could not be asked. At every start a saved on is applied again in the background, once the server listens |
| `devices.pair` | admin | | `PairingCode` `{code, expiresAt}`: a one-time code to sign in a device with (section 1), good for 10 minutes. `forbidden` for a device token, and for a remote client that did not sign in with the main token. Audited |
| `devices.list` | admin | | `Device[]` `{id, name, userAgent, createdAt, lastSeenAt, current}`: the devices signed in with a pairing code, oldest first. `name` is the system and browser read from the user agent (`iPhone Safari`), empty when neither is known; `current` marks the device of the client that asked |
| `devices.remove` | admin | `id` | `Device[]`; closes that device's connections and refuses its token from then on; emits `devices.updated`. `not_found` for an unknown id; `forbidden` when a device token asks to remove another device (a device may remove only itself; its connection closes before the reply). Audited |
| `audit.list` | admin | `limit?` (1..1000, default 200), `before?` (entry id) | `AuditEntry[]`, newest first. Entries hold op, client, profile and a short summary, never secrets or file content |

```jsonc
{"id":2,"op":"store.set","params":{"key":"ui.sidebar","value":{"open":true}}}   → {"id":2,"ok":true,"result":{}}
{"id":3,"op":"settings.update","params":{"theme":"default-light"}}              → {"id":3,"ok":true,"result":{"language":"en","theme":"default-light","approvalTimeoutSec":null,"autoCompact":true,"autoCompactPercent":80}}
```

### 4.2 Profiles

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `profiles.list` | sessions | | `Profile[]` with `hasSecret: boolean` (never the secret; an API account whose provider needs no key is always true), `kinds` (what each session kind can do on this account before a model is picked, see "Session kinds" below), `images: boolean` (`kinds.chat.images \|\| kinds.code.images`, kept for older clients) and, for API accounts, `api: ApiSettings` `{preset, protocol, baseUrl, codeProtocol, codeBaseUrl, wireApi?, models, images?, thinking?}` (`models`: the ids added by hand; `images` and `thinking` only when the user set them, see "API accounts") |
| `profiles.models` | sessions | `id`, `refresh?: boolean` | `ModelOption[]` (`{id, label, profileType, local?, group?, section?, description?, contextWindow?, tools?, kinds}`); every option carries `kinds` for that model. Claude profiles: the rows of the model catalog Anthropic publishes for Claude Code (`downloads.claude.ai/model-catalog/v1/catalog.json`, surface `cc`; kept 6 h, after a failed fetch the last good copy or the bundled one, asked again after 15 min; rows that need a newer Claude Code than the one ezAI runs are left out), merged with what that account's Claude Code lists over a control query (its `initialize` answer, no tokens; 10 min cache per profile, cleared on sign-in and profile change). An alias (`opus`) is folded into the full id it resolves to, a model the catalog lacks is added, and Claude Code's `default` is left out but its model leads. `section` is `main` for the few Claude Code shows first and `more` for those behind "More models"; all ids are full ids. Ollama profiles: the local models, each with `tools` and `contextWindow` from Ollama's `/api/show` (asked at most 4 at a time and remembered per model version; a model it cannot tell about has neither). API profiles: the provider's list (group `Provider`, see "API model lists"), followed by the ids added by hand that it does not have (group `Added`, no facts). `refresh` asks an API provider again instead of using the cached list, and a Claude profile's Claude Code and the catalog; other types ignore it. `unavailable` for an API account when nothing is cached, nothing was added by hand and the provider cannot be asked |
| `profiles.get` | sessions | `id` | `Profile` (incl. `env?`, `additionalDirectories?`) |
| `profiles.update` | admin | `id`, `env?` (`{name: value}`), `additionalDirectories?`, `label?`, `color?` (1..8); API accounts also `baseUrl?`, `codeBaseUrl?`, `wireApi?: 'responses'\|'chat'`, `codeProtocol?: 'openai'\|'anthropic'\|'none'` (only where the preset has `codeChoice`; see "Code engine test"), `models?: string[]`, `images?: boolean\|null`, `thinking?: boolean` | updated `Profile`; emits `profile.updated`. `env` replaces the whole map: names `^[A-Z_][A-Z0-9_]*$`, value at most 4 KB, forbidden: `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `HOME`, `PATH` (`bad_request`); claude only. `additionalDirectories` must lie inside `fileRoots` (`forbidden`); stored as absolute real paths. The API fields on another type are `bad_request`; base URLs are checked as for `profiles.addApi`; changing `baseUrl` also moves `codeBaseUrl` when the two were the same; `wireApi` only when code runs through Codex. A changed URL, wire API or code engine counts as new credentials: running processes of the account restart and its cached model list is dropped. `models` (at most 200 ids, trimmed, duplicates dropped) replaces the hand-added list. `images: null` and `thinking: true` go back to the default; neither counts as new credentials |
| `profiles.linkStart` | admin | | `{flowId, url}`. Runs `claude setup-token` in a temporary config dir; the user opens `url` and gets a code. One login per client, ends after 10 minutes or when the client disconnects. `unavailable` if `claude` cannot be started |
| `profiles.linkFinish` | admin | `flowId`, `code`, and `id` (re-link) or `label`, `color?` (1..8), `isolated?` | `Profile`. The captured token goes straight into the secret store and is never returned. A flow can be finished once; on `unavailable` start again |
| `profiles.linkCancel` | admin | `flowId` | `{}` |
| `profiles.setToken` | admin | `token`, and `id` or `label`, `color?`, `isolated?` | `Profile`. Paste fallback for a token made with `claude setup-token`; whitespace is removed |
| `profiles.providers` | sessions | | `ProviderStatus[]` `{type, name, install, docs, images, installed, version}` for claude, chatgpt, google, ollama and api (`api` is always `installed: true`, `version: null`) |
| `profiles.add` | admin | `type` (`chatgpt`\|`google`\|`ollama`), `label`, `color?` | `Profile`. Claude accounts are added with `linkFinish`/`setToken`, API accounts with `addApi`. `conflict` for a second Google account |
| `profiles.apiPresets` | sessions | | `ApiPreset[]` `{id, name, protocol, baseUrl, codeProtocol, codeBaseUrl, wireApi?, needsKey, local, thinkingSwitch, codeChoice, docs}`: the providers an API account can be added for, see "API accounts" |
| `profiles.addApi` | admin | `preset`, `label`, `color?`, `baseUrl?`, `protocol?` (`anthropic`\|`openai`; required for `custom`, ignored otherwise), `codeBaseUrl?`, `wireApi?`, `codeProtocol?` (`openai`\|`anthropic`\|`none`, only where the preset has `codeChoice`), `key?` (1..4096 chars), `models?: string[]`, `images?: boolean`, `thinking?: boolean` | `Profile`; emits `profiles.changed`. Without `codeProtocol` a preset with `codeChoice` has its code engine tested (see "Code engine test"). The key goes straight into the secret store. `bad_request` for an unknown preset, a missing key when the preset needs one, a missing base URL or protocol (custom) and a base URL that is not allowed (see "API accounts") |
| `profiles.setApiKey` | admin | `id`, `key: string \| null` | `Profile`; emits `profile.updated`, and running processes of the account restart. `null` removes the key, which only a provider that needs none allows (`bad_request` otherwise) |
| `profiles.probeApi` | admin | `preset`, `baseUrl?`, `protocol?`, `codeBaseUrl?`, `wireApi?`, `key?` | `ApiProbeResult` `{ok, models: ModelOption[], error?, code?: ApiCodeCheck}`: asks the provider for its model list with these settings, for the add-account form, and where the preset has `codeChoice` tests the code engine. Saves nothing, and never uses a stored key (a saved account is checked with `profiles.test`). Bad settings are `bad_request`; a provider that refuses or cannot be reached gives `ok: false` with its message (the key replaced by `…`) |
| `profiles.checkCode` | admin | `id` | `ApiCodeCheck`, or `null` when the server lists no model and none was added by hand: tests which code engine the account's server can carry, with the stored key (see "Code engine test"). Saves nothing. `bad_request` for an account whose preset has no `codeChoice` |
| `profiles.login` | admin | `id` (chatgpt or google) | `{url?}`. Starts the official client's own sign-in: Codex returns the link, the Antigravity CLI opens the browser itself. Ends with the event `profiles.login`; times out after 10 minutes |
| `profiles.loginCancel` | admin | `id` | `{}` |
| `profiles.remove` | admin | `id` | `{}`. Signs the official client out (chatgpt, google), deletes a stored token or API key, the cached model list and the profile; conversations and config dirs stay on disk. `conflict` while a session runs on it or an enabled routine uses it |
| `profiles.limits` | sessions | | `ProfileLimits[]` `{profileId, windows: LimitWindow[]}` for every claude and chatgpt profile. `LimitWindow {key, utilization (0..1\|null), resetsAt (ISO\|null), status, updatedAt, overageStatus?, overageResetsAt?, isUsingOverage?}`; `key` is e.g. `five_hour`, `seven_day`, or `seven_day_overage_included`: the weekly usage Fable has of its own, which only Fable requests count toward. Filled from the `rate_limit_event` every Claude Code turn emits (last value per profile per window, persisted) |
| `profiles.refreshLimits` | sessions | `id` | `ProfileLimits`. Runs a minimal Haiku turn (plan mode, "Reply with: ok"); costs a fraction of the subscription, so the UI asks for confirmation first. `bad_request` for ollama profiles |
| `profiles.mcp` | sessions | `id` | `McpServerInfo[]` `{name, status, error?, serverInfo?, toolCount?}` from a control query (`mcpServerStatus()`, 5 min cache). `unavailable` if the claude binary cannot be queried |
| `profiles.test` | sessions | `id` | `{ok:true, detail}` or `{ok:false, error}`. Cheap check (token present and `claude --version`, Ollama version, or for an API account its model list: `detail` is `<n> models at <host>`, and the list is cached as by `profiles.models`); no inference |

A control query starts Claude Code with an idle prompt (no tokens), calls one method and closes the process (20 s timeout).

Errors: `not_found` for an unknown profile.

#### Session kinds

A session is `code` or `chat`:

* `code` is an agent with tools: Claude Code for Claude, Ollama and Anthropic-compatible API accounts, Codex for ChatGPT and OpenAI-compatible API accounts, the Antigravity CLI for Google.
* `chat` has no tools: Claude accounts chat through the Agent SDK with every tool, MCP server, skill and settings file turned off and a short system prompt (this uses the subscription and keeps a Claude Code process, see section 8); Ollama through its chat API; API accounts through a direct streaming client (Anthropic Messages or OpenAI Chat Completions, by the account's `protocol`). ChatGPT and Google have no chat: neither CLI can run a turn without tools.

`KindAvailability` is `{ok, reason?, images}`. `Profile.kinds` holds it per kind for the account, `ModelOption.kinds` for one model. `reason` is set when `ok` is false:

| Reason | When |
| --- | --- |
| `no_chat_client` | chat on ChatGPT and Google accounts |
| `no_code_client` | code on an API account whose code runs through Codex with `wireApi: 'chat'` (Mistral, Google Gemini, Together, or a custom one set that way): Codex no longer speaks Chat Completions |
| `no_code_api` | code on a local or custom API account set to no code engine (`code: false`): its server answered neither Codex's Responses request nor the Anthropic Messages API (see "Code engine test") |
| `no_tools` | code on an Ollama or API model that reports it cannot use tools |
| `context_small` | code on an Ollama or API model whose context window is below 32768 tokens (`MIN_CODE_CONTEXT`); the agent's system prompt and tools take about 20k |

What a provider does not report counts as allowed, so a model added by hand works. For Ollama the window is the model's maximum (`<arch>.context_length` from `/api/show`), not the `num_ctx` / `OLLAMA_CONTEXT_LENGTH` the server runs it with, which Ollama does not report: a model can pass and still run with a smaller window. `images` says whether that kind takes pictures: Claude both; ChatGPT and Google code no; Ollama by the model's `vision` capability (unknown: yes); API accounts by the model's list entry, else the preset's default, and never through Codex.

`sessions.create`, a model change in `sessions.update`, `sessions.transfer`, `sessions.handover`, `routines.create`/`update`, `agents.create`/`update` and `tasks.start` check this for the account and model (routines, agents and tasks always run `code`). When the kind is not available they fail with `bad_request` and `details: {reason}`, so a client can say why. An account without a usable default model (an API account with no listed or added model for that kind) fails with `bad_request` `pick a model`.

#### API accounts

An API account (type `api`) uses a pay-per-token key or a model server of the user's own. The preset decides the protocols and endpoints; `protocol`, `codeProtocol` and `codeBaseUrl` are copied into the account when it is added (for a preset with `codeChoice`, the code engine the test found).

| Preset | Chat and model list | Code |
| --- | --- | --- |
| `anthropic` | Anthropic, `https://api.anthropic.com` | Claude Code, same URL, key as `x-api-key` |
| `openai` | OpenAI, `https://api.openai.com/v1` | Codex, `responses` |
| `openrouter` | OpenAI, `https://openrouter.ai/api/v1` | Claude Code on `https://openrouter.ai/api`, key as bearer |
| `deepseek` | OpenAI, `https://api.deepseek.com/v1` | Claude Code on `https://api.deepseek.com/anthropic`, key as bearer |
| `groq`, `xai` | OpenAI, `https://api.groq.com/openai/v1`, `https://api.x.ai/v1` | Codex, `responses` |
| `mistral`, `gemini`, `together` | OpenAI, `https://api.mistral.ai/v1`, `https://generativelanguage.googleapis.com/v1beta/openai`, `https://api.together.xyz/v1` | none (`no_code_client`, see above) |
| `lmstudio`, `vllm` | OpenAI, `http://127.0.0.1:1234/v1`, `http://127.0.0.1:8000/v1`; no key needed | tested: Codex (`responses`), Claude Code on the base URL without `/v1`, or none |
| `custom` | the user's protocol and base URL; key optional | Anthropic: Claude Code (`x-api-key`; without a key a placeholder bearer token). OpenAI: tested as for `vllm` |

* Base URLs must be `http://` or `https://` without user name, password, query or fragment; a trailing `/` is dropped, and for the Anthropic protocol a trailing `/v1` too. With a key, plain `http://` is only allowed to this computer or a private network address (`bad_request` otherwise).
* Chat sessions send a short system prompt and the history (ezAI's own notes and thinking left out, tool calls as text, pictures as native image blocks when the model takes them). Anthropic gets `max_tokens` from the model's list entry (`max_tokens`, `max_output_tokens`, `max_completion_tokens` or `top_provider.max_completion_tokens`), at most 64000, else 8192. A reply that stops at that limit (Anthropic `stop_reason: "max_tokens"`, OpenAI `finish_reason: "length"`) is kept and followed by a system note in the app's language saying it was cut off. `session.usage` carries the provider's token counts and never `costUsd`.
* A 429 or 402, `insufficient_quota` or a credit-balance message ends the turn with status `limit_reached`, so a client can offer another account. A refused key (401, 403) is `unavailable`, a request the provider refuses (400, 404 such as an unknown model, 422) `bad_request`, and any other answer (a 5xx) `unavailable`. Messages from the provider have the key replaced by `…`.
* `wireApi` stays in the config and the ops for older configs; the app offers no choice and always uses `responses`, and saving an account in its editor moves one set to `chat` back to `responses` unless its preset is chat-only.
* Claude Code on a provider other than Anthropic gets the session's model as `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL`, since its background calls ask for models the provider does not have. A model change in such a code session therefore starts a new Claude Code process, which resumes the conversation.
* `images` set on the account decides whether its models take images, over what the model list says and the preset's default. Local servers often say nothing, so the `lmstudio` and `vllm` presets assume no.
* `thinking: false` adds `chat_template_kwargs: {enable_thinking: false}` to every chat request, which Qwen 3 and similar chat templates read as "answer without thinking". Only for presets with `thinkingSwitch` (`vllm`, and `custom` on the OpenAI protocol); elsewhere it is `bad_request`, since other servers refuse the field. Code sessions do not get it: Codex sends no extra request fields, so a server that should never think needs it as its own default (vLLM: `--default-chat-template-kwargs`).
* Presets other than `anthropic` and `openai` run with `effort: 'default'`: other endpoints refuse the effort parameter.
* `Profile.api.local` is true for the `lmstudio` and `vllm` presets: a server of the user's own, which the app labels local instead of pay per token.

#### Code engine test

Servers that copy OpenAI's API differ in what they copy, so for presets with `codeChoice` (`lmstudio`, `vllm`, and `custom` on the OpenAI protocol) the engine of code sessions is tested instead of assumed. vLLM 0.19, for one, answers Chat Completions and the Anthropic Messages API but refuses the developer message Codex sends its instructions as (`400 Unexpected message role`).

* The test takes the first model the server lists and asks two things at once: `POST {baseUrl}/responses` with a developer and a user message and `max_output_tokens: 16` (Codex's request in small), and `POST {base without /v1}/v1/messages/count_tokens` (no inference); where that route is 404, 405 or 501, `POST …/v1/messages` with `max_tokens: 1`. An answer counts only with the API's shape (`output`, `input_tokens`, `content`). It gives up after 60 s, refuses redirects, and replaces the key with `…` in what it reports.
* `ApiCodeCheck` is `{codeProtocol: 'openai'|'anthropic'|null, codeBaseUrl?, responses, messages, detail?}`. When both answer, the preset's engine wins (Codex); `detail` holds what the server said to the engine that was not picked, or to both.
* `profiles.probeApi` adds it as `code`, and the models it lists carry the kinds of the engine found. `profiles.addApi` without `codeProtocol` runs the test itself and keeps the preset's engine when it cannot (no model listed, server down). `profiles.checkCode` tests a saved account with its stored key; the client saves the result through `profiles.update` `codeProtocol`.
* `codeProtocol: 'none'` stores `code: false`: code is off with `no_code_api`, and chat goes on. Picking Claude Code moves `codeBaseUrl` to the base URL without `/v1`, picking Codex back to the base URL.
* Another engine cannot read the conversation of the old one: when it changes, every code session of the account loses its engine's conversation id and context (its place in the list stays), so its next turn starts the new engine with the history in the prompt. `conflict` while a session of the account runs.
* A Codex turn that fails with `Unexpected message role` says that the server takes no developer messages and how to move code sessions to Claude Code.

#### API model lists

`profiles.models`, `profiles.probeApi` and `profiles.test` ask `GET {baseUrl}/models` (OpenAI) or `GET {baseUrl}/v1/models?limit=1000` (Anthropic, following `has_more`/`last_id` for at most 5 pages). A 404 is tried once more at the other form (`/v1/models`, `/models`). Redirects are refused, and the request gives up after 15 s.

* The body is `{data: [...]}` or a bare array. `label` is `display_name`, `name` or the id.
* `contextWindow` is the first of `context_length`, `context_window`, `max_context_length`, `max_model_len`, `max_input_tokens`, `top_provider.context_length`.
* `tools` comes from `supported_parameters` (contains `tools`), `capabilities.function_calling`, or a `capabilities` list (`tool_use`, `tools`); images likewise from `architecture.input_modalities`, `capabilities.vision` or a `capabilities` list (`vision`).
* Models that cannot chat are left out: ids matching `embed`, `whisper`, `tts`, `dall-e`, `moderation`, `rerank`, `transcribe`, `-audio`, `realtime`, `imagen` or `sora`; a `type` of `embedding(s)`, `image`, `rerank`, `moderation`, `audio`, `transcribe` or `video`; `capabilities.completion_chat: false`. Such a model can still be added by hand.
* A list is cached in the database for 10 minutes. When asking fails, the last list is served (the failure goes to the daemon log, without the key). A new key, base URL or wire API, and removing the account, drop it.

### 4.3 Sessions

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `sessions.list` | sessions | | `SessionInfo[]` |
| `sessions.get` | sessions | `id`, `limit?`, `from?`, `imageRefs?`, `trim?` | `SessionDetail`: `{session, messages: SessionMessage[], hasMore, pendingApprovals: PendingApproval[], tasks: AgentTask[], process, goal: SessionGoal \| null}` (history from transcript; `pendingApprovals` lets a reloaded client re-render open approval prompts). Without `limit` and `from` all messages, oldest first. `limit` (1–10000) gives only the newest `limit`; `from` (a message id) starts at that message, so a client that reconnects gets the same rows again plus what came since. `hasMore` says older messages exist than the first one returned. A `from` that is no message of the session is `not_found` |
| `sessions.messages` | sessions | `id`, `before?`, `limit?`, `imageRefs?`, `trim?` | `MessagePage` `{messages, hasMore}`: the newest `limit` messages (all without it) older than message `before`, oldest first, to page back from what `sessions.get` gave. Messages added meanwhile come after the window and do not move it. Unlike `sessions.get` it sends no catch-up `session.delta`. An unknown `before` is `not_found` |
| `sessions.image` | sessions | `ref` | `ImageData` `{mediaType, data}`: the image a reference stands for. With `imageRefs`, `sessions.get` and `sessions.messages` send each image of a message or tool result that is longer than 8 KB in base64 as `{mediaType, data: '', ref}`, so a page of history stays small; the web app fetches the image once it comes within 800 px of the screen. An unknown `ref` is `not_found` |
| `sessions.output` | sessions | `ref` | `{content}`: the whole of a tool output that came cut short. With `trim`, `sessions.get` and `sessions.messages` send the first 4000 characters of a longer `tool_result` (400 of a subagent's step) with `cut: {ref, length}`; the web app fetches the rest when the card is opened. An output less than half as long again as the limit is sent whole. An unknown `ref` is `not_found` |
| `sessions.create` | sessions | `kind:'code'\|'chat'`, `profileId`, `model?`, `cwd?` (inside `fileRoots`), `permissionMode?`, `prompt`, `images?`, `attachments?`, `title?`, `background?`, `effort?: 'default'\|'low'\|'medium'\|'high'\|'xhigh'\|'max'`, `browser?: boolean` | `SessionInfo`. Without `model` the account's default for that kind. `bad_request` with `details: {reason}` when the kind is not available for the account and model (see "Session kinds") |
| `sessions.send` | sessions | `id`, `prompt`, `images?`, `attachments?` | `{}` (continues or resumes). `images` is at most 8 `ImageData` `{mediaType, data}` (base64). When the session's kind on its account and model takes no images (`kinds[kind].images` false: ChatGPT, Google, Codex-based API code, a model without vision) a message with images is refused with `bad_request` and nothing is stored; the same goes for `sessions.create`. `attachments` is at most 10 ids of finished `sessions.upload`s, 50 MB together; see "Attachments" below |
| `sessions.upload` | sessions | `name`, `size`, `mediaType?`, `data`; then `id`, `offset`, `data` | `UploadState` `{id, received}`. Uploads a file for `attachments` in chunks of at most 1 MB (`data` base64), so no frame passes the limit of a connection: the first call starts the upload, each next one names it and the `offset` it goes on from, which is the `received` of the answer before (`conflict` otherwise). A file is at most 25 MB (`bad_request`), and data past `size` drops the upload. An upload goes with one message only; one no message took is dropped after a day, when the daemon restarts, or when newer uploads need its room (256 MB together). An unknown `id` is `not_found` |
| `sessions.interrupt` | sessions | `id` | `{}` (stops the turn; background tasks keep running) |
| `sessions.stopTask` | sessions | `id, taskId` | `{}` (stops one subagent or background task) |
| `sessions.close` | sessions | `id` | `{}` (ends the session's Claude Code process and its tasks) |
| `sessions.approve` | sessions | `id`, `aid`, `allow: boolean`, `remember?: 'session'`, `updatedInput?` | `{}`. `updatedInput` (an object, used only with `allow: true`) replaces the tool's input: the answers to an `AskUserQuestion` card |
| `sessions.update` | sessions | `id`, `title?`, `permissionMode?`, `model?`, `effort?`, `browser?`, `computer?`, `archived?`, `hidden?`, `autoCompact?` | `SessionInfo`. A `hidden` session is in no list (sidebar, archive, quick search, Master, the session tools), but opens by its id and still asks for approval. `computer: true` needs a code session (`bad_request`) and computer use on in Settings (`forbidden`); see "10. Computer use". A new `model` must be available for the session's kind (`bad_request` with `details: {reason}`). `autoCompact` switches compacting on its own for this session only; until it is set the session follows the setting `autoCompact` (`SessionInfo.autoCompact` is then `null`) |
| `sessions.delete` | sessions | `id` | `{}` |
| `sessions.transfer` | sessions | `id`, `toProfileId`, `model?` | new `SessionInfo` with `transferredFrom = id`. The session's kind must be available on the target (`bad_request` with `details: {reason}`). The transcript carries over (same conversation, other token) for code between Claude Code accounts on the same backend (two Claude accounts, two Ollama accounts, or API accounts with the same code base URL; never Claude and Ollama, whose transcripts carry each other's thinking signatures) and for chat between Claude accounts; everywhere else the history goes along as text with the next turn |
| `sessions.commands` | sessions | `id`, or `cwd?`, `profileId?` | `{commands: CommandInfo[]}` `{name, description, kind:'command'\|'skill', hint?}`: custom commands and skills from the profile's config dir (with the skills of section 4.11 that apply to it) and `cwd/.claude` |
| `sessions.files` | sessions | `id, q`, or `cwd?, q` | `{files: string[]}` (@-mention search under the session's cwd) |
| `sessions.rewind` | sessions | `id`, `messageId`, `dryRun?` | `RewindResult` `{canRewind, error?, filesChanged?, insertions?, deletions?}` (Claude Code: puts the files back as they were at a user message) |
| `sessions.undoTo` | sessions | `id`, `messageId?` | `UndoResult` `{session, text, images}`: takes the conversation back to before a user message, which with its text and images is returned for the composer. `messageId` is that message, or another one of its turn (such as the note of a model switch); without it, the last user message. The message and everything after it leave the history (`session.history` with `from`). When Claude Code switched the model on its own in what goes, and the model was not changed by hand since, the session gets back the model it had before. Claude Code sessions and Claude chats keep running on the same transcript: the next turn resumes it at the last entry before the message, in a new process; with a single turn dropped Claude Code checks that nothing else goes (`resumeDropsTurn`), with more ezAI checks that every prompt in the dropped part of the transcript is one of the dropped messages. Should Claude Code still refuse, that turn fails with `conflict` and the messages come back (`session.history` without `from`). Going back to the first message of Claude Code's conversation starts a new one. Chats on Ollama and API accounts only lose the messages. Errors: `conflict` with `details: {reason}`: `running`, `tasks_running` (background tasks), `no_transcript`, `not_in_transcript` (a message Claude Code never got under its id, such as one sent again after a restart), `not_on_chain` (compacted since), `unknown_turn` (the transcript has messages after it that the chat does not show); `bad_request` with reason `unsupported` (ChatGPT and Google code sessions); `not_found` (unknown message, or `no_user_message`) |
| `sessions.mcp` | sessions | `id` | `{alive, servers: {name, status, error?, tools?}[]}` (the MCP servers of the live process; `tools` is a count) |
| `sessions.mcpToggle` | sessions | `id`, `name`, `enabled` | `{}` |
| `sessions.handover` | sessions | `id`, `toProfileId`, `model?`, `writerProfileId?` | new `SessionInfo` started from a generated handover document. An Ollama or API writer writes it in a chat turn (no tools) when its model can chat. The new session keeps the kind when the target has it, else takes the other one |

`SessionInfo` also carries `effort` (default `'default'`: the SDK option is left unset), `browser` (the side browser tools are available: always true for code sessions) and `context?: {used, window} | null` (context fill after the last turn: input + cache read + cache write tokens of the last main-thread call; window = `contextWindow` of the main model from `modelUsage`). `turnPermissionMode?` is there while a running turn keeps another mode than `permissionMode`: ChatGPT takes a mode change with the next message, Claude and Google take it during the turn. `workers?` counts the subagents and background tasks at work, also while `status` is `idle`; every change of it emits `session.updated`. A process that ends takes its tasks along: they become `stopped`.

Permission modes: `ask` (default), `accept-edits`, `plan`, `bypass`. Statuses: `idle`, `running`, `waiting_approval`, `limit_reached`, `error`, `done`.
Possible errors: `not_found` (with `details: {reason: 'no_folder', path}` when the folder is one of `fileRoots`, such as the default, and does not exist: Settings › Folders can create it), `forbidden` (cwd outside roots), `bad_request` (also with `details: {reason}` for a kind the account or model cannot run), `unavailable` (no token, key, binary, Ollama or API provider), `limit_reached`.

The system note of a model switch Claude Code made itself carries `switch: {from, to}`.

Message parts (`MessagePart`): `text`, `thinking`, `tool_use {toolUseId,name,input}`, `tool_result {toolUseId,content,isError?,images?}` (`images`: what a tool returned as pictures, such as a screenshot) `image {mediaType,data}` (a picture the user sent along, base64) and `file {name, path, size, mediaType}` (a file the user sent along, see "Attachments"). A system message with a `compaction {auto, summary?, tokensBefore?}` part marks where the conversation was compacted (see below).

### Attachments

A message can carry files of any type besides its images. The client uploads each with `sessions.upload` and names the uploads in `attachments` of `sessions.create` or `sessions.send`. The daemon moves them into a folder of the session, `attachments/<session id>` in the ezAI home, outside the session's own folder: the file name without folders, control characters or leading dots, and `name (2).ext` when the name is taken. The user message gets a `file` part for each, and the folder goes when the session is deleted. A message that is refused (also `conflict` for a running engine that cannot take it in) moves nothing, and its uploads can go with the next try.

What the engine gets:

* **Code sessions**: after the text, `Attached files:` and the absolute path of each file, which the engine reads with its own tools. Claude Code gets the folder as an additional directory, so it reads there without asking; the folder exists before Claude Code starts, because it leaves out one that does not. Codex's sandbox lets it read anywhere in every mode, so it reads them as any file outside its folder. Google gets a read of a file in it answered without asking, in every mode.
* **Chat sessions** have no tools: a UTF-8 text file of at most 100 KB goes into the message as `<file name="...">` with its text, and any other file is refused with `bad_request`. The text is read from the file at each turn.

### Compacting

A conversation that fills its model's context is compacted: summarised, so the session can go on. Sending `/compact` (optionally followed by what the summary should focus on) does it by hand in every session but one on an ACP agent (Google); with the setting `autoCompact` on (the default) it happens on its own once the context passes `autoCompactPercent` (default 80) of the model's window. Either way the session gets a system message with a `compaction` part (`auto` says which), and a manual compaction has no assistant reply.

* **Claude Code** compacts itself. `/compact` goes to it as a prompt; the settings reach it as `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` or, when off, `DISABLE_AUTO_COMPACT=1`, and on an API account other than Anthropic also `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. Its `compact_boundary` becomes the `compaction` note, with `tokensBefore`.
* **Codex** compacts its thread on `thread/compact/start`. Its thread starts and resumes with `config` `model_context_window` and `model_auto_compact_token_limit` when the window is known (listed by the API account's provider, or reported by Codex in an earlier turn, which reaches it with its next process); off is a limit no conversation reaches. Its `contextCompaction` item becomes the note.
* **ezAI's own chats** (API and Ollama) ask the model for a summary and store it as `summary`; from then on they send the summary in place of the messages before it. On its own, an API chat compacts after a reply that passed the threshold, or before a turn when the context already had; the window is the one the provider lists. An Ollama chat compacts only by hand: Ollama does not say how much context its server gives a model.

The window of an API account's model is what its `/models` lists. A llama.cpp server lists the context the model was trained with as `context_length`; ezAI takes `meta.n_ctx` of the entry instead, divided by the `--parallel` slots its `status.args` name, and when an entry has no `meta` it asks the server's `/props` (the server is known by its `server` header) for `default_generation_settings.n_ctx`.

```jsonc
{"id":10,"op":"sessions.create","params":{"kind":"code","profileId":"personal","prompt":"say ok","cwd":"/Users/me/Projects/x"}}
→ {"id":10,"ok":true,"result":{"id":"4c0f…","kind":"code","profileId":"personal","model":"sonnet","status":"running", …}}
// then events:
{"ev":"session.delta","sid":"4c0f…","messageId":"m1","part":"text","text":"ok"}
{"ev":"session.message","sid":"4c0f…","message":{"id":"m1","role":"assistant","parts":[{"type":"text","text":"ok"}],"createdAt":"…"}}
{"ev":"session.usage","sid":"4c0f…","profileId":"personal","model":"sonnet","inputTokens":10,"outputTokens":5,"cacheReadTokens":0,"cacheWriteTokens":0}
{"ev":"session.updated","session":{ … "status":"idle" }}
```

Approval flow: the runtime emits `session.approval {sid, aid, tool, input, suggestions?, remember, url?}` and the session status becomes `waiting_approval`; the client answers with `sessions.approve {id, aid, allow, remember?, updatedInput?}`. With `remember: 'session'` the daemon stores a rule for the session and answers later requests that the rule covers itself (see [security.md](security.md#claude-subscriptions) for what a rule covers); `suggestions` are never applied.

`PendingApproval` is `{aid, tool, input, suggestions?, remember, url?}`. `remember` says what `remember: 'session'` would store, so a client can word its lasting answer from it: `{kind, label, folder?}` with `kind` one of `command` (that exact command line, `label` is the command), `program` (a read-only program, `label` is e.g. `ls` or `rg`; `folder` is set for the programs that read files, whose file arguments must then lie inside that working folder and outside its dot-paths, symlinks resolved), `path` (file tools inside the working folder, outside its dot-files and dot-folders, symlinks resolved, `label` is that folder), `origin` (a browser page load, `label` is e.g. `https://example.com`) or `tool` (the whole tool, `label` is its name). It is `null` when nothing would be stored (a browser search, a file outside the folder or a dot-path inside it, or a call ezAI cannot hold a rule to; a browser search is `navigate` or `new_tab` with text that is not a URL); a client then offers only a one-off answer. `url` is there for `mcp__browser__navigate` and `mcp__browser__new_tab`: the page the call loads, as the daemon reads the input (a bare host gets a scheme, other text becomes a search URL).

### 4.4 Files (scope `files`)

Paths must be absolute or start with `~/` (relative paths: `bad_request`). The deepest existing ancestor is realpath'd and must stay inside a realpath'd `fileRoots` entry; `..` traversal, escaping symlinks and write/mkdir/rename targets outside the roots return `forbidden`. Reads are capped at 5 MB.

| Op | Params | Result |
| --- | --- | --- |
| `files.roots` | | `string[]` |
| `files.list` | `path`, `showHidden?` (default false) | `FileEntry[]` (`isDir?: boolean` is set on `type:'symlink'` entries pointing at a directory inside the roots) |
| `files.read` | `path` | `{content?, encoding:'utf8'\|'base64', size, mime, truncated, mtime, writable}`; `content` is omitted for non-image binaries (NUL byte in the first 8 KB) and images over 5 MB; images up to 5 MB come back base64. `mtime` (ISO) is the version that was read; `writable` is false when the daemon may not write the file |
| `files.write` | `path`, `content`, `encoding?`, `expectedMtime?` | `{size, mtime}` (content over 25 MB: `bad_request`). With `expectedMtime` (the `mtime` of `files.read`) the write is refused with `conflict` when the file has changed or disappeared since; without it the file is overwritten |
| `files.stat` | `path` | `FileEntry` |
| `files.mkdir` | `path` | `{}` |
| `files.rename` | `from`, `to` | `{}` (target exists: `conflict`; roots cannot be renamed) |
| `files.preview` | `path`, `cwd?` | `{url}`: a sandboxed `/preview/<token>/<name>` URL for the side browser |
| `files.resolve` | `path`, `cwd?` | `{path, kind, size, mtime}`: the real file behind a path as a chat names it. A relative path is looked up like `files.preview` does (session folder `cwd`, then around the roots). `kind` is `text`, `html`, `image`, `pdf` or `binary` (NUL byte in the first 8 KB); outside the roots: `forbidden` |
| `files.delete` | `path` | `{trashedTo}`: moves the item to `<root>/.ezai-trash/<ISO-timestamp>-<name>` (hidden in listings unless `showHidden`); a symlink is moved as a link; roots cannot be deleted |

Mutating ops are audited with short summaries (never contents). Missing paths give `not_found`.

### 4.5 Models (scope `models`)

| Op | Params | Result |
| --- | --- | --- |
| `models.list` | | `LocalModel[]` (Ollama) |
| `models.ps` | | `LocalModel[]` currently loaded |
| `models.claude` | | `ModelOption[]` (the Claude model aliases `opus`, `sonnet`, `haiku`, `fable`) |
| `models.pull` | `name` | `{}` immediately; progress arrives as `models.pull` events. A second pull of the same name fails with `conflict` |
| `models.delete` | `name` | `{}` |
| `models.unload` | `name` | `{}` |
| `models.ollamaStatus` | | `{installed, brew, running, setting}` (all booleans; `setting` is true while `models.ollamaSetup` is at work) |
| `models.ollamaSetup` | | `{}` immediately; progress arrives as `models.setup` events. Scope `admin`: it installs software |
| `models.hardware` | | `ModelHardware`: `{platform, arch, chip?, memory, unified, gpus: [{name, memory}], fast, max, diskFree}` in bytes. `chip` from sysctl (macOS) or the CPU; `gpus` from `nvidia-smi` (empty when it is absent or fails within 3 s); `fast` is what a model runs well in: about 2/3 of the memory on Apple Silicon (3/4 above 36 GB, or `iogpu.wired_limit_mb` when set), the VRAM with an NVIDIA GPU, else half the memory; `max` the most it can take slowly (90% of the memory, or the VRAM plus half the memory); `diskFree` the free space where Ollama keeps its models (`OLLAMA_MODELS`, `~/.ollama/models`, or `/usr/share/ollama/.ollama/models`), null when unknown. Read at most once a minute |
| `models.catalog` | | `ModelCatalogResult`: `{models: StoreModel[], picks: {chat?, code?, small?}, hardware: ModelHardware, local, source: 'live'\|'bundled', checked}`. The models are a curated list of Ollama library tags (`daemon/src/lib/model-catalog-data.ts`, made with `scripts/model-catalog.mjs` from ollama.com and the registry). Each tag is checked at `registry.ollama.ai` (manifest only: no cookies, no redirects, 15 s, 4 MB, an unknown shape is ignored): its size is the registry's, a 404 drops it. `source` is `live` when every tag answered, then cached a day; otherwise the bundled sizes, asked again after 15 minutes. The first call waits at most 6 s for the registry. A `StoreModel` is `{name, family, params?, size, sizeMax?, context?, capabilities: ('tools'\|'vision'\|'thinking'\|'embedding')[], uses: ('chat'\|'code'\|'reasoning'\|'small')[], fit}`; `size` is the exact download, `sizeMax` the largest build of the tag ollama.com lists (MLX, NVFP4), when bigger. `fit` is `no_space` when the largest build exceeds `diskFree`, else with need = largest build × 1.2: `runs` (need ≤ `fast`), `tight` (≤ `max`) or `too_big`; `unknown` for all when Ollama is not on this computer (`local: false`). `picks` holds, per use, the biggest model that `runs` |

| `models.hfSearch` | `kind: 'text'\|'image'`, `q?` (words, a repository or its address), `sort?: 'trending'\|'downloads'\|'new'` | `HfModel[]` `{repo, downloads, likes, license?, params?, context?, vision?, family?}`, at most 30, from Hugging Face's search. `text`: GGUF repositories with a chat template. `image`: variants of the image models ezAI knows (section 4.17); `family` names which. What needs an account there is left out |
| `models.hfBuilds` | `kind`, `repo` | `HfBuilds` `{repo, license?, gated, builds: {label, install, size, fit}[], pick, split}`, smallest build first. For `text` every quantization is checked at the hub's registry, the one Ollama reads: `size` is what Ollama gets, a vision model's projector included, and a tag it does not have is left out; `install` is the name for `models.pull`. For `image` `install` is the file for `images.add`, and `size` counts the other parts of the family. `pick` is the best build up to Q4_K_M that `runs`; `split` says there are only builds in several files, which Ollama cannot take |

A name that starts with `hf.co/` or `huggingface.co/` is not pulled by Ollama, whose own download breaks on the hub's answers (ollama/ollama#20912). The daemon reads the manifest and streams each file from the hub into Ollama's store (`/api/blobs`, which checks the digest), goes on where a broken connection left off, and makes the model with the template and parameters the hub gives (`/api/create`). `status` is then `pulling` and `installing`.

Errors: `unavailable` when Ollama is not reachable (`models.list`/`ps`). A pull error, including Ollama being down, arrives as a `models.pull` event with `done:true` and `error`. Pull events are throttled to about 5 per second; `status` is Ollama's status string plus `starting`, `success` and `error`.

### 4.6 Usage, routines, tasks (scope `sessions`)

| Op | Params | Result |
| --- | --- | --- |
| `usage.summary` | `from?` (inclusive), `to?` (exclusive), `groupBy: 'profile'\|'model'\|'day'\|'session'`, `tzOffset?` (minutes east of UTC, default 0: where `day` cuts the days; it is the client's offset at query time and holds for the whole range, so in a range that crosses a daylight-saving change the days on the other side are cut an hour off) | `UsageRow[]` `{key, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, turns}` (tokens, not money; rows come from the `session.usage` event) |
| `system.stats` | | `SystemStats` `{at, cpu, cores, load, memTotal, memUsed, daemonRss, host, platform}`: this computer's processor share (0 to 1, measured over 250 ms) and memory in bytes; scope `sessions` |
| `routines.list` | | `Routine[]` |
| `routines.create` | `name, cron, enabled, profileId, model?, cwd?, prompt, permissionMode, concurrency:'skip'\|'queue', sessions?:'list'\|'archive'\|'hidden'` | `Routine`. `sessions` is where the sessions of its runs are kept: in the session list (default), in the archive, or `hidden`, only reached from the routine |
| `routines.update` | `id`, any routine field (empty string for `model`/`cwd` clears it) | `Routine`. Another `sessions` also moves the sessions of earlier runs that are still where the old value put them; one the user archived or took out stays |
| `routines.delete` | `id` | `{}`. Its hidden sessions move to the archive |
| `routines.run` | `id` | `TaskInfo` (status `queued` and `sessionId:''` when queued) or `{skipped:true}` when the skip policy applies |
| `tasks.list` | `routineId?`, `status?`, `limit?` | `TaskInfo[]` |
| `tasks.get` | `id` | `TaskInfo` |
| `tasks.start` | `profileId`, `model?`, `cwd?`, `prompt`, `permissionMode?` (default `plan`), `title?` | `TaskInfo` (background session) |

`routines.create`/`update` and `tasks.start` refuse an account and model that cannot run code sessions (`bad_request` with `details: {reason}`, see "Session kinds"); so do `agents.create`/`update`. `TaskInfo.sessionId` is `''` while the task is `queued`. Cron expressions are 5-field (`*`, lists, ranges, steps, month/day names; day-of-month and day-of-week both restricted means either matches) in local time. Runs missed while the daemon was down are not caught up.

### 4.7 Agents (scope `sessions`)

An agent is a standing worker: name, role, instructions, a profile, optional model and folder, and a permission mode (default `accept-edits`). It works through its jobs one at a time; each job runs as a background session (via the tasks service). When the session ends the job goes to `review` with the agent's last report as `result`; the user approves it (`done`) or sends it back with feedback (`todo` again, the feedback is added to the prompt). A job that cannot start or fails becomes `error` and can be retried. Paused agents keep their jobs in `todo`. A running job whose session did not outlive a daemon restart becomes `error` (`interrupted by daemon restart`).

| Op | Params | Result |
| --- | --- | --- |
| `agents.list` | | `Agent[]` (`status`: `idle`, `working`, `paused`; `open`: jobs not yet done) |
| `agents.create` | `name`, `profileId`, `role?`, `instructions?`, `model?`, `cwd?`, `permissionMode?` | `Agent` |
| `agents.update` | `id`, any create field, `paused?` | `Agent` (resuming starts the next waiting job) |
| `agents.delete` | `id` | `{}` (also deletes its jobs) |
| `agents.jobs` | `agentId?` | `AgentJob[]`, newest first |
| `agents.jobCreate` | `agentId`, `title`, `description?` | `AgentJob` (status `todo`; starts at once when the agent is free) |
| `agents.jobDecide` | `id`, `decision:'approve'\|'revise'`, `note?` | `AgentJob` (`note` is required for `revise`; only jobs in `review`) |
| `agents.jobRetry` | `id` | `AgentJob` (only failed jobs) |
| `agents.jobDelete` | `id` | `{}` (not while running) |

Events: `agent.updated {agent}`, `agent.deleted {id}`, `agent.job {job}`, `agent.jobDeleted {id, agentId}`.

### 4.8 Themes (scope `sessions`)

| Op | Params | Result |
| --- | --- | --- |
| `themes.list` | | `ThemeMeta[]` `{id, name, mode:'dark'\|'light', extends?}` sorted by id; built-in themes plus user themes |
| `themes.get` | `themeId` (`id` is accepted too) | `Theme` `{id, name, mode, extends?, tokens, css?}` with the `extends` chain already merged (child wins) |

Errors: `bad_request` for an id that is not `[a-z0-9-]+`, `not_found` for an unknown or invalid theme. Theme files with invalid ids, token names or values are skipped. See [theming.md](theming.md).

```jsonc
{"id":5,"op":"themes.get","params":{"themeId":"default-light"}}
→ {"id":5,"ok":true,"result":{"id":"default-light","name":"…","mode":"light","extends":"default-dark","tokens":{"bg":"oklch(…)", …, "radius":"10px"}}}
```

### 4.9 Update (scope `sessions`; `update.apply` needs `admin`)

ezAI updates itself from its own git checkout. "Latest" is `origin/main` after `git fetch origin main`, and the only way forward is a fast-forward: nothing that could overwrite local work is ever run.

| Op | Params | Result |
| --- | --- | --- |
| `update.status` | | `UpdateStatus`, the last known one (no network) |
| `update.check` | | `UpdateStatus` after asking origin. Error `unavailable` when the fetch fails |
| `update.apply` | | `UpdateStatus` after the update. Errors: `conflict` (an apply is already running), `unavailable` (the fetch or the merge failed; nothing changed) |

`UpdateStatus` is `{state, rev, behind, commits: {sha, subject}[], checkedAt, supervised, manualRestart, applying, last?}`:

* `state` says whether ezAI can update. Everything but `ok` is a reason it will not, and none is an error: `not_git` (not its own git checkout), `no_origin` (no remote called origin), `dirty` (tracked files have local changes), `diverged` (local commits that are not on origin/main). `update.apply` on such a checkout changes nothing and answers with the status.
* `rev` is HEAD (`null` for `not_git`), `behind` the number of commits on origin/main the checkout lacks, `commits` those commits newest first (at most 50), `checkedAt` when origin was last asked (`null` before the first check).
* `supervised`: the daemon runs under the supervisor of `ezai start`, which restarts it after an update and rolls back when the new daemon does not come up. `manualRestart`: an applied update is not fully running, ezAI has to be restarted by hand (no supervisor, or the supervisor's own code changed and nothing relaunches it).
* `last` is how the last update ended: `{at, from, to, result, error?}` with `result` `updated`, `preflight_failed` or `install_failed` (the new version did not start in a trial run, or `npm ci` or the build failed; ezAI went back to `from` and kept running), `rolled_back` (the new daemon did not come up after the restart; the supervisor went back to `from`) or `rollback_failed` (going back did not work either).

`update.apply` fetches, fast-forwards, runs `npm ci` only when `package-lock.json` changed, runs `npm run build` only when the daemon runs from `daemon/dist` and its sources changed (both under the phase `install`), and starts the new code once in a separate process on an empty temporary home (`ezai preflight`, through the same CLI file the daemon was started from). Each step is announced with `update.progress`. When the install, the build or the trial fails it goes back to the previous commit with `git reset --keep`, which refuses rather than overwrite a file edited in the meantime.

While `update.apply` runs, until the restart that follows it, and for as long as `manualRestart` holds because this daemon runs older code than the checkout has, `sessions.create` and a `sessions.send` that would start a turn answer `unavailable` (`update in progress: …` or `restart needed: …`). A turn that already runs goes on and still takes messages.

On success `update.applied {rev, web, desktop, daemon}` says what changed. With `daemon: false` nothing restarts: a client reloads when `web` is true, the desktop app relaunches when `desktop` is true. With `daemon: true` the daemon restarts right after this event (the reply to `update.apply` comes first): the client waits for its reconnect, then does the same. If the new daemon does not come up the supervisor starts the old one again; `hello.rev` is then unchanged and `update.status` has `last.result: 'rolled_back'`.

### 4.10 Memory (scope `sessions`)

A memory block is text the user wants every session of some accounts to know, such as how to write commits. `MemoryBlock` is `{id, title, text, enabled, scope, order, createdAt, updatedAt}`; `scope` is an `AccountScope`: `'all'` (every account, also ones added later) or a list of profile ids (at most 200). Skills, saved prompts and MCP servers use the same type. Removing an account takes it out of every list (a list can end up empty: the block then applies to nobody), and clients get `memory.updated`.

| Op | Params | Result |
| --- | --- | --- |
| `memory.list` | | `MemoryBlock[]` in order |
| `memory.create` | `title` (1..200 chars), `text` (1..10000), `enabled?` (default true), `scope?` (default `'all'`) | `MemoryBlock`, last in the list |
| `memory.update` | `id`, any create field | `MemoryBlock` |
| `memory.delete` | `id` | `{}` |
| `memory.reorder` | `ids`: every block id once, in the new order | `MemoryBlock[]` |

Each op that changes something emits `memory.updated {blocks}` with the whole list. Errors: `not_found` for an unknown block or a profile id in `scope` that is no account; `bad_request` for a title or text that is empty after trimming, an empty `scope` list, more than 50 blocks or more than 40000 characters of text over all blocks, and `ids` that are not every block once. The audit log gets the title (cut at 80 characters), never the text.

What a session is told is a header and each enabled block that applies to its account, in order:

```text
Memory from ezAI (set by the user):

## Commits
Always a short message, no description, no co-author. Never push yourself.
```

It is read at the start of every turn, so a change counts from the next message; a turn that is running keeps what it started with. Per engine:

| Engine | How |
| --- | --- |
| Claude Code (Claude, Ollama and Anthropic-compatible API code) | `systemPrompt: {type: 'preset', preset: 'claude_code', append: <memory>, snapshot: false}`. Code sessions always run on Claude Code's own system prompt; `snapshot: false` keeps Claude Code from recording the prompt in the transcript, so a resumed session gets the current memory. The memory is part of what decides whether a warm process is reused: a changed memory starts a new process that resumes the conversation |
| Claude chat (Agent SDK, no tools) | after the chat's short system prompt (`{type: 'custom', prompt, snapshot: false}`), with the same process rule |
| Codex (ChatGPT, OpenAI-compatible API code) | `developerInstructions` on `thread/start` and `thread/resume` of the app-server; a changed memory starts a new Codex that resumes the thread with the new instructions. Codex may keep the earlier instructions in the thread's history, so text that was removed can still be in the earlier part of a conversation |
| ACP (Google) | ACP has no system instructions: the first prompt each agent process gets starts with the memory between `<ezai-memory>` and `</ezai-memory>` lines; a changed memory starts a new process, whose first prompt carries it again |
| Direct chat (API Anthropic and OpenAI, Ollama) | after the chat's system prompt (Anthropic `system`, OpenAI the first `system` message); Ollama chat, which has no system prompt of its own, gets the memory as its first `system` message |

Handover documents, limit refreshes and model lists run without memory.

### 4.11 Skills (scope `sessions`; `skills.import` needs `files` as well)

A skill is a folder with a `SKILL.md` in ezAI's skills folder (`~/.agents/skills`, see `EZAI_SKILLS_DIR` in section 6), as Claude Code and Codex define it: frontmatter with `name` and `description`, then the instructions. The folder is the list: skills put there by hand or by another tool show up as well, a folder without `SKILL.md` or whose name starts with a dot does not. The database holds only whether a skill is on and its `scope` (as for memory: `'all'` or profile ids; removing an account takes it out of every list). `Skill` is `{id, name, description, folder, enabled, scope, updatedAt}`: `id` is the folder's name, `name` and `description` come from the frontmatter (`name` falls back to the folder), `updatedAt` is when `SKILL.md` changed.

| Op | Params | Result |
| --- | --- | --- |
| `skills.list` | | `{dir, skills: Skill[]}`: the skills of the shared folder by folder name, then the staged ones (`~/.ezai/skills-staged`) that no shared skill has the name of; at most 500 of each folder |
| `skills.get` | `id` | `Skill` with `text`, the whole `SKILL.md` |
| `skills.create` | `name` (lower-case letters, digits and `-`, at most 64), `description` (1..1024), `instructions?`, `enabled?` (default true), `scope?` (default `'all'`) | `Skill`; writes `<dir>/<name>/SKILL.md` |
| `skills.import` | `path` (a folder inside `fileRoots`), `enabled?`, `scope?` | `Skill`; the folder is copied in under the frontmatter `name` (or its own name), without symbolic links, `.git` and `node_modules`, at most 500 files and 20 MB |
| `skills.update` | `id`, `text?` (the new `SKILL.md`, 1..100000), `enabled?`, `scope?` | `Skill`; the scope is checked before anything is written |
| `skills.delete` | `id` | `{}`; removes the folder (a symbolic link in the skills folder is removed, not what it points to) |
| `skills.search` | `q` (at least 2 characters) | `SkillHubResult[]` `{source, skillId, name, installs, path?, ref?}`, at most 50: the search of skills.sh (`GET https://skills.sh/api/search?q=`), or, when `q` is a GitHub URL or `owner/repo[/path]`, the skills of that repository or folder (`installs` null, `path` the folder, `ref` the commit) |
| `skills.preview` | `source` (`owner/repo`), `skillId?`, `path?` (a folder in the repository), `ref?` (branch, tag or commit; default the default branch) | `SkillPreview`: `{source, skillId, name, description, rev, path, files: {path, size}[], links, bytes, fits, fields, text, installAs, installed}`; `rev` is the commit read, `links` the symbolic links that are left out, `fits` whether it is within the install limits, `fields` the frontmatter, `text` the `SKILL.md`, `installAs` the folder name it would get and `installed` whether that is taken |
| `skills.install` | the params of `skills.preview`, `scope?` | `Skill`, switched off; only the skill's folder is downloaded, from `rev` when the client passes it back as `ref`, into `~/.ezai/skills-staged/<name>` (its `folder`). The first `skills.update` with `enabled: true` moves it into the skills folder |

Each op that changes something emits `skills.updated {skills}`. Errors: `not_found` for an unknown skill or a profile id in `scope` that is no account; `conflict` for a name that is taken; `bad_request` for a name that is no slug, an empty description or text, an empty `scope` list, an import folder without `SKILL.md`, one in the skills folder already, or one that is too big, more than 500 skills, an `id` longer than 64; `forbidden` for an import path outside `fileRoots`, or an import by a client without scope `sessions`.

Where `skills.preview` and `skills.install` look, as the `skills` CLI does: with `path`, that folder when it has a `SKILL.md`, else the skill folders under it. Without, the folders with a `SKILL.md` at the root, `skills/<name>/`, `skills/<category>/<name>/`, `.claude/skills/<name>/` and `.agents/skills/<name>/`, and only when there is none of those, any folder up to 5 deep (not in `.git`, `node_modules`, `dist`, `build`). `skillId` matches the folder's name or the slug of the frontmatter `name` (lower case, spaces and `_` to `-`, other characters dropped), which is what skills.sh calls a skill. The files come from the GitHub API (`/repos/<source>/commits/<ref>` and `/git/trees/<sha>?recursive=1`) and `raw.githubusercontent.com`, without cookies or redirects, with a 15 s timeout. The skill installs under its frontmatter `name` when that is a valid skill name, else its slug, with the limits and exclusions of `skills.import`; a path that would leave the folder refuses the install. More errors: `unavailable` when skills.sh or GitHub cannot be reached, hits its rate limit or answers with a shape ezAI does not know (`search unavailable`); `not_found` for an unknown repository or skill; `bad_request` for a repository with several skills and no `skillId`, a path out of the folder or more than 500 files or 20 MB.

Per engine, from the next message (a running turn keeps what it started with):

| Engine | How |
| --- | --- |
| Claude Code (Claude, Ollama and Anthropic-compatible API code) | a symbolic link per skill in `CLAUDE_CONFIG_DIR/skills`, made right after each change, before each code turn and for `sessions.commands` (only when the set changed since the last time; an unchanged `SKILL.md` is not read again). Only skills that are on and whose scope has the account are linked; links to the others are removed, folders of the account's own are left alone. Accounts that share a config dir (Claude accounts that are not isolated, Ollama) get what any of them has. The set of skills and their text are part of what decides whether a warm process is reused, so a change starts a new process that resumes the conversation. `sessions.commands` lists them with `kind: 'skill'` |
| Codex (ChatGPT, OpenAI-compatible API code) | the same links in `CODEX_HOME/skills`, which current Codex still reads (as a deprecated user location next to `~/.agents/skills`). Codex also reads `~/.agents/skills` itself, so every skill that is off or not for the account is switched off with `codex -c 'skills.config=[{path="<dir>/<id>/SKILL.md",enabled=false}, …]' app-server` (a path selector matches the real path, through links). A change starts a new Codex that resumes the thread |
| ACP (Google) and every chat | no skills: nothing is linked, links an earlier ezAI made are removed, and a Claude chat runs with `skills: []` |

### 4.12 Saved prompts (scope `sessions`)

A saved prompt is text the user calls with `/name` in the composer of any session or at New. The app expands it before sending, so every engine, chats included, gets an ordinary message; the daemon only stores the prompts. `SavedPrompt` is `{id, name, description, text, scope, createdAt, updatedAt}`.

| Op | Params | Result |
| --- | --- | --- |
| `prompts.list` | | `SavedPrompt[]` by name |
| `prompts.create` | `name` (lower-case letters, digits, `-` and `_`, at most 64; a leading `/` is dropped), `description?` (up to 300), `text` (1..20000), `scope?` (default `'all'`) | `SavedPrompt`; at most 200 prompts |
| `prompts.update` | `id`, any create field | `SavedPrompt` |
| `prompts.delete` | `id` | `{}` |

Each op that changes something emits `prompts.updated {prompts}`. Errors: `conflict` for a name that is taken; `bad_request` for a name that is no slug or is one of the app's own commands (`clear`, `model`, `mode`, `effort`, `rename`, `archive`, `export`, `cost`, `mcp`, `help`), an empty text, an empty `scope` list, more than 200 prompts; `not_found` as for memory.

How the app expands a line that starts with `/name` of a prompt whose scope has the session's account: what follows the name (trimmed, newlines kept) replaces every `$ARGUMENTS` in the text; a text without `$ARGUMENTS` gets it after a blank line. The expanded text is what is stored and shown. In the `/` suggestions the prompts of the account come with a "Prompt" label; a prompt with the name of a Claude Code command (a custom command, a skill, `/compact`) takes its place and is labelled "Prompt, instead of the command", so `/name` then always sends the prompt.

### 4.13 MCP servers (`mcp.list` scope `sessions`, the others `admin`)

MCP servers the user adds in ezAI, given to the code sessions of the accounts in their `scope` (as for memory: `'all'` or profile ids; removing an account takes it out of every list). `McpServer` is `{id, name, transport, command?, args?, env?, url?, headers?, enabled, scope, createdAt, updatedAt}`: `transport` is `stdio` (a program ezAI's engines start: `command`, `args`) or `http` / `sse` (a server at `url`, streamable HTTP or the older HTTP with server-sent events). The values of `env` (stdio) and `headers` (http, sse) are secrets: they go into the secret store (the Keychain on macOS, see [security](security.md#mcp-servers)) and are never sent back; `McpServer` has only their names. Changing or testing a server needs `admin`, since it is a program ezAI starts or a URL it sends secrets to.

| Op | Params | Result |
| --- | --- | --- |
| `mcp.list` | | `McpServer[]` by name |
| `mcp.create` | `name` (letters, digits, `-` and `_`, at most 64; not `browser` or `ezai`), `transport`, `command` (up to 1000 characters) and `args?` (at most 100, each up to 4000) (stdio) or `url` (http, sse; `http:` or `https:`, up to 2000), `env?` or `headers?` (`{name: value}`, at most 50, values up to 8192 characters), `enabled?` (default true), `scope?` (default `'all'`) | `McpServer` |
| `mcp.update` | `id`, any create field. `env` and `headers` are the whole new set: a string sets a value, `null` keeps the stored one of that name, a name left out is removed; left out altogether, the stored values stay. Another `transport` drops the values of the old one. The stored values are read only when some are kept, so when the secret store lost them, giving new ones (or switching transport) repairs the server | `McpServer` |
| `mcp.delete` | `id` | `{}`; its stored values go too |
| `mcp.test` | `id` | `McpTestResult` `{ok, error?, serverInfo?, tools: {name, description?}[]}`: ezAI starts the program (with its env, the usual folders on `PATH`, `HOME`) or connects, sends `initialize` and lists the tools, and gives up after 20 s. A failure is `ok: false` with the reason, in which any stored value is replaced by `***`; so is a secret store that cannot be read or lost the values. An event of a streamable HTTP answer that is not JSON (a keep-alive) is skipped |

Each op that changes something emits `mcp.updated {servers}`. Errors: `conflict` for a name that is taken (in any case); `not_found` for an unknown server or a profile id in `scope` that is no account; `bad_request` for a name that is no slug or `browser` or `ezai` (in any case), an empty command, a URL that is not http or https, an env or header name that is not one (env: `[A-Za-z_][A-Za-z0-9_]*`), a `null` for a name with no stored value, `env` for an http or sse server or `headers` for a stdio one, a control character, an empty `scope` list, more than 50 servers; `unavailable` when the secret store cannot be read or written, or lost values that `mcp.update` keeps (`enter them again`). The audit log gets the name of a server that is made and the id of one that changes, never a value.

The servers are read at the start of every turn: a change counts from the next message, and the servers of the account (their ids and when each last changed, no values) are part of what decides whether a warm process is reused, so a change starts a new process that resumes the conversation. A session host asks the daemon for them with the values, as it asks for the account's credentials, and keeps them nowhere. Calls of their tools go through the approval of the session's permission mode and its allow rules like any other tool, named `mcp__<name>__<tool>` where the engine says so. Per engine:

| Engine | How |
| --- | --- |
| Claude Code (Claude, Ollama and Anthropic-compatible API code) | the SDK's `mcpServers` (`{type: 'stdio', command, args, env}`, `{type: 'http' \| 'sse', url, headers}`), next to the side browser's `browser`; the account's own servers from its Claude Code settings still load. `sessions.mcp` lists them with the others |
| Codex (ChatGPT, OpenAI-compatible API code) | one block `[mcp_servers.<name>]` per server at the end of `CODEX_HOME/config.toml`, between two comment lines, rewritten before Codex starts; the rest of the file (the `ezai` model provider of an API account) stays. The file names variables, never values: an http server gets `url` and `env_http_headers = {"<header>" = "EZAI_MCP_SECRET_<n>"}`; a stdio server without env gets `command` and `args`, one with env runs through `/bin/sh -c 'export NAME="$EZAI_MCP_SECRET_<n>" …; unset …; exec "$0" "$@"' <command> <args>` with `env_vars = ["EZAI_MCP_SECRET_<n>", …]`, so it sees its variables under their own names. The values are in the environment of that Codex process only. Every server gets `default_tools_approval_mode = "prompt"`; Codex asks with an `mcpServer/elicitation/request` marked `_meta.codex_approval_kind = "mcp_tool_call"`, which ezAI answers from its approval (`accept` or `decline`; other elicitations are declined). Codex has no client for the older SSE transport: `sse` servers are left out |
| ACP (Google) | `mcpServers` of `session/new`, `session/load` and `session/resume`: stdio servers as `{name, command, args, env: [{name, value}]}`, http and sse ones as `{type, name, url, headers: [{name, value}]}` only when the agent says it can in `agentCapabilities.mcpCapabilities` (`http`, `sse`). The agent asks for its tool calls with `session/request_permission` as for its own tools, by tool kind |
| Chats (every account) | none: a chat has no tools |

### 4.14 Session tools (scope `session-tools`)

Every code session, on every engine, gets an MCP server named `ezai` next to the user's (section 4.13; chats get none): `node daemon/src/sessions/session-tools-main.ts` (`.js` in a build), started by the engine over stdio with two variables, `EZAI_TOOLS_URL` (this daemon's `ws://…/ws`) and `EZAI_TOOLS_TOKEN`. It signs in with that token and turns each tool call into one of the ops below; the daemon decides everything. Its tools, `mcp__ezai__<tool>` in the engines:

| Tool | Params | What |
| --- | --- | --- |
| `list_sessions` | | The sessions of this home that are not archived or hidden: id, title, account label, kind, folder, status; the calling session is marked self |
| `read_session` | `id`, `limit?` (1..100, default 20) | The newest `limit` messages as text, one block per message with its role and time; tool calls cut to 200 characters, tool results to 300, subagent parts left out, images as `[image]`; at most 30000 characters, the oldest blocks dropped first |
| `send_to_session` | `id`, `message` (1..100000) | Puts the message into that session as a new turn and returns at once, `queued` when the session is at work |
| `ask_session` | `id`, `message`, `timeoutSec?` (1..900, default 300) | The same, then waits for the end of that turn and answers its last text |

The token is `ezt_<session id>_<HMAC-SHA256 of the id>` under a key of the home (`~/.ezai/tool-token.key`, mode 600, made on first start), so it is per session, holds across restarts, and cannot be made without the key; the main token is never handed out. It signs in only on a direct local connection (§7). `ezai token --rotate` replaces the key along with the main token: the daemon closes the connections of the old tokens and refuses them, and since a session's MCP key covers its token, the session's next turn starts the tools again with a new one. A client signed in with it has `client.session` set, gets no events and can call only these ops; every other op is `forbidden`, and these ops are `forbidden` for any client without a session (the main token too).

| Op | Params | Result |
| --- | --- | --- |
| `sessionTools.list` | | `{sessions: ToolSession[]}`, `ToolSession` = `{id, title, account, kind, folder, status, workers?, self?}` |
| `sessionTools.read` | `id`, `limit?` | `{text}` |
| `sessionTools.send` | `id`, `message` | `{queued}` |
| `sessionTools.ask` | `id`, `message`, `timeoutSec?` | `ToolAnswer` `{answer, timedOut?, error?}`: `answer` is the text of the last assistant message of the turn the message started (null when it had none); `timedOut` when the wait ran out or the asking turn ended first (the message stays delivered or queued); `error` when the turn ended in an error or a usage limit |

Delivery: the message is stored as a user message with `from: {sid, title}` of the sending session and its own text; the engine gets it after one line, `[Message from another ezAI session, "<title>" (id <sid>). It is not from the user.]`. A session that is at work gets it after its running turn, never inside it; such messages wait in order in the daemon's memory (at most 20 per session; a daemon restart drops them) and each starts a turn of its own.

Checks, in order, before a send or an ask: the calling session exists and is a code session (`forbidden`); the target exists and is not archived or hidden (`not_found`); it is not the caller (`bad_request`); the caller's running turn was not itself started by a message from another session (`forbidden`: a loop brake); the caller is not in `plan` mode (`forbidden`); at most 10 messages per calling session per minute (`conflict`); then the user's approval unless the caller is in `bypass`. The approval is the ordinary one (`session.approval` on the calling session) with `tool` `mcp__ezai__send_to_session` or `mcp__ezai__ask_session` and `input` `{id, session, message}` (`session` is the target's title), so allow rules apply; a denial is `forbidden` (`the user declined`). The engines themselves ask nothing for the four tools: ezAI's approval answers their requests for them, and the daemon asks once it knows the target. `list_sessions` and `read_session` never ask. Codex gets `tool_timeout_sec = 960` for this server, so an ask is not cut at its default minute. Send and ask are written to the audit log with the target's id, never the message.

### 4.15 Voice

Speech to text for the microphone of the composers, on the computer that runs ezAI. Two ways: a recording the daemon transcribes when it is done (`voice.transcribe`, for a browser that has no speech recognition of its own, such as Firefox), and live dictation, where the audio goes to the daemon while it is spoken and the words come back at once (`voice.liveStart`). See [security](security.md#voice) for where the audio goes.

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `voice.status` | sessions | | `VoiceStatus` `{backend, ready, local: {whisper, ffmpeg, model, models: VoiceModel[], error}, api: {profileId, model, defaultModel}, language, live}`. `live` says this computer can dictate live (macOS 26 or later). `language` is what is spoken, two letters, or '' to let the browser's recogniser use its own language and Whisper detect it; a recording that names no language is transcribed in it. `backend` is `'local'`, `'api'` or null (off). `ready` says a transcription can run now: for `local` `whisper-cli` and `ffmpeg` were found and the chosen model is downloaded, for `api` the account still exists and is an API account on the OpenAI protocol (`profileId` is null otherwise). `VoiceModel` is `{name: 'base'\|'small'\|'medium'\|'large-v3-turbo'\|'large-v3', size, installed, received?}`, `received` while it downloads. `error` is why the last download failed |
| `voice.set` | admin | `backend?: 'local'\|'api'\|null`, `model?: 'base'\|'small'\|'medium'\|'large-v3-turbo'\|'large-v3'` (default `large-v3-turbo`), `profileId?: string\|null`, `apiModel?` (0..100 chars, '' for the preset's default), `language?` (two lowercase letters or '') | `VoiceStatus`; emits `voice.updated`. `bad_request` for another `language`, and for a `profileId` that is not an API account on the OpenAI protocol. Audited |
| `voice.download` | admin | `model` | `VoiceStatus` at once; progress and the end arrive as `voice.updated`. Downloads `ggml-<model>.bin` from `https://huggingface.co/ggerganov/whisper.cpp/resolve/main` (redirects followed) through a `.part` file into `voice/` in the ezAI home (mode 600), and keeps it only when its size and sha256 are the ones ezAI knows: `base` 147951465 bytes, `small` 487601967, `medium` 1533763059, `large-v3-turbo` 1624555275, `large-v3` 3095033483. `conflict` while that model downloads. Audited |
| `voice.remove` | admin | `model` | `VoiceStatus`; emits `voice.updated`. Deletes the model, or stops its download. Audited |
| `voice.transcribe` | sessions | `size`, `mediaType`, `language?`, `data`; then `id`, `offset`, `data` | `VoiceTranscript` `{id, received, text}`. A recording in chunks of at most 1 MB (`data` base64), as `sessions.upload` takes a file: each next call names it and the `offset` it goes on from (`conflict` otherwise). `text` is null until the last chunk is in; that call answers once the audio is transcribed (an empty string when nothing was said). A recording is at most 10 MB (`bad_request`), `mediaType` an `audio/` type (its parameters dropped), `language` two lowercase letters. `unavailable` when `ready` is false, when the account's key is missing, or when whisper-cli fails; `bad_request` for audio ffmpeg cannot read. Only the client that started a recording can continue it (`not_found` for another); one client has one recording at a time, a recording without a chunk for 2 minutes is dropped, and at most 8 come in at once (the oldest make room) |
| `voice.liveStart` | sessions | `language?` (two letters, or a locale such as `nl-BE`; default the language of `voice.set`, else `en`) | `{id}` once the recogniser listens. Starts a live stream for the calling client: Apple's `DictationTranscriber` in a helper process of its own (see below). `unavailable` when `live` is false or the helper could not be built or started (the message says why), `bad_request` for a `language` that is no locale, `conflict` when 4 streams already run. One client has one stream: a new one ends its old one |
| `voice.liveAudio` | sessions | `id`, `data` | `{}`. The next piece of audio: 16 kHz mono signed 16 bit PCM, little endian, in base64, at most 64000 bytes (two seconds) a call. `not_found` for a stream that is not the caller's. Audio may come in at most twice as fast as it is spoken after a burst of 10 seconds: past that the stream ends and the call is `conflict`. A stream takes an hour of audio, then it ends |
| `voice.liveFinish` | sessions | `id` | `{}`. Ends the sentence being spoken now, without waiting for the recogniser to hear a pause: its text comes as a `voice.live` with `final`, then one with `flushed`. The client calls it when its own microphone went quiet. `not_found` for a stream that is not the caller's |
| `voice.liveStop` | sessions | `id` | `{}`. Ends the stream and its helper; a `voice.live` with `end` follows. Nothing happens for a stream that is gone or not the caller's |

* **local**: the audio goes to a file in `voice/tmp` (mode 600), `ffmpeg -nostdin -i <in> -t 300 -ar 16000 -ac 1 -c:a pcm_s16le <out.wav>` makes 16 kHz mono WAV of at most 5 minutes, then `whisper-cli -m <model> -f <wav> -l <language or auto> -t <threads> -nt -np` prints the text; `[BLANK_AUDIO]` is dropped. Both files go when it is done, and the folder is emptied at every start. ffmpeg gets 1 minute, whisper-cli 5, and one transcription runs at a time. `whisper-cli` (Homebrew `whisper-cpp`) and `ffmpeg` are looked up on the PATH and the usual install folders, or `EZAI_WHISPER_BIN` and `EZAI_FFMPEG_BIN`.
* **api**: `POST {baseUrl}/audio/transcriptions`, multipart with `file` (`audio.<ext>` from the media type), `model` (`apiModel`, else `whisper-large-v3-turbo` for Groq and `whisper-1` for the others), `response_format: json` and `language`; the key as bearer, redirects refused, 2 minutes. Its errors map as for a chat turn: 429 and 402 `limit_reached`, 401 and 403 `unavailable`, other 4xx `bad_request`, the rest `unavailable`, with the key replaced by `…`.
* **live**: the daemon compiles a small Swift program with the system `swiftc` on first use (the source is in `daemon/src/lib/live-speech-source.ts`, the binary `voice/live-<hash of the source>` in the ezAI home, built again when the source changes) and starts one per stream with `--locale`. It reads the PCM on stdin and writes one JSON object per line: `ready`, `volatile` (the words so far), `final` (a finished sentence), `flushed` (after SIGUSR1, which `voice.liveFinish` sends), `end` and `error`. The first use of a language may download Apple's model for it, which the start waits for (at most 3 minutes). A stream that gets no audio for 5 minutes ends, as does the stream of a client that disconnects; the client starts a new one when someone speaks again. The web app sends only speech: it listens for sound above the level of the room, sends from just before it, and asks to finish the sentence after a pause (0.8 s unless set otherwise).

### 4.16 Master (scope `admin`)

One screen with every session, and a dispatcher that acts on what the user says or types. See [security](security.md#master) for what it can and cannot do.

| Op | Params | Result |
| --- | --- | --- |
| `master.status` | | `MasterStatus` `{settings, account, sessions, entries}`. `settings` is `MasterSettings` `{profileId, model, wake, wakeWord, followSec, pauseMs, speak, report, feed, confirm, view}` (defaults: no account or model chosen, `wake` off, `wakeWord` `master`, `followSec` 60, `pauseMs` 800, `speak` and `report` on, `feed` off, `confirm` `risky`, `view` `lanes`). `account` is the `{profileId, model}` the master thinks with, null when no account can: the chosen account and model, else the first account with a model in the order Claude, API, ChatGPT, Google, Ollama, with `haiku` for a Claude account and the account's default model otherwise. `sessions` is every session that is not archived as `MasterSession` (below). `entries` is the newest 100 lines of the log as `MasterEntry`, oldest first |
| `master.set` | any of `profileId` (an account id or null), `model` (or null), `wake`, `wakeWord` (one word of 2 to 30 letters and digits), `followSec` (0..120), `pauseMs` (300..5000), `speak`, `report`, `feed`, `confirm: 'risky'\|'always'\|'never'`, `view: 'lanes'\|'metro'\|'office'\|'base'\|'mountain'\|'space'\|'garden'\|'radar'` (what the Master screen draws) | `MasterSettings`; emits `master.updated`. A new `profileId` without a `model` clears the model. `not_found` for an unknown account, `bad_request` for a wake word that is not one word. Audited with the names of the fields |
| `master.say` | `text` (1..2000 chars), `voice?` | `{heard, entry?}`. With `voice` the text was spoken and counts only when it is meant for the master: always when `wake` is off, else when the wake word is among its first three words (the word itself is cut off; it also matches one letter off, and for `master` the ways a recogniser spells it), or within `followSec` after the master was last spoken to, or while it works or waits for a yes. Text that does not count answers `{heard: false}` and nothing is kept of it. The wake word alone answers `{heard: true}` and opens that time. A typed line (no `voice`) always counts. While an entry waits in state `confirm`, a short yes or no answers it and is no entry of its own. Otherwise the call answers at once with the new `entry` in state `working`; the work goes on and is told through `master.entry`. One line is planned at a time, in order. `conflict` past 60 lines a minute |
| `master.confirm` | `id`, `ok` | `{}`. Answers the entry `id` that waits in state `confirm`; `not_found` when it no longer does (answered, or 30 seconds passed, which is a no) |
| `master.clear` | | `{}`; empties the log and emits `master.cleared`. Audited |

`MasterSession` is `{id, title, kind, profileId, model, status, updatedAt, turnStartedAt, turnEndedAt, action, steps, approvals, workers}`: `turnStartedAt` is when the running turn began (null while none runs), `turnEndedAt` when the last one ended, both as this daemon saw them (a session it first sees at work counts from its last change). `action` is `{tool, detail}`, the tool the session used last in this turn with one line of what it was given (its command, file, address or text, at most 140 chars; a subagent's tools are left out), `steps` is `{done, total}` of the task list it last wrote with `TodoWrite`, `approvals` is what waits for an answer as `{aid, tool, detail}`, and `workers` is its subagents and background tasks as `AgentTask`: those that run, and those that ended in the last 15 minutes (at most 16).

`MasterEntry` is `{id, at, heard, state, actions, say, error?, unclear?}`. `state` is `working`, `confirm` (an action waits for `master.confirm`), `done` or `failed` (no plan came, or every action failed; `error` says why). `say` is the master's answer in the user's language. `actions` is what it did, as `MasterAction` `{do, sid?, session?, detail?, state, queued?, error?}`: `do` is `send` (a message to a session; `detail` is the message, `queued` when it waits behind the session's running turn), `stop` (ends the running turn), `approve` and `deny` (answer everything the session waits for; `detail` names the tools), `start` (a new code session; `detail` is its folder), `report` (reads the end of a session and answers about it in `say`) or `open` (the client that sent the line shows the session). `state` is `done`, `failed` (with `error`), `pending` (waits for the user's yes) or `skipped` (the answer was no). An entry whose plan had no actions and no answer was not meant for the master: it is told once more in state `done` and is not kept. That only happens to a line spoken without the master's name. A typed line, and one spoken with the wake word in it, is meant for the master beyond doubt: the prompt says so, a plan with nothing in it is asked for once more, and when that comes back empty too the entry stays, in state `failed` with `unclear: true`.

With `report` on the master adds entries of its own accord, with `heard` empty, for a session it sent a message to or started: one with the action `waits` (`detail` names the tools) each time that session comes to wait for approval, and when its turn ends one with the action `report`, first in state `working`, then `done` with `say` telling what the session answered. That report is made like any other: a second answer in a conversation of its own over the end of the session, with the message the user had it told. Each of these entries opens the `followSec` again, so the user can answer without the wake word.

With `feed` on every session's words come by: each assistant message of a session that is not archived (a subagent's text left out) becomes an entry with `heard` empty, the action `says` and `say` holding its first sentence without markup, at most 160 chars. No model is asked for it. One session gets such an entry at most every 2 seconds, the newest of what it said meanwhile. With the feed on the `report` at the end of a turn is left out, since the session's own words have come by. Entries the master adds of its own accord are never part of the prompt of a later plan.

How a line is carried out: the daemon asks the master's account for a plan in one answer, with no tools: the prompt lists the sessions (a short handle, title, status, account, model, folder, the tool in use, what waits for approval, the number of workers; at most 40), the folders a session can start in (where sessions ran and the folders inside the file roots, at most 60), the accounts, the last 6 entries and the line. The answer is one JSON object `{"actions": [...], "say": "..."}`; the daemon takes the last such object in the answer, drops what it does not know, and carries the actions out itself through the same code as the session ops. `approve` asks first (`confirm`) when the setting is `always`, or `risky` and the tool's line shows something that deletes, pushes, publishes, pays or acts on the computer. A `report` is a second answer, in a conversation of its own, over the last 12 messages of the session (at most 6000 chars); its text is never shown to the planner again. For a Claude account the planner keeps one process, started again after 20 answers or 10 minutes without one; an answer may take a minute.

### 4.17 Images (scope `models`)

Pictures made on the computer that runs ezAI, with `sd-server` of stable-diffusion.cpp. The daemon downloads one fixed release of it with the first model, starts it when a picture is asked for, and talks to it over a unix socket. The engine drops the model from memory after two minutes without work and is stopped after ten.

| Op | Params | Result |
| --- | --- | --- |
| `images.status` | | `ImageStatus` `{engine: 'ready'\|'missing'\|'unsupported', model, models: ImageModel[], download: {id, received, total}\|null, error, sessions}`. `unsupported`: no build of the engine for this computer (there is one for Apple Silicon with macOS 26 and for 64-bit Linux). `ImageModel` is `{id, name, license, licenseUrl, edits, size, fit, installed, main}`: `edits` when it can change a picture, `size` in bytes of all its parts, `main` its main file on Hugging Face |
| `images.install` | `id` | `ImageStatus` at once; downloads the engine when it is missing and the parts that are not there yet, with `images.updated` events. One at a time (`conflict`) |
| `images.add` | `repo`, `file` | `ImageStatus`; installs a file of `models.hfBuilds` as a model of its own, with the other parts of its family. `bad_request` for a repository that is no variant of a known model |
| `images.stopInstall` | | `ImageStatus`; finished parts stay |
| `images.remove` | `id` | `ImageStatus`; parts another installed model uses stay. `conflict` while a picture is being made |
| `images.set` | `model?`, `sessions?: boolean` | `ImageStatus`; the model to use, and whether Claude's code sessions get the picture tools (on by default) |
| `images.make` | `prompt`, `model?`, `width?`, `height?` (256 to 1536, default 1024), `seed?`, and to change a picture `from?` (the id of one) or `source?` (PNG, JPEG or WebP in base64, at most 5 MB) | `ImageJob` `{id, prompt, width, height, state, step?, steps?, preview?, picture?, error?}` at once; the rest comes as `images.job`. A changed picture keeps the shape of its source at about a million pixels. Pictures are made one at a time, at most 8 wait (`limit_reached`). `unavailable` without a model |
| `images.cancel` | `id` | `{}`; a running one stops at its next step |
| `images.list` | `before?` (id) | `{pictures: Picture[], jobs: ImageJob[], more}`, newest first, 24 at a time. `Picture` is `{id, prompt, model, width, height, edited, seconds, createdAt}` |
| `images.get` | `id` | `ImageData` `{mediaType, data}`, the whole picture (WebP) |
| `images.delete` | `id` | `{}`; emits `images.deleted` |

`state` is `queued`, `loading`, `drawing` (with `step` of `steps` and a small `preview`), `finishing`, then `done` (with `picture`), `failed` (with `error`) or `cancelled`.

A code session on Claude Code gets the MCP server `images` when a model is installed and `sessions` is on: `mcp__images__make` (`prompt`, `width?`, `height?`) and `mcp__images__edit` (`prompt`, `path`). Both answer with the picture and the path of its file, and run without asking in every mode, since they write only to ezAI's own folder. `path` must lie in the session's working folder or be a picture made here, links resolved first. A change of either starts a new process at the next turn.

## 5. Events

| Event | Scope | Payload |
| --- | --- | --- |
| `auth.ok` | n/a | `{scopes, clientId, token?}` (reply to the auth frame); `token` is the new device token after a sign-in with a pairing code |
| `session.updated` | sessions | `{session: SessionInfo}` |
| `session.message` | sessions | `{sid, message: SessionMessage}` complete message appended. A user message another session put in with its session tools carries `from: {sid, title}` (that session, with its title at the time), here and in the history |
| `session.delta` | sessions | `{sid, messageId, part:'text'\|'thinking', text}` streaming chunk. What the engine streams within 40 ms goes out as one chunk, and always before the message, tool call, approval or limit that follows it. A client gets the chunks of a message only when it was connected at the message's first chunk; one that connects later (a reload, a daemon restart) gets the text so far as one chunk with `catchUp: true` in reply to `sessions.get` (with or without a window; not to `sessions.messages`), and the following chunks from then on. Every `sessions.get` during a message sends that chunk, also to a client that had all chunks already, since the view asking may be a new one; a client that keeps showing the stream fetches with `sessions.messages` instead |
| `session.tool` | sessions | `{sid, part}` a `tool_use` or `tool_result` part; parts with `parentToolUseId` (also `text`) come from a subagent |
| `session.compacting` | sessions | `{sid}` the conversation is being compacted now (asked with `/compact` or on its own); the `compaction` note follows when it is done |
| `session.task` | sessions | `{sid, task: AgentTask}` upsert of a subagent or background task |
| `session.process` | sessions | `{sid, alive}` the session's Claude Code process started or ended |
| `session.model` | sessions | `{sid, from, to, reason, category, messageId}` Claude Code switched the model on its own (fallback after a refusal); the session's `model` is now `to` and a system note (`messageId`) is added |
| `session.history` | sessions | `{sid, from?}` the stored history changed other than by a new message: with `from` that message and every later one are gone (`sessions.undoTo`), without it the history is to be read again |
| `session.approval` | sessions | `{sid} & PendingApproval` (`input` is whatever the tool takes, usually an object) |
| `session.goal` | sessions | `{sid, goal: {condition, iterations, lastReason?} \| null}` the `/goal` state of Claude Code |
| `session.usage` | sessions | `{sid, profileId, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd?, context?: {used, window}}`; no `costUsd` for API accounts (Claude Code prices with Anthropic's list prices, which do not hold for other providers) |
| `profile.limits` | sessions | `{profileId, windows: LimitWindow[]}` after a turn or `profiles.refreshLimits` |
| `profiles.login` | the client that asked | `{id, ok, error?}` end of a `profiles.login` |
| `profile.updated` | sessions | `{profile: Profile}` after `profiles.update` and `profiles.setApiKey` |
| `profiles.changed` | sessions | `{profiles: Profile[]}` after an account is added, re-linked or removed |
| `session.error` | sessions | `{sid, code: ErrorCode, message}` |
| `session.deleted` | sessions | `{id}` |
| `settings.updated` | sessions | `{settings}` |
| `memory.updated` | sessions | `{blocks: MemoryBlock[]}` every block in order, after any change (also when a removed account left a block's scope) |
| `skills.updated` | sessions | `{skills: Skill[]}` every skill, after a change made through ezAI (also when a removed account left a skill's scope) |
| `mcp.updated` | sessions | `{servers: McpServer[]}` every MCP server, after any change (also when a removed account left a server's scope) |
| `prompts.updated` | sessions | `{prompts: SavedPrompt[]}` every saved prompt, after any change (also when a removed account left a prompt's scope) |
| `voice.updated` | sessions | `{status: VoiceStatus}` after `voice.set` and `voice.remove`, about 5 times a second while a model downloads, and when a download ends |
| `voice.live` | the client that started the stream | `{id, text?, final?, flushed?, end?, error?}`: what a live stream heard. `text` with `final: false` is the sentence being spoken so far and replaces the one before; with `final: true` the sentence is finished and the next `text` starts a new one. `flushed: true` answers a `voice.liveFinish`: everything heard before it is final. `end: true` closes the stream, with `error` when it did not end on purpose |
| `master.session` | admin | `{session: MasterSession}`: a session of the Master screen changed (its status, title, tool, steps, approvals or workers). Changes within a tenth of a second go out as one event. A deleted session comes as `session.deleted` |
| `master.entry` | admin | `{entry: MasterEntry}`: a new line of the master's log, or a change to one |
| `master.cleared` | admin | `{}` after `master.clear` |
| `master.updated` | admin | `{settings: MasterSettings, account}` after `master.set` |
| `tailscale.updated` | admin | `{status: TailscaleStatus}` after `tailscale.set` and after the re-apply at start |
| `devices.updated` | admin | `{devices: Device[]}` after a device paired or was removed, or a rotation ended them; `current` is set per client |
| `update.progress` | sessions | `{phase: 'fetch'\|'merge'\|'install'\|'preflight'\|'rollback'\|'restart', message?}` a step of a running `update.apply` begins |
| `update.applied` | sessions | `{rev, web, desktop, daemon}` an update is in place, see "4.9 Update" |
| `update.status` | sessions | `UpdateStatus` (as the op `update.status` returns it): a check the daemon ran on its own found a different `state`, `rev` or `behind` than before |
| `task.updated` | sessions | `{task: TaskInfo}` |
| `task.done` | sessions | `{task: TaskInfo}` |
| `routine.updated` | sessions | `{routine: Routine}` |
| `routine.deleted` | sessions | `{id}` |
| `agent.updated` | sessions | `{agent: Agent}` |
| `agent.deleted` | sessions | `{id}` |
| `agent.job` | sessions | `{job: AgentJob}` |
| `agent.jobDeleted` | sessions | `{id, agentId}` |
| `models.pull` | models | `{name, status, completed?, total?, done, error?}` |
| `images.job` | models | `ImageJob`: every step of a picture, and how it ended |
| `images.updated` | models | `{status: ImageStatus}` after every change, and about 5 times a second while a model downloads |
| `images.deleted` | models | `{id}` |
| `models.setup` | models | `{line, done, error?}` progress of `models.ollamaSetup` |
| `browser.wantPane`, `browser.wantTab`, `browser.active`, `browser.wantClose` | sessions | see "9. Side browser" |
| `computer.updated` | sessions | `{enabled}` after `computer.set`; see "10. Computer use" |
| `error` | n/a | `{message}` sent to the offending client for a malformed request frame |

## 6. Test stand-ins

The daemon has no test mode: no code path asks whether a test runs it. It does read a few environment variables that only the tests set, listed at the end of this section. The tests and the e2e daemon (`daemon/test/helpers.ts`, `e2e/start-daemon.ts`) start it with the stand-ins from `daemon/test/fakes/`, which are not part of the build:

* `startDaemon({ engines })` takes replacements for the parts that reach Claude Code and Ollama (`daemon/src/sessions/engines.ts`); `fakeEngines()` supplies the scripted runtime described below.
* `startDaemon({ engines: { skillHub } })` points the skills.sh search and the GitHub downloads at other addresses; `fake-skill-hub.ts` stands in for both on loopback.
* `startDaemon({ engines: { computer } })` replaces the screen, mouse and keyboard of computer use; `startTestDaemon()` and `fakeEngines()` always give `fake-computer.ts`, which only notes what it was asked (a 1512x982 point display, permissions that a test can take away), so no test moves the pointer or captures the screen. `computer: null` is a machine without computer use (anything but macOS).
* `startDaemon({ engines: { browserChannel } })` picks the Chrome the side browser launches headless; the browser tests pick Playwright's own Chromium (`'chromium'`), never the machine's Chrome.
* `startDaemon({ update: { run, root } })` replaces how the update ops run git, npm and the trial start (`daemon/src/lib/run.ts`); `fakeGit()` is a scripted checkout that is some commits behind. The e2e daemon uses one that is 2 commits behind and updates as web-only.
* The fixed time limits tests would otherwise wait out are options with the real value as default: `startServer({ authTimeoutMs })` (the 5 s for the auth frame), `createNavigationGuard(app, { cdpTimeoutMs })` (the side browser's 5 s for a CDP answer), `createConnections(onGone, { attemptMs, retryMs, firstDelayMs })` (the tries to connect to the desktop app), `startCdpRelay(url, { probeWaitMs, openMs })` (how long the relay waits for pages to answer and for the app's endpoint to open) and `new ClaudeRuntime(loadQuery, { interruptGraceMs })` (how long an interrupted turn may take to end before its process is given up on). The launchd functions of `lib/startup.ts` and `ezai service uninstall` (`commands/service.ts`) take the `launchctl` they run; the CLI and the startup ops pass a dry one when `EZAI_LAUNCHD_DRYRUN=1`.
* `EZAI_TAILSCALE` points the daemon at another Tailscale CLI. `startTestDaemon()` sets it to a path where none is, so a test never reaches this machine's Tailscale; `fake-tailscale.ts` stands in for it (`status --json`, `serve status --json`, Serve and Funnel on port 443 on and off, keeping its state in a JSON file and noting every call), signed in or out, and with a tailnet that does or does not allow Serve or Funnel, for which it prints the link and waits like the real one. The e2e daemon uses it too.
* `EZAI_CLAUDE_BIN`, `EZAI_CODEX_BIN` and `EZAI_AGY_BIN` point the daemon at another executable than the `claude`, `codex` or `agy` on the PATH (for tests and unusual installs). `fakeEngines()` sets them to `fake-claude.ts` (only `setup-token` and `--version`), `fake-codex.ts` and `fake-agy.ts`.
* `EZAI_WHISPER_BIN` and `EZAI_FFMPEG_BIN` point the daemon at another `whisper-cli` and `ffmpeg`. `fakeEngines()` sets them to `fake-whisper.ts` and `fake-ffmpeg.ts`: the "conversion" writes `RIFF` and the input, and the "transcription" prints the audio when it is plain text (else `hello from whisper`), with the markers `[bad]` (ffmpeg cannot read it), `[silence]` and `[fail]`; both note their arguments in `EZAI_FAKE_VOICE_LOG`. `startDaemon({ engines: { whisper } })` takes where the models are downloaded from and the size and hash each must have; `fake-whisper-models.ts` serves small stand-ins on loopback behind a redirect, as Hugging Face does, and `startTestDaemon()` points it at a port where nothing listens. `fake-provider.ts` answers `/audio/transcriptions` with `Heard: <the audio as text>`.
* `EZAI_SD_SERVER` points the daemon at another `sd-server` (an own build, for example with CUDA) and makes the engine count as installed. `startDaemon({ engines: { images } })` takes the image models, the address of Hugging Face and the engine's download; `fake-hub.ts` serves all of them on loopback with small files, and its engine is `fake-sd-server.ts`, which draws a plain picture in four steps and knows the markers `[slow]`, `[fail]` and `[crash]`. `startTestDaemon()` gives no models and no engine.
* The master's model is the account's engine, so with `fakeEngines()` it is `fake-runtime.ts`: asked for a plan (a prompt that ends with `The user said:` and the line), it answers with the line itself. A test therefore says the plan it wants carried out, as the JSON object the master expects; a line without one is an answer without a plan.
* `startDaemon({ engines: { liveSpeech } })` replaces live dictation; `fakeEngines()` gives `fake-live-speech.ts`, which hears a script instead of audio: every half second of PCM is the next word of the current sentence, and `voice.liveFinish` ends it and moves to the next. `startTestDaemon()` without the stand-ins has `liveSpeech: null`, a computer without it. `fake-live-helper.ts` stands in for the helper binary itself, speaking its line protocol. The e2e daemon starts without live dictation; a spec switches it on with the sentences to hear through `POST /__ctl {live: [...]}` on the Ollama stub (`null` switches it off), and Chromium's fake microphone plays `speech.wav` from the run's folder: two seconds of a tone, three of silence.

For chatgpt and google profiles the real runtimes talk to `fake-codex.ts` and `fake-agy.ts`. They speak the subset of the protocol ezAI uses, reply `Codex: <prompt>` / `Google: <prompt>` and know the same markers (`EZAI_FAKE_LOGIN_MS`, read by the stand-ins themselves, sets how long a sign-in takes); `fake-codex.ts` also knows `[mcpconfig]`, `[mcptool]` and `[compactconfig]`, and answers `thread/compact/start` with a turn that holds one `contextCompaction` item, `fake-agy.ts` `[mcp]` (see their first lines). `fake-mcp.ts` is a stand-in MCP server on stdio, with the tool `echo` and one named after a hash of `FAKE_MCP_TOKEN`.

With the fake engines every `code` session on a Claude or Ollama profile uses a scripted runtime instead of the Agent SDK:

* The reply is `Echo: <prompt>`, streamed in 3 pieces, which reach a client as one or more `session.delta` chunks, then `session.message` and `session.usage` (input 10, output 5, `context {used: 1000, window: 200000}`). Every turn also records a `seven_day` limit with utilization 0.1 (`profile.limits`). Control queries (`profiles.models` live list, `profiles.mcp`) return fixed data: models `default` and `sonnet` (both `claude-sonnet-5-5`), `opus` (`claude-opus-5-5`) and `haiku` (`claude-haiku-5-5`), with no version; MCP `[]`. `fakeEngines()` and `startTestDaemon()` point the Claude model catalog at a port where nothing listens, so the bundled copy is used.
* A prompt containing `[tool]` produces a `tool_use` `Bash {command:"echo hi"}` and a `session.approval`. Allow gives a `tool_result` `hi` and the text `Done.`; deny gives an error `tool_result` `denied` and the text `Okay, skipped.`
* A prompt containing `[limit]` emits `session.error {code:'limit_reached'}` and the status becomes `limit_reached`.
* A prompt containing `[fablelimit]` records a rejected `seven_day_overage_included` window (Fable's own) at 100% next to `seven_day` at 10%, then ends like `[limit]`.
* A prompt containing `[slow]` waits 300 ms between chunks (for interrupt tests).
* A prompt containing `[long]` waits 1 s between chunks (for restart tests).
* A prompt containing `[memory]` answers `Memory: <the memory it was given>` (`none` without one).
* A prompt containing `[mcp]` answers `MCP: <name>(<transport>), … key: <the MCP key of the turn>` (`none` for either) with the servers it was given.
* A prompt containing `[image <tool> {json}]` calls that picture tool and answers `Image: <its text>`.
* A prompt containing `[computer <tool> {json}]` calls that computer tool the way Claude Code does: a `tool_use` `mcp__computer__<tool>`, the approval unless the turn's `autoAllowTools` lists it, then the call, a `tool_result` (with the screenshot as an image) and the text `Computer: <result>` (`Computer error: ...` when it failed or was denied, `Computer: none` when the turn has no computer tools).
* A prompt containing `[skills]` answers `Skills: <the folders in its config dir's skills> key: <the skills key of the turn>` (`none` for either).

`chat` sessions on Ollama profiles use the real Ollama unless the daemon is started with `fakeEngines({ chat: true })`, which gives the same echo behaviour without tools. Chat sessions on API accounts always use the real client; the tests point it at `fake-provider.ts`, a stand-in provider on loopback (`/models`, Anthropic Messages and OpenAI Chat Completions, both streaming; it replies `Echo: <last user text>` and knows markers such as `[slow]`, `[hang]`, `[429]`, `[429key]` (a limit message that echoes the key), `[long]` (stops at the output limit) and `[think]`; with `llamaCppContext` it answers as a llama.cpp server with a `/props`).
Environment variables the tests set, next to `EZAI_HOME` (a temp dir):

| Variable | Read by | Effect |
| --- | --- | --- |
| `EZAI_SECRETS=file` | daemon, CLI | secrets in `secrets.json` in `EZAI_HOME` instead of the Keychain, also on macOS |
| `EZAI_SKILLS_DIR` | daemon | the shared skills folder (default `~/.agents/skills`, or `skills` in `EZAI_HOME` when that is set) |
| `EZAI_ONE_OFF_TIMEOUT_MS` | daemon | deadline of a run that belongs to no session |
| `EZAI_PROCESS_IDLE_MS` | daemon | idle time after which a session's process exits (see section 8) |
| `EZAI_SESSION_HOSTS=0` | daemon | code sessions run inside the daemon instead of in session hosts |
| `EZAI_LAUNCHD_DIR`, `EZAI_LAUNCHD_DRYRUN=1` | `ezai service`, daemon | where the plist is written, and no `launchctl` call |
| `EZAI_TAILSCALE` | daemon | the Tailscale CLI to run (Settings › Remote Tailscale access) |
| `EZAI_WHISPER_BIN`, `EZAI_FFMPEG_BIN` | daemon | the `whisper-cli` and `ffmpeg` to run (Settings › Voice); `startTestDaemon()` sets them to paths where none is, `fakeEngines()` to the stand-ins |
| `EZAI_SYSTEMD_DIR` | daemon | where the systemd user unit is written (default `~/.config/systemd/user`) |
| `EZAI_URL`, `EZAI_TOKEN`, `EZAI_DESKTOP_USER_DATA`, `EZAI_DESKTOP_CDP_PORT` | desktop app | the daemon to show and its token, the profile folder, the CDP port |
| `EZAI_DESKTOP_CHROME` | desktop app | the Chrome that opens to sign in with a passkey, instead of the installed one |

`EZAI_FAKE_*` and `EZAI_TEST_HOST_*` are read by the stand-ins in `daemon/test/fakes/` only.

## 7. HTTP endpoints

* Every request must carry a `Host` header naming the daemon: `127.0.0.1`, `localhost` or `[::1]` with the listening port, the `config.bind` address with that port, or the host of an entry in `config.allowedOrigins`. Otherwise the answer is 403.
* **Local or remote.** A request is *local* (direct) only when its TCP peer is a loopback address, it carries none of `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `Forwarded`, `X-Real-IP` and no header starting with `Tailscale-`, and its `Host` is `127.0.0.1`, `localhost` or `[::1]` with the listening port. Everything else is *remote*: Tailscale Serve and Funnel proxy from loopback, but pass the tailnet name as `Host` and add `X-Forwarded-For` (and `Tailscale-Funnel-Request` for Funnel). `isRemote` in `daemon/src/core/server.ts` is the one place this is decided.
* `GET /healthz` returns `{ok:true, version, rev, protocol}` to a local request and `{ok:true}` to a remote one (no auth), with `Cache-Control: no-store`.
* `GET /preview/<token>/<path>` serves a file opened with `files.preview` (no auth; the token is the permission), to local requests only: a remote one gets 404, and `files.preview` answers `forbidden` to a remote client. For an HTML page the token covers the page's own folder without hidden files, and below it only page assets (styles, scripts, pictures, fonts, media: `.html .htm .css .js .mjs .png .jpg .jpeg .gif .webp .avif .svg .ico .bmp .woff .woff2 .ttf .otf .mp3 .mp4 .webm .ogg .wav .m4a`); for anything else the one file. It expires one hour after its last use and 24 hours after it was made. 404 for an unknown or expired token or a path it does not cover, 413 for a file over 64 MB.
* Every other `GET`/`HEAD` serves the static web app from `web/`, with a CSP header and `X-Frame-Options: DENY`; build-only files (`tsconfig.json`, `types/`, `*.d.ts`) and names starting with a dot get 404. Other methods get 405.
* A request has 10 s to send its headers and 30 s in all.

## 8. One Claude Code process per session

A code session keeps its Claude Code process between turns, so background shell tasks and backgrounded subagents keep running after a turn ends. Model, permission mode and effort are switched live. A message restarts the process first when something else it was started with changed: the extra directories, the memory text (see 4.10), the account's skills (see 4.11), its MCP servers (see 4.13), the tools it gets or the compacting settings. While background tasks run that restart waits: the message goes to the process that is there, and the first one after they ended restarts it. Only another account, a new sign-in or another folder does not wait. The session host's log says why a process was closed or kept. It exits after 15 minutes without a turn or a running task (`EZAI_PROCESS_IDLE_MS`). When a background task finishes and Claude reacts on its own, ezAI runs that as a normal turn. Tasks are kept in memory (the last 50 per session) and returned by `sessions.get` as `tasks`, with `process: boolean`. Handover documents use a one-shot process. A chat session on a Claude account keeps a Claude Code process the same way (without tools), always inside the daemon; a daemon restart ends it and the next turn resumes the conversation.

## 9. Side browser

Every code session has an in-process MCP server `browser` for its Claude Code process. It is always on; the panel only shows or hides it. The tools are `navigate`, `snapshot`, `screenshot`, `click`, `type`, `press`, `scroll`, `back`, `wait`, `dialog` and the tab tools `tabs`, `new_tab`, `switch_tab`, `close_tab`. `snapshot`, `screenshot`, `scroll`, `wait` and `tabs` only look at the current page and run without asking. The others follow the session's permission mode, as described in [Security](security.md#claude-subscriptions). A session can have several tabs and the tools act on the active one. A tool call that loses its tab (a desktop view took over, or the tab was closed) is retried on the active tab.

JavaScript dialogs never hold up a page or a tool call. On the pages Claude drives the daemon answers them: an alert is accepted, a confirm, a prompt and a leave-page dialog are dismissed, and the tool call's result starts with a note of what the dialog said (`The page showed an alert: "…"`); one that came between two calls is noted in the next. `dialog` (`accept`, `text?` for a prompt) sets the answer to the next confirm, prompt or leave-page dialog during Claude's next browser tool call, or answers one open now. In a desktop view, where the user browses too, the daemon answers only while one of Claude's tools runs on that view, including a dialog left open when the tool starts; otherwise the panel shows an alert or confirm in place of the view, with OK and Cancel, and the rest of the app stays usable. In the app's views `prompt()` throws (Electron has none) and a leave-page dialog is answered by Electron itself: the page stays.

Which browser the tools drive:

* **Desktop app** (`ezai desktop`): every session has real browser views in the side panel, one per tab (partition `persist:ezai-browser`). The app exposes CDP on `127.0.0.1` (`EZAI_DESKTOP_CDP_PORT`, default 9339) and the web app binds each view to the session with `browser.bind`; the daemon then drives that view (Playwright over CDP). The views stay alive, hidden, when the panel is closed. When Claude starts browsing while the panel is closed, the daemon emits `browser.wantPane` and the session page opens the panel. If Claude was already working in a headless tab when a view is bound, the view loads that page and the headless tab is closed. The app keeps each session's tabs (URL, title, order, active tab) in `browser-tabs.json` in its profile folder and opens them again, with the page the window showed last, after a restart or an update; the web app then binds them like any new view. It names the existing sessions to the app after `sessions.list`, and the saved tabs of the others are dropped, as are those of a deleted session.
* **Web app**: no view. Claude uses a headless Chrome with a profile of ezAI's own in `~/.ezai/browser`, never the user's Chrome profile. That one profile is shared by every session and account: a site Claude signed in to in one session is signed in for all of them.

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `browser.bind` | sessions | `id, tabId?, targetId, cdpPort` | `{url, tabId}`: binds one desktop view as a tab (default `main`); `not_found` when the session or the target does not exist, `unavailable` when the app cannot be reached |
| `browser.unbind` | sessions | `id, tabId?` | `{}` (that tab, or all desktop tabs of the session) |
| `browser.activate` | sessions | `id, tabId` | `{}`: the tab Claude's tools act on; `not_found` when the session or the tab does not exist |
| `browser.hello` | sessions | | `{}`: the desktop app says it is there, so Claude's first browser use waits for the panel |
| `browser.close` | sessions | `id` | `{}`; `not_found` for an unknown session |

Events (scope `sessions`): `browser.wantPane {sid}`, `browser.wantTab {sid, tabId}` (the app creates and binds a view), `browser.active {sid, tabId}`, `browser.wantClose {sid, tabId}`.

## 10. Computer use

A code session on a Claude account can operate this Mac's screen, mouse and keyboard through ezAI's MCP server `computer`, next to `browser`. It is off twice over: Settings switches it on for the daemon (`computerUse` in `config.json`), and each session switches it on for itself (`sessions.update {computer}`). Only macOS has it; elsewhere `computer.status` answers `supported: false` and the app hides it.

| Op | Scope | Params | Result |
| --- | --- | --- | --- |
| `computer.status` | sessions | | `ComputerStatus {supported, enabled, permissions, error?}`. `permissions` (`{screen, accessibility}`, macOS Screen Recording and Accessibility of the process that runs ezAI) is read only while computer use is on, since that builds the helper; otherwise `null`, and `null` with `error` when the helper could not be built or run |
| `computer.set` | admin | `enabled` | `ComputerStatus`, audited. Switching on is `forbidden` to a remote client and `unavailable` without macOS; any client may switch it off. Emits `computer.updated` |
| `computer.openSettings` | admin | `pane` (`screen` or `accessibility`) | `{}`: opens that pane of System Settings on this Mac; `forbidden` to a remote client |

Tools (`mcp__computer__*`), with coordinates in pixels of the last screenshot: `screenshot`, `cursor_position`, `click`, `double_click`, `right_click` (each with `x`, `y`, `modifiers?` such as `cmd` or `shift+alt`), `move`, `drag` (`from_x`, `from_y`, `to_x`, `to_y`), `type` (`text`), `key` (`keys`: a combination such as `cmd+space`, several separated by spaces), `scroll` (`x`, `y`, `direction`, `amount?`) and `wait` (`seconds`, at most 30).

* **The turn.** A turn gets the tools when the session and Settings both have computer use on; changing either starts a new process at the next turn. Every call checks both again, so switching it off holds from the next call, also during a turn. The engine runs the tools in the daemon, through the session host like the browser tools (host request `computer.tool`); a call that was with the daemon when it went away answers that ezAI restarted, and is not carried out twice.
* **Screenshots.** The main display is captured with `screencapture -x -m` (no sound) and scaled with `sips` to the display's size in points, made smaller to fit 1568 pixels on the long edge and 1.15 megapixels, then sent as JPEG with its size (`1330x864`). Coordinates are mapped back to screen points (Retina and the display's origin included).
* **Events.** A small Swift helper posts the mouse and keyboard events (CGEvent). It is compiled with the system `swiftc` on first use into `computer/helper-<hash>` in the ezAI home (mode 700), named by a hash of its source and reused until the source changes; without the command line tools the build fails with a message, and `xcode-select -p` is asked first so no install dialog opens. The command goes to the helper on stdin, so typed text never shows in a process list.
* **Permissions.** Without Screen Recording a screenshot fails (`screencapture` would only show the wallpaper), without Accessibility every action fails, each with an error that names the setting. Settings shows both while computer use is on, with a button that opens the pane.
* **Approvals.** `screenshot`, `cursor_position` and `wait` run without asking in every mode; every other tool asks in `ask` and `accept-edits`, is refused in `plan` and runs in `bypass`. "Allow for this session" remembers the tool. See [security.md](security.md#computer-use).

