import { afterEach, beforeEach, expect, it, vi } from "vitest";
import vast, { duration, resetVastCache } from "./vast.ts";

const KEY = "test-vast-key";
const user = (body: Record<string, unknown>) => Response.json({ email: "you@example.com", ...body });
const instances = (rows: Record<string, unknown>[], next?: string) =>
  Response.json({ success: true, instances: rows, ...(next ? { next_token: next } : {}) });

/** Route the two endpoints to the given responses. */
function serve(userRes: () => Response, instRes: (url: URL) => Response) {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v0/users/current") return userRes();
    if (url.pathname === "/api/v1/instances") return instRes(url);
    return new Response("not found", { status: 404 });
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  resetVastCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const extrasOf = (s: { extras: { label: string; value: string }[] }) =>
  Object.fromEntries(s.extras.map((x) => [x.label, x.value]));

it("asks for a key when none is configured", async () => {
  const result = await vast.fetch({});
  expect(result.status).toBe("not_configured");
  expect(vi.mocked(fetch)).not.toHaveBeenCalled();
});

// The shape and figures of a live account on 2026-12-14, whose console showed Credit $11.87,
// a spending rate of $0.04/h · $0.89/day and "top up in 7d 17h".
it("matches the console for a live-shaped account: credit, storage-only spending, auto top-up", async () => {
  serve(
    () => user({ balance: 0, credit: 11.868187686899962, autobill_threshold: 5, autobill_amount: 10 }),
    () =>
      instances([{ actual_status: "exited", dph_total: 2.1210370370370373, storage_total_cost: 0.03703703703703703 }]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(result.account).toBe("you@example.com");
  expect(extrasOf(result)).toEqual({
    Balance: "$11.87",
    Spending: "$0.04/h · $0.89/day",
    Instances: "1 stopped",
    "Auto top-up": "in 7d 17h (+$10.00 below $5.00)",
  });
  for (const [input, init] of vi.mocked(fetch).mock.calls) {
    expect(String(input)).toMatch(/^https:\/\/console\.vast\.ai\/api\//);
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  }
});

it("charges running instances in full and stopped ones for their disk, and counts down to zero without auto top-up", async () => {
  serve(
    () => user({ credit: 25 }),
    () =>
      instances([
        { actual_status: "running", dph_total: 0.5, storage_total_cost: 0.02 },
        { actual_status: "running", dph_total: 0.3 },
        { actual_status: "exited", dph_total: 0.9, storage_total_cost: 0.05 },
      ]),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY }))).toEqual({
    Balance: "$25.00",
    Spending: "$0.85/h · $20.40/day",
    Instances: "2 running, 1 stopped",
    "Runs out": "in ~29 h at this rate",
  });
});

it("falls back to `balance` only when there is no `credit`", async () => {
  serve(
    () => user({ balance: 12.5 }),
    () => instances([]),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY })).Balance).toBe("$12.50");
});

it("shows no countdown when nothing is billing", async () => {
  serve(
    () => user({ credit: 20, autobill_threshold: 5, autobill_amount: 10 }),
    () => instances([]),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY }))).toEqual({
    Balance: "$20.00",
    Spending: "$0.00/h · $0.00/day",
    Instances: "none",
  });
});

it("says the top-up is due once the credit is at or below the threshold", async () => {
  serve(
    () => user({ credit: 4.2, autobill_threshold: 5, autobill_amount: 10 }),
    () => instances([{ actual_status: "running", dph_total: 1 }]),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY }))["Auto top-up"]).toBe("due now (+$10.00)");
});

it("follows next_token across pages", async () => {
  serve(
    () => user({ credit: 10 }),
    (url) =>
      url.searchParams.get("after_token") === "page-2"
        ? instances([{ actual_status: "running", dph_total: 0.25 }])
        : instances([{ actual_status: "running", dph_total: 0.25 }], "page-2"),
  );
  const extras = extrasOf(await vast.fetch({ apiKey: KEY }));
  expect(extras.Instances).toBe("2 running");
  expect(extras.Spending).toBe("$0.50/h · $12.00/day");
});

it("says which permission is missing when the key cannot list instances", async () => {
  serve(
    () => user({ credit: 25 }),
    () => new Response("forbidden", { status: 403 }),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(extrasOf(result)).toEqual({ Balance: "$25.00", Spending: "unavailable: the key needs instance_read" });
});

it("reports a rejected key without echoing it", async () => {
  serve(
    () => new Response(`bad key ${KEY}`, { status: 401 }),
    () => instances([]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("error");
  expect(result.message).toContain("user_read");
  expect(JSON.stringify(result)).not.toContain(KEY);
});

it("keeps showing the last figures when Vast.ai rate limits a refresh", async () => {
  serve(
    () => user({ credit: 9 }),
    () => instances([{ actual_status: "running", dph_total: 1 }]),
  );
  const first = await vast.fetch({ apiKey: KEY });
  serve(
    () => new Response("API requests too frequent", { status: 429 }),
    () => new Response("API requests too frequent", { status: 429 }),
  );
  const limited = await vast.fetch({ apiKey: KEY });
  expect(limited.status).toBe("ok");
  expect(limited.extras).toEqual(first.extras);
  expect(limited.message).toMatch(/rate limiting/);
});

it("reports a rate limit as an error when there is nothing to fall back on", async () => {
  serve(
    () => new Response("API requests too frequent", { status: 429 }),
    () => instances([]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("error");
  expect(result.message).toContain("429");
});

it.each([
  [31.2, "~31 h"],
  [0.2, "~1 h"],
  [47.4, "~47 h"],
  [185.44, "7d 17h"],
  [48, "2d 0h"],
])("duration(%s) is %s", (hours, expected) => {
  expect(duration(hours)).toBe(expected);
});
