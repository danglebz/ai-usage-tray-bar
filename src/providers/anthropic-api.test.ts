import { afterEach, beforeEach, expect, it, vi } from "vitest";
import provider from "./anthropic-api.ts";
beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
afterEach(() => vi.unstubAllGlobals());
const usage = {
  data: [
    {
      results: [
        {
          uncached_input_tokens: 100,
          output_tokens: 20,
          cache_read_input_tokens: 30,
          cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 10 },
        },
      ],
    },
  ],
  has_more: false,
};
const cost = { data: [{ results: [{ amount: "125" }] }], has_more: false };
const empty = { data: [], has_more: false };
const hourly = (url: unknown) => String(url).includes("bucket_width=1h");
// Mid-month, so the whole-day reports are requested.
beforeEach(() => vi.useFakeTimers({ now: new Date("2026-12-20T08:00:00Z"), toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());
it("includes all cache tokens and converts cents without claiming a credit balance", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    Response.json(hourly(url) ? empty : String(url).includes("cost_report") ? cost : usage),
  );
  const result = await provider.fetch({ adminKey: "test", monthlyBudget: 5, envFile: "C:/missing/.env" });
  expect(result.extras).toContainEqual({ label: "Month tokens (UTC)", value: "165" });
  expect(result.windows[0]?.detail).toBe("$1.25 / $5.00 · $3.75 left");
  expect(result.windows[0]?.percent).toBe(25);
  expect(result.message).toBeUndefined();
  expect(JSON.stringify(result)).not.toContain("credits remaining");
});
it("adds today's hourly tokens and their list-price estimate, since daily buckets stop at midnight UTC", async () => {
  const today = {
    data: [
      {
        results: [
          {
            model: "claude-opus-5-5",
            uncached_input_tokens: 1_000_000,
            output_tokens: 100_000,
            cache_read_input_tokens: 1_000_000,
            cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
          },
        ],
      },
    ],
    has_more: false,
  };
  const urls: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url) => {
    urls.push(String(url));
    return Response.json(hourly(url) ? today : String(url).includes("cost_report") ? cost : usage);
  });
  const result = await provider.fetch({ adminKey: "test" });
  // Opus 5.5 at $4 in, $20 out, $0.20 cache read per million: 4 + 2 + 0.2.
  expect(result.extras).toContainEqual({ label: "Today (estimate)", value: "$6.20" });
  expect(result.extras).toContainEqual({ label: "Billed before today", value: "$1.25" });
  expect(result.windows[0]?.detail).toContain("$7.45 used");
  expect(result.extras).toContainEqual({ label: "Month tokens (UTC)", value: "2,100,165" });
  const daily = urls.filter((u) => u.includes("bucket_width=1d"));
  expect(daily).toHaveLength(2);
  for (const u of daily) expect(u).toContain("ending_at=2026-12-20T00%3A00%3A00.000Z");
  expect(urls.find(hourly)).toContain("group_by%5B%5D=model");
});
it("keeps billed spend and says today is missing when the hourly report fails", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    hourly(url)
      ? new Response("secret", { status: 500 })
      : Response.json(String(url).includes("cost_report") ? cost : usage),
  );
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("ok");
  expect(result.windows[0]?.detail).toContain("$1.25 used");
  expect(result.extras).toContainEqual({ label: "Today", value: "Unavailable; month spend excludes it" });
  expect(JSON.stringify(result)).not.toContain("secret");
});
it("asks only for today on the first day of the month", async () => {
  vi.setSystemTime(new Date("2026-12-01T05:00:00Z"));
  const urls: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url) => {
    urls.push(String(url));
    return Response.json(empty);
  });
  const result = await provider.fetch({ adminKey: "test" });
  expect(urls).toHaveLength(1);
  expect(result.windows[0]?.detail).toContain("$0.00 used");
});
it("explains that a workspace key cannot read reports on HTTP 401", async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response("secret", { status: 401 }));
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("Admin key");
  expect(result.message).toContain("Workspace-scoped");
  expect(JSON.stringify(result)).not.toContain("secret");
});
it("retains spend when token-report access fails", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).includes("cost_report") ? Response.json(cost) : new Response("secret", { status: 403 }),
  );
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("ok");
  expect(result.extras).toContainEqual({ label: "Month tokens", value: "Unavailable; report access failed" });
});
it("fetches all cost pages", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    Response.json(
      !String(url).includes("cost_report")
        ? usage
        : String(url).includes("page=")
          ? cost
          : { ...cost, has_more: true, next_page: "next" },
    ),
  );
  expect((await provider.fetch({ adminKey: "test" })).windows[0]?.detail).toContain("$2.50 used");
});
it("explains Console permissions without returning rejected response bodies", async () => {
  vi.mocked(fetch).mockImplementation(async () => new Response("secret", { status: 403 }));
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("organization");
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("identifies a valid key when the account cannot access reports", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).endsWith("/organizations/me")
      ? Response.json({ id: "org-test" })
      : new Response("secret report error", { status: 403 }),
  );
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("key is valid");
  expect(result.message).toContain("Individual organizations");
  expect(result.windows[0]?.percent).toBeNull();
  expect(result.windows[0]?.detail).toContain("Usage not reported");
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("retains the report permission error if account verification is unavailable", async () => {
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (String(url).endsWith("/organizations/me")) throw new Error("secret network error");
    return new Response("secret report error", { status: 403 });
  });
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("not_configured");
  expect(result.message).toContain("HTTP 403");
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("reports a network outage as an error without revealing rejected headers", async () => {
  vi.mocked(fetch).mockRejectedValue(new Error("Invalid header: Bearer secret"));
  const result = await provider.fetch({ adminKey: "test" });
  expect(result.status).toBe("error");
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("keeps tokens but leaves the budget percentage unknown for an incomplete cost total", async () => {
  vi.mocked(fetch).mockImplementation(async (url) =>
    Response.json(String(url).includes("cost_report") ? { ...cost, has_more: true } : usage),
  );
  const result = await provider.fetch({ adminKey: "test", monthlyBudget: 10 });
  expect(result.status).toBe("ok");
  expect(result.windows[0]?.percent).toBeNull();
  expect(result.windows[0]?.detail).toBe("Usage not reported · Target $10.00");
});
