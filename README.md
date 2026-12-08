# ezAI

<img src="web/apple-touch-icon.png" alt="" width="64">

Your AI workspace on your own computer. Claude, ChatGPT, Google and local models in one app: at your desk, offline on a plane, or from your phone.

## Why ezAI

* **Local first.** ezAI runs on your machine and keeps your sessions, files and usage there. With a local model (Ollama) it works without internet. No hosted service, no telemetry.
* **All your subscriptions in one place.** Claude, ChatGPT and Google run through their official command-line clients, next to local models. When one account hits its limit, move the conversation to another.
* **Carry on from anywhere.** Open the same app on your phone or another computer over your own private network, and keep steering the sessions that run at home.
* **Nothing gets lost.** Code sessions run in their own process and keep going while ezAI restarts or updates itself; a chat that was cut off picks up where it stopped.

## What you can do

* Code and chat sessions with live output, tool calls and approvals, in four modes: Ask, Accept edits, Plan and Bypass.
* Agents, scheduled routines and one-off tasks that run in the background and notify you when they are done.
* Browse and edit files in the folders you allow, and let Claude use a browser next to the chat.
* See token usage per account, model and day.

## Requirements

* macOS or Linux. Native Windows is not supported; use WSL2.
* Node.js 24.11 or newer, and git.
* [Claude Code](https://docs.claude.com/en/docs/claude-code) for Claude accounts. Optional: the [Codex CLI](https://developers.openai.com/codex/cli) for ChatGPT, the [Antigravity CLI](https://antigravity.google/docs/cli) for Google, [Ollama](https://ollama.com) for local models.

## Install

```sh
git clone https://github.com/ssl/ezAI.git
cd ezAI
npm ci
npm link       # gives you the ezai command
ezai start     # prints the address to open, with your access token
```

`ezai desktop` opens the desktop app. `ezai doctor` checks your setup. Add your accounts under Accounts in the app; ChatGPT and Google support is newer and less tested than Claude and local models.

## API accounts

Pay per token with your own key: Anthropic, OpenAI, OpenRouter, DeepSeek, Groq, Mistral, xAI, Google Gemini, Together, an LM Studio or vLLM / llama.cpp server on your computer, or any Anthropic- or OpenAI-compatible address. Add one under Accounts: pick the provider, paste the key and use Test and fetch models to see what it offers. The key stays in the Keychain on macOS (elsewhere in a private file) and only reaches that account's sessions.

At New you choose Chat, the model alone and quick, or Code, an agent with tools through Claude Code or the Codex CLI. Code needs a model that can use tools and has enough context; ezAI says so when one does not. Mistral, Google Gemini and Together are chat only: the Codex CLI no longer speaks their Chat Completions API.

## Use it from your phone

ezAI only listens on your own computer. To reach it from your phone, put both on a private network such as [Tailscale](https://tailscale.com) and let it forward the app:

```sh
tailscale serve --bg 7777
```

Add the address Tailscale prints (for example `https://my-mac.tailnet-name.ts.net`) to `allowedOrigins` in `~/.ezai/config.json` and restart ezAI. On your phone, open that address followed by `/#token=` and the token that `ezai token` prints. The token gives full control over your computer, so only share the app on a network you trust.

## Start at login

On macOS: `ezai service install`. On Linux, use a systemd user service:

```ini
# ~/.config/systemd/user/ezai.service
[Service]
WorkingDirectory=%h/ezAI
ExecStart=/usr/bin/env node daemon/src/cli.ts start
# lets an update restart ezAI itself, as the macOS service does
Environment=EZAI_SERVICE=systemd
Restart=always
# sessions run in processes of their own and must outlive a restart of ezAI
KillMode=process

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now ezai`. If Node comes from nvm, put the full path of `node` in `ExecStart`. To keep ezAI running while you are logged out, run `loginctl enable-linger` once.

## Updating

When there is a new version, an update button appears in the sidebar. Running sessions carry on, and if the new version does not start, ezAI goes back to the previous one.

## Development

```sh
npm run check      # typecheck, lint and unit tests
npm run test:web   # browser tests (once: npx playwright install chromium)
```

The web app has no build step, so a change in `web/` only needs a reload. `npm run dev` runs the daemon straight from its TypeScript; the `ezai` command runs the compiled copy, so run `npm run build` after changing `daemon/` if you use that.

```text
daemon/     the server, the CLI and their tests
protocol/   the WebSocket API shared by daemon and web app
web/        the web app
desktop/    the desktop app (Electron)
scripts/    icon generation and an install fix for node-pty
e2e/        browser tests
test/       unit tests for the web and desktop app
docs/       architecture, protocol, security and theming
```

## License

[MIT](LICENSE)
