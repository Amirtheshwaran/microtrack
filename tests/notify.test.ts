import { describe, expect, it } from 'vitest';
import { isValidEmail, isValidResendKey, isValidSender, normalizeDiscordWebhook, sendDiscord, sendEmail, type FetchLike } from '../src/notify/channels';
import { desktopText, discordPayloads, emailContent, headline } from '../src/notify/format';
import { Notifier } from '../src/notify/notifier';
import { SettingsStore, type SecretCipher } from '../src/notify/settings';
import { TrackerDb } from '../src/tracker/db';
import type { PriceDropEvent } from '../src/tracker/types';

const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/abc-DEF_123';
const KEY = 're_test_1234567890';

const drop = (over: Partial<PriceDropEvent> = {}): PriceDropEvent => ({
  itemId: 'i1',
  productName: 'AMD Ryzen 7 7800X3D',
  productUrl: 'https://www.microcenter.com/product/674503/x?storeid=101',
  storeId: '101',
  purchasePriceCents: 35999,
  newPriceCents: 31999,
  refundCents: 4000,
  daysLeft: 10,
  expiresAt: '2026-11-25',
  ...over,
});

/** A reversible stand-in for Windows encryption that is obviously not plain text. */
const fakeCipher = (available = true): SecretCipher => ({
  available: () => available,
  encrypt: (plain) => `enc:${Buffer.from(plain).toString('base64')}`,
  decrypt: (stored) => {
    if (!stored.startsWith('enc:')) throw new Error('not encrypted by this user');
    return Buffer.from(stored.slice(4), 'base64').toString();
  },
});

interface Call {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(respond: (call: Call) => { ok: boolean; status: number; body?: string } | Error = () => ({ ok: true, status: 200 })) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const call = { url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> };
    calls.push(call);
    const outcome = respond(call);
    if (outcome instanceof Error) throw outcome;
    return { ok: outcome.ok, status: outcome.status, text: async () => outcome.body ?? '' };
  };
  return { fetch, calls };
}

function setup(respond?: Parameters<typeof fakeFetch>[0]) {
  const clock = { now: new Date('2026-11-15T10:00:00') };
  const db = new TrackerDb(':memory:');
  const settings = new SettingsStore(db, fakeCipher());
  const net = fakeFetch(respond);
  const notifier = new Notifier(db, { channels: () => settings.getChannels(), fetch: net.fetch, now: () => clock.now });
  const wait = (minutes: number) => {
    clock.now = new Date(clock.now.getTime() + minutes * 60_000);
  };
  return { clock, db, settings, notifier, wait, ...net };
}

describe('alert content', () => {
  it('names product, store, both prices, refund and days left on every channel', () => {
    const one = [drop()];
    const email = emailContent(one);
    const discord = JSON.stringify(discordPayloads(one));
    const desktop = desktopText(one);
    for (const text of [email.text, email.html, discord]) {
      for (const expected of ['AMD Ryzen 7 7800X3D', 'CA - Tustin', '$359.99', '$319.99', '$40.00', '10 days left']) expect(text).toContain(expected);
    }
    expect(email.subject).toBe('MicroTrack: Price drop: you can claim back $40.00');
    expect(desktop.title).toBe('Price drop: you can claim back $40.00');
    expect(desktop.body).toContain('$319.99');
  });

  it('totals several drops and words the last day and singular correctly', () => {
    const drops = [drop(), drop({ itemId: 'i2', refundCents: 1001, daysLeft: 0 }), drop({ itemId: 'i3', refundCents: 1, daysLeft: 1 })];
    expect(headline(drops)).toBe('3 price drops: you can claim back $50.02');
    const text = emailContent(drops).text;
    expect(text).toContain('today is the last day to claim');
    expect(text).toContain('1 day left to claim');
  });

  it('cannot be used to inject markup, mentions or foreign links', () => {
    const hostile = drop({ productName: '<img src=x onerror=alert(1)> @everyone "quoted"', productUrl: 'https://evil.example/phish' });
    const email = emailContent([hostile]);
    expect(email.html).not.toContain('<img');
    expect(email.html).toContain('&lt;img');
    expect(email.html).not.toContain('evil.example');
    expect(email.text).not.toContain('evil.example');
    const [payload] = discordPayloads([hostile]);
    expect(payload?.allowed_mentions).toEqual({ parse: [] });
    expect(payload?.embeds[0]?.url).toBeUndefined();
    expect(discordPayloads([drop({ productName: null })])[0]?.embeds[0]?.title).toBe('Micro Center product');
  });

  it('splits more than ten drops across Discord messages', () => {
    const many = Array.from({ length: 23 }, (_, i) => drop({ itemId: `i${i}` }));
    expect(discordPayloads(many).map((p) => p.embeds.length)).toEqual([10, 10, 3]);
  });
});

