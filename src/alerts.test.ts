import { expect, it } from "vitest";
import { pendingAlerts } from "./alerts.ts";
import type { Alert, ProviderResult, Status } from "./types.ts";

const result = (id: string, alerts: Alert[] = [], status: Status = "ok"): ProviderResult => ({
  id,
  name: id,
  ms: 0,
  status,
  windows: [],
  extras: [],
  alerts,
  fetchedAt: "",
});
const failed: Alert = { key: "billing-failed", title: "Top-up failed", body: "Add credit." };
const low: Alert = { key: "runs-out", title: "Runs out soon", body: "~5 h left." };

it("toasts a new alert once and stays quiet while it lasts", () => {
  const shown = new Set<string>();
  expect(pendingAlerts([result("vast", [failed])], shown)).toEqual([failed]);
  expect(pendingAlerts([result("vast", [failed])], shown)).toEqual([]);
  expect(pendingAlerts([result("vast", [failed])], shown)).toEqual([]);
});

it("toasts again after the condition clears and comes back", () => {
  const shown = new Set<string>();
  pendingAlerts([result("vast", [failed])], shown);
  expect(pendingAlerts([result("vast", [])], shown)).toEqual([]);
  expect(pendingAlerts([result("vast", [failed])], shown)).toEqual([failed]);
});

it("keeps separate keys per alert and per provider", () => {
  const shown = new Set<string>();
  expect(pendingAlerts([result("vast", [failed]), result("other", [failed])], shown)).toEqual([failed, failed]);
  expect(pendingAlerts([result("vast", [failed, low]), result("other", [failed])], shown)).toEqual([low]);
});

it("does not re-arm an alert because its provider failed one refresh", () => {
  const shown = new Set<string>();
  pendingAlerts([result("vast", [failed])], shown);
  // A network blip: the provider reports an error and no alerts this time.
  expect(pendingAlerts([result("vast", [], "error")], shown)).toEqual([]);
  // Back to normal with the condition still present: no second toast.
  expect(pendingAlerts([result("vast", [failed])], shown)).toEqual([]);
});

it("ignores alerts on a provider that did not refresh successfully", () => {
  expect(pendingAlerts([result("vast", [failed], "error")], new Set())).toEqual([]);
});
