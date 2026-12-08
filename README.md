# ezAI

<img src="web/apple-touch-icon.png" alt="" width="64">

One app for all your AI: Claude, ChatGPT, Google, any API key and local models. It runs on your own computer, works offline with a local model, and you can carry on from your phone.

## What it does

* **Every account in one place.** Claude, ChatGPT and Google subscriptions, pay-per-token API keys (Anthropic, OpenAI, OpenRouter, DeepSeek, Groq, Mistral, xAI, Gemini, Together or any compatible address) and local models through Ollama, LM Studio or vLLM.
* **Chat or Code.** Chat talks to the model directly. Code is an agent that reads and edits files, runs commands and browses, and asks your approval first.
* **Switch when a limit hits.** Move a conversation to another account or model and carry on.
* **Background work.** Agents, scheduled routines and one-off tasks that notify you when they are done.
* **Files, browser, usage.** Edit files in the folders you allow, watch the agent's browser next to the chat, see tokens per account, model and day.
* **Local first.** Sessions, files and keys stay on your machine. No hosted service, no telemetry.
* **From anywhere.** Open the same app on your phone over your own private network.
* **Nothing gets lost.** Code sessions keep running while ezAI restarts or updates itself; a cut-off chat picks up where it stopped.

## Accounts

| Account | Needs | Chat | Code |
| --- | --- | --- | --- |
| Claude | [Claude Code](https://docs.claude.com/en/docs/claude-code) | yes | yes |
| ChatGPT | [Codex CLI](https://developers.openai.com/codex/cli) | no | yes |
| Google | [Antigravity CLI](https://antigravity.google/docs/cli) | no | yes |
| API key | Claude Code or the Codex CLI for Code | yes | yes, except Mistral, Gemini and Together |
| Local models | [Ollama](https://ollama.com), plus Claude Code for Code | yes | yes, if the model can use tools |

Install only what you use. Add accounts under Accounts in the app.

## Install

Needs macOS or Linux (on Windows, WSL2), Node.js 24.11 or newer, and git.

```sh
git clone https://github.com/ssl/ezAI.git
cd ezAI
npm ci
npm link       # the ezai command
ezai start     # prints the address to open
```

`ezai desktop` opens the desktop app, `ezai doctor` checks your setup, and `ezai service install` starts ezAI at login on macOS. New versions show an update button in the app.

## Use it from your phone

Put your computer and phone on a private network such as [Tailscale](https://tailscale.com), run `tailscale serve --bg 7777`, add the address it prints to `allowedOrigins` in `~/.ezai/config.json` and restart ezAI. On your phone, open that address with `/#token=` and the token from `ezai token`. The token gives full control over your computer, so only use a network you trust.

## Start at login on Linux

```ini
# ~/.config/systemd/user/ezai.service
[Service]
WorkingDirectory=%h/ezAI
ExecStart=/usr/bin/env node daemon/src/cli.ts start
Environment=EZAI_SERVICE=systemd
Restart=always
KillMode=process

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now ezai`. `KillMode=process` keeps sessions alive through a restart.

## Development

```sh
npm run check      # typecheck, lint and unit tests
npm run test:web   # browser tests (once: npx playwright install chromium)
npm run dev        # the daemon from source
```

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
