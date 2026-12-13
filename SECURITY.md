# Security

## What this app touches

- **Reads** the credential files other CLIs write: `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.gemini/oauth_creds.json`, and the GitHub Copilot login under `%LOCALAPPDATA%\github-copilot`. It also runs `gh auth token` when the GitHub CLI is installed. Tokens are used only to call each vendor's usage endpoint and never leave the machine otherwise.
- **Reads** Claude Code's session logs under `~/.claude/projects` to total tokens for the local estimate on the Claude Code card. They are not sent anywhere.
- **Never refreshes** a token. Expired tokens are reported, not renewed.
- **Stores** the keys you enter in Settings in plain text at `%APPDATA%\ai-usage-tray\config.json`:
  - OpenRouter, Vast.ai, fal.ai, Claude Console and OpenAI Admin API keys;
  - the optional GitHub token for Copilot;
  - the Google service-account JSON, or the path of a service-account file (the file itself stays where it is).

  This matches what the CLIs themselves do. The app asks for file mode `0600` when it writes the file; Windows ignores most of that, so what protects it is your user profile's permissions. Treat the file as a secret.

- **Reads** API keys from the environment when Settings holds none: `OPENROUTER_API_KEY`, `OPENAI_ADMIN_KEY`, `ANTHROPIC_ADMIN_KEY`, `VAST_API_KEY`, `FAL_KEY`, `GOOGLE_SERVICE_ACCOUNT_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`.
- **Prefers read-only keys.** The app only calls endpoints that report usage, quota or balance. Where a vendor lets you scope a key, give it the least that works:
  - Vast.ai: `user_read` and `instance_read`, plus `billing_read` for top-ups and 30-day spend. Never a key that can start or stop machines.
  - fal.ai: a `BILLING` key for spend and credits, or `READONLY` for credits only.
  - Google: a service account with the Monitoring Viewer role only. The app does not change IAM roles or key permissions.
  - OpenAI: the costs report needs an Admin key, and a project key cannot read it. Claude Console takes an Admin key or an organization-scoped personal or service-account key. These keys are powerful, so keep `config.json` private.
- **Vast.ai invoice text.** An invoice description carries the card's last digits ("Automatic Billing from VISA …"). The app keeps only the word "automatic" or "manual" from it. The description and the digits are never shown, stored or logged.
- The panel runs in a sandboxed, context-isolated renderer with a strict CSP. Secrets are masked before they cross the IPC bridge; the renderer never sees a key.
- **Outbound requests** go to the vendors listed in the README and nowhere else. There is no telemetry. The hosts are:
  - `api.anthropic.com` (Claude Code, Claude Console)
  - `chatgpt.com` (Codex CLI)
  - `api.openai.com` (OpenAI API)
  - `api.github.com` (GitHub Copilot)
  - `cloudcode-pa.googleapis.com` (Gemini CLI)
  - `oauth2.googleapis.com` and `monitoring.googleapis.com` (Google Veo, Google Gemini)
  - `api.fal.ai` (fal.ai)
  - `openrouter.ai` (OpenRouter)
  - `console.vast.ai` (Vast.ai)

  Links in the panel (billing pages, key pages) open in your browser through the main process, and only when they start with `https://`.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository (**Security → Report a vulnerability**) rather than a public issue. Include the version, what you observed, and how to reproduce it. Expect an acknowledgement within a week.
