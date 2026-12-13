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
// Auth is `Authorization: Bearer <key>`. A key scoped to user_read + instance_read is enough;
// the app never needs one that can start or stop machines.
// Rate limits are per endpoint and unpublished; an over-eager caller gets HTTP 429 with no
// Retry-After (https://docs.vast.ai/api-reference/rate-limits-and-errors). The last good
// figures are kept and shown, labelled as such, rather than an error.

import type { Extra, Provider, ProviderConfig, Snapshot } from "../types.ts";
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

  let user, inst;
  try {
    [user, inst] = await Promise.all([
      fetchJson(`${API}/v0/users/current`, { headers }),
      fleet(headers).catch(() => ({ status: 0 })),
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

  if ("perHour" in inst) {
    extras.push(extra("Spending", `${usd(inst.perHour)}/h · ${usd(inst.perHour * 24)}/day`));
    extras.push(extra("Instances", fleetText(inst)));
    const threshold = num(user.json.autobill_threshold);
    const amount = num(user.json.autobill_amount);
    const autobill = threshold != null && threshold > 0 && amount != null && amount > 0;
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

  const fields = { account: str(user.json.email), extras };
  lastGood = { at: Date.now(), fields };
  return snap.ok(fields);
}

const provider: Provider = {
  id: "vast",
  name: "Vast.ai",
  help: "Prepaid GPU rental. Shows the credit balance, what your instances cost per hour (stopped ones still pay for their disk), and when the balance tops up or runs out at that rate.",
  fetch: fetchUsage,
  needsConfig: [
    {
      key: "apiKey",
      label: "API key",
      help: "Create a key limited to user_read and instance_read: the app only reads, and never needs one that can start or stop machines.",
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
}
