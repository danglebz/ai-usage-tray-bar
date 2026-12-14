// Electron main process: tray icon, popup window, refresh loop, IPC.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  Tray,
  type NativeImage,
} from "electron";
import { pendingAlerts } from "./alerts.ts";
import * as config from "./config.ts";
import { demoResults } from "./demo.ts";
import { ringIcon } from "./icon.ts";
import {
  DEFAULT_POPUP_HEIGHT,
  POPUP_WIDTH,
  mergeCardOrder,
  orderCards,
  popupLayout,
  savedPosition,
  topEdgeResize,
} from "./popup.ts";
import { fetchAll, providers } from "./providers/index.ts";
import type {
  AppConfig,
  ConfigPatch,
  ProviderResult,
  PublicConfig,
  Severity,
  UsageState,
  UsageWindow,
} from "./types.ts";

// Must match build.appId so packaged and unpackaged runs share one Windows identity.
const AUMID = "local.ai-usage-tray";
const APP_DIR = path.resolve(import.meta.dirname, "..");
// Sample data instead of real providers, and no toasts: for screenshots and panel work.
const DEMO = !!process.env.AI_USAGE_DEMO;

let tray: Tray;
let popup: BrowserWindow;
// Settles when the panel's page has finished loading. Screenshot mode awaits it rather than
// polling isLoading(), which can still read false just before the navigation has started.
let popupLoaded: Promise<void>;
const cfg: AppConfig = config.load();
let last: UsageState = { at: null, results: [], refreshing: false };
let timer: NodeJS.Timeout | null = null;
let settingsRefreshTimer: NodeJS.Timeout | undefined;
// Windows currently at or above the notify threshold, keyed by provider and label. A toast goes
// out when a window enters this set and the entry is dropped once the window resets below the
// threshold, so a window that stays high through many refreshes is announced once.
const above = new Set<string>();
// Provider alerts already toasted, keyed by provider and alert; see notifyAlerts.
const alerted = new Set<string>();

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e instanceof Error ? e.stack : e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e.stack ?? e));

// A screenshot run lives for two seconds and must not be swallowed by the instance that is
// already sitting in the tray, so it skips the single-instance lock and keeps its Chromium
// profile apart from the running one's (two processes on one cache directory log errors).
const SCREENSHOT = process.env.AI_USAGE_SCREENSHOT;
if (SCREENSHOT) {
  app.setPath("userData", path.join(app.getPath("temp"), "ai-usage-tray-screenshot"));
  // A screenshot run must paint even when Windows judges the window covered or the desktop
  // unattended (a CI runner). Chromium then treats the window as occluded and stops its frames:
  // with a window laid over the panel, animation frames stop until it is uncovered, and a
  // capture taken in that state can return the last frame drawn, the first paint with an empty
  // list. These are the switches Puppeteer uses against that; they must be set before the app
  // is ready. Occlusion tracking is a feature flag, so it is merged into any list already passed.
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  const disabled = app.commandLine.getSwitchValue("disable-features").split(",").filter(Boolean);
  if (!disabled.includes("CalculateNativeWinOcclusion")) disabled.push("CalculateNativeWinOcclusion");
  app.commandLine.appendSwitch("disable-features", disabled.join(","));
}
if (!SCREENSHOT && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => showPopup());
  void app.whenReady().then(init);
}

function init(): void {
  app.setAppUserModelId(AUMID);
  registerToastIdentity();
  tray = new Tray(appIcon());
  tray.setToolTip("AI Usage - loading…");
  tray.on("click", () => togglePopup());
  tray.on("right-click", () => tray.popUpContextMenu(buildMenu()));

  createPopup();
  applyLoginItem();
  scheduleRefresh();
  void refresh();
}

function buildMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: "Refresh now", click: () => void refresh() },
    { label: "Open panel", click: () => showPopup() },
    { type: "separator" },
    {
      label: "Reset panel position",
      enabled: !!cfg.popupPosition,
      click: () => {
        cfg.popupPosition = null;
        config.save(cfg);
        if (popup.isVisible()) positionPopup();
      },
    },
    {
      label: "Reset card order",
      enabled: mergeCardOrder(cfg.cardOrder).length > 0,
      click: () => {
        cfg.cardOrder = [];
        config.save(cfg);
        last.results = sortCards(last.results);
        updateTray();
        broadcast();
      },
    },
    { type: "separator" },
    {
      label: "Start with Windows",
      type: "checkbox",
      checked: !!cfg.openAtLogin,
      click: (item) => {
        cfg.openAtLogin = item.checked;
        config.save(cfg);
        applyLoginItem();
      },
    },
    { label: "Open config folder", click: () => void shell.openPath(config.configDir()) },
    { type: "separator" },
    { label: "Quit", click: () => app.quit() },
  ]);
}

