import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { looksLikeBotChallenge, parseMoneyToCents, parseProductPage, type ParseContext } from '../src/scraper/parse';

// Real pages: a product page as archived by the Wayback Machine (rendered for
// the "029" web store) and the Cloudflare verification page the site serves to
// non-browser clients.
const product = readFileSync(join(__dirname, 'fixtures', 'product-674503-store029.html'), 'utf8');
// A live page captured from the app for the Phoenix (205) retail store.
const live = readFileSync(join(__dirname, 'fixtures', 'product-674503-store205-live.html'), 'utf8');
const challenge = readFileSync(join(__dirname, 'fixtures', 'cloudflare-challenge.html'), 'utf8');

const ctx = (over: Partial<ParseContext> = {}): ParseContext => ({
  requestedStoreId: '029',
  url: 'https://www.microcenter.com/product/674503/x?storeid=029',
  httpStatus: 200,
  expectedProductId: '674503',
  ...over,
});

/** Re-renders the fixture as if the site had served it for another store. */
const asStore = (html: string, storeId: string) =>
  html.replace("'storeNum':'029'", `'storeNum':'${storeId}'`).replace('"branchCode": "029"', `"branchCode": "${storeId}"`);

describe('parseMoneyToCents', () => {
  it('parses plain and formatted amounts exactly', () => {
    expect(parseMoneyToCents('359.99')).toBe(35999);
    expect(parseMoneyToCents('$1,299.99')).toBe(129999);
    expect(parseMoneyToCents('19.9')).toBe(1990);
    expect(parseMoneyToCents('450')).toBe(45000);
    expect(parseMoneyToCents('1129.99')).toBe(112999);
  });
  it('rejects non-prices', () => {
    for (const bad of ['', '0', '0.00', 'abc', '-5', '1.999', null, undefined, 'Save $90.00']) {
      expect(parseMoneyToCents(bad)).toBeNull();
    }
  });
});

describe('parseProductPage on a real product page', () => {
  const result = parseProductPage(product, ctx());

  it('returns name, price and stock', () => {
    expect(result.status).toBe('OK');
    expect(result.productName).toBe('AMD Ryzen 7 7800X3D Raphael AM5 4.2GHz 8-Core Boxed Processor - Heatsink Not Included');
    expect(result.price).toBe(359.99);
    expect(result.priceCents).toBe(35999);
    expect(result.priceSource).toBe('pricing-element');
    expect(result.originalPrice).toBe(449.99);
    expect(result.inStock).toBe(true);
    expect(result.stockText).toBe('Available for In-Store Pickup Only.');
  });

  it('returns identifiers and the store the page rendered for', () => {
    expect(result.sku).toBe('643718');
    expect(result.productId).toBe('674503');
    expect(result.resolvedStoreId).toBe('029');
    expect(result.warnings).toEqual([]);
  });

  it('uses the per-store inventory flag when the page is for a retail store', () => {
    // In the fixture Tustin (101) has stock and Phoenix (205) does not.
    expect(parseProductPage(asStore(product, '101'), ctx({ requestedStoreId: '101' })).inStock).toBe(true);
    const phoenix = parseProductPage(asStore(product, '205'), ctx({ requestedStoreId: '205' }));
    expect(phoenix.status).toBe('OK');
    expect(phoenix.inStock).toBe(false);
    expect(phoenix.price).toBe(359.99);
  });
});

describe('parseProductPage failure modes', () => {
  it('refuses to report a price when the page rendered for a different store', () => {
    const result = parseProductPage(product, ctx({ requestedStoreId: '101' }));
    expect(result.status).toBe('STORE_MISMATCH');
    expect(result.price).toBeNull();
    expect(result.priceCents).toBeNull();
    expect(result.resolvedStoreId).toBe('029');
    expect(result.message).toContain('101');
  });

  it('detects the real Cloudflare verification page', () => {
    expect(looksLikeBotChallenge(challenge)).toBe(true);
    const result = parseProductPage(challenge, ctx({ httpStatus: 403 }));
    expect(result.status).toBe('BOT_BLOCKED');
    expect(result.price).toBeNull();
  });

  it('does not mistake a real product page for a challenge', () => {
    expect(looksLikeBotChallenge(product)).toBe(false);
    // Cloudflare injects its script on normal pages too; that alone must not flag a block.
    expect(looksLikeBotChallenge(product.replace('</body>', '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script></body>'))).toBe(false);
  });

  it('treats an unexplained 403 as a block', () => {
    expect(parseProductPage('<html><title>Forbidden</title></html>', ctx({ httpStatus: 403 })).status).toBe('BOT_BLOCKED');
  });

  it('reports missing pages', () => {
    expect(parseProductPage('<html><title>Page Not Found - Micro Center</title></html>', ctx({ httpStatus: 404 })).status).toBe('NOT_FOUND');
    expect(parseProductPage('<html><title>Micro Center - Computers and Electronics</title></html>', ctx()).status).toBe('PARSE_ERROR');
  });

  it('reports a different product being served', () => {
    const result = parseProductPage(product, ctx({ expectedProductId: '111111' }));
    expect(result.status).toBe('NOT_FOUND');
    expect(result.price).toBeNull();
  });

  it('reports a hidden price instead of guessing', () => {
    const hidden = product.replace(
      /<p class="big-price" id="options-pricing2022">[\s\S]*?<\/p>/,
      '<p class="big-price" id="options-pricing2022"><span id=\'pricing\' content=""></span>Add to cart for price</p>',
    );
    expect(hidden).not.toBe(product);
    const result = parseProductPage(hidden, ctx());
    expect(result.status).toBe('PRICE_HIDDEN');
    expect(result.price).toBeNull();
    expect(result.productName).toContain('Ryzen 7 7800X3D');
  });

  it('is not fooled by the always-present member pricing sign-in modal', () => {
    expect(product).toContain('sign in to see the price');
    expect(parseProductPage(product, ctx()).status).toBe('OK');
  });

  it('falls back to other price sources and flags disagreement', () => {
    const noElement = product.replace(/<span id='pricing' content="359.99"><\/span>/, '');
    const fallback = parseProductPage(noElement, ctx());
    expect(fallback.status).toBe('OK');
    expect(fallback.priceCents).toBe(35999);
    expect(fallback.priceSource).toBe('data-layer');

    const disagree = parseProductPage(product.replace(`content="359.99"`, `content="349.99"`), ctx());
    expect(disagree.priceCents).toBe(34999);
    expect(disagree.warnings.join(' ')).toContain('disagree');
  });

});

