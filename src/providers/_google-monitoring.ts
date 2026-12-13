// Official Monitoring v3 and Google metric definitions, verified 2026-10-14:
// https://docs.cloud.google.com/monitoring/api/metrics_gcp_d_h (Gemini API)
// https://docs.cloud.google.com/monitoring/api/metrics_gcp_a_b (Vertex / Veo)
import type { Extra, Provider, ProviderConfig, Snapshot, UsageWindow } from "../types.ts";
import { BillingConfigError, billingJson } from "./_billing.ts";
import { googleAuth } from "./_google-auth.ts";
import { monthlyProgress } from "./_progress.ts";
import { extra, isObject, monthStart, prop, snap, str, win } from "./_util.ts";

interface Point {
  at: number;
  value: number;
}
interface Series {
  model: string;
  limit: string;
  location: string;
  points: Point[];
}
interface Metric {
  series: Series[];
  status: number;
}
const count = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
// Model lines only (505.2K, not 505,248): they break down the month bar above them, so the
// leading digits are what matters, and the long form made each line wrap. Quota figures stay exact.
const compact = (n: number) => n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });

/** At most three lines per card: the top models, then one line summing the rest. */
const MODEL_LINES = 3;

function modelUsage(series: Series[], unit: "requests" | "output tokens" | "tokens"): Extra[] {
  const totals = new Map<string, number>();
  for (const item of series) {
    const value = item.points.reduce((sum, point) => sum + point.value, 0);
    totals.set(item.model, (totals.get(item.model) ?? 0) + value);
  }
  const ranked = [...totals].filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1]);
  const shown = ranked.length <= MODEL_LINES ? ranked : ranked.slice(0, MODEL_LINES - 1);
  const result = shown.map(([model, value]) => extra(model, `${compact(value)} ${unit}`));
  const rest = ranked.slice(shown.length);
  if (rest.length)
    result.push(
      extra(
        `${rest.length} other ${rest.length === 1 ? "model" : "models"}`,
        `${compact(rest.reduce((n, [, v]) => n + v, 0))} ${unit}`,
      ),
    );
  return result;
}

async function metric(
  token: string,
  project: string,
  type: string,
  start: Date,
  end: Date,
  delta: boolean,
  period: number,
): Promise<Metric> {
  const url = new URL(`https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries`);
  url.search = new URLSearchParams({
    filter: `metric.type="${type}"`,
    "interval.startTime": start.toISOString(),
    "interval.endTime": end.toISOString(),
    view: "FULL",
    pageSize: "1000",
    ...(delta ? { "aggregation.alignmentPeriod": `${period}s`, "aggregation.perSeriesAligner": "ALIGN_SUM" } : {}),
  }).toString();
  const series: Series[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < 20; page++) {
    const result = await billingJson(url.href, { headers: { Authorization: `Bearer ${token}` } });
    if (!result.ok) return { series: [], status: result.status };
    if (!isObject(result.json) || (result.json.timeSeries !== undefined && !Array.isArray(result.json.timeSeries)))
      throw new BillingConfigError("Google returned an invalid Monitoring report.");
    for (const row of (result.json.timeSeries ?? []) as unknown[]) {
      const labels = prop(prop(row, "metric"), "labels");
      const resource = prop(prop(row, "resource"), "labels");
      const points = prop(row, "points");
      if (!Array.isArray(points)) throw new BillingConfigError("Google Monitoring returned invalid data points.");
      series.push({
        model:
          str(prop(labels, "model")) ||
          str(prop(labels, "base_model")) ||
          str(prop(resource, "model_user_id")) ||
          "unknown model",
        limit: str(prop(labels, "limit_name")) || "quota",
        location: str(prop(resource, "location")) || "global",
        points: points
          .map((point) => ({
            at: Date.parse(String(prop(prop(point, "interval"), "endTime"))),
            value: Number(prop(prop(point, "value"), "int64Value") ?? prop(prop(point, "value"), "doubleValue")),
          }))
          .filter((point) => Number.isFinite(point.at) && Number.isFinite(point.value)),
      });
    }
    const next = str(result.json.nextPageToken);
    if (!next) return { series, status: 200 };
    if (seen.has(next)) break;
    seen.add(next);
    url.searchParams.set("pageToken", next);
  }
  throw new BillingConfigError("Google Monitoring pagination was incomplete; no partial total is shown.");
}

