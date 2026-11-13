import type { PriceDropEvent } from '../tracker/types';
import { discordPayloads, emailContent } from './format';

/** The subset of fetch the senders use, so tests can supply a fake. */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; redirect?: 'error'; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const TIMEOUT_MS = 15_000;
const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com']);
export const DEFAULT_EMAIL_FROM = 'MicroTrack <onboarding@resend.dev>';

/** Returns the cleaned webhook URL, or null if it is not a Discord webhook. */
export function normalizeDiscordWebhook(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (!DISCORD_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (!/^\/api(\/v\d+)?\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) return null;
    // A webhook that posts into a thread or forum channel carries ?thread_id=…; keep
    // it (and nothing else), because Discord rejects the message without it.
    const params = [...url.searchParams.keys()];
    const thread = url.searchParams.get('thread_id');
    if (params.some((name) => name !== 'thread_id') || params.length > 1 || url.hash) return null;
    if (thread !== null && !/^\d{1,25}$/.test(thread)) return null;
    return `https://${url.hostname.toLowerCase()}${url.pathname.replace(/\/$/, '')}${thread ? `?thread_id=${thread}` : ''}`;
  } catch {
    return null;
  }
}

export function isValidEmail(raw: string): boolean {
  return raw.length <= 254 && /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]{2,}$/.test(raw);
}

/** Accepts "name@example.com" or "Name <name@example.com>". */
export function isValidSender(raw: string): boolean {
  const match = /^[^<>\r\n]{0,80}<([^<>]+)>$/.exec(raw.trim());
  return isValidEmail(match ? (match[1] ?? '') : raw.trim());
}

export function isValidResendKey(raw: string): boolean {
  return /^re_[A-Za-z0-9_-]{8,200}$/.test(raw);
}

/** Removes anything that looks like a webhook link or API key from text shown to the person. */
function scrub(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, '[link]').replace(/\bre_[A-Za-z0-9_-]{6,}/g, '[key]');
}

async function post(fetchImpl: FetchLike, url: string, headers: Record<string, string>, body: unknown, what: string): Promise<void> {
  const controller = new AbortController();
  // The timer covers the whole exchange, including reading an error body, so a
  // response that stalls part-way cannot hold up every later alert.
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        // Never follow a redirect: the request carries the webhook token or API key.
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      // Never echo the URL or headers: they contain the webhook token / API key.
      const reason = controller.signal.aborted ? 'timed out' : error instanceof Error ? scrub(error.message.split('\n')[0] ?? '') : 'network error';
      throw new Error(`${what} could not be reached (${reason}).`);
    }
    if (!response.ok) {
      let detail = '';
      try {
        detail = scrub((await response.text()).replace(/\s+/g, ' ').slice(0, 160));
      } catch {
        detail = '';
      }
      throw new Error(`${what} refused the alert (HTTP ${response.status})${detail ? `: ${detail}` : ''}.`);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function sendDiscord(fetchImpl: FetchLike, webhookUrl: string, drops: PriceDropEvent[]): Promise<void> {
  const url = normalizeDiscordWebhook(webhookUrl);
  if (!url) throw new Error('The Discord webhook link is not valid.');
  for (const payload of discordPayloads(drops)) {
    await post(fetchImpl, url, {}, payload, 'Discord');
  }
}

export interface EmailConfig {
  apiKey: string;
  to: string;
  from: string;
}

/**
 * @param idempotencyKey When the same batch is retried (for example the first
 *   attempt timed out after the service had already accepted it), Resend uses
 *   this to avoid sending the email twice.
 */
export async function sendEmail(fetchImpl: FetchLike, config: EmailConfig, drops: PriceDropEvent[], idempotencyKey?: string): Promise<void> {
  const content = emailContent(drops);
  await post(
    fetchImpl,
    'https://api.resend.com/emails',
    { Authorization: `Bearer ${config.apiKey}`, ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
    { from: config.from || DEFAULT_EMAIL_FROM, to: [config.to], subject: content.subject, text: content.text, html: content.html },
    'The email service',
  );
}