/**
 * What launched this app, as a path Windows can launch again. The portable build runs a copy
 * of itself unpacked under %TEMP% and deletes it on exit, so process.execPath would be dead by
 * the next login; electron-builder's stub exports the exe the user actually double-clicked.
 */
function launcher(): string {
  return process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
}

function applyLoginItem(): void {
  // Packaged: the app exe. Dev: electron.exe, which needs the app dir.
  const args = app.isPackaged ? [] : [APP_DIR];
  app.setLoginItemSettings({ openAtLogin: !!cfg.openAtLogin, path: launcher(), args });
}

function createPopup(): void {
  const layout = currentPopupLayout();
  popup = new BrowserWindow({
    ...layout.bounds,
    minWidth: layout.bounds.width,
    maxWidth: layout.bounds.width,
    minHeight: layout.minHeight,
    maxHeight: layout.maxHeight,
    show: false,
    frame: false,
    resizable: true,
    thickFrame: true,
    // Dragged by the header, which the stylesheet marks as the window's drag region.
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1c1c1e" : "#ffffff",
    webPreferences: {
      preload: path.join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // A screenshot run keeps painting even while its window is hidden or covered, so the wait
      // for the cards still gets its frames and ensurePanelShown() can put the panel back.
      // Everywhere else the default (throttle) stays.
      backgroundThrottling: !SCREENSHOT,
    },
  });
  popupLoaded = popup.loadFile(path.join(import.meta.dirname, "renderer", "index.html"));
  popup.on("blur", () => {
    // A screenshot run behaves like a pinned panel. On a CI runner nobody holds the focus, so
    // it can be lost right after show(), and a hidden window is not composited: capturePage()
    // then returns the last frame drawn before the hide (the first paint, no cards) or never
    // returns. A run on a dev machine reads that machine's config.json, where `pinned: true`
    // hid the bug.
    if (SCREENSHOT) return screenshotLog("blur ignored");
    if (cfg.pinned) return; // pinned: only Esc, ✕ and the tray icon close it
    if (!popup.webContents.isDevToolsOpened()) popup.hide();
  });
  popup.on("close", (e) => {
    e.preventDefault();
    popup.hide();
  });
  popup.on("will-resize", (event, bounds) => {
    const area = screen.getDisplayMatching(popup.getBounds()).workArea;
    if (bounds.y < area.y || bounds.y + bounds.height > area.y + area.height) event.preventDefault();
  });
  // Windows emits this once a native edge drag ends, rather than for every pixel.
  popup.on("resized", () => {
    if (SCREENSHOT) return;
    rememberSize();
  });
  // Likewise once a header drag ends. The panel opens where it was dropped from now on, pulled
  // back on screen first if it was let go half past an edge.
  popup.on("moved", () => {
    if (SCREENSHOT) return;
    const dropped = popup.getBounds();
    cfg.popupPosition = { x: dropped.x, y: dropped.y };
    positionPopup();
    const settled = popup.getBounds();
    cfg.popupPosition = { x: settled.x, y: settled.y };
    config.save(cfg);
  });
  screen.on("display-metrics-changed", () => {
    if (popup.isVisible()) positionPopup();
  });
}

/** Store the height the user resized the panel to, so it opens at that height again. */
function rememberSize(): void {
  const { x, y, height } = popup.getBounds();
  // Dragging the top edge moves the panel as well, so a parked panel keeps its new corner.
  const position = cfg.popupPosition ? { x, y } : null;
  if (cfg.popupHeight === height && cfg.popupPosition?.x === position?.x && cfg.popupPosition?.y === position?.y)
    return;
  cfg.popupHeight = height;
  cfg.popupPosition = position;
  config.save(cfg);
}

