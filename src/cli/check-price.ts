#!/usr/bin/env node
/**
 * Proof-of-concept command line check.
 *
 *   npm run check:playwright -- <product-url> <store-id> [more-urls...] [--headless] [--json] [--verify-wait <seconds>]
 */
import { MicroCenterScraper, storeLabel, type ScrapeResult } from '../scraper';

function usage(): never {
  console.error(
    [
      'Usage: npm run check -- <product-url> <store-id> [more-urls...] [options]',
      '',
      '  --headless        run without a visible browser window (more likely to be blocked)',
      '  --verify-wait <seconds>  how long to wait for a verification page to clear (default 20)',
      '  --json            print raw JSON results',
      '',
      'Example: npm run check -- https://www.microcenter.com/product/674503/amd-ryzen-7-7800x3d 101',
    ].join('\n'),
  );
  process.exit(2);
}

function describe(result: ScrapeResult): string {
  const lines: string[] = [];
  lines.push(`[${result.status}] ${result.productName ?? result.url ?? '(unknown product)'}`);
  if (result.requestedStoreId) lines.push(`  Store:    ${storeLabel(result.requestedStoreId)} (${result.requestedStoreId})`);
  if (result.price !== null) {
    const was = result.originalPrice !== null ? `  (was $${result.originalPrice.toFixed(2)})` : '';
    lines.push(`  Price:    $${result.price.toFixed(2)}${was}`);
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional: string[] = [];
  let headless = false;
  let json = false;
  let waitSeconds = 20;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === '--headless') headless = true;
    else if (arg === '--json') json = true;
    else if (arg === '--verify-wait') {
      waitSeconds = Number(args[++i]);
      if (!Number.isFinite(waitSeconds) || waitSeconds < 0) usage();
    } else if (arg === '--help' || arg === '-h') usage();
    else if (arg.startsWith('--')) usage();
    else positional.push(arg);
  }

  const storeIndex = positional.findIndex((p) => /^\d{1,3}$/.test(p));
  if (storeIndex < 0 || positional.length < 2) usage();
  const storeId = (positional[storeIndex] ?? '').padStart(3, '0');
  const urls = positional.filter((_, i) => i !== storeIndex);

  const scraper = new MicroCenterScraper({
    headless,
    challengeWaitMs: waitSeconds * 1000,
    log: (line) => console.error(`  · ${line}`),
  });

  try {
    const results = await scraper.scrapeMany(
      urls.map((url) => ({ url, storeId })),
      (result) => {
        if (!json) console.log(`${describe(result)}\n`);
      },
    );
    if (json) console.log(JSON.stringify(results, null, 2));
    process.exitCode = results.every((r) => r.status === 'OK') ? 0 : 1;
  } finally {
    await scraper.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
