// Provider alerts (a failed payment, credit about to run out) turned into toasts. Kept apart from
// main.ts so the once-per-condition rule can be tested without Electron.

import type { Alert, ProviderResult } from "./types.ts";

/**
 * The alerts to toast now: those present in `results` that were not already shown. `shown`
 * tracks keys between refreshes and is updated in place. A key that is no longer reported is
 * dropped, so the same condition toasts again if it comes back later. Only providers that
 * refreshed successfully count: a provider that failed this time keeps its keys rather than
 * re-arming them on a transient error.
 */
export function pendingAlerts(results: readonly ProviderResult[], shown: Set<string>): Alert[] {
  const present = new Set<string>();
  const fresh: Alert[] = [];
  const reporting = new Set<string>();
  for (const r of results) {
    if (r.status !== "ok") continue;
    reporting.add(r.id);
    for (const a of r.alerts ?? []) {
      const key = `${r.id}|${a.key}`;
      present.add(key);
      if (!shown.has(key)) {
        shown.add(key);
        fresh.push(a);
      }
    }
  }
  for (const key of shown) {
    const provider = key.slice(0, key.indexOf("|"));
    if (reporting.has(provider) && !present.has(key)) shown.delete(key);
  }
  return fresh;
}
