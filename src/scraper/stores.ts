export interface Store {
  /** Three-digit store number, zero padded. This is what `storeid=` and the store cookie use. */
  id: string;
  state: string;
  name: string;
}

/**
 * Micro Center retail stores, taken from the store picker on a product page.
 * The site adds stores over time, so an id that is missing here but is three
 * digits is still accepted by the scraper; this list is for the dropdown.
 */
export const STORES: readonly Store[] = [
  { id: '205', state: 'AZ', name: 'Phoenix' },
  { id: '195', state: 'CA', name: 'Santa Clara' },
  { id: '101', state: 'CA', name: 'Tustin' },
  { id: '181', state: 'CO', name: 'Denver' },
  { id: '185', state: 'FL', name: 'Miami' },
  { id: '065', state: 'GA', name: 'Duluth' },
  { id: '041', state: 'GA', name: 'Marietta' },
  { id: '151', state: 'IL', name: 'Chicago' },
  { id: '025', state: 'IL', name: 'Westmont' },
  { id: '165', state: 'IN', name: 'Indianapolis' },
  { id: '191', state: 'KS', name: 'Overland Park' },
  { id: '121', state: 'MA', name: 'Cambridge' },
  { id: '085', state: 'MD', name: 'Rockville' },
  { id: '125', state: 'MD', name: 'Parkville' },
  { id: '055', state: 'MI', name: 'Madison Heights' },
  { id: '045', state: 'MN', name: 'St. Louis Park' },
  { id: '095', state: 'MO', name: 'Brentwood' },
  { id: '175', state: 'NC', name: 'Charlotte' },
  { id: '075', state: 'NJ', name: 'North Jersey' },
  { id: '171', state: 'NY', name: 'Westbury' },
  { id: '115', state: 'NY', name: 'Brooklyn' },
  { id: '145', state: 'NY', name: 'Flushing' },
  { id: '105', state: 'NY', name: 'Yonkers' },
  { id: '141', state: 'OH', name: 'Columbus' },
  { id: '051', state: 'OH', name: 'Mayfield Heights' },
  { id: '071', state: 'OH', name: 'Sharonville' },
  { id: '061', state: 'PA', name: 'St. Davids' },
  { id: '155', state: 'TX', name: 'Houston' },
  { id: '131', state: 'TX', name: 'Dallas' },
  { id: '081', state: 'VA', name: 'Fairfax' },
];

/** Pseudo-store the site falls back to when no retail store is selected. */
export const WEB_STORE_ID = '029';

export function isValidStoreId(storeId: string): boolean {
  return /^\d{3}$/.test(storeId);
}

export function findStore(storeId: string): Store | undefined {
  return STORES.find((s) => s.id === storeId);
}

export function storeLabel(storeId: string): string {
  const store = findStore(storeId);
  if (store) return `${store.state} - ${store.name}`;
  return storeId === WEB_STORE_ID ? 'Shippable Items (web)' : `Store ${storeId}`;
}
