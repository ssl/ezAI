<p align="center">
  <img src="desktop/assets/icon.png" alt="ezAI" width="112">
</p>

<h1 align="center">ezAI</h1>

<p align="center">
  One app for all your AI: Claude, ChatGPT, Google, any API key and local models.<br>
  On your own computer, offline with a local model, and from your phone.
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;&middot;&nbsp;
  <a href="#accounts">Accounts</a> &nbsp;&middot;&nbsp;
  <a href="docs/architecture.md">Architecture</a> &nbsp;&middot;&nbsp;
  <a href="docs/security.md">Security</a>
</p>

<p align="center">
  <img src="docs/demo.gif" alt="ezAI: a chat, a code session with an approval, moving a session to another account, and the settings pages" width="880">
</p>

## What it does

* **Every account in one place.** Claude, ChatGPT and Google subscriptions, pay-per-token API keys (Anthropic, OpenAI, OpenRouter, DeepSeek, Groq, Mistral, xAI, Gemini, Together or any compatible address) and local models through Ollama, LM Studio or vLLM.
* **Chat or Code.** Chat talks to the model directly. Code is an agent that reads and edits files, runs commands and browses, and asks your approval first.
* **Switch when a limit hits.** Move a conversation to another account or model and carry on.
* **Shared memory.** Notes every session gets, such as how you write commits.
* **Skills.** Write your own, import a folder, or browse and install from skills.sh, switched off until you have looked.
* **Local models that fit.** A library of Ollama models marked for how well each runs on your computer, with the best picks for chat, code and small, one click to download.
* **Hugging Face built in.** Search all of its GGUF models, pick a build that fits your computer, and use it like any other local model.
* **Pictures on your own machine.** Describe one or change one with FLUX or Z-Image, free and offline; Claude can make them too, from any code session.
* **MCP servers.** Add a server once and give it to the accounts you pick.
* **Sessions talk to each other.** A code session can read another, send it a message or ask it and wait for the answer, with your approval.
* **Saved prompts.** Call your own text with `/name` in any session.
* **Master.** One screen with every session as a lane on a timeline, its subagents and background tasks under it, and what waits for you in front. Or see them as a metro map, an office, a building site, a mountain, planets, a greenhouse or a radar. A microphone that stays on and a dispatcher that does what you say: "tell zaax to run the tests", "stop the scan", "approve that".
* **Dictation.** Speak into the message field: live dictation on a host with macOS 26, macOS dictation in the desktop app, the browser's own speech recognition, or Whisper on your computer or an API account in Firefox.
* **Background work.** Agents, scheduled routines and one-off tasks that notify you when they are done.
* **Files, browser, usage.** Edit files in the folders you allow, watch the agent's browser next to the chat, see tokens per account, model and day.
* **Computer use.** On macOS, opt in and a Claude session can see your screen and use the mouse and keyboard, asking before each action.
* **Local first.** Sessions, files and keys stay on your machine. No hosted service, no telemetry.
* **From anywhere.** Open the same app on your phone over your own private network.
* **Nothing gets lost.** Code sessions keep running while ezAI restarts or updates itself; a cut-off turn continues.

## Accounts

| Account | Needs | Chat | Code |
| --- | --- | --- | --- |
| Claude | [Claude Code](https://docs.claude.com/en/docs/claude-code) | yes | yes |
| ChatGPT | [Codex CLI](https://developers.openai.com/codex/cli) | no | yes |
| Google | [Antigravity CLI](https://antigravity.google/docs/cli) | no | yes |
| API key | Claude Code or the Codex CLI for Code | yes | yes, except Mistral, Gemini and Together |
| Local models | [Ollama](https://ollama.com), plus Claude Code for Code | yes | yes, if the model can use tools |

Install only what you use. Add accounts under Accounts in the app. To link a second Claude subscription, open its login link in a private window, or you get the subscription you are already signed in to.

## Install

Needs macOS or Linux (on Windows, WSL2), Node.js 24.11 or newer, and git.

```sh
git clone https://github.com/ssl/ezAI.git
cd ezAI
npm ci
npm link
ezai start
```

`npm link` adds the `ezai` command and `ezai start` prints the address to open. It runs in the terminal until you press Ctrl-C; `ezai start --background` runs it without a terminal. To start ezAI when you log in instead, turn on Startup in Settings; `ezai stop` stops it until the next login. `ezai desktop` opens the desktop app and `ezai doctor` checks your setup. New versions show an update button in the app.

## Use it from your phone

Install [Tailscale](https://tailscale.com) on your computer and phone and sign in. In Settings › Remote Tailscale access, choose Tailnet (or Internet, with Funnel, to reach ezAI without Tailscale on the phone), then scan the sign-in code: it works once, for ten minutes, and signs the phone in with a token of its own, which Settings can remove. ezAI turns access back on at every start. A signed-in device has full control over your computer: see [Remote Tailscale access](docs/security.md#remote-tailscale-access) and [Devices](docs/security.md#devices).

## Development

```sh
npm run check
npm run test:web
npm run dev
```

`npm run check` runs the typecheck, lint and unit tests, `npm run test:web` the browser tests (once before: `npx playwright install chromium`), and `npm run dev` the daemon from source.

See [CONTRIBUTING.md](CONTRIBUTING.md) for single tests, test rules and style.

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
