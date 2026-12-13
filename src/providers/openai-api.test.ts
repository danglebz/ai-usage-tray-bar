import { afterEach, beforeEach, expect, it, vi } from "vitest";
import openaiApi from "./openai-api.ts";

const KEY = "sk-admin-test";
const DAY = 86400;
const todayStart = () => Math.floor(Date.now() / 1000 / DAY) * DAY;

/** One daily bucket in the live response's shape (2026-12-14). */
const bucket = (start: number, values: number[]) => ({
  object: "bucket",
  start_time: start,
  end_time: start + DAY,
  results: values.map((value) => ({
    object: "organization.costs.result",
    amount: { value, currency: "usd" },
    line_item: null,
    project_id: null,
  })),
});
const page = (data: unknown[], hasMore = false) =>
  Response.json({ object: "page", data, has_more: hasMore, next_page: hasMore ? "page_2" : null });

beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const extrasOf = (s: { extras: { label: string; value: string }[] }) =>
  Object.fromEntries(s.extras.map((x) => [x.label, x.value]));

it("asks for an Admin key when none is configured", async () => {
  const before = process.env.OPENAI_ADMIN_KEY;
  delete process.env.OPENAI_ADMIN_KEY;
  try {
    expect((await openaiApi.fetch({})).status).toBe("not_configured");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  } finally {
    if (before !== undefined) process.env.OPENAI_ADMIN_KEY = before;
  }
});

it("sums the month and today's UTC bucket, as on the live account", async () => {
  const today = todayStart();
  vi.mocked(fetch).mockResolvedValue(
    page([bucket(today - 2 * DAY, [0.2, 0.1669]), bucket(today - DAY, []), bucket(today, [0.1033])]),
  );
  const result = await openaiApi.fetch({ adminKey: KEY, monthlyBudget: "100" });
  expect(result.status).toBe("ok");
  expect(extrasOf(result)).toEqual({ "Month to date": "$0.47", "Today (UTC)": "$0.10" });
  expect(result.windows[0]).toMatchObject({ label: "Monthly budget", detail: "$0.47 / $100.00" });
  const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
  expect(String(url)).toMatch(
    /^https:\/\/api\.openai\.com\/v1\/organization\/costs\?start_time=\d+&bucket_width=1d&limit=31$/,
  );
  expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
});

it("draws no bar without a budget", async () => {
  vi.mocked(fetch).mockResolvedValue(page([bucket(todayStart(), [1.5])]));
  const result = await openaiApi.fetch({ adminKey: KEY });
  expect(result.windows).toEqual([]);
  expect(extrasOf(result)["Month to date"]).toBe("$1.50");
});

it("says when a further page was not fetched", async () => {
  vi.mocked(fetch).mockResolvedValue(page([bucket(todayStart(), [1])], true));
  expect(extrasOf(await openaiApi.fetch({ adminKey: KEY })).Note).toBe("more pages not fetched");
});

it("treats a 403 (a project key) as configuration, not failure, and never echoes the key", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(`forbidden ${KEY}`, { status: 403 }));
  const result = await openaiApi.fetch({ adminKey: KEY });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("Admin key");
  expect(JSON.stringify(result)).not.toContain(KEY);
});
