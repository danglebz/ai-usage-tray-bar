## What changed, and why

<!-- The why is the part the diff cannot show. -->

## How it was tested

<!--
`pnpm verify` passing is assumed; say what else you did.

If you touched a provider, this is the part that matters: which plan you are on,
and whether you saw a live response rather than a cached or mocked one. A screenshot
of the card is worth more than a description of it.

If this bumps Electron, say that you started the new build locally: Windows Smart App
Control can refuse a build that CI runs without trouble.
-->

---

- [ ] `pnpm verify` passes
- [ ] `pnpm smoke` passes, if the main process, the panel or Electron changed (CI runs it too)
- [ ] One change — a provider fix and a UI tweak belong in separate PRs
- [ ] The commit subjects are [Conventional Commits](https://www.conventionalcommits.org/) and read like changelog lines, since release-please turns them into exactly that

<!--
Do not edit CHANGELOG.md. release-please writes it from the commit subjects when the
release PR is cut; editing it by hand only creates a conflict with that PR.
-->