function currentPopupLayout() {
  const tb = tray.getBounds();
  const height = SCREENSHOT ? Number(process.env.AI_USAGE_SCREENSHOT_HEIGHT) || DEFAULT_POPUP_HEIGHT : cfg.popupHeight;
  const position = SCREENSHOT ? null : savedPosition(cfg.popupPosition);
  // A parked panel opens on the display nearest the spot it was left at (the one it was on may
  // have been unplugged since), judged by its header - the part the user dragged it by.
  const anchor = position ? { x: position.x + POPUP_WIDTH / 2, y: position.y + 16 } : { x: tb.x, y: tb.y };
  const display = screen.getDisplayNearestPoint(anchor);
  return popupLayout(tb, display.workArea, height, position);
}

/**
 * Cards in the user's dragged order, then the rest in registry order. Screenshot runs ignore
 * the user's order so the README image does not depend on whose machine rendered it.
 */
function sortCards(results: ProviderResult[]): ProviderResult[] {
  const own = SCREENSHOT ? [] : mergeCardOrder(cfg.cardOrder);
  return orderCards(results, [...own, ...providers.map((p) => p.id)]);
}

function positionPopup(): void {
  const layout = currentPopupLayout();
  // Clear the old minimum before applying a potentially smaller display's maximum.
  popup.setMinimumSize(0, 0);
  popup.setMaximumSize(layout.bounds.width, layout.maxHeight);
  popup.setMinimumSize(layout.bounds.width, layout.minHeight);
  popup.setBounds(layout.bounds);
}

function showPopup(): void {
  positionPopup();
  popup.show();
  popup.focus();
  if (!last.at || Date.now() - last.at > 60_000) void refresh();
}

function togglePopup(): void {
  if (popup.isVisible()) popup.hide();
  else showPopup();
}

function scheduleRefresh(): void {
  if (timer) clearInterval(timer);
  const minutes = Math.max(1, Number(cfg.refreshMinutes) || 3);
  timer = setInterval(() => void refresh(), minutes * 60_000);
}

async function refresh(): Promise<void> {
  if (last.refreshing) return;
  last.refreshing = true;
  broadcast();
  try {
    const results = sortCards(DEMO ? demoResults() : await fetchAll(cfg));
    last = { at: Date.now(), results, refreshing: false };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    last = {
      at: Date.now(),
      refreshing: false,
      results: [
        {
          id: "app",
          name: "App",
          status: "error",
          message,
          windows: [],
          extras: [],
          ms: 0,
          fetchedAt: new Date().toISOString(),
        },
      ],
    };
  }
  updateTray();
  if (!DEMO) {
    notifyThresholds();
    notifyAlerts();
  }
  broadcast();
  if (SCREENSHOT && !screenshotDone) void debugScreenshot(SCREENSHOT);
}

// Dev aid: AI_USAGE_SCREENSHOT=out.png pnpm start  → shows the popup, saves it, quits.
// `pnpm screenshot` combines this with AI_USAGE_DEMO for the README images, and `pnpm smoke`
// uses it to prove the app starts and paints.
let screenshotDone = false;
// Upper bound for everything between "show the panel" and "capture it". Generous on purpose: a
// cold CI runner needs several seconds to load the page, while a local run needs well under one.
const SCREENSHOT_RENDER_TIMEOUT_MS = 15_000;
// How long to wait for a frame when the capture asks for one (re-showing, or a refresh).
const SCREENSHOT_FRAME_TIMEOUT_MS = 3_000;

/**
 * Resolves once `selector` matches in the panel and the browser has painted twice since, so a
 * capture shows that content rather than the frame before it. The check runs in the renderer
 * because only it knows when its own DOM is built; polling is enough for a one-shot dev aid.
 */
function panelPainted(selector: string): Promise<unknown> {
  return popup.webContents.executeJavaScript(
    `new Promise(resolve => {
      const poll = () => document.querySelector(${JSON.stringify(selector)})
        ? requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))
        : setTimeout(poll, 50);
      poll();
    })`,
  );
}

