// Vast.ai (prepaid GPU rental). Endpoints from the API reference, read 2026-12-14, and checked
// against a live 200 response the same day (one stopped instance, auto top-up on):
//   GET https://console.vast.ai/api/v0/users/current
//     https://docs.vast.ai/api-reference/accounts/show-user
//     The prepaid balance is `credit`. The schema documents `balance`, but on a live account
//     that field was 0 while `credit` held the balance the console shows, so `credit` wins and
//     `balance` is only a fallback. `autobill_threshold` / `autobill_amount` are the auto
//     top-up rule ("add $10 when below $5").
//   GET https://console.vast.ai/api/v1/instances?limit=25[&after_token=…]
//     https://docs.vast.ai/api-reference/instances/show-instances
//     -> { instances: [...], next_token }. A running instance costs `dph_total` per hour
//     (GPU + storage); a stopped one still costs `storage_total_cost` per hour for its disk.
//     Their sum matched the console's "Current Spending Rate" ($0.04/h, $0.89/day) exactly.
//   GET /api/v1/invoices and /api/v0/charges with select_filters over the last 30 days
//     https://docs.vast.ai/api-reference/billing/show-invoices
//     https://docs.vast.ai/api-reference/billing/show-charges
//     Credit top-ups and day-by-day spend; both checked live on 2026-12-14.
// Auth is `Authorization: Bearer <key>`. user_read + instance_read cover the balance and
// spending rate; billing_read adds top-ups and spend. The app never needs a key that can
// start or stop machines.
// Rate limits are per endpoint and unpublished; an over-eager caller gets HTTP 429 with no
// Retry-After (https://docs.vast.ai/api-reference/rate-limits-and-errors). The last good
// figures are kept and shown, labelled as such, rather than an error.

import type { Alert, Extra, Provider, ProviderConfig, Snapshot } from "../types.ts";
import { extra, fetchJson, isObject, num, prop, snap, str, usd } from "./_util.ts";

const API = "https://console.vast.ai/api";
/** 25 per page is the documented maximum; four pages is more machines than anyone rents by hand. */
const MAX_PAGES = 4;

interface Fleet {
  running: number;
  stopped: number;
  /** Dollars per hour: running instances in full, stopped ones for their storage. */
  perHour: number;
}

/** The last successful figures, kept so a 429 shows them instead of an error. */
let lastGood: { at: number; fields: Parameters<typeof snap.ok>[0] } | null = null;

/** "~31 h" under two days, "7d 17h" beyond, the same shape the Vast.ai console uses. */
export function duration(hours: number): string {
  if (hours < 48) return `~${Math.max(1, Math.round(hours))} h`;
  const total = Math.round(hours);
  return `${Math.floor(total / 24)}d ${total % 24}h`;
}

/** The instances array from a list response. */
function instancesOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  const list = prop(json, "instances") ?? prop(json, "results");
  return Array.isArray(list) ? list : [];
}

