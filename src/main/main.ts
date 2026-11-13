import * as path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, safeStorage, shell, Tray, type IpcMainInvokeEvent, type NativeImage } from 'electron';
import type { FetchLike } from '../notify/channels';
import { desktopText } from '../notify/format';
import { Notifier } from '../notify/notifier';
import { SettingsStore, type SecretCipher, type SettingsInput } from '../notify/settings';
import { MicroCenterScraper, STORES, storeLabel, type ScrapeResult } from '../scraper';
import { TrackerDb } from '../tracker/db';
import { localDate } from '../tracker/dates';
import { DailyScheduler } from '../tracker/scheduler';
import { Tracker } from '../tracker/tracker';
import type { NewPurchaseInput, RunSummary } from '../tracker/types';
import { ElectronPageLoader } from './electron-loader';

interface Services {
  tracker: Tracker;
  settings: SettingsStore;
  notifier: Notifier;
}

const APP_ID = 'com.microtrack.app';
const ALERT_RETRY_MS = 5 * 60_000;

let scraper: MicroCenterScraper | null = null;
let mainWindow: BrowserWindow | null = null;
let db: TrackerDb | null = null;
let services: Services | null = null;
let scheduler: DailyScheduler | null = null;
let tray: Tray | null = null;
let alertTimer: NodeJS.Timeout | null = null;
let quitting = false;
// Held here so the click handler is not garbage collected while the toast sits in the Action Center.
let lastNotification: Notification | null = null;

function getScraper(challengeWaitMs = 120_000): MicroCenterScraper {
  if (!scraper) {
    scraper = new MicroCenterScraper(
      {
        // Leave room for the person to complete a verification page in the browser window.
        challengeWaitMs,
        log: (line) => console.error(`[scraper] ${line}`),
      },
      new ElectronPageLoader(),
    );
  }
  return scraper;
}

/** Tells the window to re-read what it shows. Coalesced so a burst of updates sends one message. */
let notifyQueued = false;
function notifyChanged(): void {
  if (notifyQueued) return;
  notifyQueued = true;
  setTimeout(() => {
    notifyQueued = false;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('state:changed');
  }, 50);
}

function appIcon(): NativeImage {
  return nativeImage.createFromPath(path.join(app.getAppPath(), 'assets', 'icon.png'));
}

/** Secrets are encrypted with the Windows account's key (DPAPI) before they reach the database. */
const cipher: SecretCipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain).toString('base64'),
  decrypt: (stored) => safeStorage.decryptString(Buffer.from(stored, 'base64')),
};

const netFetch: FetchLike = (url, init) => fetch(url, init);

function showDesktopAlert(summary: RunSummary): void {
  if (summary.drops.length === 0 || !services?.settings.getChannels().desktopAlerts || !Notification.isSupported()) return;
  const { title, body } = desktopText(summary.drops);
  try {
    const notification = new Notification({ title, body, icon: appIcon() });
    notification.on('click', showWindow);
    notification.show();
    lastNotification = notification;
  } catch (error) {
    console.error('[alerts] Could not show a desktop notification:', error);
  }
}

