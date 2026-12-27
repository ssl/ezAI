# Theming

A theme is a JSON file. Components use only semantic tokens (CSS custom properties `--ez-*`) and stable `data-part` hooks, so a theme can restyle the app without touching component code.

## Token layers

1. **Primitives** (`--ez-gray-*`, `--ez-violet-*`, ...): raw palette values. Optional; a theme may define its own.
2. **Semantic tokens** (`--ez-bg`, `--ez-text`, `--ez-accent`, ...): what themes set and components use. Listed below.
3. **Component tokens**: derived values inside `web/styles/*.css` (for example `--ez-fs-*`, `--ez-s*`, the smaller and larger radii `--ez-radius-hair`, `-xs`, `-sm`, `-xl`, `-2xl`, `-3xl`, the stacking order `--ez-z-*` from `raised` to `toast`, `--ez-rail-w`, `--ez-col-w`, `--ez-blur`, `--ez-glass-shadow`, `--ez-glass-solid`: the glass fill over `bg`, for glass that only lies on the page and so needs no blur). Theme files do not set them. The font sizes follow `font-scale`, the radii follow `radius`, and `--ez-glass-solid` and `--ez-glass-shadow` follow the colours; the spacing steps, the stacking order, the widths and the blur are fixed.

Components may use only layer 2 (and the derived layer 3). `web/styles/base.css` declares dark fallbacks for every semantic token on `:root`; the active theme overrides them.

## Semantic tokens

A theme file names tokens without the `--ez-` prefix (`"accent"` sets `--ez-accent`).

| Token | Purpose | `default-dark` |
| --- | --- | --- |
| `bg` | App background | `oklch(22% 0.008 265)` |
| `surface` | Sheets: panels, cards, the files and browser panes | `oklch(18.5% 0.008 265)` |
| `well` | Sunken areas: code, diffs, tool output, the editor | `oklch(16% 0.008 265)` |
| `surface-2` | Quiet fill of buttons, chips and inputs (translucent ink) | `oklch(96% 0.01 265 / 0.07)` |
| `surface-hover` | Hover state of buttons and rows | `oklch(96% 0.01 265 / 0.13)` |
| `pop` | Fill of floating menus, toasts, dialogs and the phone drawer (blurred) | `oklch(27% 0.01 265 / 0.82)` |
| `text`, `text-muted`, `text-faint` | Primary, secondary and hint text | 95%, 83%, 70% lightness |
| `border`, `border-strong` | Hairlines; stronger lines and separators | ink at 9% and 26% |
| `field-border` | Outline of inputs, selects, textareas and switches, and the ring around a chosen option: the edge of a control, so it keeps 3:1 against `bg`, `surface` and `well` | ink at 40% |
| `accent`, `accent-solid`, `accent-hover`, `accent-pressed`, `accent-fg` | `accent` is the accent as text (links, small marks); `accent-solid` fills the one filled action, with `accent-hover` and `accent-pressed` as its states and `accent-fg` as its text. In the default themes the accent is cherry: a cherry button with near-white text | text `oklch(76% 0.15 15)`, fill `oklch(55% 0.215 17)`, hover 58%, pressed 51%, on it `oklch(99% 0.003 265)` |
| `accent-soft` | Tinted fill for a theme's own CSS: `accent-solid` at low alpha | cherry at 20% |
| `focus` | The amber of keyboard focus (a 2px outline on `:focus-visible`) and of "waits for you" | `oklch(82% 0.14 75)` |
| `danger`, `danger-soft` | Errors, destructive actions, the limit banner, the high level of a meter. Vermilion: halfway between the cherry accent (hue 17) and the amber of `warning` and `focus` (hue 75 to 78) and darker than the amber, so a filled action never reads as a destructive one and a meter's high level never reads as its middle one | `oklch(72% 0.18 40)`, tinted |
| `warning`, `warning-soft` | Waiting on approval | `oklch(84% 0.12 78)`, tinted |
| `success`, `success-soft` | Success states, added lines in a diff | `oklch(88% 0.11 152)`, tinted |
| `profile-1` ... `profile-8` | Profile colours (the only extra hues); a profile's `color` number picks one | green, violet, honey, grey, blue, orchid, lime, teal (none near the accent or `danger`) |
| `glass` | Fill of what floats above the work: the rail, the tab capsule, the composer | `oklch(96% 0.01 265 / 0.075)` |
| `glass-lens` | The selected item inside glass (active tab, active destination) | `oklch(96% 0.01 265 / 0.14)` |
| `glass-spec`, `glass-rim`, `glass-edge`, `glass-drop` | The glass edge: top highlight, inner rim, outer line and drop shadow. `base.css` composes them into `--ez-glass-shadow` and `--ez-lens-shadow` | see the theme file |
| `scrim` | Dimming behind dialogs, the lightbox and the phone drawer | `oklch(10% 0.01 265 / 0.55)` |
| `shadow` | Shadow of menus and dialogs | `0 16px 40px -12px oklch(8% 0.02 265 / 0.7)` |
| `radius`, `radius-lg`, `radius-window` | Corner radii: controls and rows, cards, sheets and the rail. Buttons, tabs and chips are pills | `10px`, `12px`, `18px` |
| `font-ui` | UI font stack | system UI font |
| `font-mono` | Code and tool output font | ui-monospace / SF Mono |
| `font-scale` | Multiplier for all font sizes | `1` |
| `density` | Multiplier for spacing and control heights | `1` |

