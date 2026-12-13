import { afterEach, beforeEach, expect, it, vi } from "vitest";
import vast, { duration, resetVastCache, vastAlerts } from "./vast.ts";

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

// --- Top-ups and 30-day spend (billing_read) ---

const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) / 1000;
const list = (rows: Record<string, unknown>[]) => Response.json({ success: true, count: rows.length, results: rows });

/** Like `serve`, plus the two billing endpoints. */
function serveBilling(invoicesRes: (url: URL) => Response, chargesRes: (url: URL) => Response) {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/v0/users/current") return user({ credit: 11.87 });
    if (url.pathname === "/api/v1/instances") return instances([]);
    if (url.pathname === "/api/v1/invoices") return invoicesRes(url);
    if (url.pathname === "/api/v0/charges") return chargesRes(url);
    return new Response("not found", { status: 404 });
  });
}

const liveInvoices = () =>
  list([
    {
      start: at(2026, 12, 9),
      type: "credit",
      source: "stripe",
      amount: -10,
      description: "Manual Billing from VISA ...2960",
    },
    {
      start: at(2026, 12, 12),
      type: "credit",
      source: "stripe",
      amount: -10,
      description: "Automatic Billing from VISA ...2960",
    },
    {
      start: at(2026, 12, 10),
      type: "credit",
      source: "stripe",
      amount: -10,
      description: "Automatic Billing from VISA ...2960",
    },
    { start: at(2026, 12, 11), type: "charge", source: "instance-1", amount: 5, description: "not a top-up" },
  ]);
const liveCharges = () =>
  list([
    { start: at(2026, 12, 12), type: "instance", amount: 4.4 },
    { start: at(2026, 12, 10), type: "instance", amount: 9.292 },
    { start: at(2026, 12, 10), type: "serverless", amount: 0.97 },
  ]);

it("adds 30-day top-ups and spend to the card, and lists the top-ups for Settings", async () => {
  serveBilling(liveInvoices, liveCharges);
  const result = await vast.fetch({ apiKey: KEY });
  const extras = extrasOf(result);
  expect(extras["Top-ups (30 d)"]).toBe("$30.00 · 3× · last Dec 12");
  expect(extras["Spent (30 d)"]).toBe("$14.66");
  expect(result.ledger).toEqual({
    title: "Top-ups, last 30 days",
    rows: [
      { label: "Dec 12", value: "+$10.00 automatic" },
      { label: "Dec 10", value: "+$10.00 automatic" },
      { label: "Dec 9", value: "+$10.00 manual" },
    ],
  });
  // The descriptions carry the card's last digits; nothing of them may reach the panel.
  expect(JSON.stringify(result)).not.toContain("2960");
});

it("asks both billing endpoints for the last 30 days", async () => {
  serveBilling(liveInvoices, liveCharges);
  await vast.fetch({ apiKey: KEY });
  const now = Date.now() / 1000;
  const filters = (path: string, field: string) => {
    const call = vi.mocked(fetch).mock.calls.find(([u]) => new URL(String(u)).pathname === path);
    return JSON.parse(new URL(String(call?.[0])).searchParams.get("select_filters") ?? "{}")[field];
  };
  for (const window of [filters("/api/v1/invoices", "when"), filters("/api/v0/charges", "day")]) {
    expect(Math.abs(window.lte - now)).toBeLessThan(60);
    expect(Math.abs(window.lte - window.gte - 30 * 86400)).toBeLessThan(2);
  }
});

it("says 'none' when there was no top-up in the window", async () => {
  serveBilling(
    () => list([]),
    () => list([]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(extrasOf(result)["Top-ups (30 d)"]).toBe("none");
  expect(extrasOf(result)["Spent (30 d)"]).toBe("$0.00");
  expect(result.ledger).toBeUndefined();
});

it("leaves the billing lines out when the key lacks billing_read", async () => {
  serveBilling(
    () => new Response("forbidden", { status: 403 }),
    () => new Response("forbidden", { status: 403 }),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(Object.keys(extrasOf(result))).toEqual(["Balance", "Spending", "Instances"]);
  expect(result.ledger).toBeUndefined();
});

it("keeps the last billing figures when a billing endpoint is rate limited", async () => {
  serveBilling(liveInvoices, liveCharges);
  const first = extrasOf(await vast.fetch({ apiKey: KEY }));
  serveBilling(() => new Response("API requests too frequent", { status: 429 }), liveCharges);
  const second = extrasOf(await vast.fetch({ apiKey: KEY }));
  expect(second["Top-ups (30 d)"]).toBe(first["Top-ups (30 d)"]);
  expect(second["Spent (30 d)"]).toBe(first["Spent (30 d)"]);
});

// --- Toasts ---

it("alerts, and notes on the card, when an automatic top-up has failed", async () => {
  serve(
    () => user({ credit: 3.2, autobill_threshold: 5, autobill_amount: 10, billing_failed: true }),
    () => instances([{ actual_status: "running", dph_total: 0.4 }]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(result.message).toMatch(/top-up failed/);
  expect(result.alerts).toEqual([
    {
      key: "billing-failed",
      title: "Vast.ai: automatic top-up failed",
      body: "Balance $3.20, which lasts ~8 h at the current rate. At $0 your instances stop.",
    },
  ]);
});

it("raises no alert for a healthy account with auto top-up (the live shape)", async () => {
  serve(
    () => user({ balance: 0, credit: 11.87, autobill_threshold: 5, autobill_amount: 10, billing_failed: false }),
    () => instances([{ actual_status: "exited", storage_total_cost: 0.037 }]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.alerts).toEqual([]);
  expect(result.message).toBeUndefined();
});

it.each([
  [
    "runs out within a day, no auto top-up",
    { credit: 5, perHour: 0.5, autobill: false, billingFailed: false },
    ["runs-out"],
  ],
  ["more than a day left, no auto top-up", { credit: 50, perHour: 0.5, autobill: false, billingFailed: false }, []],
  ["low but auto top-up will refill it", { credit: 5, perHour: 0.5, autobill: true, billingFailed: false }, []],
  ["used up while something still bills", { credit: 0, perHour: 0.5, autobill: true, billingFailed: false }, ["empty"]],
  ["used up but nothing bills", { credit: 0, perHour: 0, autobill: false, billingFailed: false }, []],
  ["nothing running", { credit: 2, perHour: 0, autobill: false, billingFailed: false }, []],
  [
    "top-up failed wins over the rest",
    { credit: 0, perHour: 0.5, autobill: true, billingFailed: true },
    ["billing-failed"],
  ],
])("vastAlerts: %s", (_name, input, keys) => {
  expect(vastAlerts(input).alerts.map((a) => a.key)).toEqual(keys);
});

it("words the runs-out alert with the time, balance and rate", () => {
  expect(vastAlerts({ credit: 5, perHour: 0.5, autobill: false, billingFailed: false }).alerts[0]).toEqual({
    key: "runs-out",
    title: "Vast.ai credit runs out in ~10 h",
    body: "Balance $5.00 at $0.50/h. At $0 your instances stop; add credit or turn on auto top-up.",
  });
});
