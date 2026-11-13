import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { BrowserUnavailableError, firstLine, sleep, type LoadedPage, type LoadOptions, type PageLoader } from './loader';
import { hasProductMarkers, looksLikeBotChallenge } from './parse';

export interface PlaywrightLoaderOptions {
  /** Run without a visible window. Default false; headless is challenged even more often. */
  headless?: boolean;
  /** Directory for the persistent browser profile (cookies survive restarts). */
  userDataDir?: string;
  /** Browser channels to try in order. Default ['msedge', 'chrome']. */
  channels?: string[];
}

export function defaultUserDataDir(): string {
  const base = process.env['LOCALAPPDATA'] ?? path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'MicroTrack', 'playwright-profile');
}

/**
 * Loads pages by driving the Edge / Chrome already installed on the machine.
 * No fingerprint spoofing and no challenge solving: if the site shows a
 * verification page we wait for it to clear and otherwise hand it back as-is.
 */
export class PlaywrightPageLoader implements PageLoader {
  readonly name = 'playwright';
  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private readonly headless: boolean;
  private readonly userDataDir: string;
  private readonly channels: string[];

  constructor(options: PlaywrightLoaderOptions = {}) {
    this.headless = options.headless ?? false;
    this.userDataDir = options.userDataDir ?? defaultUserDataDir();
    this.channels = options.channels ?? ['msedge', 'chrome'];
  }

  async load(url: string, storeId: string, options: LoadOptions): Promise<LoadedPage> {
    const context = await this.ensureContext(options.log);
    let page: Page | null = null;
    try {
      // Both mechanisms the site uses to pick a store: the cookie and the storeid parameter.
      await context.addCookies([{ name: 'storeSelected', value: storeId, domain: '.microcenter.com', path: '/' }]);
      page = await context.newPage();

      let httpStatus: number | null = null;
      const mainFrame = page.mainFrame();
      page.on('response', (response) => {
        if (response.frame() === mainFrame && response.request().isNavigationRequest()) httpStatus = response.status();
      });

      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.navigationTimeoutMs });
      let html = await safeContent(page);

      if (looksLikeBotChallenge(html)) {
        options.log(`Verification page shown; waiting up to ${Math.round(options.challengeWaitMs / 1000)}s for it to clear.`);
        const deadline = Date.now() + options.challengeWaitMs;
        let settledPolls = 0;
        while (Date.now() < deadline) {
          await sleep(1_000);
          if (page.isClosed()) break;
          const loading = await page.evaluate(() => document.readyState === 'loading').catch(() => true);
          html = await safeContent(page);
          if (loading || !html || looksLikeBotChallenge(html)) {
            settledPolls = 0;
            continue;
          }
          // A product page is accepted at once; any other page must hold still for two polls.
          settledPolls += 1;
          if (hasProductMarkers(html) || settledPolls >= 2) break;
        }
      }

      return { html, httpStatus, finalUrl: page.isClosed() ? url : page.url() };
    } catch (error) {
      if (/has been closed|browser.*closed|Target closed/i.test(firstLine(error))) this.context = null;
      throw error;
    } finally {
      if (page && !page.isClosed()) await page.close().catch(() => {});
    }
  }

  async close(): Promise<void> {
    const context = this.context ?? (await this.launching?.catch(() => null)) ?? null;
    this.context = null;
    this.launching = null;
    if (context) await context.close().catch(() => {});
  }

  private ensureContext(log: (line: string) => void): Promise<BrowserContext> {
    if (this.context) return Promise.resolve(this.context);
    if (!this.launching) {
      this.launching = this.launch(log).then(
        (context) => {
          this.context = context;
          this.launching = null;
          context.on('close', () => {
            if (this.context === context) this.context = null;
          });
          return context;
        },
        (error: unknown) => {
          this.launching = null;
          throw error;
        },
      );
    }
    return this.launching;
  }

  private async launch(log: (line: string) => void): Promise<BrowserContext> {
    fs.mkdirSync(this.userDataDir, { recursive: true });
    const failures: string[] = [];
    for (const channel of this.channels) {
      try {
        const context = await chromium.launchPersistentContext(this.userDataDir, {
          channel,
          headless: this.headless,
          viewport: this.headless ? { width: 1366, height: 900 } : null,
          locale: 'en-US',
        });
        log(`Started browser channel "${channel}" (headless=${this.headless}).`);
        return context;
      } catch (error) {
        failures.push(`${channel}: ${firstLine(error)}`);
      }
    }
    throw new BrowserUnavailableError(
      `Could not start a browser (${failures.join(' | ')}). Install Microsoft Edge or Google Chrome, and close any other MicroTrack window`,
    );
  }
}

async function safeContent(page: Page): Promise<string> {
  // page.content() throws while a navigation (e.g. a challenge reloading the page) is in flight.
  for (let i = 0; i < 3; i++) {
    try {
      return await page.content();
    } catch {
      if (page.isClosed()) return '';
      await sleep(500);
    }
  }
  return '';
}