function startServices(): Services {
  db = new TrackerDb(path.join(app.getPath('userData'), 'microtrack.db'));
  const settings = new SettingsStore(db, cipher);
  const notifier = new Notifier(db, {
    channels: () => settings.getChannels(),
    fetch: netFetch,
    log: (line) => console.error(`[alerts] ${line}`),
  });
  const tracker = new Tracker(db, getScraper(), {
    onChange: notifyChanged,
    // Saved to the outbox immediately, so the alert survives the app closing mid-run.
    onDrop: (drop) => notifier.enqueue(drop),
    onRunFinished: (summary) => {
      showDesktopAlert(summary);
      void notifier.flush().then(notifyChanged);
    },
  });
  scheduler = new DailyScheduler(tracker, { log: (line) => console.error(`[scheduler] ${line}`) });
  services = { tracker, settings, notifier };
  return services;
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 980,
    height: 820,
    minWidth: 640,
    minHeight: 560,
    title: 'MicroTrack',
    icon: appIcon(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The window only ever shows our own local page.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.on('close', (event) => {
    // With "keep running in the tray" on, closing the window only hides it.
    if (!quitting && tray && services?.settings.getPublic().keepInTray) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
    // The hidden page-loading window must not keep the app alive.
    void shutdown();
  });

  mainWindow = window;
  void window.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

function showWindow(): void {
  if (quitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  if (tray) return;
  const source = appIcon();
  const icon = nativeImage.createEmpty();
  for (const scaleFactor of [1, 1.5, 2]) {
    const size = Math.round(16 * scaleFactor);
    icon.addRepresentation({ scaleFactor, width: size, height: size, buffer: source.resize({ width: size, height: size, quality: 'best' }).toPNG() });
  }
  tray = new Tray(icon);
  tray.setToolTip('MicroTrack');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open MicroTrack', click: showWindow },
      { label: 'Check prices now', click: () => void services?.tracker.runChecks().catch((error: unknown) => console.error('[tracker]', error)) },
      { type: 'separator' },
      { label: 'Quit', click: () => void shutdown() },
    ]),
  );
  tray.on('click', showWindow);
}

/** Whether this build can register itself to start with Windows (not when run from source). */
function canStartAtLogin(): boolean {
  return app.isPackaged && process.platform === 'win32';
}

function applyLoginItem(enabled: boolean): void {
  if (!canStartAtLogin()) return;
  app.setLoginItemSettings({
    openAtLogin: enabled,
    // The portable build unpacks to a temporary folder; register the file the person actually runs.
    path: process.env['PORTABLE_EXECUTABLE_FILE'] ?? process.execPath,
    args: ['--background'],
  });
}

async function shutdown(exitCode = 0): Promise<void> {
  if (quitting) return;
  quitting = true;
  scheduler?.stop();
  if (alertTimer) clearInterval(alertTimer);
  tray?.destroy();
  tray = null;
  lastNotification = null;
  // Let an alert that is being sent right now finish and be recorded, so it is
  // not sent a second time on the next start. Bounded, so quitting stays quick.
  const sending = services?.notifier.idle() ?? Promise.resolve();
  await Promise.race([sending, new Promise((resolve) => setTimeout(resolve, 3_000))]);
  // Do not wait for a check that is still in flight: it can take minutes, and a
  // process with no window would hold the single-instance lock all that time.
  const closing = scraper?.abort() ?? Promise.resolve();
  scraper = null;
  await closing.catch(() => {});
  try {
    db?.close();
  } catch {
    // Already closed.
  }
  db = null;
  app.exit(exitCode);
}

function describe(result: ScrapeResult): string {
  const lines = [`[${result.status}] ${result.productName ?? result.url ?? '(unknown product)'}`];
  if (result.requestedStoreId) lines.push(`  Store:    ${storeLabel(result.requestedStoreId)} (${result.requestedStoreId})`);
  if (result.price !== null) {
    lines.push(`  Price:    $${result.price.toFixed(2)}${result.originalPrice !== null ? `  (was $${result.originalPrice.toFixed(2)})` : ''}`);
  }
  if (result.inStock !== null || result.stockText) {
    const flag = result.inStock === null ? 'unknown' : result.inStock ? 'in stock' : 'out of stock';
    lines.push(`  Stock:    ${flag}${result.stockText ? ` - ${result.stockText}` : ''}`);
  }
  if (result.sku) lines.push(`  SKU:      ${result.sku}`);
  if (result.message) lines.push(`  Note:     ${result.message}`);
  for (const warning of result.warnings) lines.push(`  Warning:  ${warning}`);
  return lines.join('\n');
}

