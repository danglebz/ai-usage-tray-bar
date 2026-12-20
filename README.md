# AI Usage Tray

[![CI](https://github.com/danglebz/ai-usage-tray-bar/actions/workflows/ci.yml/badge.svg)](https://github.com/danglebz/ai-usage-tray-bar/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/danglebz/ai-usage-tray-bar)](https://github.com/danglebz/ai-usage-tray-bar/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A small Windows tray app that puts AI usage, quotas and credits in one place: Claude Code, Claude API, Codex CLI, GitHub Copilot, Gemini CLI, Google Veo, Google Gemini, fal.ai, OpenRouter, Vast.ai and OpenAI API.

Click the tray icon for a panel with one card per provider — used percentage, time until the window resets, credits left — and get a Windows notification once a limit crosses a threshold you choose.

<p align="center">
  <img src="docs/screenshot.png" width="400" alt="The panel: one card per provider with usage bars, reset times and credits">
</p>

## Providers

| Provider                     | Shows                                                                                                                                                                                                                   | Auth comes from                                                                              | Status                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Claude Code** (Pro / Max)  | 5-hour session % if any, weekly %, per-model %, reset times; estimated tokens / cost from local logs when the server cannot be read                                                                                     | `~/.claude/.credentials.json`, written by Claude Code                                        | Verified on Max 20x (the card head reads "Max 20x"). Shows the limits the server reports; an Ultra plan has not been observed yet                 |
| **GitHub Copilot**           | Premium requests / chat / completions remaining                                                                                                                                                                         | VS Code Copilot login, or `gh auth token`                                                    | Verified (Free plan)                                                                                                                              |
| **Codex CLI** (ChatGPT plan) | 5-hour %, weekly %, credits                                                                                                                                                                                             | `~/.codex/auth.json`, written by Codex                                                       | Verified on a Free plan (single 30-day window); the Plus / Pro 5-hour + weekly pair has not been observed yet                                     |
| **Gemini CLI**               | Quota per model family                                                                                                                                                                                                  | `~/.gemini/oauth_creds.json`                                                                 | Untested; Google stopped serving this path for individual / AI Pro / Ultra accounts on 2026-06-18 (Workspace and Code Assist accounts still work) |
| **OpenRouter**               | Credits left, per-key limit, daily / weekly / monthly spend                                                                                                                                                             | API key entered in Settings                                                                  | Official API                                                                                                                                      |
| **Vast.ai**                  | Credit balance, spending per hour (stopped instances still pay for their disk), time until auto top-up or until the balance runs out; with `billing_read`, 30-day top-ups and spend, and the top-ups listed in Settings | API key entered in Settings (`user_read` + `instance_read`, plus `billing_read` for top-ups) | Official API; checked against a live account, figures match the console                                                                           |
| **Claude API**               | Monthly spend (today estimated), optional budget bar                                                                                                                                                                    | Admin key or organization-scoped personal/service-account key                                | Requires Usage & Cost report access; workspace-scoped keys cannot read reports                                                                    |
| **OpenAI API**               | Month-to-date spend, optional budget bar                                                                                                                                                                                | **Admin** API key entered in Settings                                                        | Official API                                                                                                                                      |

Every provider can be switched off in Settings. A provider that fails shows its error on its own card; the others keep working.

### Google Veo, Google Gemini, fal.ai and Claude API

These are separate account monitors. They query provider APIs directly and never generate text, images or videos to measure usage. A project database is not needed. All report months below are UTC, as labelled in the cards.

| Card          | Available figures                                                                                                   | Required access                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Google Veo    | Reported requests and recent matching quota usage/remaining; video is measured in requests/seconds                  | Google service account with Monitoring Viewer; select `vertex` or `gemini` backend |
| Google Gemini | Reported monthly output tokens (Gemini API), or monthly tokens (Vertex); recent input quota windows where published | Google service account with Monitoring Viewer                                      |
| fal.ai        | Account credits remaining, monthly spend and model billing units                                                    | `BILLING` API key; `READONLY` can read credits only                                |
| Claude API    | Monthly spend: billed whole UTC days plus an estimate for today                                                     | Admin key or organization-scoped personal/service-account key with report access   |

Paste credentials directly in each card's Settings: a **Billing API key** for fal.ai, a **Console organization API key** for Claude, and a **Monitoring API key (service-account JSON)** for Google. The Google field accepts JSON or base64 JSON; alternatively enter a service-account JSON file path. Google model-generation API keys cannot read historical Monitoring reports. The Cloud project defaults to the one inside the service-account key; fill in **Google Cloud project ID** to read another. Pick the `vertex` or `gemini` backend. Saved credentials are masked in Settings and are never sent back to the renderer. Existing env-file configurations remain supported for compatibility, but no env-file field is required or shown. The app does not change Google IAM roles or key permissions.

Google quota percentages compare a reported one-minute usage sample only with its matching model, region, limit and period. Missing or stale usage produces an unknown percentage. A per-model breakdown of the month is off by default; turn on **Show model breakdown on the card** in that provider's Settings, separately for Veo and Gemini. Monitoring can lag actual requests and does not publish a billing-credit balance: the **Credit balance** link in the provider's Settings opens [AI Studio Billing](https://aistudio.google.com/billing) for the Gemini API backend or [Cloud Billing](https://console.cloud.google.com/billing) for Vertex, and the Gemini API backend also links to **Gemini API spend** (the project's spend in AI Studio). The links appear after the first successful refresh, since they need the project from the key. AI Studio Prepay credits and Vertex/Cloud credits are separate balances; neither is inferred from token or request counts. Veo through the Gemini API reports the paid-tier-1 monthly request counter; other tiers can still show recent quota samples when published. See Google's [Gemini metrics](https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h) and [Vertex metrics](https://docs.cloud.google.com/monitoring/api/metrics_gcp_a_b).

fal.ai's [billing endpoint](https://fal.ai/docs/platform-apis/v1/account/billing) exposes credits; its [usage endpoint](https://fal.ai/docs/platform-apis/v1/models/usage) requires more permissions. Generation-only keys can return 403. [Claude Console Usage & Cost](https://platform.claude.com/docs/en/manage-claude/usage-cost-api) does not expose purchased credit balance and may be unavailable to individual accounts and claude.ai Team organizations. Its daily cost report covers whole UTC days only, so the Claude API card adds today's spend as an **estimate** from today's hourly token report at list prices; that estimate can differ from what Console bills (long-prompt rates, tools and other non-message charges are not in it). Claude also accepts [personal or service-account keys with Organization scope](https://platform.claude.com/docs/en/manage-claude/admin-api#authentication); their permissions follow the linked account. A local USD budget is labelled separately from actual provider credit. Missing permissions, incomplete reports and unknown balances are never presented as zero or unlimited.

Probe these cards with `pnpm probe google-veo google-gemini fal anthropic-api`. The Claude API card (formerly Claude Console) keeps the existing `anthropic-api` config ID so saved settings are retained.

These cards use the same progress bars as OpenRouter. Set a **Monthly request target** (Veo) or **Monthly token target** (Gemini) for Google, or a **Monthly spend target (USD)** for fal.ai and Claude API. Bars labelled **local target** compare reported month-to-date usage with that target and reset at the start of each UTC month; they do not change provider quotas, account credits or billing limits. Actual remaining credits stay separate. Missing usage or a missing target produces a grey striped bar with **—**, never a fabricated 0% or 100%.

## Install

### Portable exe

Download `AI.Usage.Tray.<version>.exe` from the [Releases](https://github.com/danglebz/ai-usage-tray-bar/releases) page and run it. It is not code-signed, so SmartScreen may warn on first launch — **More info → Run anyway**.

> **Smart App Control.** If Windows Security → App & browser control → Smart App Control is _enforced_ on your machine, it blocks unsigned executables outright: the portable exe starts, unpacks itself under `%TEMP%`, and the unpacked copy is killed. That is not the SmartScreen prompt you can click through. On such a machine run from source instead (below): Windows judges each `electron.exe` build on its own reputation, and the Electron version this repo pins is one that runs. A newer Electron can be refused where this one runs, which is why bumps are probed first (see [Releasing](#releasing)).
>
> Check the state with `(Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy").VerifiedAndReputablePolicyState` — `0` off, `1` enforced, `2` evaluation. Turning Smart App Control off is permanent until Windows is reinstalled, so prefer running from source.

### From source

Requires [Node.js](https://nodejs.org) 22.18 or newer (24 recommended, see `.nvmrc`) and [pnpm](https://pnpm.io) (`corepack enable` is enough).

```sh
git clone https://github.com/danglebz/ai-usage-tray-bar.git
cd ai-usage-tray-bar
pnpm install      # also downloads the Electron binary
pnpm start
```

To launch without a terminal, double-click `Start AI Usage Tray.cmd` (or make a shortcut to it). It runs the app through Electron's own binary, which is what makes it work under Smart App Control.

## Using it

- **Left-click** the tray icon to open or close the panel; **right-click** for the menu (Refresh now, Open panel, Reset panel position, Reset card order, Start with Windows, Open config folder, Quit).
- In the panel: `R` refreshes, `S` opens Settings, `P` pins, `Esc` closes. ✕ closes the panel; quitting is in the tray menu and at the bottom of Settings.
- **Pin** (the pushpin, left of ⟳) keeps the panel open when you click elsewhere, for watching a limit while you work. It stays pinned across restarts; `Esc`, ✕ and the tray icon still close it.
- **Resize** by dragging the panel's top edge (a bar shows when the pointer is over it): the panel grows upward and its bottom stays put, which is where the room is when it sits on the taskbar. The bottom edge works too, wherever there is space below the panel. The height is remembered across closing and restarting the app, and fits within the current display's work area. The width stays fixed.
- **Move** the panel by dragging its header (the "AI Usage" row) anywhere on screen. It opens there from then on, pulled back fully on screen if the display changed; **Reset panel position** in the tray menu puts it back by the tray icon.
- **Reorder** the cards by dragging one up or down; `Esc` mid-drag puts it back. From the keyboard, `Tab` to a card and press `Alt+↑` or `Alt+↓` to move it one place; a screen reader announces the new position. The order is remembered, and a provider switched off and on again keeps its place. **Reset card order** in the tray menu restores the default.
- Settings apply as you change them — there is no Save button. A provider that is switched off shows only its name and switch; its fields come back when it is switched on.
- Under a provider, **Settings** also holds what does not belong on the card: the billing pages Google offers, and the list of Vast.ai top-ups. They fill in after the first successful refresh.
- **Notifications:** a Windows toast when any window reaches the threshold (default 90 %, `0` turns it off). Limits that cross in the same refresh share one toast. Each limit is announced once per period: not again on every refresh, and not at all once it is already at 100 % — at that point there is nothing left to save.
- **Alerts:** Vast.ai also toasts when an automatic top-up fails, when the credit is used up while something still bills, or, with no auto top-up set, when the balance will run out within a day at the current rate. Each is announced once while it lasts, and the same `0` setting turns these off.
- **Config** lives at `%APPDATA%\ai-usage-tray\config.json`. API keys are stored there in plain text, like the CLIs themselves do — keep the file to yourself.
- **Terminal probe** without the GUI: `pnpm probe`, or `pnpm probe claude codex` for a subset. Handy when a provider misbehaves.

The app maintains a Start Menu shortcut (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\AI Usage Tray.lnk`) that carries its AppUserModelID; Windows uses it to show the app's name and logo on toasts. A copy of the logo is kept at `%APPDATA%\ai-usage-tray\toast-icon.png` and registered under `HKCU\Software\Classes\AppUserModelId\local.ai-usage-tray` as a fallback.

## Good to know

**The Claude / Codex / Copilot / Gemini endpoints are not public APIs.** They are the same endpoints each CLI calls for its own `/usage` display, found by reading the CLIs. When a vendor changes one, that card breaks until this app is updated; the source of each endpoint is documented at the top of its file under `src/providers/`.

**This app never refreshes anyone's token.** It only reads the credential files the CLIs write. Refresh tokens can be single-use, and refreshing on a CLI's behalf could log the CLI out. When a token has expired the card says so and asks you to open that CLI once.

**"Local 5h / 7d" on the Claude card is an estimate**, shown only when Anthropic's figures cannot be read (an expired token or a network error). It sums tokens from `~/.claude/projects/**/*.jsonl` and multiplies by API list prices. It is not what Anthropic bills a subscription; use it to see how heavy your usage is.

## Development

There is no build step. Electron 45 embeds Node 24, which strips TypeScript type annotations at load time, so `src/main.ts` runs as-is — through `pnpm start`, the `.cmd` launcher and the packaged asar alike. The only constraint is [erasable syntax](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly): no `enum`, `namespace` or parameter properties. Two files stay JavaScript on purpose: `src/preload.cjs` (a sandboxed preload is loaded by Electron's own script loader, not Node's) and `src/renderer/renderer.js` (Chromium cannot strip types). Both are type-checked through JSDoc against the same `src/types.ts`.

```sh
pnpm typecheck      # tsc, main process and renderer
pnpm lint           # eslint
pnpm format         # prettier --write
pnpm test           # vitest run (pnpm test:watch for watch mode)
pnpm verify         # typecheck, lint, format check and tests; CI runs the same steps, then pnpm smoke
pnpm smoke          # launch the app on demo data and check it draws a panel (opens a window, so not part of verify)
pnpm dist           # portable exe into dist/ (unsigned)
pnpm icon           # regenerate assets/icon.ico from assets/icon.png
pnpm screenshot     # re-render docs/screenshot.png from demo data
```

Type checking, lint and the unit tests never start Electron. `pnpm smoke` does: it runs the real app on demo data in screenshot mode and fails unless the app exits cleanly and leaves a PNG of at least 10 kB, so an Electron upgrade that breaks the app at launch is caught there and nowhere else. When it fails it prints the app's screenshot log. Set `SMOKE_ARTIFACT_DIR=<dir>` to keep the PNG and the log there; CI does, and uploads the folder as the `smoke-screenshot` artifact.

VS Code terminals export `ELECTRON_RUN_AS_NODE=1`, which makes Electron run as plain Node and die on its first Electron call. Clear it before `pnpm start` or `pnpm icon` (`env -u ELECTRON_RUN_AS_NODE pnpm start` in Git Bash, `Remove-Item Env:ELECTRON_RUN_AS_NODE` in PowerShell). `pnpm smoke`, `pnpm screenshot` and `Start AI Usage Tray.cmd` clear it themselves.

Debug aids, set as environment variables for `pnpm start`:

- `AI_USAGE_DEMO=1` replaces every provider with sample data (`src/demo.ts`) and mutes toasts, so the panel can be worked on without being logged in to anything.
- `AI_USAGE_DEBUG=1` logs notification and alert decisions.
- `AI_USAGE_SCREENSHOT=out.png` opens the panel, waits for it to paint, saves a screenshot and quits. In this mode the app ignores blur, the saved panel position and the saved card order, and uses its own profile folder, so the image does not depend on the machine or on a copy already running in the tray.
  - `AI_USAGE_SCREENSHOT_SETTINGS=1` captures the Settings view. It shows this machine's settings (keys masked, project IDs and file paths not), so check the image before sharing it.
  - `AI_USAGE_SCREENSHOT_PROVIDER=<id>` scrolls to that provider's card, or to its Settings section.
  - `AI_USAGE_SCREENSHOT_HEIGHT=<n>` sets the panel height (default 620).
  - `AI_USAGE_SCREENSHOT_LOG=<file>` appends a log of the run: what it waited for and what state the window was in at capture.

### Layout

```
src/main.ts               Electron main: tray, panel window, refresh loop, toasts, IPC
src/preload.cjs           contextBridge → window.api (sandboxed, CommonJS by necessity)
src/renderer/             the panel: vanilla JS + CSS, strict CSP, no framework
src/types.ts              the contract: Snapshot, Provider, AppConfig, Api
src/config.ts             config.json, defaults, dotted-path set
src/popup.ts              panel size and position (saved height, saved corner, kept on screen) and card order
src/alerts.ts             which provider alerts become a toast, once per condition
src/icon.ts               ring icon drawn from raw pixels (fallback when assets/ is missing)
src/cli.ts                terminal probe
src/demo.ts               sample results for AI_USAGE_DEMO
src/providers/_util.ts    fetch with timeout, JSON narrowing helpers, snapshot constructors
src/providers/_*.ts       helpers shared by several providers: billing fetch, Google auth and Monitoring, progress bars
src/providers/*.ts        one file per provider, each exporting a Provider (vast.ts, claude.ts, …)
src/**/*.test.ts          vitest, next to the code it covers
scripts/make-icon.ts      builds assets/icon.ico
scripts/screenshot.ts     renders docs/screenshot.png (the README image) from demo data
scripts/smoke.ts          launch check for CI: runs the app on demo data and expects a PNG back
```

### Adding a provider

1. Create `src/providers/<id>.ts` exporting a `Provider` (see `src/types.ts`): `id`, `name`, optional `help`, `needsConfig` for anything the user must enter, and `fetch(config)` returning a `Snapshot`. Use the `snap.*` constructors and `win()` from `_util.ts` so the shape is right, and start the file with a comment saying where the endpoint and field names come from and when they were last verified.
   - A `needsConfig` field is a text input, or an on/off switch with `kind: "switch"` (stored as a boolean). Mark any key or token field `secret: true`: the main process masks it before it crosses to the panel.
   - A `Snapshot` can also carry `links` (official pages, shown in Settings under the provider), a `ledger` (a short dated list, shown there too) and `alerts` (conditions a percentage cannot express, such as a failed payment; each is toasted once while it lasts, and the notification threshold set to `0` silences them). `vast.ts` uses `ledger` and `alerts`, `_google-monitoring.ts` uses `links`.
2. Register it in `src/providers/index.ts` (the order there is the default card order) and add a default to `DEFAULTS.providers` in `src/config.ts`.
3. `pnpm probe <id>` until it looks right. The probe prints windows and extras only; `links`, `ledger` and `alerts` show up in the panel, or in `AI_USAGE_DEMO=1` if you add the provider to `src/demo.ts`.
4. Add the provider to the table above and to the dropdown in `.github/ISSUE_TEMPLATE/provider.yml`. If it calls a new host, add that host to the list in [SECURITY.md](SECURITY.md); the app talks only to the vendors in the table.
5. `pnpm verify`.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rest.

## Releasing

Versions come from the commits. [release-please](https://github.com/googleapis/release-please) reads the [Conventional Commits](https://www.conventionalcommits.org/) on `main` and keeps a **release PR** open with the next version number, the `package.json` bump and the [CHANGELOG.md](CHANGELOG.md) entry it derived. Merging that PR tags the version, publishes the GitHub Release, and builds the portable exe onto it.

So there is nothing to run by hand: write `feat:` and `fix:` commits, and merge the release PR when the next version should go out. While the project is pre-1.0, `feat:` bumps the patch and a breaking change bumps the minor.

Only `feat`, `fix`, `perf`, `revert`, `build` and `refactor` commits reach the changelog; `ci`, `docs`, `test` and `chore` are kept out of it. A run of those alone produces no release PR, which is the intended outcome — nothing a user would notice has changed.

Any type that reaches the changelog also counts towards a release, `build` included — so a batch of Dependabot merges is enough to open a release PR on its own. That is deliberate: the exe carries its own Electron and Chromium, so a dependency bump is how a security fix reaches anyone, and it should be able to ship without waiting for an unrelated feature. It does not make releases noisy, because the PR only accumulates until someone merges it.

`release.yml` stays for the manual path: pushing a `v*` tag yourself, or running the workflow from the Actions tab against an existing tag to rebuild its exe. It refuses to run if the tag and `package.json` disagree.

### Electron bumps

The exe carries its own Electron, and Windows Smart App Control (see the note under [Install](#install)) can refuse an Electron build outright. A bump that passes CI can therefore still leave the app unable to start. On the maintainer's machine every 45.x build up to 45.6.2 was blocked and 45.7.0 was the first to run, and one 44.x patch release was blocked for a day, so the block is per build, not per major version.

- [`.github/dependabot.yml`](.github/dependabot.yml) ignores Electron major versions, so Dependabot keeps proposing patches for the current major instead of a new major that may not run yet. Move to a new major by hand, once one of its builds starts under Smart App Control.
- Before an Electron PR is merged, start that build on a machine that enforces Smart App Control: `pnpm start`, or `pnpm smoke`, which also shows whether the app paints. CI cannot do this check, because its runner is not under that policy.
- A blocked build is not merged. Leave the PR open and try again later: a build can be allowed after a while.

## License

[MIT](LICENSE)