export function quotaWindows(
  limits: Series[],
  usage: Series[],
  kind: "gemini" | "veo",
  now = Date.now(),
  quotaName = "",
): UsageWindow[] {
  const key = (s: Series) => `${s.model}|${s.limit}|${s.location}`;
  const windows: UsageWindow[] = [];
  for (const limit of limits.filter((s) => s.model.toLowerCase().includes(kind))) {
    const samples = usage
      .filter((s) => key(s) === key(limit))
      .flatMap((s) => s.points)
      .filter((p) => p.at <= now);
    const latest = Math.max(...samples.map((p) => p.at));
    const ceilings = [...limit.points].filter((p) => p.at <= now).sort((a, b) => b.at - a.at);
    const ceiling = ceilings.find((p) => !Number.isFinite(latest) || p.at <= latest) ?? ceilings[0];
    if (!ceiling || now - ceiling.at > 10 * 60000 || ceiling.value < 0) continue;
    const used =
      Number.isFinite(latest) && now - latest < 5 * 60000
        ? samples.filter((p) => p.at === latest).reduce((n, p) => n + p.value, 0)
        : null;
    // Do not compare a one-minute DELTA with a daily or unknown quota period.
    const comparable =
      used !== null && ceiling.at <= latest && latest - ceiling.at < 5 * 60000 && /per.?minute/i.test(limit.limit);
    const unit = /token/i.test(limit.limit + quotaName)
      ? "tokens"
      : /request|prediction/i.test(limit.limit + quotaName)
        ? "requests"
        : "quota";
    const period = /per.?minute/i.test(limit.limit) ? "/min" : /per.?day/i.test(limit.limit) ? "/day" : "";
    const tierName = limit.limit + " " + quotaName;
    const paid = tierName.match(/paid.?tier.?(\d+)?/i);
    const tier = /free.?tier/i.test(tierName) ? " · free" : paid ? ` · paid ${paid[1] || "1"}` : "";
    windows.push(
      win(
        `${limit.model} · ${unit}${period}${tier} · ${limit.location}`,
        comparable ? (ceiling.value > 0 ? (used / ceiling.value) * 100 : used > 0 ? 100 : 0) : null,
        null,
        {
          detail: comparable
            ? `${count(used)} used / ${count(ceiling.value)} · ${count(Math.max(0, ceiling.value - used))} left in the reported minute (${new Date(latest).toISOString()})`
            : `Limit ${count(ceiling.value)}; matching recent usage/period not reported`,
        },
      ),
    );
  }
  return windows;
}