/** Instance counts and the combined hourly cost, or the HTTP status that stopped the count. */
async function fleet(headers: Record<string, string>): Promise<Fleet | { status: number }> {
  const out: Fleet = { running: 0, stopped: 0, perHour: 0 };
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${API}/v1/instances?limit=25${after ? `&after_token=${encodeURIComponent(after)}` : ""}`;
    const res = await fetchJson(url, { headers });
    if (!res.ok) return { status: res.status };
    for (const i of instancesOf(res.json)) {
      if (!isObject(i)) continue;
      if (str(i.actual_status) === "running") {
        out.running++;
        out.perHour += num(i.dph_total) ?? 0;
      } else {
        // A stopped instance keeps its disk, and the disk keeps billing.
        out.stopped++;
        out.perHour += num(i.storage_total_cost) ?? 0;
      }
    }
    after = str(prop(res.json, "next_token"));
    if (!after) break;
  }
  return out;
}

/** Money in and out over the last 30 days: the console's default Invoices / Credit Usage range. */
interface Billing {
  /** Credit top-ups, newest first. */
  topUps: { at: number; amount: number; how: "automatic" | "manual" | null }[];
  spent: number;
}

const BILLING_DAYS = 30;
/** The last billing figures, reused on a 429 the same way as the balance. */
let lastBilling: Billing | null = null;

/** Rows of a paged billing list (`results` + `next_token`), up to MAX_PAGES, or the failing status. */
async function billingRows(
  headers: Record<string, string>,
  path: string,
  filters: Record<string, unknown>,
): Promise<unknown[] | { status: number }> {
  const rows: unknown[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ select_filters: JSON.stringify(filters), limit: "100" });
    if (after) q.set("after_token", after);
    const res = await fetchJson(`${API}${path}?${q}`, { headers });
    if (!res.ok) return { status: res.status };
    const list = prop(res.json, "results");
    if (Array.isArray(list)) rows.push(...list);
    after = str(prop(res.json, "next_token"));
    if (!after) break;
  }
  return rows;
}

/**
 * Top-ups from /v1/invoices and spend from /v0/charges, both over the last 30 days. They need
 * the billing_read permission; without it, or on any other failure, the card simply leaves
 * these lines out. On a live account invoice rows were {start (unix s), type "credit",
 * source "stripe", description "Automatic Billing from VISA …", amount -10} for a $10 top-up,
 * and charge rows {start, type "instance", amount 4.4}.
 */
async function billing(headers: Record<string, string>): Promise<Billing | null> {
  const lte = Math.floor(Date.now() / 1000);
  const gte = lte - BILLING_DAYS * 86400;
  const [invoices, charges] = await Promise.all([
    billingRows(headers, "/v1/invoices", { when: { gte, lte } }),
    billingRows(headers, "/v0/charges", { day: { gte, lte } }),
  ]);
  if (!Array.isArray(invoices) || !Array.isArray(charges)) {
    const limited = [invoices, charges].some((r) => !Array.isArray(r) && r.status === 429);
    return limited ? lastBilling : null;
  }
  const topUps: Billing["topUps"] = [];
  for (const r of invoices) {
    if (!isObject(r) || str(r.type) !== "credit") continue;
    const amount = Math.abs(num(r.amount) ?? 0);
    const at = num(r.start);
    if (!amount || at == null) continue;
    // Only the word is kept: the description also carries the card's last digits.
    const d = str(r.description) ?? "";
    topUps.push({ at, amount, how: /automatic/i.test(d) ? "automatic" : /manual/i.test(d) ? "manual" : null });
  }
  topUps.sort((a, b) => b.at - a.at);
  let spent = 0;
  for (const r of charges) if (isObject(r)) spent += num(r.amount) ?? 0;
  lastBilling = { topUps, spent };
  return lastBilling;
}

/** "Dec 12", in UTC like the console. */
function day(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function fleetText(f: Fleet): string {
  const parts = [];
  if (f.running) parts.push(`${f.running} running`);
  if (f.stopped) parts.push(`${f.stopped} stopped`);
  return parts.length ? parts.join(", ") : "none";
}

async function fetchUsage(config: ProviderConfig): Promise<Snapshot> {
  const key = config.apiKey || process.env.VAST_API_KEY;
  if (!key) {
    return snap.notConfigured("Add a Vast.ai API key in Settings. A key with user_read and instance_read is enough.");
  }
  const headers = { Authorization: `Bearer ${key}` };

  let user, inst, bill;
  try {
    [user, inst, bill] = await Promise.all([
      fetchJson(`${API}/v0/users/current`, { headers }),
      fleet(headers).catch(() => ({ status: 0 })),
      billing(headers).catch(() => null),
    ]);
  } catch (e) {
    return snap.error(`Network error: ${(e as Error).message}`);
  }

  if (user.status === 429) {
    if (lastGood) {
      const since = new Date(lastGood.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      return snap.ok({ ...lastGood.fields, message: `Vast.ai is rate limiting requests; figures from ${since}.` });
    }
    return snap.error("Vast.ai is rate limiting requests (HTTP 429). It will retry on the next refresh.");
  }
  if (user.status === 401 || user.status === 403) {
    return snap.error(`Vast.ai rejected the API key (HTTP ${user.status}). It needs the user_read permission.`);
  }
  if (!user.ok || !isObject(user.json)) return snap.error(`HTTP ${user.status} from /users/current`);

  const credit = num(user.json.credit) ?? num(user.json.balance);
  const extras: Extra[] = [extra("Balance", usd(credit))];
  const threshold = num(user.json.autobill_threshold);
  const amount = num(user.json.autobill_amount);
  const autobill = threshold != null && threshold > 0 && amount != null && amount > 0;

  if ("perHour" in inst) {
    extras.push(extra("Spending", `${usd(inst.perHour)}/h · ${usd(inst.perHour * 24)}/day`));
    extras.push(extra("Instances", fleetText(inst)));
    if (credit != null && autobill && credit <= threshold) {
      extras.push(extra("Auto top-up", `due now (+${usd(amount)})`));
    } else if (credit != null && inst.perHour > 0) {
      // With auto top-up the console counts down to the top-up, not to zero; match it.
      extras.push(
        autobill
          ? extra(
              "Auto top-up",
              `in ${duration((credit - threshold) / inst.perHour)} (+${usd(amount)} below ${usd(threshold)})`,
            )
          : extra("Runs out", `in ${duration(credit / inst.perHour)} at this rate`),
      );
    }
  } else if (inst.status === 401 || inst.status === 403) {
    extras.push(extra("Spending", "unavailable: the key needs instance_read"));
  } else {
    extras.push(extra("Spending", "unavailable right now"));
  }

  let ledger: Snapshot["ledger"];
  if (bill) {
    const total = bill.topUps.reduce((n, t) => n + t.amount, 0);
    const latest = bill.topUps[0];
    extras.push(
      extra(
        `Top-ups (${BILLING_DAYS} d)`,
        latest ? `${usd(total)} · ${bill.topUps.length}× · last ${day(latest.at)}` : "none",
      ),
      extra(`Spent (${BILLING_DAYS} d)`, usd(bill.spent)),
    );
    if (bill.topUps.length) {
      ledger = {
        title: `Top-ups, last ${BILLING_DAYS} days`,
        rows: bill.topUps.map((t) => extra(day(t.at), `+${usd(t.amount)}${t.how ? ` ${t.how}` : ""}`)),
      };
    }
  }

  const perHour = "perHour" in inst ? inst.perHour : null;
  const { alerts, message } = vastAlerts({
    credit,
    perHour,
    autobill,
    billingFailed: user.json.billing_failed === true,
  });

  const fields = { account: str(user.json.email), extras, ledger, alerts, message };
  lastGood = { at: Date.now(), fields };
  return snap.ok(fields);
}

/** How close to $0 a balance without auto top-up may get before it is worth a toast. */
const RUNS_OUT_ALERT_HOURS = 24;

/**
 * Toasts for the account. At $0 Vast.ai stops the instances and keeps charging for their disks
 * until the data is deleted, so a failed automatic top-up, or a balance about to run dry with no
 * top-up set, is worth interrupting for. With auto top-up working, the balance is refilled
 * before it gets there, and a countdown would only be noise.
 */
export function vastAlerts(a: {
  credit: number | null;
  perHour: number | null;
  autobill: boolean;
  billingFailed: boolean;
}): { alerts: Alert[]; message?: string } {
  const hoursLeft = a.credit != null && a.credit > 0 && a.perHour ? a.credit / a.perHour : null;
  if (a.billingFailed) {
    const left = hoursLeft != null ? `, which lasts ${duration(hoursLeft)} at the current rate` : "";
    return {
      message: "Automatic top-up failed: add credit before the balance reaches $0.",
      alerts: [
        {
          key: "billing-failed",
          title: "Vast.ai: automatic top-up failed",
          body: `Balance ${usd(a.credit)}${left}. At $0 your instances stop.`,
        },
      ],
    };
  }
  if (a.credit != null && a.credit <= 0 && a.perHour) {
    return {
      alerts: [
        {
          key: "empty",
          title: "Vast.ai credit is used up",
          body: `Balance ${usd(a.credit)}. Your instances stop at $0; add credit to keep them.`,
        },
      ],
    };
  }
  if (!a.autobill && hoursLeft != null && hoursLeft < RUNS_OUT_ALERT_HOURS) {
    return {
      alerts: [
        {
          key: "runs-out",
          title: `Vast.ai credit runs out in ${duration(hoursLeft)}`,
          body: `Balance ${usd(a.credit)} at ${usd(a.perHour)}/h. At $0 your instances stop; add credit or turn on auto top-up.`,
        },
      ],
    };
  }
  return { alerts: [] };
}

const provider: Provider = {
  id: "vast",
  name: "Vast.ai",
  help: "Prepaid GPU rental. Shows the credit balance, what your instances cost per hour (stopped ones still pay for their disk), and when the balance tops up or runs out at that rate. Toasts if an automatic top-up fails, or if the balance will run out within a day with no auto top-up set.",
  fetch: fetchUsage,
  needsConfig: [
    {
      key: "apiKey",
      label: "API key",
      help: "Create a read-only key: user_read and instance_read cover the balance and spending; add billing_read for top-ups and 30-day spend. The app never needs a key that can start or stop machines.",
      docUrl: "https://docs.vast.ai/api-reference/authentication",
      docLabel: "API keys",
      secret: true,
    },
  ],
};

export default provider;

/** Test hook: forget the cached figures between cases. */
export function resetVastCache(): void {
  lastGood = null;
  lastBilling = null;
}