/** Settles with `p`, or with `late` once `ms` have passed. The timer never outlives the call. */
async function within<T, L>(p: Promise<T>, ms: number, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<L>((resolve) => {
    timer = setTimeout(() => resolve(late), ms);
  });
  try {
    return await Promise.race([p, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One line per notable event of a screenshot run, appended to the file named by
 * AI_USAGE_SCREENSHOT_LOG. Electron's own output does not reach a Windows CI log, so this is how
 * a bad screenshot explains itself. Best effort: diagnostics must never fail the run.
 */
function screenshotLog(line: string): void {
  const file = process.env.AI_USAGE_SCREENSHOT_LOG;
  if (!SCREENSHOT || !file) return;
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // ignore: see above
  }
}

/** The panel's state as the user would see it, for the log: window flags plus the page's own view. */
async function panelState(): Promise<string> {
  const page = await within(popup.webContents.executeJavaScript("document.visibilityState"), 2_000, "no answer");
  return `isVisible=${popup.isVisible()} isFocused=${popup.isFocused()} visibilityState=${String(page)}`;
}

/**
 * Last check before capturePage(): the panel must be on screen, because a hidden window is not
 * composited and capturing it yields a stale frame or nothing at all. The blur handler no longer
 * hides the panel in screenshot mode, so this should never fire; it is here so that any other
 * way the window gets hidden fails loudly in the log instead of as an unexplained blank image.
 * The wait is bounded so that a window that will not paint cannot hold the run past its exit.
 */
async function ensurePanelShown(): Promise<void> {
  if (popup.isVisible()) return;
  console.error("[screenshot] panel was hidden before the capture, showing it again");
  screenshotLog("panel was hidden before the capture, showing it again");
  popup.show();
  await within(panelPainted("body"), SCREENSHOT_FRAME_TIMEOUT_MS, null);
}

/**
 * Asks for a new frame and waits for it, so the capture is not of a frame that was drawn before
 * the last DOM change. invalidate() asks the window to repaint and two animation frames follow
 * it; both are cheap and change nothing on screen. The wait is bounded for the same reason as
 * in ensurePanelShown().
 */
async function requestFreshFrame(): Promise<void> {
  popup.webContents.invalidate();
  await within(panelPainted("body"), SCREENSHOT_FRAME_TIMEOUT_MS, null);
}

/** Brings the panel to the state the screenshot options ask for, and returns once it has painted. */
async function preparePanel(): Promise<void> {
  // The page loads asynchronously and, in demo mode, the first refresh finishes before it has
  // even started, so a fixed sleep is a bet on the machine's speed. Wait for the real events.
  await popupLoaded;
  // The renderer fetches the state itself once loaded. Cards when there are results; the
  // empty-state line only when there are genuinely none. The main process knows which, which
  // keeps a transient "Loading…" line from satisfying the wait.
  await panelPainted(last.results.length ? "#viewUsage .card" : "#viewUsage .empty");
  if (process.env.AI_USAGE_SCREENSHOT_SETTINGS) {
    await popup.webContents.executeJavaScript("document.querySelector('#btnSettings').click()");
    // renderSettings() is async (it fetches the config over IPC) and then fills this box.
    await panelPainted("#providerSettings section");
  }
  const screenshotProvider = process.env.AI_USAGE_SCREENSHOT_PROVIDER;
  if (screenshotProvider && providers.some((p) => p.id === screenshotProvider)) {
    const view = process.env.AI_USAGE_SCREENSHOT_SETTINGS ? "#providerSettings" : "#viewUsage";
    await popup.webContents.executeJavaScript(
      `new Promise(resolve => {
        document.querySelector('${view} [data-provider="${screenshotProvider}"]')?.scrollIntoView({block:"start", behavior:"instant"});
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
      })`,
    );
  }
}

async function debugScreenshot(file: string): Promise<void> {
  screenshotDone = true;
  screenshotLog(`start disable-features=${app.commandLine.getSwitchValue("disable-features")}`);
  showPopup();
  // One deadline for the whole preparation, enforced here rather than inside the renderer: if
  // the renderer is wedged, or never paints because the window is hidden, nothing in it would
  // ever report back. Failing to prepare must not stop the capture or the exit: the app still
  // exits 0, and whoever looks at the image (pnpm smoke checks its size) is the one to fail.
  let giveUp: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    giveUp = setTimeout(() => resolve("timeout"), SCREENSHOT_RENDER_TIMEOUT_MS);
  });
  try {
    if ((await Promise.race([preparePanel(), timeout])) === "timeout") {
      console.error(`[screenshot] panel not rendered after ${SCREENSHOT_RENDER_TIMEOUT_MS / 1000} s, capturing anyway`);
      screenshotLog(`prepare timed out after ${SCREENSHOT_RENDER_TIMEOUT_MS / 1000} s`);
    }
  } catch (e) {
    console.error("[screenshot] could not prepare the panel, capturing anyway:", e instanceof Error ? e.message : e);
    screenshotLog(`prepare failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(giveUp);
  }
  await ensurePanelShown();
  await requestFreshFrame();
  if (process.env.AI_USAGE_SCREENSHOT_LOG) screenshotLog(`before capture: ${await panelState()}`);
  if (process.env.AI_USAGE_DEBUG)
    console.log(
      "[popup]",
      JSON.stringify({
        resizable: popup.isResizable(),
        size: popup.getSize(),
        minimum: popup.getMinimumSize(),
        maximum: popup.getMaximumSize(),
      }),
    );
  const img = await popup.webContents.capturePage();
  const png = img.toPNG();
  fs.writeFileSync(file, png);
  screenshotLog(`captured ${img.getSize().width}x${img.getSize().height}, ${png.length} bytes`);
  app.quit();
}

/** Worst window across all ok providers drives the icon; the tooltip lists one line per provider. */
function updateTray(): void {
  let worst: { percent: number | null; severity: Severity; label: string } = {
    percent: null,
    severity: "unknown",
    label: "",
  };
  const lines: string[] = [];
  for (const r of last.results) {
    if (r.status !== "ok") {
      lines.push(`${r.name}: ${r.status.replace("_", " ")}`);
      continue;
    }
    const parts = r.windows.map((w) => `${w.label} ${w.percent == null ? "?" : Math.round(w.percent) + "%"}`);
    lines.push(`${r.name}: ${parts.join(", ") || r.extras.map((x) => `${x.label} ${x.value}`).join(", ") || "ok"}`);
    for (const w of r.windows) {
      if (w.percent != null && (worst.percent == null || w.percent > worst.percent)) {
        worst = { percent: w.percent, severity: w.severity, label: `${r.name} · ${w.label}` };
      }
    }
  }
  // Keep the app mark stable in the Windows tray; usage remains available in the tooltip
  // and the popup rather than changing the brand icon into a progress ring.
  tray.setImage(appIcon());
  const head = worst.percent == null ? "AI Usage" : `AI Usage - ${Math.round(worst.percent)}% ${worst.label}`;
  tray.setToolTip([head, ...lines].join("\n").slice(0, 127)); // Windows tooltips cap at 128 chars
}

/**
 * Windows looks up a toast's header name and icon by AppUserModelID through a Start Menu
 * shortcut that carries the ID as System.AppUserModel.ID - something an installer would
 * normally create. This app runs unpackaged (Smart App Control blocks the built exe), so it
 * keeps that shortcut itself, aimed at whatever launched it, the same target the login item
 * uses. It is rewritten whenever it does not match, not only when missing: a shortcut with
 * this ID once pointed at an exe under %TEMP% (the portable build's self-extract folder) that
 * no longer existed, and every toast kept showing that dead exe's cached icon.
 *
 * The registry entry under HKCU\Software\Classes\AppUserModelId is what Windows consults
 * when no shortcut matches, so it carries the same name and icon. IconUri only affects the
 * small identity icon beside the app name; the toast body itself stays text-only (no `icon`
 * is passed to Notification).
 *
 * Best-effort: a failure here only costs the icon, so it never interrupts startup.
 */
function registerToastIdentity(): void {
  if (process.platform !== "win32") return;
  try {
    // Both the shortcut and IconUri must point at real files on disk - nothing inside app.asar
    // is readable by the shell. The packaged exe embeds the icon; unpackaged, electron.exe
    // carries Electron's own, so use the .ico from the source tree and a PNG copy in userData.
    // config.configDir(), not app.getPath("userData"): that one is derived from the product
    // name and would move if the name ever changed, leaving a stale path in the registry.
    const iconFile = path.join(config.configDir(), "toast-icon.png");
    const png = appIcon().toPNG();
    if (!fs.existsSync(iconFile) || fs.statSync(iconFile).size !== png.length) {
      fs.mkdirSync(path.dirname(iconFile), { recursive: true });
      fs.writeFileSync(iconFile, png);
    }

    const want: Electron.ShortcutDetails = {
      target: launcher(),
      args: app.isPackaged ? "" : `"${APP_DIR}"`,
      icon: app.isPackaged ? launcher() : path.join(APP_DIR, "assets", "icon.ico"),
      iconIndex: 0,
      appUserModelId: AUMID,
      description: app.getName(),
    };
    const lnk = path.join(
      app.getPath("appData"),
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      `${app.getName()}.lnk`,
    );
    let have: Electron.ShortcutDetails | null = null;
    try {
      have = shell.readShortcutLink(lnk);
    } catch {
      /* missing or unreadable: written below */
    }
    const current = have;
    const stale =
      !current || (["target", "args", "icon", "appUserModelId"] as const).some((k) => current[k] !== want[k]);
    if (stale && !shell.writeShortcutLink(lnk, "create", want) && process.env.AI_USAGE_DEBUG) {
      console.log(`[toast] could not write ${lnk}`);
    }

    const key = `HKCU\\Software\\Classes\\AppUserModelId\\${AUMID}`;
    for (const [name, value] of [
      ["DisplayName", app.getName()],
      ["IconUri", iconFile],
    ]) {
      execFile("reg", ["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"], () => {});
    }
  } catch {
    /* the toast still works, just with the stock icon */
  }
}

/** The app's own icon, loaded once. Resolves inside app.asar as well as from the source tree. */
let cachedIcon: NativeImage | null = null;
function appIcon(): NativeImage {
  if (cachedIcon) return cachedIcon;
  const img = nativeImage.createFromPath(path.join(APP_DIR, "assets", "icon.png"));
  cachedIcon = img.isEmpty() ? ringIcon(65, "warning") : img;
  return cachedIcon;
}

/** "in 1h 29m" / "in 3d" — shorter and locale-proof next to a Thai Buddhist-era date string. */
function untilText(iso: string | null): string {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "resetting now";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (h >= 48) return `resets in ${Math.round(h / 24)}d`;
  if (h >= 1) return `resets in ${h}h ${m}m`;
  return `resets in ${m}m`;
}

/** A window with a figure, tagged with the provider it belongs to. */
interface Crossed extends UsageWindow {
  provider: string;
  percent: number;
}

/**
 * One notification per refresh, not one per window: several limits usually cross together
 * (a 5-hour and a weekly window fill up at the same time) and Windows stacks each as its
 * own toast. Everything newly crossed goes into a single toast; clicking it opens the panel.
 *
 * "Newly crossed" is judged against the previous refresh, not against the reset time: Anthropic
 * stamps resets_at with a fresh sub-second fraction on every call (08:00:00.888, 08:00:00.323,
 * 07:59:59.772 for the same window), so a key built from it never repeats and the same toast
 * would come back every refresh until the window reset.
 */
function notifyThresholds(): void {
  const threshold = Number(cfg.notifyAtPercent) || 0;
  if (!threshold || !Notification.isSupported()) {
    above.clear(); // switched off: nothing is tracked, so switching back on starts fresh like a first launch
    return;
  }

  // Highest figure per provider and label this refresh. A provider can in principle emit two
  // windows under one label (Claude falls back to "Weekly (scoped)", Codex to "Window"), and
  // judging them one at a time would let the lower one re-arm the key on every refresh.
  const seen = new Map<string, Crossed>();
  for (const r of last.results) {
    if (r.status !== "ok") continue;
    for (const w of r.windows) {
      if (w.percent == null) continue;
      const key = `${r.id}|${w.label}`;
      const prev = seen.get(key);
      if (!prev || w.percent > prev.percent) seen.set(key, { ...w, percent: w.percent, provider: r.name });
    }
  }

  const crossed: Crossed[] = [];
  for (const [key, c] of seen) {
    if (c.percent < threshold) {
      above.delete(key); // the window reset, or the threshold was raised past it: arm again
      continue;
    }
    if (above.has(key)) continue;
    above.add(key);
    // A window that is already full is not a warning, it is a fact the user runs into on the
    // next request anyway - there is nothing left to save. Judged on the rounded figure so
    // that a toast never reads "at 100%". Unless 100 is the threshold itself: then "full" is
    // exactly what was asked for.
    if (threshold < 100 && Math.round(c.percent) >= 100) continue;
    crossed.push(c);
  }
  const first = crossed[0];
  if (!first) return;

  crossed.sort((a, b) => b.percent - a.percent);
  const line = (c: Crossed) =>
    `${c.provider} · ${c.label} ${Math.round(c.percent)}%${c.resetsAt ? ` · ${untilText(c.resetsAt)}` : ""}`;
  const title =
    crossed.length === 1
      ? `${first.provider}: ${first.label} at ${Math.round(first.percent)}%`
      : `${crossed.length} limits at ${threshold}% or above`;
  const body = crossed.length === 1 ? untilText(first.resetsAt) : crossed.map(line).join("\n");

  if (process.env.AI_USAGE_DEBUG) console.log(`[notify] ${title}\n${body}`);
  // Do not set `icon`: the notification content stays text-first, without the large
  // app-logo image shown by previous versions.
  const n = new Notification({ title, body });
  n.on("click", () => showPopup());
  n.show();
}

/**
 * Toasts for conditions a provider reports that no percentage expresses (a failed payment,
 * credit about to run out). One toast per condition while it lasts, as with the thresholds,
 * and the same switch: notifyAtPercent 0 turns these off too.
 */
function notifyAlerts(): void {
  if (!(Number(cfg.notifyAtPercent) || 0) || !Notification.isSupported()) {
    alerted.clear();
    return;
  }
  for (const a of pendingAlerts(last.results, alerted)) {
    if (process.env.AI_USAGE_DEBUG) console.log(`[alert] ${a.title}\n${a.body}`);
    const n = new Notification({ title: a.title, body: a.body });
    n.on("click", () => showPopup());
    n.show();
  }
}

function broadcast(): void {
  if (popup && !popup.isDestroyed()) popup.webContents.send("usage", publicState());
}

function publicState(): UsageState {
  return { at: last.at, refreshing: last.refreshing, results: last.results };
}

/** Config for the renderer: secrets replaced by a boolean so they never cross the bridge. */
function publicConfig(): PublicConfig {
  const out: AppConfig = structuredClone(cfg);
  for (const p of providers) {
    const pc = out.providers[p.id] ?? {};
    for (const f of p.needsConfig) {
      if (f.secret) pc[f.key] = pc[f.key] ? "••••••••" : "";
    }
  }
  const providerMeta = providers.map((p) => ({ id: p.id, name: p.name, help: p.help ?? null, fields: p.needsConfig }));
  return { ...out, providerMeta };
}

ipcMain.handle("usage:get", () => publicState());
ipcMain.handle("usage:refresh", async () => {
  await refresh();
  return publicState();
});
ipcMain.handle("config:get", () => publicConfig());
ipcMain.handle("config:set", (_e, patch: ConfigPatch) => {
  // patch: { "refreshMinutes": 5, "providers.openrouter.apiKey": "sk-..." }
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === "••••••••") continue; // untouched masked secret
    config.set(cfg, k, v);
  }
  config.save(cfg);
  scheduleRefresh();
  applyLoginItem();
  // Settings now save per field, so flipping three switches would otherwise fire three
  // fetches at the providers. Coalesce them into one.
  clearTimeout(settingsRefreshTimer);
  settingsRefreshTimer = setTimeout(() => void refresh(), 400);
  return publicConfig();
});
ipcMain.handle("app:quit", () => app.quit());
ipcMain.handle("app:openConfigDir", () => shell.openPath(config.configDir()));
ipcMain.handle("app:openExternal", (_e, url: string) => {
  if (/^https:\/\//.test(url)) void shell.openExternal(url);
});
ipcMain.handle("app:hide", () => popup.hide());
// The grip along the panel's top edge. The bounds are worked out from where the drag began, not
// from the window's current ones, so a move that arrives late or twice cannot make it creep.
let topDragStart: Electron.Rectangle | null = null;
ipcMain.on("panel:resizeFromTop", (_e, phase: unknown, dy: unknown) => {
  if (phase === "start") {
    topDragStart = popup.getBounds();
  } else if (phase === "move" && topDragStart && typeof dy === "number") {
    const area = screen.getDisplayMatching(topDragStart).workArea;
    popup.setBounds(topEdgeResize(topDragStart, dy, area));
  } else if (phase === "end" && topDragStart) {
    topDragStart = null;
    rememberSize();
  }
});
// Deliberately not routed through config:set, which reschedules the timer, reapplies the
// login item and fetches every provider - none of which a pin has anything to do with.
ipcMain.handle("app:setPinned", (_e, pinned: boolean) => {
  cfg.pinned = !!pinned;
  config.save(cfg);
});
// The renderer has already moved the card; re-sorting here keeps the tooltip in the same order
// and the next broadcast from snapping the card back.
ipcMain.handle("app:setCardOrder", (_e, order: unknown) => {
  cfg.cardOrder = mergeCardOrder(order, cfg.cardOrder);
  config.save(cfg);
  last.results = sortCards(last.results);
  updateTray();
  broadcast();
});

// Subscribing is what keeps the app alive without windows; the popup only ever hides anyway.
app.on("window-all-closed", () => {});
app.on("before-quit", () => {
  if (popup) popup.removeAllListeners("close");
});