describe('validation', () => {
  it('accepts only real Discord webhook links', () => {
    expect(normalizeDiscordWebhook(` ${WEBHOOK}/ `)).toBe(WEBHOOK);
    expect(normalizeDiscordWebhook('https://discordapp.com/api/v10/webhooks/1/tok')).toBe('https://discordapp.com/api/v10/webhooks/1/tok');
    expect(normalizeDiscordWebhook(`${WEBHOOK}?thread_id=998877`)).toBe(`${WEBHOOK}?thread_id=998877`); // forum / thread webhooks
    expect(normalizeDiscordWebhook(`${WEBHOOK}?wait=true`)).toBeNull();
    expect(normalizeDiscordWebhook(`${WEBHOOK}?thread_id=abc`)).toBeNull();
    for (const bad of [
      '',
      'not a link',
      'http://discord.com/api/webhooks/1/tok',
      'https://discord.com.evil.example/api/webhooks/1/tok',
      'https://evil.example/api/webhooks/1/tok',
      'https://user@discord.com/api/webhooks/1/tok',
      'https://discord.com:8443/api/webhooks/1/tok',
      'https://discord.com/api/webhooks/1',
      'https://discord.com/channels/1/2',
    ]) {
      expect(normalizeDiscordWebhook(bad), bad).toBeNull();
    }
  });
  it('checks addresses and keys', () => {
    expect(isValidEmail('me@example.com')).toBe(true);
    for (const bad of ['', 'me', 'me@', 'a@b', 'a b@example.com', 'a@example.com, b@example.com', 'a@example.com\nBcc: x@example.com']) expect(isValidEmail(bad), bad).toBe(false);
    expect(isValidSender('alerts@example.com')).toBe(true);
    expect(isValidSender('MicroTrack <alerts@example.com>')).toBe(true);
    expect(isValidSender('MicroTrack <alerts@example.com>\r\nBcc: x@example.com')).toBe(false);
    expect(isValidResendKey(KEY)).toBe(true);
    expect(isValidResendKey('sk_live_123456789')).toBe(false);
  });
});

describe('senders', () => {
  it('posts to the webhook and reports refusals without leaking the link', async () => {
    const good = fakeFetch();
    await sendDiscord(good.fetch, WEBHOOK, [drop()]);
    expect(good.calls).toHaveLength(1);
    expect(good.calls[0]?.url).toBe(WEBHOOK);

    const refused = fakeFetch(() => ({ ok: false, status: 404, body: '{"message":"Unknown Webhook"}' }));
    const error = await sendDiscord(refused.fetch, WEBHOOK, [drop()]).catch((e: Error) => e);
    expect((error as Error).message).toContain('HTTP 404');
    expect((error as Error).message).not.toContain('abc-DEF_123');

    const offline = fakeFetch(() => new Error(`getaddrinfo ENOTFOUND discord.com`));
    await expect(sendDiscord(offline.fetch, WEBHOOK, [drop()])).rejects.toThrow(/could not be reached/);
    await expect(sendDiscord(good.fetch, 'https://evil.example/x', [drop()])).rejects.toThrow(/not valid/);
  });

  it('sends email through Resend with the key in the header only', async () => {
    const net = fakeFetch();
    await sendEmail(net.fetch, { apiKey: KEY, to: 'me@example.com', from: '' }, [drop()]);
    const call = net.calls[0]!;
    expect(call.url).toBe('https://api.resend.com/emails');
    expect(call.headers['Authorization']).toBe(`Bearer ${KEY}`);
    expect(call.body).toMatchObject({ to: ['me@example.com'], from: 'MicroTrack <onboarding@resend.dev>' });
    expect(JSON.stringify(call.body)).not.toContain(KEY);
  });

  it('never shows a link or key that a service or network error echoes back', async () => {
    const echo = fakeFetch(() => new Error(`request to ${WEBHOOK} failed, key ${KEY}`));
    const error = (await sendDiscord(echo.fetch, WEBHOOK, [drop()]).catch((e: Error) => e)) as Error;
    expect(error.message).not.toContain('abc-DEF_123');
    expect(error.message).not.toContain(KEY);
    const body = fakeFetch(() => ({ ok: false, status: 403, body: `bad key ${KEY}` }));
    const refused = (await sendEmail(body.fetch, { apiKey: KEY, to: 'me@example.com', from: '' }, [drop()]).catch((e: Error) => e)) as Error;
    expect(refused.message).toContain('HTTP 403');
    expect(refused.message).not.toContain(KEY);
  });
});

