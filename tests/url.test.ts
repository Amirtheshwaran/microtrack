import { describe, expect, it } from 'vitest';
import { InvalidInputError, normalizeProductUrl } from '../src/scraper/url';

describe('normalizeProductUrl', () => {
  it('pins the store and drops other query parameters', () => {
    const out = normalizeProductUrl('https://www.microcenter.com/product/674503/amd-ryzen-7-7800x3d?storeid=029&utm_source=x#reviews', '101');
    expect(out.url).toBe('https://www.microcenter.com/product/674503/amd-ryzen-7-7800x3d?storeid=101');
    expect(out.productId).toBe('674503');
  });

  it('accepts links without a scheme, www or slug', () => {
    expect(normalizeProductUrl('  microcenter.com/product/674503  ', '025').url).toBe('https://www.microcenter.com/product/674503?storeid=025');
    expect(normalizeProductUrl('http://www.microcenter.com/product/1/a-b', '101').url).toMatch(/^https:/);
  });

  it('rejects anything that is not a Micro Center product page', () => {
    const bad = [
      '',
      'not a url at all',
      'https://example.com/product/674503/x',
      'https://microcenter.com.evil.example/product/674503/x',
      'https://evil@www.microcenter.com/product/674503/x',
      'https://www.microcenter.com:8443/product/674503/x',
      'https://www.microcenter.com/search/search_results.aspx?Ntt=cpu',
      'https://www.microcenter.com/product/abc/x',
      'file:///C:/Windows/win.ini',
      'javascript://www.microcenter.com/product/1',
    ];
    for (const input of bad) expect(() => normalizeProductUrl(input, '101'), input).toThrow(InvalidInputError);
  });

  it('rejects malformed store ids', () => {
    for (const store of ['', '1', '1010', 'abc', '10a']) {
      expect(() => normalizeProductUrl('https://www.microcenter.com/product/1/x', store), store).toThrow(InvalidInputError);
    }
  });
});

describe('product id normalization', () => {
  it('strips zero padding so the id matches what the page reports', () => {
    const out = normalizeProductUrl('https://www.microcenter.com/product/0674503/x', '101');
    expect(out.productId).toBe('674503');
    expect(out.url).toBe('https://www.microcenter.com/product/674503/x?storeid=101');
  });
  it('rejects absurdly long ids', () => {
    expect(() => normalizeProductUrl('https://www.microcenter.com/product/12345678901234567890/x', '101')).toThrow(InvalidInputError);
  });
});
