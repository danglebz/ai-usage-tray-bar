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

it("sums the month into the spend bar with no extra lines, as on the live account", async () => {
  const today = todayStart();
  vi.mocked(fetch).mockResolvedValue(
    page([bucket(today - 2 * DAY, [0.2, 0.1669]), bucket(today - DAY, []), bucket(today, [0.1033])]),
  );
  const result = await openaiApi.fetch({ adminKey: KEY, monthlyBudget: "100" });
  expect(result.status).toBe("ok");
  expect(result.extras).toEqual([]);
  expect(result.windows[0]).toMatchObject({
    label: "Month spend (UTC) (local target)",
    detail: "$0.47 / $100.00 · $99.53 left",
  });
  const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
  expect(String(url)).toMatch(
    /^https:\/\/api\.openai\.com\/v1\/organization\/costs\?start_time=\d+&bucket_width=1d&limit=31$/,
  );
  expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
});

it("still shows spend without a budget, with no percentage", async () => {
  vi.mocked(fetch).mockResolvedValue(page([bucket(todayStart(), [1.5])]));
  const result = await openaiApi.fetch({ adminKey: KEY });
  expect(result.windows[0]?.percent).toBeNull();
  expect(result.windows[0]?.detail).toContain("$1.50 used");
});

it("shows no partial total when a further page was not fetched", async () => {
  vi.mocked(fetch).mockResolvedValue(page([bucket(todayStart(), [1])], true));
  const result = await openaiApi.fetch({ adminKey: KEY, monthlyBudget: "10" });
  expect(result.windows[0]?.percent).toBeNull();
  expect(result.message).toContain("more pages");
});

it("treats a 403 (a project key) as configuration, not failure, and never echoes the key", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(`forbidden ${KEY}`, { status: 403 }));
  const result = await openaiApi.fetch({ adminKey: KEY });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("Admin key");
  expect(JSON.stringify(result)).not.toContain(KEY);
});
