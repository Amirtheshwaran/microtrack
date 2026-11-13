import { storeLabel } from '../scraper/stores';
import type { PriceDropEvent } from '../tracker/types';

/**
 * Turns price drops into the text of an alert. Pure functions: no network.
 * Each alert names the product, store, price paid, new price, refund and the
 * days left to claim it.
 */

const money = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

export function daysLeftText(drop: PriceDropEvent): string {
  if (drop.daysLeft <= 0) return 'today is the last day to claim';
  return `${drop.daysLeft} day${drop.daysLeft === 1 ? '' : 's'} left to claim`;
}

export function productLabel(drop: PriceDropEvent): string {
  const name = (drop.productName ?? '').replace(/\s+/g, ' ').trim();
  return name || 'Micro Center product';
}

export function totalRefundCents(drops: PriceDropEvent[]): number {
  return drops.reduce((sum, drop) => sum + drop.refundCents, 0);
}

export function headline(drops: PriceDropEvent[]): string {
  const total = money(totalRefundCents(drops));
  return drops.length === 1 ? `Price drop: you can claim back ${total}` : `${drops.length} price drops: you can claim back ${total}`;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch);
}

/** Only ever link to a Micro Center product page, whatever is stored. */
function safeLink(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.hostname === 'www.microcenter.com' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

// ---------- Desktop notification ----------

export function desktopText(drops: PriceDropEvent[]): { title: string; body: string } {
  const lines = drops.slice(0, 3).map((drop) => `${clip(productLabel(drop), 60)}: now ${money(drop.newPriceCents)} (−${money(drop.refundCents)}), ${daysLeftText(drop)}`);
  if (drops.length > 3) lines.push(`and ${drops.length - 3} more`);
  return { title: headline(drops), body: lines.join('\n') };
}

// ---------- Discord ----------

export interface DiscordPayload {
  username: string;
  content: string;
  embeds: Array<{
    title: string;
    url?: string;
    color: number;
    fields: Array<{ name: string; value: string; inline: boolean }>;
  }>;
  /** Product names come from a web page; never let them ping anyone. */
  allowed_mentions: { parse: [] };
}

/** Discord allows 10 embeds per message, so a large batch is split. */
export function discordPayloads(drops: PriceDropEvent[]): DiscordPayload[] {
  const payloads: DiscordPayload[] = [];
  for (let start = 0; start < drops.length; start += 10) {
    const chunk = drops.slice(start, start + 10);
    payloads.push({
      username: 'MicroTrack',
      content: start === 0 ? headline(drops) : 'More price drops',
      allowed_mentions: { parse: [] },
      embeds: chunk.map((drop) => {
        const link = safeLink(drop.productUrl);
        return {
          title: clip(productLabel(drop), 250),
          ...(link ? { url: link } : {}),
          color: 0x14713d,
          fields: [
            { name: 'Store', value: storeLabel(drop.storeId), inline: true },
            { name: 'You paid', value: money(drop.purchasePriceCents), inline: true },
            { name: 'Price now', value: money(drop.newPriceCents), inline: true },
            { name: 'Refund you can claim', value: money(drop.refundCents), inline: true },
            { name: 'Time left', value: `${daysLeftText(drop)} (through ${drop.expiresAt})`, inline: true },
          ],
        };
      }),
    });
  }
  return payloads;
}

// ---------- Email ----------

export interface EmailContent {
  subject: string;
  text: string;
  html: string;
}

export function emailContent(drops: PriceDropEvent[]): EmailContent {
  const subject = `MicroTrack: ${headline(drops)}`;

  const textBlocks = drops.map((drop) =>
    [
      productLabel(drop),
      `  Store:      ${storeLabel(drop.storeId)}`,
      `  You paid:   ${money(drop.purchasePriceCents)}`,
      `  Price now:  ${money(drop.newPriceCents)}`,
      `  Refund:     ${money(drop.refundCents)}`,
      `  Time left:  ${daysLeftText(drop)} (through ${drop.expiresAt})`,
      ...(safeLink(drop.productUrl) ? [`  ${safeLink(drop.productUrl)}`] : []),
    ].join('\n'),
  );
  const closing = 'Bring your receipt to the store, or contact Micro Center, to ask for a refund of the difference under their price protection policy.';
  const text = [headline(drops), '', ...textBlocks.flatMap((block) => [block, '']), closing].join('\n');

  const cell = 'padding:4px 16px 4px 0;font-size:14px;';
  const htmlBlocks = drops.map((drop) => {
    const link = safeLink(drop.productUrl);
    const name = escapeHtml(productLabel(drop));
    const row = (label: string, value: string, strong = false) =>
      `<tr><td style="${cell}color:#5b6270;">${label}</td><td style="${cell}${strong ? 'font-weight:700;color:#14713d;' : ''}">${escapeHtml(value)}</td></tr>`;
    return [
      `<div style="margin:0 0 20px;padding:16px;border:1px solid #d9dde4;border-radius:8px;">`,
      `<p style="margin:0 0 8px;font-size:16px;font-weight:600;">${link ? `<a href="${escapeHtml(link)}" style="color:#0b5cad;">${name}</a>` : name}</p>`,
      `<table role="presentation" cellspacing="0" cellpadding="0">`,
      row('Store', storeLabel(drop.storeId)),
      row('You paid', money(drop.purchasePriceCents)),
      row('Price now', money(drop.newPriceCents)),
      row('Refund you can claim', money(drop.refundCents), true),
      row('Time left', `${daysLeftText(drop)} (through ${drop.expiresAt})`),
      `</table></div>`,
    ].join('');
  });
  const html = [
    `<div style="font-family:Segoe UI,Arial,sans-serif;color:#16181d;max-width:560px;">`,
    `<h1 style="font-size:20px;margin:0 0 16px;">${escapeHtml(headline(drops))}</h1>`,
    ...htmlBlocks,
    `<p style="font-size:14px;color:#5b6270;">${escapeHtml(closing)}</p>`,
    `</div>`,
  ].join('');

  return { subject, text, html };
}
