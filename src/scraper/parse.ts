import * as cheerio from 'cheerio';
import type { PriceSource, ScrapeResult, ScrapeStatus } from './types';

/**
 * Pure HTML -> result parsing. Nothing in here touches the network or a
 * browser, so it is tested directly against saved pages in tests/fixtures.
 *
 * A Micro Center product page exposes the same facts in several places. We
 * read all of them and cross-check, because any single one can change:
 *
 *   1. <span id="pricing" content="359.99">        the price shown to shoppers
 *   2. dataLayer.push({ 'page':'ProductPage', ... }) price, SKU, stock, and the
 *                                                  store the page rendered for
 *   3. <script type="application/ld+json"> Product offer price + branch code
 *   4. <h1><span class="ProductLink_ID" data-price> name and price
 *   5. var inventory = [{ qoh, storeNumber }]      stock flag per store
 */

export interface ParseContext {
  requestedStoreId: string | null;
  url: string | null;
  httpStatus: number | null;
  /** Product id from the requested URL, used to detect being served a different product. */
  expectedProductId: string | null;
}

const BOT_TITLE = /^\s*(just a moment|attention required|access denied|pardon our interruption|security check|verif(y|ying) you are human|one more step)/i;
const BOT_BODY = /performing security verification|verify you are human|_cf_chl_opt|cf-chl-|cf_chl_|you don't have permission to access|unusual traffic from your|px-captcha|incapsula incident/i;

const HIDDEN_PRICE = /add to cart (for|to see)( the)? price|(see|view|show)( the)? price in( the)? cart|price (shown )?in cart|sign in (to see|for)( the| your)? price|call for pric|see price in.?store|price not available/i;

const STOCK_NEGATIVE = /sold out|out of stock|unavailable|\b(not|no longer)\b[^.]{0,20}\bavailab|discontinued/i;
const STOCK_POSITIVE = /\bin stock\b|\bavailable for\b/i;

const NOT_FOUND_TITLE = /page not found|404|no longer available|we couldn'?t find|can'?t be found/i;

export function blankResult(ctx: Partial<ParseContext>, status: ScrapeStatus, message: string | null): ScrapeResult {
  return {
    status,
    message,
    productName: null,
    price: null,
    priceCents: null,
    originalPrice: null,
    priceSource: null,
    inStock: null,
    stockText: null,
    sku: null,
    productId: ctx.expectedProductId ?? null,
    requestedStoreId: ctx.requestedStoreId ?? null,
    resolvedStoreId: null,
    url: ctx.url ?? null,
    httpStatus: ctx.httpStatus ?? null,
    warnings: [],
    checkedAt: new Date().toISOString(),
  };
}

