// Vast.ai (prepaid GPU rental). Documented API, read 2026-12-14:
//   GET https://console.vast.ai/api/v0/users/current  -> { email, balance, ... }
//     https://docs.vast.ai/api-reference/accounts/show-user
//     The authentication page's example shows `credit` instead of `balance`, so both are read.
//   GET https://console.vast.ai/api/v1/instances?limit=25[&after_token=…]
//     -> instances with actual_status and dph_total (dollars per hour, all-in)
//     https://docs.vast.ai/api-reference/instances/show-instances
// Auth is `Authorization: Bearer <key>`. A key scoped to user_read + instance_read is enough;
// the app never needs one that can start or stop machines.
// Rate limits are per endpoint and unpublished; an over-eager caller gets HTTP 429 with no
// Retry-After (https://docs.vast.ai/api-reference/rate-limits-and-errors). The last good
// figures are kept and shown, labelled as such, rather than an error.
// Not yet checked against a live response.

import type { Extra, Provider, ProviderConfig, Snapshot } from "../types.ts";
import { extra, fetchJson, isObject, num, prop, snap, str, usd } from "./_util.ts";

const API = "https://console.vast.ai/api";
/** 25 per page is the documented maximum; four pages is more GPUs than anyone rents by hand. */
const MAX_PAGES = 4;

interface Running {
  count: number;
  /** Dollars per hour across every running instance. */
  perHour: number;
}

/** The last successful figures, kept so a 429 shows them instead of an error. */
let lastGood: { at: number; fields: Parameters<typeof snap.ok>[0] } | null = null;

/** "~31 h" under two days, "~3.2 d" beyond; the rate changes too often for more precision. */
export function runway(balance: number, perHour: number): string | null {
  if (!(perHour > 0) || !(balance > 0)) return null;
  const hours = balance / perHour;
  return hours < 48 ? `~${Math.max(1, Math.round(hours))} h` : `~${(hours / 24).toFixed(1)} d`;
}

/** The instances array from a list response; the docs show it under `instances`. */
function instancesOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  const list = prop(json, "instances") ?? prop(json, "results");
  return Array.isArray(list) ? list : [];
}

/** Running instances and their combined hourly cost, or the HTTP status that stopped the count. */
async function running(headers: Record<string, string>): Promise<Running | { status: number }> {
  let count = 0;
  let perHour = 0;
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${API}/v1/instances?limit=25${after ? `&after_token=${encodeURIComponent(after)}` : ""}`;
    const res = await fetchJson(url, { headers });
    if (!res.ok) return { status: res.status };
    for (const i of instancesOf(res.json)) {
      if (!isObject(i) || str(i.actual_status) !== "running") continue;
      count++;
      perHour += num(i.dph_total) ?? 0;
    }
    after = str(prop(res.json, "next_token"));
    if (!after) break;
  }
  return { count, perHour };
}

async function fetchUsage(config: ProviderConfig): Promise<Snapshot> {
  const key = (typeof config.apiKey === "string" && config.apiKey) || process.env.VAST_API_KEY;
  if (!key) {
    return snap.notConfigured("Add a Vast.ai API key in Settings. A key with user_read and instance_read is enough.");
  }
  const headers = { Authorization: `Bearer ${key}` };

  let user, inst;
  try {
    [user, inst] = await Promise.all([
      fetchJson(`${API}/v0/users/current`, { headers }),
      running(headers).catch(() => ({ status: 0 })),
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

  const balance = num(user.json.balance) ?? num(user.json.credit);
  const extras: Extra[] = [extra("Balance", usd(balance))];
  if ("count" in inst) {
    extras.push(
      extra(
        "Running",
        inst.count ? `${inst.count} ${inst.count === 1 ? "instance" : "instances"} · ${usd(inst.perHour)}/h` : "none",
      ),
    );
    const left = balance == null ? null : runway(balance, inst.perHour);
    if (left) extras.push(extra("Runway", `${left} at this rate`));
  } else if (inst.status === 401 || inst.status === 403) {
    extras.push(extra("Running", "unavailable: the key needs instance_read"));
  } else {
    extras.push(extra("Running", "unavailable right now"));
  }

  const fields = { account: str(user.json.email), extras };
  lastGood = { at: Date.now(), fields };
  return snap.ok(fields);
}

const provider: Provider = {
  id: "vast",
  name: "Vast.ai",
  help: "Prepaid GPU rental. Shows the credit balance, what the running instances cost per hour, and how long the balance lasts at that rate.",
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
