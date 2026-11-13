import { BrowserWindow, session, type Session } from 'electron';
import { sleep, type LoadedPage, type LoadOptions, type PageLoader } from '../scraper/loader';
import { hasProductMarkers, looksLikeBotChallenge } from '../scraper/parse';

const PARTITION = 'persist:microcenter';
const ALLOWED_NAVIGATION = /(^|\.)(microcenter\.com|cloudflare\.com)$/i;
const IDLE_TITLE = 'MicroTrack - Micro Center';
const VERIFY_TITLE = 'MicroTrack - complete the Micro Center verification to continue';
const CHALLENGE_STATUSES = new Set([403, 429, 503]);

interface Snapshot {
  html: string;
  /** False while the document is still being parsed, so the HTML may be cut short. */
  complete: boolean;
}

/**
 * Loads Micro Center pages in the app's own browser window.
 *
 * The window stays hidden while pages load normally. If the site shows a
 * verification page the window is brought forward so the person using the app
 * can complete it; the site then remembers this profile (the session is stored
 * on disk) and later checks usually run without interruption.
 */
export class ElectronPageLoader implements PageLoader {
  readonly name = 'electron';
  private window: BrowserWindow | null = null;
  private lastStatus: number | null = null;
  private sessionReady = false;

  async load(url: string, storeId: string, options: LoadOptions): Promise<LoadedPage> {
    const ses = this.getSession();
    // Both mechanisms the site uses to pick a store: the cookie and the storeid parameter.
    await ses.cookies.set({
      url: 'https://www.microcenter.com/',
      name: 'storeSelected',
      value: storeId,
      domain: '.microcenter.com',
      path: '/',
      secure: true,
      expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    });

    const window = this.getWindow();
    this.lastStatus = null;

    // Everything we read is in the HTML itself, so the document being parsed
    // ("dom-ready") is enough. Waiting for the full load event would hang on
    // any slow ad or tracking script the page pulls in.
    let onDomReady: (() => void) | null = null;
    const domReady = new Promise<void>((resolve) => {
      onDomReady = resolve;
      window.webContents.once('dom-ready', resolve);
    });
    const loading = window.loadURL(url);
    loading.catch(() => {}); // may settle after dom-ready won the race

    let loadError: Error | null = null;
    await withTimeout(Promise.race([loading, domReady]), options.navigationTimeoutMs, `Timed out after ${options.navigationTimeoutMs} ms loading the page`)
      .catch((error: unknown) => {
        loadError = error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => {
        if (onDomReady && !window.isDestroyed()) window.webContents.removeListener('dom-ready', onDomReady);
      });

    let snapshot = await this.readSnapshot();
    if (loadError) {
      // A verification page answers 403 and may reload itself mid-load; that is
      // expected. Anything else (connection dropped, timeout) is a real failure
      // and must be retried rather than parsed from a half-loaded document.
      const isChallenge = looksLikeBotChallenge(snapshot.html) || (this.lastStatus !== null && CHALLENGE_STATUSES.has(this.lastStatus));
      if (!isChallenge) throw loadError;
    }

    if (looksLikeBotChallenge(snapshot.html)) {
      options.log(`Verification page shown; waiting up to ${Math.round(options.challengeWaitMs / 1000)}s for it to be completed.`);
      this.showForVerification();
      const deadline = Date.now() + options.challengeWaitMs;
      let settledPolls = 0;
      while (Date.now() < deadline) {
        await sleep(1_000);
        if (!this.isAlive()) break;
        snapshot = await this.readSnapshot();
        const cleared = snapshot.html !== '' && snapshot.complete && !looksLikeBotChallenge(snapshot.html);
        if (!cleared) {
          settledPolls = 0;
          continue;
        }
        // A product page is accepted at once; any other page (removed listing,
        // redirect) must hold still for two polls so we do not grab a page in transit.
        settledPolls += 1;
        if (hasProductMarkers(snapshot.html) || settledPolls >= 2) break;
      }
    }

    // Whatever happened above, never leave the site window in front of the
    // person unless a verification page is still waiting for them.
    if (this.isAlive() && !looksLikeBotChallenge(snapshot.html)) {
      this.window?.hide();
      this.window?.setTitle(IDLE_TITLE);
    }

    const finalUrl = this.isAlive() ? (this.window?.webContents.getURL() ?? url) : url;
    return { html: snapshot.html, httpStatus: this.lastStatus, finalUrl };
  }

  async close(): Promise<void> {
    const window = this.window;
    this.window = null;
    if (window && !window.isDestroyed()) window.destroy();
  }

  private isAlive(): boolean {
    return this.window !== null && !this.window.isDestroyed();
  }

  private getSession(): Session {
    const ses = session.fromPartition(PARTITION);
    if (!this.sessionReady) {
      // A price page needs no camera, location, notifications or downloads.
      ses.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
      ses.setPermissionCheckHandler(() => false);
      ses.on('will-download', (event) => event.preventDefault());
      this.sessionReady = true;
    }
    return ses;
  }

  private getWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;

    const window = new BrowserWindow({
      show: false,
      width: 1100,
      height: 820,
      title: IDLE_TITLE,
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        // Remote content: no Node, no preload, fully sandboxed.
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Keep the top frame on the site (and its verification provider), for
    // in-page navigations and for server-side redirects alike.
    window.webContents.on('will-navigate', (event, target) => {
      if (!isAllowed(target)) event.preventDefault();
    });
    window.webContents.on('will-redirect', (event, target, _isInPlace, isMainFrame) => {
      if (isMainFrame && !isAllowed(target)) event.preventDefault();
    });
    window.webContents.on('did-navigate', (_event, _url, httpResponseCode) => {
      if (httpResponseCode > 0) this.lastStatus = httpResponseCode;
    });
    window.on('page-title-updated', (event) => event.preventDefault());
    window.on('closed', () => {
      if (this.window === window) this.window = null;
    });

    this.window = window;
    return window;
  }

  private showForVerification(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    window.setTitle(VERIFY_TITLE);
    window.show();
    window.focus();
  }

  /**
   * Reads the current document. Never hangs: executeJavaScript waits for the
   * frame to finish loading and never settles if the window is destroyed, so
   * each read is raced against a timer and the window closing.
   */
  private async readSnapshot(): Promise<Snapshot> {
    const empty: Snapshot = { html: '', complete: false };
    const window = this.window;
    if (!window || window.isDestroyed()) return empty;

    let onClosed: (() => void) | null = null;
    let timer: NodeJS.Timeout | null = null;
    const gaveUp = new Promise<Snapshot>((resolve) => {
      onClosed = () => resolve(empty);
      window.once('closed', onClosed);
      timer = setTimeout(() => resolve(empty), 5_000);
    });

    const read = window.webContents
      .executeJavaScript('[document.readyState, document.documentElement ? document.documentElement.outerHTML : ""]', true)
      .then((value: unknown): Snapshot => {
        if (!Array.isArray(value)) return empty;
        const [readyState, html] = value as unknown[];
        return { html: typeof html === 'string' ? html : '', complete: readyState !== 'loading' };
      })
      .catch((): Snapshot => empty);

    try {
      return await Promise.race([read, gaveUp]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onClosed && !window.isDestroyed()) window.removeListener('closed', onClosed);
    }
  }
}

function isAllowed(target: string): boolean {
  try {
    const parsed = new URL(target);
    return parsed.protocol === 'https:' && ALLOWED_NAVIGATION.test(parsed.hostname);
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