### default-light

The light theme is the same family: the same hues, darker so they read on a light background. The page (`bg`, 95.5% lightness) is a shade darker than the sheets on it (`surface`, 99%). It overrides every colour token; these are the ones that carry the palette (contrast against `bg` / `surface`):

| Token | default-light | Contrast |
| --- | --- | --- |
| `accent` | `oklch(50% 0.205 17)` | 5.8 / 6.4 |
| `accent-solid`, `accent-hover`, `accent-pressed` | `oklch(54% 0.215 17)`, `oklch(49% 0.205 17)`, `oklch(44% 0.185 17)`: hover and pressed both go darker | `accent-fg` on them: 5.5, 6.6, 8.1 |
| `accent-fg` | `oklch(99% 0.003 265)` | |
| `accent-soft` | cherry at 12% | |
| `focus` | `oklch(60% 0.14 75)` | 3.5 / 3.9 (an outline, needs 3) |
| `field-border` | ink at 58% | 3.5 / 3.6 (the edge of a control, needs 3) |
| `danger`, `danger-soft` | `oklch(53% 0.18 45)`, tinted | 5.0 / 5.5 |
| `warning`, `warning-soft` | `oklch(47% 0.11 70)`, tinted | 6.1 / 6.8 |
| `success`, `success-soft` | `oklch(46% 0.12 152)`, tinted | 5.9 / 6.5 |
| `profile-1` ... `profile-8` | the dark theme's hues at 54% lightness (honey and lime at 58%), chroma 0.13 | 3.7 or more (marks, not text) |

In the dark theme `danger` has 6.5 / 7.0 against `bg` / `surface`.

`color-scheme` follows the theme's `mode` through `:root[data-mode="light"|"dark"]`. The applied theme also sets `data-theme="<id>"` on `<html>`.

## Theme file format

