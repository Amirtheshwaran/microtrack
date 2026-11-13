import { isValidStoreId } from './stores';

const ALLOWED_HOSTS = new Set(['microcenter.com', 'www.microcenter.com']);

export interface NormalizedProductUrl {
  /** Canonical https URL with only the `storeid` query parameter. */
  url: string;
  productId: string;
}

export class InvalidInputError extends Error {}

/**
 * Validates a pasted product link and pins it to one store.
 *
 * Only real Micro Center product pages are accepted, so a typo or a pasted
 * link to some other site can never be opened by the scraper. Any tracking
 * query parameters are dropped and `storeid` is set to the requested store.
 */
export function normalizeProductUrl(input: string, storeId: string): NormalizedProductUrl {
  if (!isValidStoreId(storeId)) {
    throw new InvalidInputError(`Store id must be three digits (for example "101"), got "${storeId}".`);
  }

  let raw = (input ?? '').trim();
  if (!raw) throw new InvalidInputError('Product URL is empty.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new InvalidInputError(`Not a valid URL: "${input}".`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new InvalidInputError('Product URL must be an http(s) link.');
  }
  if (parsed.username || parsed.password || parsed.port) {
    throw new InvalidInputError('Product URL must be a plain microcenter.com link.');
  }
  if (!ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new InvalidInputError(`Only microcenter.com product links are supported, got "${parsed.hostname}".`);
  }

  const match = /^\/product\/(\d{1,12})(\/[^?#]*)?$/i.exec(parsed.pathname);
  if (!match || !match[1]) {
    throw new InvalidInputError(
      'That is not a product page link. It should look like https://www.microcenter.com/product/123456/product-name.',
    );
  }

  // The site sometimes zero-pads ids ("0674503"); the page itself reports them unpadded.
  const productId = match[1].replace(/^0+(?=\d)/, '');
  const slug = match[2] ?? '';
  const url = `https://www.microcenter.com/product/${productId}${slug}?storeid=${storeId}`;
  return { url, productId };
}
