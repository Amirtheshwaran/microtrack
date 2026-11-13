export interface LoadedPage {
  /** Document HTML after the page settled (and after any verification page cleared). */
  html: string;
  /** HTTP status of the last main-document response, when known. */
  httpStatus: number | null;
  /** URL the browser ended up on. */
  finalUrl: string;
}

export interface LoadOptions {
  navigationTimeoutMs: number;
  /** How long to keep waiting while a bot-verification page is showing. */
  challengeWaitMs: number;
  log: (line: string) => void;
}

/**
 * Something that can open a Micro Center page with a store selected and hand
 * back its HTML. Two implementations exist:
 *
 *  - ElectronPageLoader (src/main): the app's own browser window. Default in
 *    the desktop app. The person can complete a verification page in it.
 *  - PlaywrightPageLoader: drives installed Edge / Chrome. Useful for scripts,
 *    but Micro Center's bot protection currently challenges automated browsers.
 *
 * Loaders throw BrowserUnavailableError when no browser can be started and any
 * other Error for network-level failures. A verification page that never
 * clears is NOT an error: return its HTML and the parser reports BOT_BLOCKED.
 */
export interface PageLoader {
  readonly name: string;
  load(url: string, storeId: string, options: LoadOptions): Promise<LoadedPage>;
  close(): Promise<void>;
}

export class BrowserUnavailableError extends Error {}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split('\n')[0] ?? text).trim();
}
