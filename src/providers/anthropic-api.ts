// Claude Console's Usage & Cost Admin API, separate from Claude Code quotas.
// https://platform.claude.com/docs/en/manage-claude/usage-cost-api
// Verified live 2026-12-20 with a Console Admin key on a Console organization: 1d buckets cover
// whole UTC days only, so today is missing from them until the day ends. The messages report
// also takes 1h buckets (used for today, grouped by model); the cost report rejects them with
// HTTP 400, so today's spend is estimated from those tokens at list prices (claude-local.ts).
// A personal key scoped to one workspace gets HTTP 401 on both reports.
import type { Extra, Provider, ProviderConfig, Snapshot } from "../types.ts";
import { BillingConfigError, billingEnvironment, billingJson } from "./_billing.ts";
import { monthlyProgress } from "./_progress.ts";
import { extra, isObject, monthStart, prop, snap, str, usd } from "./_util.ts";
import { priceFor } from "./claude-local.ts";

function headers(key: string): Record<string, string> {
  return { "x-api-key": key, "anthropic-version": "2023-06-01" };
}

async function report(key: string, endpoint: string, params: Record<string, string>): Promise<unknown[]> {
  const url = new URL(`https://api.anthropic.com/v1/organizations/${endpoint}`);
  url.search = new URLSearchParams(params).toString();
  const rows: unknown[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < 20; page++) {
    const result = await billingJson(url.href, { headers: headers(key) });
    if (result.status === 401)
      throw new BillingConfigError(
        "Claude API HTTP 401: usage reports need a Console Admin key (sk-ant-admin01-…) or an organization-scoped personal/service-account key. Workspace-scoped keys and claude.ai Team organizations cannot read them; an expired or revoked key also gets this.",
      );
    if (result.status === 403)
      throw new BillingConfigError(
        "Claude API HTTP 403: usage reports need organization access. Use an Admin key or an organization-scoped personal/service-account key with report access; workspace-scoped keys cannot read these reports.",
      );
    if (!result.ok || !isObject(result.json) || !Array.isArray(result.json.data))
      throw new BillingConfigError(`Claude Console report unavailable (HTTP ${result.status}).`);
    for (const bucket of result.json.data) {
      const values = prop(bucket, "results");
      if (!Array.isArray(values)) throw new BillingConfigError("Claude Console returned invalid report rows.");
      rows.push(...values);
    }
    if (result.json.has_more === false) return rows;
    const next = str(result.json.next_page);
    if (!next || seen.has(next))
      throw new BillingConfigError("Claude Console pagination was incomplete; no partial total is shown.");
    seen.add(next);
    url.searchParams.set("page", next);
  }
  throw new BillingConfigError("Claude Console report exceeded the page limit; no partial total is shown.");
}
function number(value: unknown): number {
  if ((typeof value !== "number" && typeof value !== "string") || value === "" || !Number.isFinite(Number(value)))
    throw new BillingConfigError("Claude Console returned an invalid usage amount.");
  return Number(value);
}
interface Tokens {
  input: number;
  output: number;
  cached: number;
  /** List-price USD, only meaningful for rows grouped by model. */
  cost: number;
}
function sumTokens(rows: unknown[]): Tokens {
  const sum: Tokens = { input: 0, output: 0, cached: 0, cost: 0 };
  for (const row of rows) {
    const uncached = number(prop(row, "uncached_input_tokens"));
    const read = number(prop(row, "cache_read_input_tokens") ?? 0);
    const created = prop(row, "cache_creation");
    const write1h = number(prop(created, "ephemeral_1h_input_tokens") ?? 0);
    const write5m = number(prop(created, "ephemeral_5m_input_tokens") ?? 0);
    const output = number(prop(row, "output_tokens"));
    sum.input += uncached + read + write1h + write5m;
    sum.output += output;
    sum.cached += read + write1h + write5m;
    // Base rates: the report sums many requests, so a per-request long-prompt rate cannot be told apart.
    const [inp, out, cr, cw5, cw1] = priceFor(str(prop(row, "model")) ?? "");
    sum.cost += (uncached * inp + output * out + read * cr + write5m * cw5 + write1h * cw1) / 1e6;
  }
  return sum;
}
const count = (n: number) => n.toLocaleString("en-US");
async function fetchUsage(config: ProviderConfig): Promise<Snapshot> {
  try {
    const key = config.adminKey || billingEnvironment(config).ANTHROPIC_ADMIN_KEY;
    if (!key)
      return snap.notConfigured(
        "Paste a Claude Console Admin key or organization-scoped personal/service-account key in Settings. Workspace-scoped keys cannot read account reports.",
      );
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
    const month = monthStart().iso;
    // Whole days before today; on the 1st there are none.
    const days = { starting_at: month, ending_at: today, bucket_width: "1d", limit: "31" };
    const pastDays = (endpoint: string) =>
      month < today ? report(key, endpoint, days) : Promise.resolve<unknown[]>([]);
    const [cost, usage, todayUsage] = await Promise.allSettled([
      pastDays("cost_report"),
      pastDays("usage_report/messages"),
      report(key, "usage_report/messages", {
        starting_at: today,
        ending_at: now.toISOString(),
        bucket_width: "1h",
        limit: "24",
        "group_by[]": "model",
      }),
    ]);
    if (cost.status === "rejected" && usage.status === "rejected" && todayUsage.status === "rejected") {
      const reportsDenied = [cost.reason, usage.reason].every(
        (reason: unknown) => reason instanceof BillingConfigError && reason.message.includes("HTTP 403"),
      );
      if (reportsDenied) {
        const account = await billingJson("https://api.anthropic.com/v1/organizations/me", {
          headers: headers(key),
        }).catch(() => null);
        if (account?.ok && str(prop(account.json, "id")))
          return snap.notConfigured(
            "The Console key is valid, but this account cannot read Usage & Cost reports. Individual organizations do not support these reports. Check Organization settings and the linked account's report permissions.",
            { windows: [monthlyProgress("Month spend (UTC)", null, config.monthlyBudget, usd)] },
          );
      }
      const message =
        cost.reason instanceof BillingConfigError
          ? cost.reason.message
          : "Could not read Claude Console. Check credentials and connectivity.";
      return /HTTP (401|403)/.test(message) ? snap.notConfigured(message) : snap.error(message);
    }
    const past = usage.status === "fulfilled" ? sumTokens(usage.value) : null;
    const todayTokens = todayUsage.status === "fulfilled" ? sumTokens(todayUsage.value) : null;
    const extras: Extra[] = [];
    if (past && todayTokens) {
      const input = past.input + todayTokens.input;
      const output = past.output + todayTokens.output;
      extras.push(
        extra("Month tokens (UTC)", count(input + output)),
        extra("Input / output", `${count(input)} / ${count(output)}`),
        extra("Cached input (included)", count(past.cached + todayTokens.cached)),
      );
    } else extras.push(extra("Month tokens", "Unavailable; report access failed"));
    const billed =
      cost.status === "fulfilled"
        ? cost.value.reduce<number>((sum, row) => sum + number(prop(row, "amount")) / 100, 0)
        : null;
    let spend: number | null = null;
    if (billed !== null && todayTokens) {
      spend = billed + todayTokens.cost;
      extras.push(extra("Billed before today", usd(billed)), extra("Today (estimate)", usd(todayTokens.cost)));
    } else if (billed !== null) {
      spend = billed;
      extras.push(extra("Today", "Unavailable; month spend excludes it"));
    }
    return snap.ok({
      windows: [monthlyProgress("Month spend (UTC)", spend, config.monthlyBudget, usd)],
      extras,
      ...(cost.status === "rejected" || usage.status === "rejected" || todayUsage.status === "rejected"
        ? { message: "Only part of the Console report was accessible. Unavailable figures are not shown as zero." }
        : {}),
    });
  } catch (error) {
    return snap.error(
      error instanceof BillingConfigError
        ? error.message
        : "Could not read Claude Console. Check credentials and connectivity.",
    );
  }
}
const provider: Provider = {
  id: "anthropic-api",
  name: "Claude API",
  fetch: fetchUsage,
  needsConfig: [
    {
      key: "adminKey",
      label: "Console organization API key",
      placeholder: "sk-ant-admin01-…",
      help: "Use a Console Admin key, or a personal/service-account key with Organization scope and Usage & Cost access. Workspace scope and claude.ai Team organizations cannot read reports.",
      docUrl: "https://platform.claude.com/keys/admin-keys",
      docLabel: "Create Admin key",
      secret: true,
    },
    {
      key: "monthlyBudget",
      label: "Monthly spend target (USD)",
      help: "Local progress target, separate from Console credits. Does not change billing or spending limits.",
      placeholder: "50",
      secret: false,
    },
  ],
};
export default provider;
