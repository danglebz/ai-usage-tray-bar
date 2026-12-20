// OpenAI API (pay-as-you-go): month-to-date spend from the Costs endpoint.
//   GET https://api.openai.com/v1/organization/costs?start_time=<unix>&bucket_width=1d&limit=31
//   header: Authorization: Bearer <Admin key>
//   -> { object: "page", data: [{ start_time, end_time, results: [{ amount: { value, currency },
//        line_item, ... }] }], has_more, next_page }
//   https://platform.openai.com/docs/api-reference/usage/costs
// Verified against a live 200 response on 2026-12-14: `amount.value` is a number in USD
// (`currency: "usd"`), buckets start at UTC midnight (so today's bucket is matched on that),
// `line_item` is null without group_by, and a month fits in one page (`has_more: false`).
// The sums matched the card: $0.4702 month to date.
// Needs an Admin API key (platform.openai.com → Organization → Admin keys).
// Optional config.monthlyBudget (USD) is a local target that turns spend into a percent bar.

import type { Provider, ProviderConfig, Snapshot } from "../types.ts";
import { monthlyProgress } from "./_progress.ts";
import { fetchJson, isObject, monthStart, num, prop, snap, usd } from "./_util.ts";

async function fetchUsage(config: ProviderConfig): Promise<Snapshot> {
  const key = config.adminKey || process.env.OPENAI_ADMIN_KEY;
  if (!key) return snap.notConfigured("Add an OpenAI Admin API key in Settings to see month-to-date API spend.");

  const url = `https://api.openai.com/v1/organization/costs?start_time=${monthStart().unix}&bucket_width=1d&limit=31`;
  let res;
  try {
    res = await fetchJson(url, { headers: { Authorization: `Bearer ${key}` } });
  } catch (e) {
    return snap.error(`Network error: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) {
    // A working sk-proj key still gets 403 here: costs need an Admin key. Configuration, not failure.
    return snap.notConfigured(
      "Needs an Admin key (sk-admin-…) from platform.openai.com → Settings → Organization → Admin keys. A project key cannot read costs.",
    );
  }
  if (!res.ok || !isObject(res.json)) return snap.error(`HTTP ${res.status} from /organization/costs`);

  let spend = 0;
  const buckets: unknown[] = Array.isArray(res.json.data) ? res.json.data : [];
  for (const bucket of buckets) {
    const results: unknown[] = Array.isArray(prop(bucket, "results")) ? (prop(bucket, "results") as unknown[]) : [];
    for (const r of results) spend += num(prop(prop(r, "amount"), "value")) ?? 0;
  }
  // A month fits in one page; if it ever does not, the partial sum is not shown as the total.
  if (res.json.has_more)
    return snap.ok({
      windows: [monthlyProgress("Month spend (UTC)", null, config.monthlyBudget, usd)],
      message: "The costs report has more pages than were fetched, so no month total is shown.",
    });
  return snap.ok({ windows: [monthlyProgress("Month spend (UTC)", spend, config.monthlyBudget, usd)] });
}
const provider: Provider = {
  id: "openai-api",
  name: "OpenAI API",
  fetch: fetchUsage,
  needsConfig: [
    {
      key: "adminKey",
      label: "Admin API key",
      placeholder: "sk-admin-…",
      help: "Organization → Admin keys, not Project → API keys. A sk-proj-… key is rejected with 403.",
      docUrl: "https://platform.openai.com/settings/organization/admin-keys",
      docLabel: "Create key",
      secret: true,
    },
    {
      key: "monthlyBudget",
      label: "Monthly spend target (USD)",
      help: "Local progress target. Does not change billing or spending limits.",
      placeholder: "50",
      secret: false,
    },
  ],
};

export default provider;
