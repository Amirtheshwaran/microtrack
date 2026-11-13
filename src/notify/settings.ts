import type { TrackerDb } from '../tracker/db';
import { DEFAULT_EMAIL_FROM, isValidEmail, isValidResendKey, isValidSender, normalizeDiscordWebhook } from './channels';

/**
 * Encrypts secrets before they touch the database. In the app this is
 * Electron's safeStorage (Windows DPAPI: readable only by this Windows user).
 */
export interface SecretCipher {
  available(): boolean;
  encrypt(plain: string): string;
  decrypt(stored: string): string;
}

/** What the window is allowed to see: never the secrets themselves. */
export interface PublicSettings {
  desktopAlerts: boolean;
  discordConfigured: boolean;
  emailKeyConfigured: boolean;
  emailTo: string;
  emailFrom: string;
  keepInTray: boolean;
  startAtLogin: boolean;
  /** False when the operating system cannot encrypt secrets, so none can be saved. */
  secretsAvailable: boolean;
}

/** What the window sends when saving. A blank secret means "keep what is saved". */
export interface SettingsInput {
  desktopAlerts?: unknown;
  discordWebhook?: unknown;
  clearDiscord?: unknown;
  resendKey?: unknown;
  clearEmailKey?: unknown;
  emailTo?: unknown;
  emailFrom?: unknown;
  keepInTray?: unknown;
  startAtLogin?: unknown;
}

export type SaveResult = { ok: true; settings: PublicSettings } | { ok: false; errors: Record<string, string> };

/** Everything needed to actually send, secrets included. Stays in the main process. */
export interface ChannelConfig {
  desktopAlerts: boolean;
  discordWebhook: string | null;
  email: { apiKey: string; to: string; from: string } | null;
}

const KEY = {
  desktop: 'notify.desktop',
  discord: 'notify.discordWebhook',
  resendKey: 'notify.resendKey',
  emailTo: 'notify.emailTo',
  emailFrom: 'notify.emailFrom',
  keepInTray: 'app.keepInTray',
  startAtLogin: 'app.startAtLogin',
} as const;

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

export class SettingsStore {
  constructor(
    private readonly db: TrackerDb,
    private readonly cipher: SecretCipher,
  ) {}

  private flag(key: string, fallback: boolean): boolean {
    const value = this.db.getSetting(key);
    return value === null ? fallback : value === '1';
  }

  private secret(key: string): string | null {
    const stored = this.db.getSetting(key);
    if (!stored) return null;
    try {
      const plain = this.cipher.decrypt(stored);
      return plain || null;
    } catch {
      // Encrypted by another Windows user or machine: treat as not set.
      return null;
    }
  }

  getPublic(): PublicSettings {
    return {
      desktopAlerts: this.flag(KEY.desktop, true),
      discordConfigured: this.secret(KEY.discord) !== null,
      emailKeyConfigured: this.secret(KEY.resendKey) !== null,
      emailTo: this.db.getSetting(KEY.emailTo) ?? '',
      emailFrom: this.db.getSetting(KEY.emailFrom) ?? '',
      keepInTray: this.flag(KEY.keepInTray, false),
      startAtLogin: this.flag(KEY.startAtLogin, false),
      secretsAvailable: this.cipher.available(),
    };
  }

  getChannels(): ChannelConfig {
    const apiKey = this.secret(KEY.resendKey);
    const to = this.db.getSetting(KEY.emailTo) ?? '';
    return {
      desktopAlerts: this.flag(KEY.desktop, true),
      discordWebhook: this.secret(KEY.discord),
      email: apiKey && isValidEmail(to) ? { apiKey, to, from: this.db.getSetting(KEY.emailFrom) || DEFAULT_EMAIL_FROM } : null,
    };
  }

  /** Validates everything first; nothing is saved unless all of it is good. */
  save(input: SettingsInput): SaveResult {
    const errors: Record<string, string> = {};
    const source: SettingsInput = input && typeof input === 'object' ? input : {};
    const writes: Array<() => void> = [];
    const canEncrypt = this.cipher.available();

    const setFlag = (key: string, value: unknown) => {
      if (typeof value === 'boolean') writes.push(() => this.db.setSetting(key, value ? '1' : '0'));
    };
    setFlag(KEY.desktop, source.desktopAlerts);
    setFlag(KEY.keepInTray, source.keepInTray);
    setFlag(KEY.startAtLogin, source.startAtLogin);

    const webhook = str(source.discordWebhook);
    if (source.clearDiscord === true) {
      writes.push(() => this.db.setSetting(KEY.discord, ''));
    } else if (webhook) {
      const normalized = normalizeDiscordWebhook(webhook);
      if (!normalized) errors['discordWebhook'] = 'That is not a Discord webhook link. It should start with https://discord.com/api/webhooks/.';
      else if (!canEncrypt) errors['discordWebhook'] = 'Windows cannot encrypt secrets right now, so the webhook was not saved.';
      else writes.push(() => this.db.setSetting(KEY.discord, this.cipher.encrypt(normalized)));
    }

    const key = str(source.resendKey);
    let keyWillBeSet = this.secret(KEY.resendKey) !== null;
    if (source.clearEmailKey === true) {
      keyWillBeSet = false;
      writes.push(() => this.db.setSetting(KEY.resendKey, ''));
    } else if (key) {
      if (!isValidResendKey(key)) errors['resendKey'] = 'A Resend API key starts with "re_".';
      else if (!canEncrypt) errors['resendKey'] = 'Windows cannot encrypt secrets right now, so the key was not saved.';
      else {
        keyWillBeSet = true;
        writes.push(() => this.db.setSetting(KEY.resendKey, this.cipher.encrypt(key)));
      }
    }

    if (typeof source.emailTo === 'string') {
      const to = str(source.emailTo);
      if (to && !isValidEmail(to)) errors['emailTo'] = 'Enter one email address.';
      else if (!to && keyWillBeSet && source.clearEmailKey !== true) errors['emailTo'] = 'Enter the address alerts should go to.';
      else writes.push(() => this.db.setSetting(KEY.emailTo, to));
    }

    if (typeof source.emailFrom === 'string') {
      const from = str(source.emailFrom);
      if (from && !isValidSender(from)) errors['emailFrom'] = 'Use an address like alerts@yourdomain.com, or leave this blank.';
      else writes.push(() => this.db.setSetting(KEY.emailFrom, from));
    }

    if (Object.keys(errors).length > 0) return { ok: false, errors };
    this.db.transaction(() => {
      for (const write of writes) write();
    });
    return { ok: true, settings: this.getPublic() };
  }
}