/** Removes the per-store inventory array so the fallback stock signals are exercised. */
const withoutInventory = (html: string) => html.replace(/var\s+inventory\s*=\s*\[[^\]]*\]/, 'var inventory = null');
const withStockText = (html: string, text: string) =>
  html.replace(/<span class="availabilityTrunc">[^<]*<\/span>/, `<span class="availabilityTrunc">${text}</span>`);

describe('stock fallbacks (no per-store inventory entry)', () => {
  it('uses the page stock flag', () => {
    const base = withStockText(withoutInventory(product), '');
    expect(base).not.toBe(product);
    expect(parseProductPage(base, ctx()).inStock).toBe(true);
    expect(parseProductPage(base.replace("'inStock':'True'", "'inStock':'False'"), ctx()).inStock).toBe(false);
  });

  it('reads availability wording without guessing', () => {
    const stock = (text: string) =>
      parseProductPage(withStockText(withoutInventory(product), text).replace("'inStock':'True',", ''), ctx()).inStock;
    expect(stock('SOLD OUT')).toBe(false);
    expect(stock('Not Currently Available')).toBe(false);
    expect(stock('No longer available')).toBe(false);
    expect(stock('Unavailable')).toBe(false);
    expect(stock('5 IN STOCK')).toBe(true);
    expect(stock('Available for In-Store Pickup Only.')).toBe(true);
  });

  it('warns when stock signals disagree', () => {
    const conflicted = asStore(product, '205'); // inventory says 0, page flag says True
    expect(parseProductPage(conflicted, ctx({ requestedStoreId: '205' })).warnings.join(' ')).toContain('Stock signals');
  });
});

describe('fail-closed behaviour', () => {
  it('refuses a price when the page does not say which store it is for', () => {
    const anonymous = product.replace("'storeNum':'029',", '').replace('"branchCode": "029",', '');
    expect(anonymous).not.toContain("'storeNum'");
    expect(anonymous).not.toContain('"branchCode"');
    const result = parseProductPage(anonymous, ctx({ requestedStoreId: '101' }));
    expect(result.status).toBe('STORE_UNCONFIRMED');
    expect(result.price).toBeNull();
    expect(result.inStock).toBeNull();
  });

  it('treats an empty price element as hidden even when analytics still carry a price', () => {
    const hidden = product.replace(`<span id='pricing' content="359.99"></span>`, `<span id='pricing' content=""></span>See price at checkout`);
    expect(hidden).not.toBe(product);
    const result = parseProductPage(hidden, ctx());
    expect(result.status).toBe('PRICE_HIDDEN');
    expect(result.price).toBeNull();
  });

  it('warns when the price did not come from the on-page element', () => {
    const result = parseProductPage(product.replace(/<span id='pricing' content="359.99"><\/span>/, ''), ctx());
    expect(result.warnings.join(' ')).toContain('price element was missing');
  });
});

describe('parseProductPage on a live retail-store page', () => {
  const result = parseProductPage(live, ctx({ requestedStoreId: '205', url: null }));

  it('reads the store-specific price and stock wording', () => {
    expect(result.status).toBe('OK');
    expect(result.resolvedStoreId).toBe('205');
    expect(result.priceCents).toBe(31999);
    expect(result.priceSource).toBe('pricing-element');
    expect(result.originalPrice).toBe(449.99);
    expect(result.inStock).toBe(true);
    expect(result.stockText).toBe('25+ NEW IN STOCK');
    expect(result.sku).toBe('643718');
    expect(result.warnings).toEqual([]);
  });

  it('rejects the same page when another store was requested', () => {
    expect(parseProductPage(live, ctx({ requestedStoreId: '101' })).status).toBe('STORE_MISMATCH');
  });
});