export async function fetchGoogle(config: ProviderConfig, kind: "gemini" | "veo"): Promise<Snapshot> {
  try {
    const auth = await googleAuth(config);
    const backend = config.backend || (kind === "veo" ? auth.env.VEO_BACKEND : "gemini") || "gemini";
    if (backend !== "gemini" && backend !== "vertex")
      return snap.notConfigured("Google API backend must be gemini or vertex.");
    const now = new Date();
    const recent = new Date(now.getTime() - 15 * 60000);
    const start = new Date(monthStart().iso);
    const alignment = now.getTime() - start.getTime() >= 86400000 ? 86400 : 60;
    const base = backend === "vertex" ? "aiplatform.googleapis.com/" : "generativelanguage.googleapis.com/";
    const quotaNames =
      backend === "vertex"
        ? ["online_prediction_requests_per_base_model"]
        : kind === "veo"
          ? [
              "predict_long_running_requests_per_model",
              "predict_long_running_requests_per_model_free_tier",
              "predict_long_running_requests_per_model_paid_tier_2",
              "predict_long_running_requests_per_model_paid_tier_3",
            ]
          : [
              "generate_content_free_tier_input_token_count",
              "generate_content_paid_tier_input_token_count",
              "generate_content_paid_tier_2_input_token_count",
              "generate_content_paid_tier_3_input_token_count",
            ];
    const monthlyType =
      backend === "vertex"
        ? `publisher/online_serving/${kind === "veo" ? "model_invocation_count" : "token_count"}`
        : kind === "gemini"
          ? "generate_content_usage_output_token_count"
          : "quota/predict_long_running_requests_per_model/usage";
    const [monthly, ...quotas] = await Promise.all([
      metric(auth.token, auth.project, base + monthlyType, start, now, true, alignment),
      ...quotaNames.map(async (name) => {
        const [limit, usage] = await Promise.all([
          metric(auth.token, auth.project, `${base}quota/${name}/limit`, recent, now, false, 60),
          metric(auth.token, auth.project, `${base}quota/${name}/usage`, recent, now, true, 60),
        ]);
        return { name, limit, usage };
      }),
    ]);
    const all = [monthly, ...quotas.flatMap((q) => [q.limit, q.usage])];
    if (all.every((m) => m.status === 401 || m.status === 403))
      return snap.notConfigured(
        "Google denied Monitoring access. Grant Monitoring Viewer to the service account on the selected project, and enable the Monitoring API.",
      );
    if (all.every((m) => m.status !== 200))
      return snap.error("Google Monitoring is unavailable; no zero usage or unlimited quota has been assumed.");
    const matching = monthly.series.filter((s) => s.model.toLowerCase().includes(kind));
    const total = matching.reduce((n, s) => n + s.points.reduce((sum, p) => sum + p.value, 0), 0);
    const label =
      kind === "veo"
        ? backend === "gemini"
          ? "Month request quota (paid tier 1, UTC)"
          : "Month requests (UTC)"
        : backend === "vertex"
          ? "Month tokens (UTC)"
          : "Month output tokens (UTC)";
    const reportedTotal = matching.some((s) => s.points.length) ? total : null;
    const billingUrl =
      backend === "gemini"
        ? "https://aistudio.google.com/billing"
        : `https://console.cloud.google.com/billing?project=${encodeURIComponent(auth.project)}`;
    // Billing pages are where to go, not figures to watch, so they live in Settings under the
    // provider instead of taking two lines on every card.
    const links: Extra[] = [
      {
        label: "Credit balance",
        value: backend === "gemini" ? "View in AI Studio Billing" : "View in Cloud Billing",
        url: billingUrl,
      },
    ];
    if (backend === "gemini")
      links.push({
        label: "Gemini API spend",
        value: "View project spend",
        url: `https://aistudio.google.com/spend?project=${encodeURIComponent(auth.project)}`,
      });
    // Only lines that change what the user does are kept on the card. The billing unit, an
    // empty "no quota samples" line (the missing quota bar already says so) and a standing
    // "may be delayed" note were dropped; the delay is explained once, in Settings. The
    // per-model breakdown is opt-in, per provider, through the showModelUsage switch.
    const extras: Extra[] =
      config.showModelUsage === true
        ? modelUsage(matching, kind === "veo" ? "requests" : backend === "vertex" ? "tokens" : "output tokens")
        : [];
    const quota = quotas.flatMap((q) => quotaWindows(q.limit.series, q.usage.series, kind, now.getTime(), q.name));
    const windows = [monthlyProgress(label, reportedTotal, config.monthlyUsageTarget), ...quota];
    const failures = all.filter((m) => m.status !== 200);
    if (failures.length)
      extras.push(extra("Monitoring coverage", `${failures.length} metrics unavailable; no values inferred`));
    return snap.ok({
      account: auth.project,
      plan: backend === "vertex" ? "Vertex AI" : "Gemini API",
      windows,
      extras,
      links,
    });
  } catch (error) {
    return snap.error(
      error instanceof BillingConfigError
        ? error.message
        : "Could not read Google usage. Check credentials, Monitoring permissions and connectivity.",
    );
  }
}

export function googleProvider(kind: "gemini" | "veo"): Provider {
  return {
    id: kind === "veo" ? "google-veo" : "google-gemini",
    name: kind === "veo" ? "Google Veo" : "Google Gemini",
    fetch: (config) => fetchGoogle(config, kind),
    help: "Reads Google Cloud Monitoring using a service account with Monitoring Viewer. An inference API key alone cannot read historical usage or quotas. Google publishes these figures with a delay, so the latest requests may not show yet.",
    needsConfig: [
      {
        key: "serviceAccountKey",
        label: "Monitoring API key — service-account JSON",
        placeholder: '{"type":"service_account",…}',
        help: "Paste the service-account JSON key (JSON or base64). Monitoring Viewer is required. A Gemini/Vertex model API key cannot read historical usage.",
        secret: true,
        docUrl: "https://console.cloud.google.com/iam-admin/serviceaccounts",
        docLabel: "Service accounts",
      },
      {
        key: "serviceAccountFile",
        label: "Service-account JSON file — optional",
        help: "Alternatively enter the absolute path to your service-account JSON key file.",
        secret: false,
      },
      {
        key: "cloudProject",
        label: "Google Cloud project ID — optional",
        help: "Defaults to the project in the service-account key.",
        secret: false,
      },
      {
        key: "backend",
        label: "API backend — gemini or vertex",
        placeholder: kind === "veo" ? "vertex" : "gemini",
        secret: false,
      },
      {
        key: "monthlyUsageTarget",
        label: kind === "veo" ? "Monthly request target" : "Monthly token target",
        placeholder: kind === "veo" ? "10000" : "1000000",
        help:
          kind === "veo"
            ? "Local request target, not a provider quota or billing limit. Resets monthly in UTC."
            : "Local token target, not a provider quota or billing limit. Gemini API counts output tokens; Vertex counts reported tokens. Resets monthly in UTC.",
        secret: false,
      },
      {
        key: "showModelUsage",
        label: "Show model breakdown on the card",
        kind: "switch",
        help: "Lists the busiest models under the bar. Off keeps the card to the monthly total and quotas.",
        secret: false,
      },
    ],
  };
}