/** "$1,299.99" -> 129999. Returns null for anything that is not a positive amount. */
export function parseMoneyToCents(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const cleaned = String(raw).replace(/[$,\s]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const [whole = '0', fraction = ''] = cleaned.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function collapse(text: string | null | undefined): string | null {
  if (text == null) return null;
  const out = text.replace(/\s+/g, ' ').trim();
  return out.length > 0 ? out : null;
}

function normalizeStoreId(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const digits = String(raw).trim();
  if (!/^\d{1,3}$/.test(digits)) return null;
  return digits.padStart(3, '0');
}

/** True when the document has the markers of a real product page. */
export function hasProductMarkers(html: string): boolean {
  return (
    /'page'\s*:\s*'ProductPage'/.test(html) ||
    /id=['"]pricing['"]/.test(html) ||
    /class=['"]ProductLink_\d+['"][^>]*data-list=['"]PDP['"]/.test(html)
  );
}

/** True when the document is a bot-protection interstitial rather than site content. */
export function looksLikeBotChallenge(html: string): boolean {
  if (hasProductMarkers(html)) return false;
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '';
  return BOT_TITLE.test(title) || BOT_BODY.test(html);
}

function parseDataLayer(html: string): Record<string, string> | null {
  const block = /dataLayer\.push\(\s*\{([^{}]*'page'\s*:\s*'ProductPage'[^{}]*)\}\s*\)/.exec(html)?.[1];
  if (!block) return null;
  const out: Record<string, string> = {};
  const pair = /'([^']+)'\s*:\s*'((?:[^'\\]|\\.)*)'/g;
  let m: RegExpExecArray | null;
  while ((m = pair.exec(block)) !== null) {
    if (m[1] !== undefined && m[2] !== undefined) out[m[1]] = m[2].replace(/\\(.)/g, '$1');
  }
  return out;
}

interface LdProduct {
  name: string | null;
  sku: string | null;
  price: string | null;
  availability: string | null;
  branchCode: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function findLdProductNode(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findLdProductNode(item);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  const type = node['@type'];
  const types = Array.isArray(type) ? type : [type];
  if (types.includes('Product')) return node;
  return findLdProductNode(node['@graph']);
}

function parseJsonLd($: cheerio.CheerioAPI): LdProduct | null {
  let result: LdProduct | null = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    if (result) return;
    const text = $(el).text();
    if (!/"@type"\s*:\s*"Product"/.test(text)) return;

    try {
      const product = findLdProductNode(JSON.parse(text));
      if (product) {
        const offersRaw = product['offers'];
        const offer = Array.isArray(offersRaw) ? offersRaw.find(isRecord) : offersRaw;
        const place = isRecord(offer) ? offer['availableAtOrFrom'] : null;
        result = {
          name: str(product['name']),
          sku: str(product['sku']),
          price: isRecord(offer) ? str(offer['price']) ?? str(offer['lowPrice']) : null,
          availability: isRecord(offer) ? str(offer['availability']) : null,
          branchCode: isRecord(place) ? str(place['branchCode']) : null,
        };
        return;
      }
    } catch {
      // The site hand-builds this JSON and review text can break it; fall through to regexes.
    }

    const grab = (key: string): string | null =>
      new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text)?.[1] ?? null;
    // Only trust fields that appear before "review" so a reviewer's text cannot spoof them.
    const head = text.split(/"(?:aggregateRating|review)"\s*:/)[0] ?? text;
    const headGrab = (key: string): string | null =>
      new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(head)?.[1] ?? null;
    result = {
      name: grab('name'),
      sku: headGrab('sku'),
      price: headGrab('price'),
      availability: headGrab('availability'),
      branchCode: headGrab('branchCode'),
    };
  });
  return result;
}

interface InventoryEntry {
  qoh: number;
  storeNumber: string;
}

function parseInventory(html: string): InventoryEntry[] | null {
  // Flat array of flat objects, written with or without a trailing semicolon.
  const raw = /var\s+inventory\s*=\s*(\[[^\]]*\])/.exec(html)?.[1];
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const entries: InventoryEntry[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const store = normalizeStoreId(str(item['storeNumber']));
      const qoh = Number(item['qoh']);
      if (store && Number.isFinite(qoh)) entries.push({ qoh, storeNumber: store });
    }
    return entries;
  } catch {
    return null;
  }
}

export function parseProductPage(html: string, ctx: ParseContext): ScrapeResult {
  const result = blankResult(ctx, 'OK', null);
  const isProduct = hasProductMarkers(html);

  if (!isProduct) {
    if (looksLikeBotChallenge(html) || ctx.httpStatus === 403 || ctx.httpStatus === 429 || ctx.httpStatus === 503) {
      return blankResult(
        ctx,
        'BOT_BLOCKED',
        `Micro Center's bot protection served a verification page instead of the product${ctx.httpStatus ? ` (HTTP ${ctx.httpStatus})` : ''}.`,
      );
    }
    const title = collapse(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]) ?? '';
    if (ctx.httpStatus === 404 || ctx.httpStatus === 410 || NOT_FOUND_TITLE.test(title)) {
      return blankResult(ctx, 'NOT_FOUND', `Product page not found${ctx.httpStatus ? ` (HTTP ${ctx.httpStatus})` : ''}.`);
    }
    return blankResult(
      ctx,
      'PARSE_ERROR',
      `The page did not look like a Micro Center product page${title ? ` (title: "${title.slice(0, 80)}")` : ''}.`,
    );
  }

  const $ = cheerio.load(html);
  const dataLayer = parseDataLayer(html);
  const ld = parseJsonLd($);
  const productLink = $('h1 span[class^="ProductLink_"]').first();

  // Identity
  const pageProductId = dataLayer?.['productID'] ?? productLink.attr('data-id') ?? null;
  result.productId = pageProductId ?? ctx.expectedProductId ?? null;
  if (ctx.expectedProductId && pageProductId && pageProductId !== ctx.expectedProductId) {
    return {
      ...result,
      status: 'NOT_FOUND',
      message: `Asked for product ${ctx.expectedProductId} but the site returned product ${pageProductId}. The listing may have been replaced.`,
    };
  }

  const titleName = collapse(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1])?.replace(/\s*[-|]\s*Micro Center\s*$/i, '') ?? null;
  result.productName = collapse($('h1').first().text()) ?? collapse(ld?.name) ?? collapse(productLink.attr('data-name')) ?? titleName;
  result.sku = collapse(dataLayer?.['SKU']) ?? collapse(ld?.sku) ?? /(\d{4,})/.exec($('.sku').first().text())?.[1] ?? null;

  // Store the page actually rendered for
  const layerStore = normalizeStoreId(dataLayer?.['storeNum']);
  const ldStore = normalizeStoreId(ld?.branchCode);
  result.resolvedStoreId = layerStore ?? ldStore;
  if (layerStore && ldStore && layerStore !== ldStore) {
    result.warnings.push(`Store markers on the page disagree (page data says ${layerStore}, structured data says ${ldStore}); used ${layerStore}.`);
  }

  // Stock
  const inventoryText = collapse($('#pnlInventory .inventoryCnt').first().text()) ?? collapse($('#pnlInventory .inventory').first().text());
  result.stockText = inventoryText ?? collapse(dataLayer?.['AvailabilityCode']);

  const storeForStock = result.resolvedStoreId;
  const inventoryEntry = storeForStock ? parseInventory(html)?.find((e) => e.storeNumber === storeForStock) : undefined;
  const layerStock = dataLayer?.['inStock'] ? /^true$/i.test(dataLayer['inStock']) : null;
  const ldStock = ld?.availability
    ? /instock|instoreonly|limitedavailability/i.test(ld.availability)
      ? true
      : /outofstock|soldout|discontinued/i.test(ld.availability)
        ? false
        : null
    : null;
  // Anything that is not clearly one or the other ("Available soon") stays unknown.
  const textStock = inventoryText
    ? STOCK_NEGATIVE.test(inventoryText)
      ? false
      : STOCK_POSITIVE.test(inventoryText)
        ? true
        : null
    : null;

  if (inventoryEntry) result.inStock = inventoryEntry.qoh > 0;
  else if (textStock !== null) result.inStock = textStock;
  else if (layerStock !== null) result.inStock = layerStock;
  else result.inStock = ldStock;

  const stockSignals = [inventoryEntry ? inventoryEntry.qoh > 0 : null, textStock, layerStock].filter((s): s is boolean => s !== null);
  if (new Set(stockSignals).size > 1) {
    result.warnings.push('Stock signals on the page disagree; reported the most store-specific one.');
  }

  // Price
  const pricingEl = $('#pricing').first();
  const candidates: Array<{ source: PriceSource; cents: number | null }> = [
    { source: 'pricing-element', cents: parseMoneyToCents(pricingEl.attr('content')) },
    { source: 'data-layer', cents: parseMoneyToCents(dataLayer?.['productPrice']) },
    { source: 'json-ld', cents: parseMoneyToCents(ld?.price) },
    { source: 'product-link', cents: parseMoneyToCents(productLink.attr('data-price')) },
  ];
  const valid = candidates.filter((c): c is { source: PriceSource; cents: number } => c.cents !== null);

  const pricingBlockText = collapse($('.pricingBk, #options-pricing2022, .big-price').text()) ?? '';
  const hiddenHint = HIDDEN_PRICE.exec(pricingBlockText)?.[0] ?? null;
  const pricingElPresentButEmpty = pricingEl.length > 0 && parseMoneyToCents(pricingEl.attr('content')) === null;

  // Store check comes before price: a price for the wrong store is worse than no price.
  if (ctx.requestedStoreId && result.resolvedStoreId && result.resolvedStoreId !== ctx.requestedStoreId) {
    return {
      ...result,
      status: 'STORE_MISMATCH',
      inStock: null,
      stockText: null,
      message: `Asked for store ${ctx.requestedStoreId} but the page rendered for store ${result.resolvedStoreId}. Price not reported because it may differ between stores.`,
    };
  }
  if (ctx.requestedStoreId && !result.resolvedStoreId) {
    return {
      ...result,
      status: 'STORE_UNCONFIRMED',
      inStock: null,
      stockText: null,
      message: `The page did not say which store it rendered for, so its price cannot be confirmed for store ${ctx.requestedStoreId}. The page layout may have changed.`,
    };
  }

  // The element shoppers see is the authority: if it is there but empty, the
  // price is hidden, whatever the analytics data elsewhere on the page says.
  if (hiddenHint || pricingElPresentButEmpty) {
    return {
      ...result,
      status: 'PRICE_HIDDEN',
      message: hiddenHint
        ? `Price is hidden on the page ("${hiddenHint}").`
        : 'The product page loaded but shows no price.',
    };
  }

  const chosen = valid[0];
  if (!chosen) {
    return {
      ...result,
      status: 'PARSE_ERROR',
      message: 'Product page loaded but no price could be found. The page layout may have changed.',
    };
  }

  const distinct = [...new Set(valid.map((c) => c.cents))];
  if (distinct.length > 1) {
    result.warnings.push(
      `Price sources disagree (${valid.map((c) => `${c.source}=$${(c.cents / 100).toFixed(2)}`).join(', ')}); used ${chosen.source}.`,
    );
  }

  if (chosen.source !== 'pricing-element') {
    result.warnings.push(`The on-page price element was missing; price taken from ${chosen.source}.`);
  }

  result.priceCents = chosen.cents;
  result.price = chosen.cents / 100;
  result.priceSource = chosen.source;

  const strikeText = $('#options-savings2022 strike, .standardDiscount strike').first().clone();
  strikeText.find('.sr-only').remove();
  const originalCents = parseMoneyToCents(strikeText.text());
  result.originalPrice = originalCents !== null && originalCents > chosen.cents ? originalCents / 100 : null;

  return result;
}
