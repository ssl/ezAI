# Contributing

Bug reports, fixes and small features are welcome. For a larger change, open an issue first so the approach can be agreed on. Report security problems privately, as [SECURITY.md](SECURITY.md) describes. Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Needs macOS or Linux (on Windows, WSL2), Node.js 24.11 or newer, and git.

```sh
git clone https://github.com/ssl/ezAI.git
cd ezAI
npm ci
npx playwright install chromium
npm run dev
```

`npm ci` also builds the CLI and downloads Electron (about 100 MB), `npx playwright install chromium` is needed once for the browser tests, and `npm run dev` runs the daemon from source in the foreground.

Install with plain `npm ci`, not `--omit=dev`: TypeScript builds the CLI and Electron runs `ezai desktop`.

`ezai start` (and the service it installs) runs the compiled daemon in `daemon/dist`, while the web app is always served from `web/`. After a change to the daemon, use `npm run dev`, or `npm run build` and restart ezAI. Otherwise the web app talks to an older daemon, and a new field or op seems to do nothing.

## Checks

| Command | What it runs |
| --- | --- |
| `npm run check` | `typecheck`, `lint` and `test` in a row; CI runs the same plus `test:web` |
| `npm run typecheck` | `tsc` for the daemon, web app, desktop app, tests and scripts |
| `npm run lint` | Biome; `npm run format` fixes what it can |
| `npm test` | unit tests (`node:test`); the `browser*` files run after the rest, one at a time |
| `npm run test:web` | end-to-end tests (Playwright) against a daemon with stand-in engines |
| `npm run test:live` | tests against real accounts and a real Ollama; opt-in, never in CI |

One file or one test:

```sh
node --test daemon/test/sessions.test.ts
node --test --test-name-pattern="sessions.get" daemon/test/sessions.test.ts
npx playwright test -c e2e e2e/session.spec.ts
```

## Tests

* Every change in behaviour comes with a test that fails without it. Check that by breaking the code once.
* Tests never touch your own ezAI: each daemon gets a temporary home, its own ports and file secrets, and never the real Keychain, launchd, systemd, Ollama or provider accounts. Engines, git, launchctl and outside services are replaced by the stand-ins in `daemon/test/fakes/`, listed in [docs/protocol.md](docs/protocol.md#6-test-stand-ins).
* A time limit a test would otherwise wait out is an option with the real value as default, not a test mode in the daemon.
* Wait for a condition, not for a fixed time.
* Tests start the desktop app without a window, Dock icon or focus by setting `EZAI_DESKTOP_HIDDEN=1`, as `desktop.spec.ts` does. A new test that launches the app sets it too.
* End-to-end tests run once, without retries. A flaky test is a bug to fix, not to retry.

## Style

* Biome formats and lints the code; `npm run lint` must pass.
* Comments are rare and say why, not what. No emdashes or emojis, in code or docs.
* User-facing text goes through the translations in `web/i18n/`, in English and Dutch.
* Docs change with the code they describe. `docs.test.js` checks that the links, npm scripts, test files and theming hooks the docs name exist, and that every op and event is documented; `protocol-coverage.test.ts` fails when an op or event is used by no test.
* Commit messages are one line in the imperative, without a trailing period, for example "Refuse an Origin header at the CDP relay".

## Pull requests

Keep a pull request to one change, with tests and docs. CI runs on Linux and macOS and must be green before it is merged.