describe('settings', () => {
  it('stores secrets encrypted and never hands them to the window', () => {
    const { db, settings } = setup();
    const saved = settings.save({ discordWebhook: WEBHOOK, resendKey: KEY, emailTo: 'me@example.com', desktopAlerts: false, keepInTray: true });
    expect(saved.ok).toBe(true);
    expect(JSON.stringify(settings.getPublic())).not.toContain('abc-DEF_123');
    expect(JSON.stringify(settings.getPublic())).not.toContain(KEY);
    expect(settings.getPublic()).toMatchObject({ discordConfigured: true, emailKeyConfigured: true, emailTo: 'me@example.com', desktopAlerts: false, keepInTray: true });
    expect(db.getSetting('notify.discordWebhook')).not.toContain('discord.com');
    expect(db.getSetting('notify.resendKey')).not.toContain(KEY);
    expect(settings.getChannels()).toMatchObject({ discordWebhook: WEBHOOK, email: { apiKey: KEY, to: 'me@example.com' } });
  });

  it('keeps a saved secret when the field is left blank, and removes it on request', () => {
    const { settings } = setup();
    settings.save({ discordWebhook: WEBHOOK, resendKey: KEY, emailTo: 'me@example.com' });
    settings.save({ discordWebhook: '', resendKey: '', emailTo: 'me@example.com', desktopAlerts: true });
    expect(settings.getPublic()).toMatchObject({ discordConfigured: true, emailKeyConfigured: true });
    settings.save({ clearDiscord: true, clearEmailKey: true, emailTo: '' });
    expect(settings.getPublic()).toMatchObject({ discordConfigured: false, emailKeyConfigured: false });
    expect(settings.getChannels()).toMatchObject({ discordWebhook: null, email: null });
  });

  it('saves nothing when any field is invalid', () => {
    const { settings } = setup();
    const result = settings.save({ discordWebhook: 'https://evil.example/hook', resendKey: 'nope', emailTo: 'not-an-address', emailFrom: 'x', desktopAlerts: false });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(Object.keys(result.errors).sort()).toEqual(['discordWebhook', 'emailFrom', 'emailTo', 'resendKey']);
    expect(settings.getPublic()).toMatchObject({ desktopAlerts: true, discordConfigured: false });
    expect(settings.save({ resendKey: KEY, emailTo: '' }).ok).toBe(false); // a key with nowhere to send
  });

  it('refuses to store secrets when they cannot be encrypted, and survives undecryptable data', () => {
    const db = new TrackerDb(':memory:');
    const plain = new SettingsStore(db, fakeCipher(false));
    expect(plain.save({ discordWebhook: WEBHOOK }).ok).toBe(false);
    expect(db.getSetting('notify.discordWebhook')).toBeNull();
    db.setSetting('notify.discordWebhook', 'garbage-from-another-user');
    expect(new SettingsStore(db, fakeCipher()).getPublic().discordConfigured).toBe(false);
  });
});

