# Contributing

Thanks for helping. This is a small project; the rules are short.

## Setup

```sh
pnpm install
pnpm start          # run the app
pnpm probe          # or just the providers, in the terminal
pnpm verify         # type check + lint + format check + tests; CI runs the same
pnpm smoke          # start the app on demo data and check it draws a panel; CI runs this too
```

`pnpm smoke` opens a window, so it is not part of `pnpm verify`. It is the only check that starts Electron. When it fails it prints the app's screenshot log; the README's [Development](README.md#development) section says how to keep the PNG too.

Node 22.18+ (24 recommended) and pnpm. `pnpm install` also downloads the Electron binary.

## Before you open a pull request

- `pnpm verify` passes. `pnpm lint:fix` and `pnpm format` fix most of what it complains about.
- One change per PR. A provider fix and a UI tweak are two PRs.
- If you changed the main process, the panel, the contract in `src/types.ts` or a dependency, run `pnpm smoke` as well. CI will, but it is quicker to see a launch failure on your own machine.
- Do not bump Electron without starting the new build locally. Windows Smart App Control can refuse an Electron build that CI runs happily; see [Electron bumps](README.md#electron-bumps).
- If you touched a provider, test it against a live response from a real account, not only the unit tests: `pnpm probe <id>` prints what the card will show. Say in the PR which plan you tested on and that the response was live. Screenshots of the card help; mask keys, tokens and account emails in anything you paste.
- Leave [CHANGELOG.md](CHANGELOG.md) alone. release-please writes it from the commit subjects, so the subject _is_ the changelog line — make it read like one. Editing the file by hand only creates a conflict with the release PR.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `refactor:`, `build:`, `ci:`, `chore:`, with an optional scope such as `fix(codex):`. The subject says what changed; the body, when there is one, says why — the reasoning that is not visible in the diff.

commitlint checks this in a `commit-msg` hook, installed by `pnpm install`. The check is there because the subjects are load-bearing: release-please reads them to pick the next version and copies them into the changelog, so a malformed one is not caught later — it just ends up in the wrong release, or in none.

`feat:` and `fix:` are the two that reach users, and they read best as a sentence completing "this commit will…". `git commit --no-verify` skips the hook; nothing downstream will forgive the result.

## Code

- TypeScript, ESM, and **no build step**: Electron and Node strip the types at load time. That means [erasable syntax only](https://www.typescriptlang.org/tsconfig/#erasableSyntaxOnly) — no `enum`, `namespace` or constructor parameter properties — and relative imports carry the `.ts` extension.
- `src/preload.cjs` and `src/renderer/renderer.js` are JavaScript for reasons explained at the top of each file. Keep them type-safe with JSDoc; `pnpm typecheck` covers them.
- Provider responses are untyped JSON. Narrow them with `prop` / `str` / `num` / `isObject` from `_util.ts` rather than casting.
- Comments explain _why_, not what. A provider file starts with where its endpoint and field names come from and when it was last verified.
- Prettier formats, ESLint lints; the config is in the repo root. Don't argue with either in a PR.

## Adding a provider

See the [README](README.md#adding-a-provider). The short version: one file under `src/providers/` exporting a `Provider`, registered in `index.ts`, with a default in `config.ts`, a row in the README's provider table and an entry in the provider issue template. Read only what the CLI already stores; never refresh a token on the user's behalf. Keys the user enters are marked `secret` so the panel never sees them, and a new host goes into the list in [SECURITY.md](SECURITY.md).

## Reporting a security issue

See [SECURITY.md](SECURITY.md).