/**
 * `MicroTrack.exe --check-price [--json] [--verify-wait=<seconds>] <store-id> <url>`
 * runs price checks without the main window and prints the results.
 *
 * Electron refuses to start when anything follows a URL on its command line,
 * so only one link can be passed this way and it must come last. To check
 * several at once, pass the same arguments as a JSON array in the
 * MICROTRACK_CHECK_ARGS environment variable (this is what `npm run check` does).
 */
async function runCheckMode(args: string[]): Promise<void> {
  const json = args.includes('--json');
  const waitArg = args.find((arg) => arg.startsWith('--verify-wait='));
  const waitSeconds = waitArg ? Number(waitArg.slice('--verify-wait='.length)) : 120;
  const positional = args.filter((arg) => !arg.startsWith('--'));
  const [storeArg, ...urls] = positional;

  if (!storeArg || !/^\d{1,3}$/.test(storeArg) || urls.length === 0 || !Number.isFinite(waitSeconds) || waitSeconds < 0) {
    console.error('Usage: --check-price [--json] [--verify-wait=<seconds>] <store-id> <product-url>');
    await shutdown(2);
    return;
  }

  const storeId = storeArg.padStart(3, '0');
  const results = await getScraper(waitSeconds * 1000).scrapeMany(
    urls.map((url) => ({ url, storeId })),
    (result) => {
      if (!json) console.log(`${describe(result)}\n`);
    },
  );
  if (json) console.log(JSON.stringify(results, null, 2));
  await shutdown(results.every((r) => r.status === 'OK') ? 0 : 1);
}

// MICROTRACK_DATA_DIR keeps the database and browser session somewhere else,
// so a test run never touches real tracked items.
const dataDirOverride = process.env['MICROTRACK_DATA_DIR'];
if (dataDirOverride) app.setPath('userData', path.resolve(dataDirOverride));

const checkIndex = process.argv.indexOf('--check-price');
/** Set when Windows started the app at sign-in: stay in the tray instead of opening a window. */
const startedInBackground = process.argv.includes('--background');

function checkArgs(): string[] {
  const fromEnv = process.env['MICROTRACK_CHECK_ARGS'];
  if (fromEnv) {
    try {
      const parsed: unknown = JSON.parse(fromEnv);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Fall through to the command line.
    }
  }
  return process.argv.slice(checkIndex + 1);
}

/** Registers a request the window may make. Requests from anywhere else are refused. */
function handle<T>(channel: string, handler: (s: Services, ...args: unknown[]) => T | Promise<T>): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error('Unexpected sender');
    if (!services) throw new Error('MicroTrack is still starting.');
    return handler(services, ...args);
  });
}

function settingsView(s: Services) {
  return { ...s.settings.getPublic(), canStartAtLogin: canStartAtLogin(), lastAlertError: s.notifier.lastDeliveryError() };
}