```json
{
  "id": "midnight",
  "name": "Midnight",
  "mode": "dark",
  "extends": "default-dark",
  "tokens": {
    "bg": "#05060a",
    "accent": "#4a9eea",
    "radius": "4px"
  },
  "css": "themes/midnight.css"
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `id` | yes | `[a-z0-9-]+`, at most 64 chars; the file name should match |
| `name` | yes | Display name |
| `mode` | yes | `dark` or `light` (drives `color-scheme` and the code highlight colours; override those with the `syn-keyword`, `syn-title`, `syn-constant`, `syn-string`, `syn-builtin` and `syn-tag` tokens) |
| `extends` | no | Id of another theme; its tokens are inherited and the child wins |
| `tokens` | yes | Map of token name to CSS value. Names `[a-z0-9-]+`, at most 64 chars; values are non-empty strings (max 500 chars) that must not contain `;` `{` `}` `<` `>` |
| `css` | no | Relative path (no leading `/`, no `..`, no scheme) to an extra stylesheet, loaded as a `<link>`. It resolves against the web app (`web/`), not against the theme file, so a theme in `~/.ezai/themes` can only point at a stylesheet that ships with ezAI. Inherited from the nearest ancestor that sets it |

Invalid files are skipped (logged as warnings by the daemon); one broken theme never hides the others.

### `extends`

`themes.get` returns the theme with its chain resolved: parent tokens first, then each child on top. `default-light` extends `default-dark` and only overrides colours, so it inherits radii and fonts. A cycle or a missing parent ends the chain, which is limited to 16 levels. The resolved result keeps the leaf's `id`, `name`, `mode` and `extends`.

### Where themes live

* Built-in: `web/themes/*.json`: `default-dark` (the default) and `default-light`.
* User themes: `<ezaiHome>/themes/*.json` (normally `~/.ezai/themes/`). A user theme with the same `id` as a built-in one overrides it. Files are read on every `themes.list` / `themes.get`, so a new file appears without restarting the daemon.

### Choosing a theme

* The user's choice is `settings.theme` (`settings.update {theme: "default-light"}`), kept in the daemon store.
* A host can **force** a theme through `web/config.json`:

  ```json
  { "store": "daemon", "theme": "default-dark" }
  ```

  When `theme` is set there it wins over the user setting. The web app calls `themes.get` and applies the tokens; before login it loads `themes/<id>.json` directly.

## `data-part` hooks

Every main element carries a stable `data-part` attribute. Style them in a theme's `css` file; do not rely on generated class names. Some elements also expose state through other attributes (`data-status`, `data-variant`, `data-tone`, `data-size`).

Example (`midnight.css`):

```css
[data-part="sidebar"] { border-radius: 12px; }
[data-part="message-user"] { background: var(--ez-accent-soft); }
[data-part="tool-call"][data-status="error"] { border-color: var(--ez-danger); }
```

### Hook list

* **Shell**: `app`, `sidebar` (the rail; a drawer on a phone), `topbar`, `tabs`, `topbar-end`, `topbar-account` (the account chip of the open view: `[data-role="account-chip"]` with `data-level`, a `.ez-dial` ring and `profile-free`), `palette-open`, `nav-label`, `nav-sep`, `sidebar-empty`, `brand`, `nav`, `nav-link`, `nav-update` (the update button above settings) with `nav-update-badge` (how many changes wait), `update-panel` with `update-status` (`data-state`), `update-commits`, `update-commit`, `update-error`, `update-last`, `update-actions`, `update-check`, `update-apply`; `session-updating` (a session while ezAI restarts for an update), `main`, `header`, `header-actions`, `view`, `menu-toggle`, `conn-status` (`data-status`), `logout`, `login`, `login-error`.
* **Pages and sheets**: every page of the sidebar but Files is built by `web/core/page.js`: `page` (`data-page`), `page-head` with `page-title` (the `h1`) and `page-actions`, `page-section` (`data-section`), `section-head`, `page-empty` (`data-empty`: one sentence; the page's own action stays in the head) with `page-empty-actions` (only for what the head lacks, such as starting Ollama), `page-error` (the one error line of a page or section); a list is an `.ez-rows` box of `.ez-row` rows, each with `.ez-row-lead` (a switch, a dot or `.ez-row-icon`), `.ez-row-main` holding `.ez-row-title`, `.ez-row-detail` and `.ez-row-meta`, an optional `.ez-row-aside`, then `row-actions` and an optional `.ez-row-extra` under it; the one sheet for adding and editing: `sheet` (`data-sheet`), `sheet-scrim`, `sheet-head`, `sheet-close`, `sheet-body`, `sheet-foot`, `sheet-section`, `sheet-lead`, `sheet-actions`, `sheet-msg`, `sheet-spacer`, `sheet-enabled` (the "on" switch of an editing sheet), `field` (`data-field`; a `fieldset` with a `legend` for a group of controls), `field-row`, `field-hint`.
* **Accounts**: `account-list`, `settings-profile` (`data-type`), `account-title`, `profile-secret`, `windows`, `window`, `window-head`, `window-note`, `account-signin`, `profile-edit` (opens the account sheet), `account-add`, `account-panel`, `provider-pick`, `provider-option` (`data-type`, `aria-pressed`), `account-install`, `account-login`, `account-status`; in the account sheet: `profile-editor`, `profile-env`, `profile-dirs`, `profile-mcp`, `profile-save`, `profile-cancel`, `profile-test`, `profile-test-result`, `account-relink`, `account-remove`; adding an API account: `api-preset`, `api-protocol` (Custom only), `api-base-url`, `api-key`, `api-advanced` with `api-code-base-url` and `api-code-engine`, `api-probe`, `api-models` (what the probe found), `api-code-found` (the code engine it found), `api-save`; editing one: `api-models-manual`, `api-code` (holds `api-code-engine`, `api-code-test` and `api-code-found`), `api-key-replace`.
* **Quick search**: `palette`, `palette-input`, `palette-list`, `palette-item`, `palette-hint`, `palette-empty`.
* **Session list**: `session-list`, `node-group`, `node-heading`, `node-sessions`, `session-item`, `session-status` (`data-status`; `workers` when only its subagents or background tasks are at work), `session-title`, `profile-dot`, `archive-toggle`, `archive-count`, `new-session`, `new-session-label`.
* **Session view**: `session`, `session-title`, `session-actions`, `session-cwd`, `session-profile` (the name inside the account chip), `session-usage`, `session-status`, `session-note`, `note-undo`, `session-menu`, `session-pick`, `session-dialog`, `session-dialog-text`, `session-dialog-actions`, `session-load-error`, `limit-banner`, `limit-banner-slot`, `limit-actions`, `jump-latest`.
* **Messages**: `messages`, `messages-wrap`, `history-more` (the row above the messages while older ones load, or could not be loaded), `message`, `message-user`, `message-from` (the link over a user message another session sent), `message-assistant`, `thinking`, `thinking-body`, `compaction-summary` (the summary under a `session-note` with `data-kind="compaction"`, where a conversation was compacted), `md`, `md-table`, `code-block`, `code-head`, `copy-button`.
* **Tools and approvals**: `tool-call`, `tool-head`, `tool-name`, `tool-preview`, `tool-state`, `tool-toggle`, `tool-body`, `tool-label`, `tool-input`, `tool-output`, `tool-output-slot`, `todo`, `todo-head`, `todo-list`, `approval`, `approval-head`, `approval-input`, `approval-actions`, `approval-status`.
* **Composer**: `composer`, `composer-input`, `composer-box`, `composer-row`, `composer-attach`, `composer-pills`, `model-pill`, `mode-pill`, `effort-pill`, `mode-next`, `composer-live` (`data-state`), `live-text`, `composer-voice` (the microphone, also in the new session form: `data-state` `idle`, `starting`, `listening` or `transcribing`, `data-route` `live`, `native`, `speech` or `record`, `aria-pressed` while it listens), `composer-send` (`data-mode`).
* **New session form**: `ns-form`, `ns-profile`, `ns-profile-note`, `ns-model`, `ns-mode`, `ns-cwd`, `ns-prompt`, `ns-submit`, `ns-error` (with `ns-folders-link` to Settings when the session folder does not exist); Chat or Code: `ns-kind` (a group of two `ns-kind-option` buttons with `data-kind`, `aria-pressed`, disabled when the account or model cannot run that kind) and `ns-kind-note` (why one is off).
* **Settings**: page sections `appearance`, `folders`, `compaction`, `voice`, `startup`, `phone`, `about` and `audit` (`data-section`), `settings-heading`, `settings-body`, `settings-row`, `settings-row-text`, `settings-theme`, `settings-language`, `settings-auto-compact` (an `input.ez-switch`), `settings-compact-percent`, `settings-saved`, `folder-list` with a `folder-row` per folder (`data-path`, `data-missing`) holding `folder-text` (`folder-path`, `folder-default` on the first, `folder-missing`) and `folder-actions` (`folder-create`, `folder-make-default`, `folder-remove`), `folder-add-row` with `folder-input`, `folder-browse` (opens a `folder-picker` over every folder) and `folder-add`, `startup-state`, `startup-login` and `startup-desktop` (each an `input.ez-switch`), `phone-state` (`data-state` `missing`, `down`, `signed-out`, `off`, `tailnet` or `internet`), `remote-mode` with a `remote-mode-option` per choice (`data-mode` `off`, `tailnet` or `internet`, `aria-pressed`), `phone-address` with `phone-url` and `phone-copy`, `phone-qr-toggle`, `phone-qr` in a dialog with `phone-qr-close` (the sign-in code: an SVG whose `[data-qr="paper"]` and `[data-qr="ink"]` take `--ez-qr-paper` and `--ez-qr-ink`, dark on light in every theme) and `phone-qr-until`, `phone-devices` with `device-list`: a `device-row` per signed-in device (`data-device`) holding `device-text` (`device-name`, `device-this` on the device in use, `device-added`, `device-seen`) and `device-remove`, or `device-none`, `phone-link` (where to install, sign in to or allow something in Tailscale), Voice: `voice-state` (`data-ready`), `voice-route` and `voice-mute` (an `input.ez-switch`), for this device only, `voice-language`, `voice-backend`, `voice-model-controls` with `voice-progress`, `voice-model-action` (Download, Cancel or Remove) and `voice-model`, `voice-tools` with `voice-missing` and `voice-install` (a `cmd-row` with `voice-install-cmd`; the row has `data-missing`), `voice-account-controls` with `voice-account` or `voice-no-account`, `voice-api-model`, `about-version`, `logout`, `settings-audit`, `audit-scroll`, `dialog-confirm`.
* **Files**: `files-view`, `file-tree`, `files-toolbar`, `root-select`, `files-up`, `breadcrumb`, `crumb`, `crumb-sep`, `file-list`, `file-row` (`data-type`, `data-name`), `file-open`, `file-name`, `file-size`, `file-meta`, `file-row-actions`, `files-empty`, `files-error`, `file-editor`, `editor-head`, `editor-title`, `editor-dirty` (`data-on`), `editor-saved`, `editor-save`, `editor-body`, `editor-textarea`, `editor-notice`, `editor-placeholder` (while the file loads), `image-preview`; the editor itself (shared with the side pane of a session): `editor-panel`, `code-editor` (`data-mode` `rich` or `plain`, `data-paint` `code` or `text`), `editor-gutter` (line numbers), `editor-stack`, `editor-highlight` (the coloured copy under the text box), `editor-rendered` (markdown as it will look), `editor-view` (`data-view`), `editor-preview`, `editor-reveal`, `editor-conflict`, `editor-reload`, `editor-overwrite`.
* **Models**: `models-pull-open`, `models-down`, `models-down-cmd`, `ollama-setup`, `models-local-body`, `models-table-wrap`, `models-table`, `local-model-row`, `model-loaded`, `model-unload`, `model-delete`, `pull-list`, `pull-item` (`data-state`), `pull-item-head`, `pull-status`, `pull-bar`, `pull-dismiss`; in the download sheet: `pull-form`, `pull-name`, `pull-suggestions`, `pull-chips`, `pull-suggestion`, `pull-submit`, `pull-cancel`; the store (`data-section="store"`, `data-source` as `models.catalog` says): `store-hardware`, `store-picks`, `store-pick-list`, `store-pick` (`data-use`), `store-pick-use`, `store-filters`, `store-search`, `store-use` (pills with `data-value`, `data-active`), `store-fit` (the Runs here toggle, `aria-pressed`), `store-error`, `store-body`, `store-list`, `store-item` (`data-model`, `data-fit` a `ModelFit`, `data-installed`), `store-name`, `store-tags`, `store-cap`, `store-size`, `store-fit-state`, `store-get`, `store-empty`, `store-retry`.
* **Models, Hugging Face and images**: `models-kind` and `models-from` (rows of pills, `.ez-pills`), section `more` (`data-section`), `models-images`, sections `image-models` and `image-variants`; `hf-store` (`data-busy` while it searches), `hf-search`, `hf-sort`, `hf-list`, `hf-item` (`data-repo`), `hf-open`, `hf-builds`, `hf-choice`, `hf-build`, `hf-fit`, `hf-get`, `hf-error`, `hf-link`; `image-models`, `image-model-list`, `image-model` (`data-model`, `data-installed`), `image-model-get`, `image-model-progress`, `image-model-stop`, `image-model-use`, `image-model-current`, `image-model-remove`, `images-claude`, `images-sessions`, `images-sessions-switch` (an `input.ez-switch`).
* **Images**: `images-setup` and `images-more-models` until there is a model, then a `composer-box` with `images-file`, `images-shape` and `images-model`; `gallery` with a `tile` per picture (`data-kind` `picture`, `job` or `failed`; its shape in `--ratio`, the height of a row in `--row`) holding `tile-open`, or `tile-bar` with `tile-state` and `tile-stop`; `images-more`; in the lightbox `picture-bar` with `picture-prompt`, `picture-meta`, `picture-actions`, `picture-edit`, `picture-save` and `picture-delete`.
* **Usage**: sections `system` and `tokens` (`data-section`); this computer: `sys-tiles`, `sys-tile` (`data-tile`), `sys-label`, `sys-value`, `sys-spark` (bars carry `data-level`), `sys-sub`, `sys-host`, `sys-models`, `sys-model-list`, `sys-model`, `sys-none`, `sys-error`; tokens: `usage-view`, `usage-controls`, `usage-body`, `usage-card`, `usage-chart`, `usage-bar`, `usage-bar-row`, `usage-bar-label`, `usage-bar-track`, `usage-bar-value`, `usage-table-wrap`, `usage-table`, `usage-row`, `usage-total`.
* **Routines and tasks**: `routine-new`, `routine-list`, `routine-item`, `routine-toggle` (an `input.ez-switch`), `routine-name`, `routine-cron`, `routine-profile`, `routine-prompt`, `routine-meta`, `routine-next`, `routine-last`, `routine-last-status`, `routine-run`, `routine-history` (opens the sheet `routine-runs` with a `task-item` per run), `routine-edit`; in the routine sheet: `routine-form`, `routine-name-input`, `routine-prompt-input`, `cron-presets`, `routine-cron-input`, `cron-words`, `routine-profile-input`, `routine-model-input`, `routine-mode-input`, `routine-concurrency-input`, `routine-sessions-input`, `routine-cwd-input`, `routine-save`, `routine-cancel`, `routine-delete`; `task-list`, `task-items`, `task-item` (`data-status`, `data-task`), `task-source`, `task-time`, `task-summary`.
* **Notifications**: `toasts`, `toast`, `toast-title`, `toast-text`, `toast-body`, `toast-actions`, `toast-open`, `toast-undo`, `toast-enable`, `toast-close`.
* **Agents**: `agent-add`, review: `review-count`, `review-list`, `review-item`, `review-top`, `job-head`, `job-result`, `job-more`, `review-links`, `job-actions`, `job-approve`, `job-revise`, `job-sendback`, `job-note`, `job-send`; `agents-list`, `agent` (`data-status`; `agent-status`, `agent-name-text`, `agent-role-text`, `agent-job-new`, `agent-pause`, `agent-edit`, `agent-tags`, `agent-brief`), `job-form`, `job-title`, `job-desc`, `job-create`, `job-items`, `job-item`, `job-title-text`, `job-tools`, `job-link`, `job-retry`, `job-delete`; in the agent sheet: `agent-form`, `agent-name`, `agent-role`, `agent-instructions`, `agent-profile`, `agent-model`, `agent-mode`, `agent-cwd`, `agent-save`, `agent-cancel`, `agent-delete`.
* **Menus and pickers**: `choice-menu`, `choice-list`, `choice-check`, `choice-row`, `choice-main`, `choice-label`, `choice-hint`, `select-text`, `model-picker`, `folder-picker`, `cwd-input`, `cwd-up`, `cwd-list`, `cwd-use`, `cwd-head`, `cwd-foot`, `cwd-empty`, `model-row` (`data-unavailable` when the model cannot run the session kind at hand; its hint says why), `model-row-main`, `model-row-label`, `model-row-hint`, `model-sub`, `model-empty`, `suggest`, `suggest-item`, `suggest-name`, `suggest-hint`, `suggest-prompt` (the badge of a saved prompt).
* **Account sheet and editor**: `window-reset`, `room-note`, `room`, `room-free`, `accounts`, `account-copy`, `account-name`, `account-color`, `account-isolated`, `account-check`, `account-actions`, `account-start`, `account-code`, `account-finish`, `account-link`, `account-code-form`, `account-token`, `account-paste`, `account-token-save`, `account-cancel`, `account-primary` (the foot's buttons for the step on screen), `profile-label`, `profile-editor-msg`, `profile-actions`, `mcp-server`, `mcp-none`.
* **Start**: `splash` with `splash-wait`, `splash-text` and `splash-retry`; its styles are in `index.html` itself, since it shows before any stylesheet or theme is in.
* **Browser pane**: `session-layout`, `brand-cell`, `frame-buttons`, `browser-pane`, `browser-toolbar`, `browser-heading`, `browser-web-note`, `browser-url`, `browser-error`, `browser-link`, `browser-login`, `browser-login-bar` (while the Chrome to sign in with is open) with `browser-login-done` and `browser-login-cancel`, `browser-login-error`, `browser-link-state`, `browser-retry`, `browser-stage`, `browser-tabs`, `browser-url-form`, `lightbox`, `lightbox-close`, `browser-tab`, `browser-tab-select`, `browser-tab-close`, `browser-tab-new`, `browser-dialog` (`data-type` `alert` or `confirm`), `browser-dialog-origin`, `browser-dialog-message`, `browser-dialog-actions`, `browser-dialog-cancel`, `browser-dialog-ok`, `browser-toggle`, `pane-resizer`; the pane around the browser and the files opened from the chat: `side-pane`, `side-tabs`, `side-tab` (`data-kind` `browser` or `file`, `data-active`, `data-dirty`), `side-tab-select`, `side-tab-close`, `side-tabs-space`, `side-close`, `side-stage`.
* **Computer use**: in Settings the page section `computer` (`data-section`) with `computer-state`, `computer-switch` (an `input.ez-switch`), `computer-permissions`, one `settings-row` per permission (`data-permission` `screen` or `accessibility`, `data-granted`) with `computer-permission`, `computer-permission-state` (an `.ez-badge`) and `computer-open-settings`; in the session header `computer-toggle` (shown while computer use is on for the session; it turns it off).
* **Memory**: `memory-new`, `memory-list`, `memory-item` (`data-memory`, `data-enabled`), `memory-toggle` (an `input.ez-switch`), `memory-title`, `memory-text` (the first lines of the text), `memory-scope` (`data-scope` `all`, `some` or `none`), `memory-scope-account`, `memory-edit`, `memory-menu` (opens Move up, Move down and Delete); in the memory sheet: `memory-form`, `memory-title-input`, `memory-text-input`, `memory-scope-all`, `memory-scope-some`, `memory-accounts`, `memory-account` (`data-profile`), `memory-enabled-input` (an `input.ez-switch`), `memory-save`, `memory-cancel`, `memory-delete`; in a session's header: `session-memory` (links to the page), `session-memory-count`.
* **MCP servers**: `mcp-new`, `mcp-test-status` (reads a finished check out once, for assistive technology), `mcp-list`, `mcp-item` (`data-mcp`, `data-enabled`), `mcp-toggle` (an `input.ez-switch`), `mcp-name`, `mcp-transport` (an `.ez-badge`), `mcp-target` (the command or URL), `mcp-secrets` (the names of the stored values), `mcp-scope` (`data-scope` `all`, `some` or `none`), `mcp-scope-account`, `mcp-test` (`data-state` `running`, `ok` or `failed`), `mcp-tools`, `mcp-tool`, `mcp-test-run`, `mcp-edit`, `mcp-menu` (opens Delete); in the sheet: `mcp-form`, `mcp-name-input`, `mcp-transport-input`, `mcp-fields` (`data-transport` `stdio` or `remote`), `mcp-command-input`, `mcp-args-input`, `mcp-url-input`, `mcp-vars` (`data-vars` `env` or `headers`), `mcp-var`, `mcp-var-name`, `mcp-var-value` (`data-stored` while it holds a stored value it does not show), `mcp-var-remove`, `mcp-var-add`, `mcp-scope-all`, `mcp-scope-some`, `mcp-accounts`, `mcp-account` (`data-profile`), `mcp-enabled-input`, `mcp-save`, `mcp-cancel`, `mcp-delete`.
* **Skills**: `skills-new`, `skills-import`, `skills-list`, `skill-item` (`data-skill`, `data-enabled`), `skill-toggle` (an `input.ez-switch`), `skill-name`, `skill-description`, `skill-folder`, `skill-scope` (`data-scope` `all`, `some` or `none`), `skill-scope-account`, `skill-edit`, `skill-menu`; in the skill sheets: `skill-form`, `skill-import-form`, `skill-name-input`, `skill-description-input`, `skill-instructions-input`, `skill-path` (`skill-path-input` and `skill-browse`), `skill-sheet-folder`, `skill-text-input` (the SKILL.md), `skill-scope-all`, `skill-scope-some`, `skill-accounts`, `skill-account` (`data-profile`), `skill-enabled-input`, `skill-save`, `skill-cancel`, `skill-delete`; browsing skills.sh: `skills-hub` (the page action), `skill-hub-form`, `skill-hub-input`, `skill-hub-search`, `skill-hub-cancel`, `skill-hub-results`, `skill-hub-list`, `skill-hub-empty`, `skill-hub-item` (`data-source`, `data-skill-id`), `skill-hub-name`, `skill-hub-source`, `skill-hub-installs`, `skill-hub-look`, `skill-hub-install`, `skill-hub-preview`, `skill-hub-description`, `skill-hub-files`, `skill-hub-file`, `skill-hub-links`, `skill-hub-text` (the SKILL.md).
* **Prompts**: `prompts-new`, `prompts-list`, `prompt-item` (`data-prompt`), `prompt-name`, `prompt-description`, `prompt-text` (the first lines of the text), `prompt-scope` (`data-scope` `all`, `some` or `none`), `prompt-scope-account`, `prompt-edit`, `prompt-menu`; in the prompt sheet: `prompt-form`, `prompt-name-input`, `prompt-description-input`, `prompt-text-input`, `prompt-scope-all`, `prompt-scope-some`, `prompt-accounts`, `prompt-account` (`data-profile`), `prompt-save`, `prompt-cancel`, `prompt-delete`.
* **Running work in a session**: `working`, `working-dots`, `context-meter`, `context-track`, `context-bar`, `context-text`, `session-goal`, `goal-text`, `queue-bar`, `queue-item`, `queue-text`, `queue-delete`, `tasks-bar`, `task-row`, `task-main`, `task-desc`, `task-meta`, `task-type`, `task-stop`, `tasks-toggle`, `tasks-list`, `subagent-count`, `subagent-list`, `subagent-steps`, `msg-copy`, `subagent-text`, `rewind`, `working-label`, `working-time`.
* **Tool cards**: `diff-body`, `diff-more`, `diff`, `diff-file`, `todo-mark`, `plan-body`, `ask-other`, `ask`, `ask-q`, `ask-tag`, `ask-options`, `ask-option`, `ask-mark`, `ask-text`, `ask-desc`.
* **Composer extras**: `ns-effort`, `composer-images`, `composer-images-warning`, `composer-end`, `ns-stage`, `composer-image`, `composer-file`, `composer-attachment` (`data-refused` on a file the session cannot take), `composer-attachment-name`, `composer-attachment-size`, `message-image`, `message-images`, `message-image-retry`, `message-files`, `message-file`, `message-file-name`, `message-file-size`.
* **Master**: `master` (the screen), `master-lanes` with `master-axis`, `master-ticks`, `master-rows` and `master-empty`; a `master-lane` per session (`data-session`, `data-status` `wait`, `error`, `run`, `limit`, `done` or `idle`; `data-new` on one that appeared) holding `lane-plate` (`lane-title`, `lane-status`, `lane-meta`, `lane-steps` with an `i[data-on]` per finished step, `lane-ask` with `lane-allow` and `lane-deny`) and `lane-track` with `lane-turn` (the session's own turn; `data-cut` when it began before the time shown) and a `lane-worker` per subagent or background task (`data-status`, `data-worker`); every bar takes its place from `--from` and `--to`, in percent of the time shown. With another view chosen a `master-scene` (`data-scene` `metro`, `office`, `base`, `mountain`, `space`, `garden` or `radar`) takes the place of the lanes: `scene-frame` with `scene-stage` (larger on a large screen) with the drawing in `scene-world` and a `scene-plate` per session in `scene-plates` (`data-session`, `data-status` as a lane) holding `plate-title`, `plate-status`, `plate-doing`, `plate-steps` and `plate-ask` with `plate-allow` and `plate-deny`; `scene-rest` counts the sessions at rest that are not drawn. The drawings take the theme's colours; those of the office (`--px-*`), of rock and snow (`--mt-*`), of space (`--sp-*`), of the greenhouse (`--gd-*`) and of the radar (`--rd-*`) are set in `styles/master-scenes.css`, for a dark and a light theme. The console: `master-console`, `master-bar`, `master-dock`, `master-head`, `master-mic` (`data-state` `off`, `starting`, `waiting` or `hearing`, `aria-pressed`), `master-mic-state` (read out, not shown), `master-level` (bars with `--level`, 0 to 1), `master-settings`, `master-live` (`data-heard` false for words that were not for the master), `master-reply` (what became of a sentence that is no line of the log; `data-state` `hint` or `failed`), `master-form` (`data-empty` while there is nothing to send, which hides `master-send`), `master-input`, `master-send`, `master-error`, `master-account` (`data-missing`), `master-logbox` (the thread, newest at the bottom), `master-log-clear`, `master-log-empty`, `master-log`, `master-entry` (`data-entry`, `data-state` `working`, `confirm`, `done` or `failed`) with `entry-heard`, `entry-answer`, `entry-feed` (a line of the feed: the session and what it said; its entry has `data-feed`), `entry-action` (`data-state`), `entry-detail`, `entry-error`, `entry-say`, `entry-working`, `entry-ask`, `entry-yes` and `entry-no`; in the top bar `master-on` (shown on every screen while the master's microphone is on); in the settings sheet (`data-sheet="master"`): `master-set-view`, `master-set-account`, `master-set-model`, `master-set-wake`, `master-set-speak`, `master-set-report` and `master-set-feed` (each an `input.ez-switch`), `master-set-word`, `master-set-follow`, `master-set-pause`, `master-set-confirm`.
* **Agents, routines, models and toasts**: `job-form-actions`, `agent-profile-text`, `agent-model-text`, `agent-mode-text`, `agent-cwd-text`, `job-error-text`, `ollama-setup-log`, `ollama-setup-error`, `cmd-row`, `ollama-manual`, `ollama-manual-actions`, `toast-icon`, `routine-when`.

`test/docs.test.js` checks this list: every name here must occur in the web app, and every `data-part` the web app sets must be listed here.

## Writing a theme

1. Copy `web/themes/default-dark.json` (or extend it) into `~/.ezai/themes/<id>.json`; set `id`, `name`, `mode`.
2. Override only the tokens you need.
3. Check contrast of `text` and `accent` on `bg`/`surface` and of `accent-fg` on `accent-solid`, `accent-hover` and `accent-pressed` (aim for 4.5:1), and of `accent-solid` against `bg` (3:1). Keep `danger` a different hue from the accent.
4. Pick it in Settings, or force it with `web/config.json`.
5. The built-in themes follow a few rules worth keeping: glass only for what floats (rail, tabs, composer, menus), solid surfaces for the work itself, one filled action per screen, amber only for focus and "waits for you", and profile colours as the only other hues.
