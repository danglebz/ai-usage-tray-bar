// Sample results for AI_USAGE_DEMO=1: the panel with believable numbers and no real account,
// key label or token behind them. Used for the README screenshot (`pnpm screenshot`) and for
// working on the panel without being logged in to anything.

import type { ProviderResult } from "./types.ts";
import { monthlyProgress } from "./providers/_progress.ts";
import { usd, win } from "./providers/_util.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function fromNow(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

export function demoResults(): ProviderResult[] {
  const fetchedAt = new Date().toISOString();
  return [
    {
      id: "google-veo",
      name: "Google Veo",
      ms: 250,
      status: "ok",
      plan: "Vertex AI",
      account: "demo-project",
      windows: [
        monthlyProgress("Month requests (UTC)", 4200, 10000),
        win("veo-3.1 · requests/min · global", 40, null, { detail: "4 used / 10 · 6 left in the reported minute" }),
      ],
      // The model breakdown is off by default, so the demo card shows none.
      extras: [],
      links: [
        { label: "Credit balance", value: "View in Cloud Billing", url: "https://console.cloud.google.com/billing" },
      ],
      fetchedAt,
    },
    {
      id: "google-gemini",
      name: "Google Gemini",
      ms: 280,
      status: "ok",
      plan: "Gemini API",
      account: "demo-project",
      windows: [
        monthlyProgress("Month output tokens (UTC)", 296000, 1000000),
        win("gemini-2.5-flash · tokens/min · paid 1", 12.5, null, {
          detail: "25,000 used / 200,000 · 175,000 left in the reported minute",
        }),
      ],
      extras: [],
      links: [
        { label: "Credit balance", value: "View in AI Studio Billing", url: "https://aistudio.google.com/billing" },
        {
          label: "Gemini API spend",
          value: "View project spend",
          url: "https://aistudio.google.com/spend?project=demo-project",
        },
      ],
      fetchedAt,
    },
    {
      id: "fal",
      name: "fal.ai",
      ms: 210,
      status: "ok",
      windows: [monthlyProgress("Month spend (UTC)", 5.5, 20, usd)],
      extras: [
        { label: "Credits remaining", value: "$14.50" },
        { label: "Month second", value: "24" },
      ],
      fetchedAt,
    },
    {
      id: "claude",
      name: "Claude Code",
      ms: 412,
      status: "ok",
      source: "api",
      plan: "Max",
      windows: [
        win("5-hour session", 42, fromNow(2 * HOUR + 15 * 60_000)),
        win("Weekly (all models)", 68, fromNow(3 * DAY + 4 * HOUR)),
        win("Weekly (Opus)", 91, fromNow(3 * DAY + 4 * HOUR)),
      ],
      extras: [
        { label: "Local 5h", value: "12.4M tok · ~$9.80" },
        { label: "Local 7d", value: "210.6M tok · ~$168.20" },
      ],
      fetchedAt,
    },
    {
      id: "anthropic-api",
      name: "Claude API",
      ms: 300,
      status: "ok",
      windows: [monthlyProgress("Month spend (UTC)", 1.6, 10, usd)],
      extras: [
        { label: "Month tokens (UTC)", value: "145,000" },
        { label: "Input / output", value: "120,000 / 25,000" },
        { label: "Billed before today", value: "$1.20" },
        { label: "Today (estimate)", value: "$0.40" },
      ],
      fetchedAt,
    },
    {
      id: "codex",
      name: "Codex",
      ms: 388,
      status: "ok",
      source: "api",
      plan: "Plus",
      account: "you@example.com",
      windows: [win("5-hour", 23, fromNow(4 * HOUR + 2 * 60_000)), win("Weekly", 57, fromNow(5 * DAY + 9 * HOUR))],
      extras: [],
      fetchedAt,
    },
    {
      id: "copilot",
      name: "GitHub Copilot",
      ms: 265,
      status: "ok",
      source: "api",
      plan: "Pro",
      account: "octocat",
      windows: [win("Premium requests", 74, fromNow(12 * DAY), { detail: "78 / 300 left" })],
      extras: [{ label: "Token from", value: "apps.json" }],
      fetchedAt,
    },
    {
      id: "openrouter",
      name: "OpenRouter",
      ms: 198,
      status: "ok",
      source: "api",
      account: "my-key",
      windows: [win("Credits used", 38, null, { detail: "$12.40 left" })],
      extras: [
        { label: "Balance", value: "$12.40" },
        { label: "Lifetime", value: "$7.60 used of $20.00" },
        { label: "Today", value: "$0.85" },
        { label: "This week", value: "$3.10" },
        { label: "This month", value: "$7.60" },
      ],
      fetchedAt,
    },
    {
      id: "vast",
      name: "Vast.ai",
      ms: 210,
      status: "ok",
      source: "api",
      account: "you@example.com",
      windows: [],
      extras: [
        { label: "Balance", value: "$25.00" },
        { label: "Spending", value: "$0.80/h · $19.20/day" },
        { label: "Instances", value: "2 running" },
        { label: "Runs out", value: "in ~31 h at this rate" },
        { label: "Top-ups (30 d)", value: "$30.00 · 3× · last Dec 12" },
        { label: "Spent (30 d)", value: "$21.91" },
      ],
      ledger: {
        title: "Top-ups, last 30 days",
        rows: [
          { label: "Dec 12", value: "+$10.00 automatic" },
          { label: "Dec 10", value: "+$10.00 automatic" },
          { label: "Dec 9", value: "+$10.00 manual" },
        ],
      },
      fetchedAt,
    },
  ];
}