describe('alert outbox', () => {
  it('sends one combined message per channel and never sends the same alert twice', async () => {
    const { settings, notifier, calls } = setup();
    settings.save({ discordWebhook: WEBHOOK, resendKey: KEY, emailTo: 'me@example.com' });
    notifier.enqueue(drop());
    notifier.enqueue(drop({ itemId: 'i2', refundCents: 1000 }));
    await notifier.flush();
    expect(calls.map((c) => c.url)).toEqual([WEBHOOK, 'https://api.resend.com/emails']);
    expect((calls[0]!.body['embeds'] as unknown[]).length).toBe(2);
    expect(calls[1]!.body['subject']).toBe('MicroTrack: 2 price drops: you can claim back $50.00');
    await notifier.flush();
    expect(calls).toHaveLength(2);
  });

  it('keeps an alert that failed and delivers it later, with the days left as of that day', async () => {
    let online = false;
    const { settings, notifier, calls, wait, clock } = setup(() => (online ? { ok: true, status: 200 } : new Error('offline')));
    settings.save({ discordWebhook: WEBHOOK });
    notifier.enqueue(drop({ daysLeft: 10, expiresAt: '2026-11-25' })); // found on the 15th
    await notifier.flush();
    expect(notifier.lastDeliveryError()).toContain('Discord: Discord could not be reached');

    await notifier.flush(); // too soon: no second attempt yet
    expect(calls).toHaveLength(1);

    online = true;
    clock.now = new Date('2026-11-22T09:00:00');
    await notifier.flush();
    expect(notifier.lastDeliveryError()).toBeNull();
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1]!.body)).toContain('3 days left');
    wait(600);
    await notifier.flush();
    expect(calls).toHaveLength(2);
  });

  it('never abandons an alert while the refund can still be claimed', async () => {
    let online = false;
    const { settings, notifier, calls, wait, db } = setup(() => (online ? { ok: true, status: 200 } : { ok: false, status: 503 }));
    settings.save({ discordWebhook: WEBHOOK });
    notifier.enqueue(drop());
    for (let i = 0; i < 40; i++) {
      await notifier.flush();
      wait(5); // the app's five-minute retry timer, for over three hours
    }
    expect(calls.length).toBeGreaterThan(4);
    expect(calls.length).toBeLessThan(12); // the delay grows, so a dead service is not hammered
    expect(db.listPendingAlerts('discord')).toHaveLength(1);
    online = true;
    wait(6 * 60);
    await notifier.flush();
    expect(db.listPendingAlerts('discord')).toHaveLength(0);
  });

  it('tries again straight away after settings change or a successful test', async () => {
    let online = false;
    const { settings, notifier, calls } = setup(() => (online ? { ok: true, status: 200 } : { ok: false, status: 401 }));
    settings.save({ discordWebhook: WEBHOOK });
    notifier.enqueue(drop());
    await notifier.flush();
    online = true;
    await notifier.flush();
    expect(calls).toHaveLength(1); // still inside the retry delay
    notifier.settingsChanged();
    await notifier.flush();
    expect(calls).toHaveLength(2);
  });

  it('one channel failing does not block, duplicate or hide the error of the other', async () => {
    const { settings, notifier, calls, wait } = setup((call) => (call.url === WEBHOOK ? { ok: false, status: 404 } : { ok: true, status: 200 }));
    settings.save({ discordWebhook: WEBHOOK, resendKey: KEY, emailTo: 'me@example.com' });
    notifier.enqueue(drop());
    await notifier.flush();
    expect(notifier.lastDeliveryError()).toContain('Discord:'); // the email success must not clear it
    expect(notifier.lastDeliveryError()).not.toContain('Email:');
    wait(6);
    await notifier.flush();
    expect(calls.filter((c) => c.url === WEBHOOK)).toHaveLength(2); // retried
    expect(calls.filter((c) => c.url !== WEBHOOK)).toHaveLength(1); // sent once
    settings.save({ clearDiscord: true });
    await notifier.flush();
    expect(notifier.lastDeliveryError()).toBeNull(); // channel removed: nothing left to report
  });

  it('does not resend Discord messages that were already delivered when a later one fails', async () => {
    let posts = 0;
    const { settings, notifier, calls, wait } = setup(() => (++posts === 2 ? { ok: false, status: 429 } : { ok: true, status: 200 }));
    settings.save({ discordWebhook: WEBHOOK });
    for (let i = 0; i < 12; i++) notifier.enqueue(drop({ itemId: `P${i}`, productName: `Product ${i}` }));
    await notifier.flush(); // first 10 accepted, the remaining 2 refused
    wait(6);
    await notifier.flush();
    const sent = calls.flatMap((c) => (c.body['embeds'] as Array<{ title: string }>).map((e) => e.title));
    expect(calls).toHaveLength(3);
    expect(sent.filter((title) => title === 'Product 0')).toHaveLength(1);
    expect(sent.filter((title) => title === 'Product 11')).toHaveLength(2); // refused once, then delivered
  });

  it('gives Resend the same idempotency key when the same batch is retried', async () => {
    let online = false;
    const { settings, notifier, calls, wait } = setup(() => (online ? { ok: true, status: 200 } : new Error('timeout')));
    settings.save({ resendKey: KEY, emailTo: 'me@example.com' });
    notifier.enqueue(drop());
    await notifier.flush();
    online = true;
    wait(6);
    await notifier.flush();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.headers['Idempotency-Key']).toBeTruthy();
    expect(calls[1]!.headers['Idempotency-Key']).toBe(calls[0]!.headers['Idempotency-Key']);
  });

  it('skips channels that are not set up, and alerts whose window has passed', async () => {
    const { settings, notifier, calls, clock, db } = setup();
    notifier.enqueue(drop()); // nothing configured yet
    settings.save({ discordWebhook: WEBHOOK });
    await notifier.flush();
    expect(calls).toHaveLength(0); // a channel added later does not replay old alerts

    notifier.enqueue(drop({ expiresAt: '2026-11-16' }));
    clock.now = new Date('2026-11-17T09:00:00');
    await notifier.flush();
    expect(calls).toHaveLength(0);
    expect(db.listPendingAlerts('discord')).toHaveLength(0);

    notifier.enqueue(drop({ expiresAt: '2026-11-17' })); // last day still counts
    settings.save({ clearDiscord: true });
    await notifier.flush();
    expect(calls).toHaveLength(0); // channel removed before it could be sent
    expect(db.listPendingAlerts('discord')).toHaveLength(0);
  });

  it('does not send twice when flushes overlap, and picks up an alert queued mid-send', async () => {
    const { settings, notifier, calls, db } = setup();
    settings.save({ discordWebhook: WEBHOOK });
    notifier.enqueue(drop());
    const first = notifier.flush();
    notifier.enqueue(drop({ itemId: 'late' })); // found while the first send is in flight
    await Promise.all([first, notifier.flush(), notifier.flush()]);
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(calls.flatMap((c) => c.body['embeds'] as unknown[])).toHaveLength(2); // each alert exactly once
    expect(db.listPendingAlerts('discord')).toHaveLength(0);
  });

  it('never rejects, even if the database has been closed for shutdown', async () => {
    const { settings, notifier, db } = setup();
    settings.save({ discordWebhook: WEBHOOK });
    notifier.enqueue(drop());
    db.close();
    await expect(notifier.flush()).resolves.toBeUndefined();
  });

  it('sends a clearly labelled test without storing anything', async () => {
    const { settings, notifier, calls, db } = setup();
    expect(await notifier.sendTest()).toEqual({ discord: 'Not set up.', email: 'Not set up.' });
    settings.save({ discordWebhook: WEBHOOK });
    expect(await notifier.sendTest()).toEqual({ discord: 'Sent.', email: 'Not set up.' });
    expect(JSON.stringify(calls[0]!.body)).toContain('not a real price drop');
    expect(db.listPendingAlerts('discord')).toHaveLength(0);
  });
});
