# MicroTrack

A Windows desktop app that watches the prices of things you just bought at Micro Center, so you can claim a refund under their price protection policy if the price drops inside the return window.

You add a purchase, the app checks each item's price daily for 14 days, and it alerts you (Windows notification, Discord, or email) when a price falls below what you paid, with the refund you could claim and the days left to claim it.

## Build the .exe

You need [Node.js](https://nodejs.org) 22.13+ (for unflagged built-in `node:sqlite`) and Windows 10/11.

```bash
npm install
```

```bash
npm run dist
```

The app is written to `release\MicroTrack.exe` (a single portable file, about 110 MB). No installer; double-click to run.

## Try it

Run the app without packaging:

```bash
npm start
```

Under **Add a purchase**, pick your store and purchase date, paste each product link with the price you paid, and press **Start tracking**. Each item shows a countdown such as "Day 4 of 14 — 10 days left", and turns green with the refundable amount when its price falls below what you paid.

### When prices are checked

- Right after you add a purchase.
- Once a day while the app is open, from 6:00. If the app was closed at 6:00, it checks when you next open it.
- Whenever you press **Check prices now**.

An item whose price could not be read is retried about an hour later, up to four times a day. The app has to be running for checks to happen; see [Running in the background](#running-in-the-background).

### Alerts

Set these up under **Alerts and background** in the app. Each alert lists the product, store, what you paid, the new price, the refund you could claim, and the days left.

- **Windows notification.** On by default, nothing to set up.
- **Discord.** In your Discord server: channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL, then paste it into MicroTrack.
- **Email.** Sent through [Resend](https://resend.com), which has a free plan. Create an API key there and paste it in with the address alerts should go to. With the default sender, Resend only delivers to the address you signed up with; to send anywhere else, verify your own domain in Resend and fill in the sender address.

Press **Send a test alert** to confirm your setup.

A drop is announced once per new low. Alerts are saved before they are sent, so one found while you are offline goes out when the connection is back. A failing channel is retried with a growing delay, from five minutes up to six hours, for as long as the refund can still be claimed.

The webhook link and API key are encrypted with your Windows account before being stored, and are only ever sent to Discord and Resend respectively.

### Running in the background

- **Keep running in the tray when I close the window** hides the window instead of quitting. Use the tray icon to open the app, check prices, or quit.
- **Start MicroTrack when I sign in to Windows** starts it in the tray at sign-in, so the daily check happens without you opening anything. This option is only available in the built `MicroTrack.exe`. If you move the .exe, open it once from its new place so Windows learns the new location.

### Tracking rules

- An item is covered from the purchase day through 14 days after it, then marked as ended and no longer checked.
- A drop is flagged when the store price is below what you paid. If the price goes back up, the flag clears, because a refund is claimed against the price on the day you ask.
- Only a successfully read price counts. A blocked or failed check never changes an item's price or status.

Your items are stored in a local SQLite database in the app's data folder (`%APPDATA%\MicroTrack\microtrack.db`).

### Check a single price from a terminal

You can also check one-off prices without tracking anything. The store number comes first, then one or more links:

```bash
npm run check -- 101 https://www.microcenter.com/product/674503/amd-ryzen-7-7800x3d
```

Options go before the store number: `--json` prints raw results, `--verify-wait=60` sets how many seconds to wait on a verification page.

The packaged app has the same mode, limited to one link, which must be the last argument (Electron refuses to start when anything follows a URL):

```
MicroTrack.exe --check-price 101 https://www.microcenter.com/product/674503/x
```

The single-file portable build does not print to the terminal (it only sets the exit code: 0 when every check is `OK`). `release\win-unpacked\MicroTrack.exe` prints the results.

## What a check returns

| Status | Meaning |
| --- | --- |
| `OK` | Price read, and the page confirmed it is for the store you asked for. |
| `PRICE_HIDDEN` | The page shows no price ("add to cart for price" and similar). |
| `STORE_MISMATCH` | The site rendered the page for a different store. No price is reported. |
| `STORE_UNCONFIRMED` | The page did not say which store it was for. No price is reported. |
| `BOT_BLOCKED` | Micro Center's verification page was served and did not clear. |
| `NOT_FOUND` | The listing is gone or the link redirects elsewhere. |
| `PARSE_ERROR` | The page loaded but was not a product page we understand. |
| `NETWORK_ERROR` | The page could not be loaded. |
| `INVALID_INPUT` | The link is not a Micro Center product page, or the store number is malformed. |

Only `OK` carries a price. Every other status means "unknown right now" and is never treated as a price drop. An out-of-stock item is still `OK` with `inStock: false`.

## How it works

Micro Center prices differ per store. Each check sets the `storeSelected` cookie and the `storeid` link parameter, then verifies the store number the page itself reports before trusting the price.

The price is read from the element shoppers see (`<span id="pricing">`) and cross-checked against the page's analytics data and structured data. Disagreements are reported as warnings.

### Bot protection

Micro Center sits behind Cloudflare. Plain HTTP requests get a 403, and a browser driven by Playwright is shown a verification page that does not clear.

MicroTrack does not disguise itself or solve challenges. It loads pages in its own browser window, one at a time, a few seconds apart. If a verification page appears, that window comes forward so you can complete it yourself; the session is saved, so later checks normally run in the background. If the verification is not completed, the result is `BOT_BLOCKED` and the rest of the batch is skipped rather than retried.

A Playwright page loader is included (`npm run check:playwright -- <link> <store>`) for comparison. It currently returns `BOT_BLOCKED`.

## Project layout

```
src/scraper/     price checking, independent of Electron
  parse.ts         HTML -> result (pure, unit tested)
  url.ts           link validation and store pinning
  stores.ts        store numbers
  scraper.ts       queueing, retries, batch rules
  loader.ts        page loader interface
  playwright-loader.ts
src/tracker/     purchases, rules and the daily check
  rules.ts         window, drop and expiry rules (pure, unit tested)
  dates.ts         calendar-day arithmetic
  db.ts            SQLite storage (built into Node, nothing to compile)
  tracker.ts       adding purchases, running checks
  scheduler.ts     when the daily check runs
src/notify/      price-drop alerts
  format.ts        alert wording for each channel (pure, unit tested)
  channels.ts      Discord and Resend senders, input validation
  notifier.ts      saved outbox with retries
  settings.ts      settings, with secrets encrypted
src/main/        Electron main process
  electron-loader.ts   loads pages in the app's own window
  main.ts, preload.ts
src/renderer/    the window UI
tests/           unit tests and saved real pages
```

## Development

```bash
npm test
```

```bash
npm run typecheck
```

Set `MICROTRACK_DATA_DIR` to a folder to run the app against a separate database and browser session, so testing never touches your real tracked items.

Set `MICROTRACK_SAVE_HTML` to a folder to keep a copy of each page that is checked, which helps when the site's layout changes.

## Limitations and disclaimer

- **Unofficial tool:** MicroTrack is not affiliated with or endorsed by Micro Center.
- **Site changes and terms:** Parsing depends on Micro Center's current HTML/analytics markup (`<span id="pricing">` plus page metadata) and may break if the site changes layout. Review the retailer's Terms of Service before automating price checks.
- **Return-window rules:** Tracking uses a fixed 14-day window (`PROTECTION_DAYS = 14` in `src/tracker/rules.ts`). Verify Micro Center's current price-protection and return window for each product category before submitting a claim.
- **Windows and Node requirements:** Built for Windows 10/11 (`safeStorage` uses DPAPI). `node:sqlite` requires Node.js 22.13+ without experimental flags.
- **Playwright loader status:** `playwright-core` is bundled as an optional comparison loader, though the desktop app uses `ElectronPageLoader` because Playwright sessions currently trigger `BOT_BLOCKED`.

## Store numbers

Use the three-digit store number, for example `101` Tustin, `025` Westmont, `115` Brooklyn. The full list is in `src/scraper/stores.ts`.