function registerIpc(): void {
  handle('stores:list', () => STORES);

  handle('state:get', ({ tracker }) => ({
    today: localDate(new Date()),
    items: tracker.listItems(),
    running: tracker.isRunning(),
    lastRun: tracker.lastRunSummary(),
  }));

  handle('purchase:add', ({ tracker }, input) => {
    const result = tracker.addPurchase(input as NewPurchaseInput);
    if (result.ok) {
      // Fetch names and today's prices for the new items right away.
      void tracker.checkItems(result.added.map((item) => item.id)).catch((error: unknown) => console.error('[tracker]', error));
    }
    return result;
  });

  handle('item:remove', ({ tracker }, id) => tracker.removeItem(typeof id === 'string' ? id : ''));

  handle('checks:run', async ({ tracker }) => {
    await tracker.runChecks();
    return true;
  });

  handle('item:open', async ({ tracker }, id) => {
    const item = tracker.listItems().find((candidate) => candidate.id === id);
    if (!item) return false;
    // Stored links were validated when added; check again before handing one to the system browser.
    const target = new URL(item.productUrl);
    if (target.protocol !== 'https:' || target.hostname !== 'www.microcenter.com') return false;
    await shell.openExternal(target.toString());
    return true;
  });

  handle('settings:get', (s) => settingsView(s));

  handle('settings:save', (s, raw) => {
    const input: SettingsInput = raw && typeof raw === 'object' ? { ...(raw as SettingsInput) } : {};
    // Starting at sign-in opens no window, so it only makes sense together with the tray.
    if (input.startAtLogin === true) input.keepInTray = true;
    if (input.keepInTray === false) input.startAtLogin = false;
    // A run from source cannot change the Windows sign-in entry, so it must not
    // change the stored choice either, or the two would disagree for the built app.
    if (!canStartAtLogin()) delete input.startAtLogin;

    const result = s.settings.save(input);
    if (!result.ok) return result;
    applyLoginItem(result.settings.startAtLogin);
    // Anything waiting may be deliverable now that a channel was added or fixed.
    s.notifier.settingsChanged();
    void s.notifier.flush().then(notifyChanged);
    return { ok: true, settings: settingsView(s) };
  });

  handle('settings:test', async (s) => {
    const result = await s.notifier.sendTest();
    let desktop = 'Turned off.';
    if (s.settings.getChannels().desktopAlerts) {
      if (Notification.isSupported()) {
        new Notification({ title: 'MicroTrack test alert', body: 'Desktop alerts are working.', icon: appIcon() }).show();
        desktop = 'Shown.';
      } else {
        desktop = 'Not supported on this computer.';
      }
    }
    notifyChanged();
    return { ...result, desktop };
  });

  // The window re-reads this whenever something changes, so a delivery problem shows up without a restart.
  handle('alerts:status', (s) => ({ lastAlertError: s.notifier.lastDeliveryError() }));
}

if (!app.requestSingleInstanceLock()) {
  if (checkIndex >= 0) console.error('MicroTrack is already running; close it before using --check-price.');
  app.exit(checkIndex >= 0 ? 3 : 0);
} else if (checkIndex >= 0) {
  // Keep running while only the hidden page-loading window exists.
  app.on('window-all-closed', () => {});
  void app.whenReady().then(() =>
    runCheckMode(checkArgs()).catch((error: unknown) => {
      console.error(error);
      return shutdown(1);
    }),
  );
} else {
  // Windows uses this id to attribute notifications to the app.
  app.setAppUserModelId(APP_ID);
  // No menu bar: its default File > Exit would bypass the tray option.
  Menu.setApplicationMenu(null);
  app.on('second-instance', showWindow);

  registerIpc();

  void app.whenReady().then(() => {
    try {
      const started = startServices();
      const current = started.settings.getPublic();
      createTray();
      // Keep the Windows sign-in entry in step with the saved choice, in both
    // directions, and re-register in case the portable .exe was moved.
      applyLoginItem(current.startAtLogin);

      if (!(startedInBackground && current.keepInTray)) createWindow();
      scheduler?.start();

      // Deliver alerts left over from a previous session, then keep retrying any that fail.
      void started.notifier.flush();
      alertTimer = setInterval(() => void services?.notifier.flush(), ALERT_RETRY_MS);
    } catch (error) {
      // Without this the app would sit in the background with no window,
      // holding the single-instance lock so it could never be opened again.
      const reason = error instanceof Error ? error.message : String(error);
      dialog.showErrorBox(
        'MicroTrack could not start',
        `${reason}\n\nYour data is stored in:\n${path.join(app.getPath('userData'), 'microtrack.db')}`,
      );
      void shutdown(1);
    }
  });

  // Never quit just because no window is left: started at sign-in there is no
  // main window, and the page-loading window comes and goes. Quitting happens
  // through the main window's own 'closed' handler or the tray's Quit.
  app.on('window-all-closed', () => {});

  // Any other route to quitting (for example a menu role) goes through the same orderly shutdown.
  app.on('before-quit', (event) => {
    if (!quitting) {
      event.preventDefault();
      void shutdown();
    }
  });
}
