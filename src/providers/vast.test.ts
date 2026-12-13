import { afterEach, beforeEach, expect, it, vi } from "vitest";
import vast, { resetVastCache, runway } from "./vast.ts";

const KEY = "test-vast-key";
const user = (body: Record<string, unknown> = { email: "you@example.com", balance: 25 }) => Response.json(body);
const instances = (rows: Record<string, unknown>[], next?: string) =>
  Response.json({ instances: rows, ...(next ? { next_token: next } : {}) });

/** Route the two documented endpoints to the given responses. */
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

it("shows the balance, the running instances' hourly cost and the runway", async () => {
  serve(
    () => user(),
    () =>
      instances([
        { actual_status: "running", dph_total: 0.5 },
        { actual_status: "running", dph_total: 0.3 },
        { actual_status: "exited", dph_total: 0.9 },
      ]),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(result.account).toBe("you@example.com");
  expect(extrasOf(result)).toEqual({
    Balance: "$25.00",
    Running: "2 instances · $0.80/h",
    Runway: "~31 h at this rate",
  });
  for (const [input, init] of vi.mocked(fetch).mock.calls) {
    expect(String(input)).toMatch(/^https:\/\/console\.vast\.ai\/api\//);
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`);
  }
});

it("reads `credit` when the response has no `balance` (the docs show both)", async () => {
  serve(
    () => user({ email: "you@example.com", credit: 12.5 }),
    () => instances([]),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY })).Balance).toBe("$12.50");
});

it("shows no runway when nothing is running", async () => {
  serve(
    () => user(),
    () => instances([{ actual_status: "stopped", dph_total: 0.4 }]),
  );
  const extras = extrasOf(await vast.fetch({ apiKey: KEY }));
  expect(extras.Running).toBe("none");
  expect(extras.Runway).toBeUndefined();
});

it("follows next_token across pages", async () => {
  serve(
    () => user(),
    (url) =>
      url.searchParams.get("after_token") === "page-2"
        ? instances([{ actual_status: "running", dph_total: 0.25 }])
        : instances([{ actual_status: "running", dph_total: 0.25 }], "page-2"),
  );
  expect(extrasOf(await vast.fetch({ apiKey: KEY })).Running).toBe("2 instances · $0.50/h");
});

it("says which permission is missing when the key cannot list instances", async () => {
  serve(
    () => user(),
    () => new Response("forbidden", { status: 403 }),
  );
  const result = await vast.fetch({ apiKey: KEY });
  expect(result.status).toBe("ok");
  expect(extrasOf(result)).toEqual({ Balance: "$25.00", Running: "unavailable: the key needs instance_read" });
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
    () => user(),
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
  [25, 0.8, "~31 h"],
  [10, 4, "~3 h"],
  [0.1, 4, "~1 h"],
  [300, 1, "~12.5 d"],
  [25, 0, null],
  [0, 1, null],
])("runway(%s, %s) is %s", (balance, perHour, expected) => {
  expect(runway(balance, perHour)).toBe(expected);
});
