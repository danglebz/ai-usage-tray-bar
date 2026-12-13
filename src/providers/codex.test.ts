import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import codex from "./codex.ts";

const nowSec = () => Math.floor(Date.now() / 1000);

/** An unsigned JWT: only the payload is read. */
const jwt = (payload: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

let dir = "";
let before: string | undefined;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  before = process.env.CODEX_HOME;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-test-"));
  process.env.CODEX_HOME = dir;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  if (before === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Writes a ChatGPT login like the CLI's and returns its access token. */
function writeAuth({ expiresIn = 3600 }: { expiresIn?: number } = {}) {
  const auth = {
    OPENAI_API_KEY: null,
    tokens: {
      id_token: jwt({
        "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct-test" },
        "https://api.openai.com/profile": { email: "user@example.com" },
      }),
      access_token: jwt({ exp: nowSec() + expiresIn }),
      account_id: "acct-test",
    },
  };
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify(auth));
  return auth.tokens.access_token;
}

/** A window in the live response's shape (Plus plan, 2026-12-14). */
const window = (usedPercent: number, seconds: number) => ({
  used_percent: usedPercent,
  limit_window_seconds: seconds,
  reset_after_seconds: seconds,
  reset_at: nowSec() + seconds,
});

/** The live Plus body, with the identifying fields replaced. */
const plusBody = (overrides: Record<string, unknown> = {}) => ({
  user_id: "user-test",
  account_id: "acct-test",
  email: "user@example.com",
  plan_type: "plus",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: window(12, 18_000),
    secondary_window: window(40, 604_800),
  },
  code_review_rate_limit: null,
  additional_rate_limits: null,
  model_usage: { "gpt-6-astra": { available: true, available_at: null, credits_would_enable: false } },
  credits: {
    has_credits: false,
    unlimited: false,
    overage_limit_reached: false,
    balance: "0",
    approx_local_messages: [0, 0],
    approx_cloud_messages: [0, 0],
  },
  spend_control: { reached: false, individual_limit: null },
  rate_limit_reached_type: null,
  promo: null,
  rate_limit_reset_credits: { available_count: 1, applicable_available_count: 0 },
  ...overrides,
});

const extrasOf = (s: { extras: { label: string; value: string }[] }) =>
  Object.fromEntries(s.extras.map((x) => [x.label, x.value]));

it("shows the Plus plan's 5-hour and weekly pair, as on the live account", async () => {
  const token = writeAuth();
  const body = plusBody();
  vi.mocked(fetch).mockResolvedValue(Response.json(body));
  const result = await codex.fetch({});
  expect(result).toMatchObject({ status: "ok", source: "api", plan: "plus", account: "user@example.com" });
  expect(result.windows).toMatchObject([
    { label: "5-hour", percent: 12, resetsAt: new Date(body.rate_limit.primary_window.reset_at * 1000).toISOString() },
    {
      label: "Weekly",
      percent: 40,
      resetsAt: new Date(body.rate_limit.secondary_window.reset_at * 1000).toISOString(),
    },
  ]);
  expect(result.extras).toEqual([]);
  const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
  expect(String(url)).toBe("https://chatgpt.com/backend-api/wham/usage");
  const headers = init?.headers as Record<string, string>;
  expect(headers.Authorization).toBe(`Bearer ${token}`);
  expect(headers["ChatGPT-Account-Id"]).toBe("acct-test");
});

it("shows a free plan's single 30-day window", async () => {
  writeAuth();
  const body = plusBody({
    plan_type: "free",
    rate_limit: { allowed: true, limit_reached: false, primary_window: window(5, 2_592_000), secondary_window: null },
  });
  vi.mocked(fetch).mockResolvedValue(Response.json(body));
  const result = await codex.fetch({});
  expect(result.plan).toBe("free");
  expect(result.windows.map((w) => w.label)).toEqual(["30-day"]);
});

it("adds credits, a reached limit and extra named limits", async () => {
  writeAuth();
  const body = plusBody({
    credits: { has_credits: true, unlimited: false, balance: "12.5" },
    additional_rate_limits: [{ limit_name: "GPT-6 Astra", rate_limit: { primary_window: window(80, 18_000) } }],
  });
  body.rate_limit.limit_reached = true;
  vi.mocked(fetch).mockResolvedValue(Response.json(body));
  const result = await codex.fetch({});
  expect(result.windows.map((w) => w.label)).toEqual(["5-hour", "Weekly", "GPT-6 Astra"]);
  expect(extrasOf(result)).toEqual({ Credits: "12.5", Status: "limit reached" });
});

it("asks for a login when there is no auth.json", async () => {
  const result = await codex.fetch({});
  expect(result.status).toBe("not_logged_in");
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});

it("says an API-key login has no plan limits", async () => {
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-test", tokens: null }));
  const result = await codex.fetch({});
  expect(result.status).toBe("not_configured");
  expect(JSON.stringify(result)).not.toContain("sk-test");
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});

it("never calls (or refreshes) with an expired token, and falls back to the session log", async () => {
  writeAuth({ expiresIn: -60 });
  const day = path.join(dir, "sessions", "2026", "12", "14");
  fs.mkdirSync(day, { recursive: true });
  const event = {
    timestamp: "2026-12-14T09:00:00Z",
    payload: {
      type: "token_count",
      rate_limits: {
        plan_type: "plus",
        primary: { used_percent: 30, window_minutes: 300, resets_at: nowSec() + 3600 },
        secondary: { used_percent: 55, window_minutes: 10_080, resets_at: nowSec() + 86_400 },
      },
    },
  };
  fs.writeFileSync(path.join(day, "rollout.jsonl"), `{"type":"other"}\n${JSON.stringify(event)}\n`);
  const result = await codex.fetch({});
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  expect(result).toMatchObject({ status: "expired", source: "local", plan: "plus" });
  expect(result.windows.map((w) => [w.label, w.percent])).toEqual([
    ["5-hour", 30],
    ["Weekly", 55],
  ]);
  expect(extrasOf(result)["From session log"]).toBe("2026-12-14T09:00:00Z");
});

it("reports a rejected token as expired without echoing it", async () => {
  const token = writeAuth();
  vi.mocked(fetch).mockResolvedValue(new Response(`unauthorized ${token}`, { status: 401 }));
  const result = await codex.fetch({});
  expect(result.status).toBe("expired");
  expect(result.message).toContain("HTTP 401");
  expect(JSON.stringify(result)).not.toContain(token);
});
