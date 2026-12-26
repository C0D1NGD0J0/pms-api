/**
 * Normalize a free-text `address.state` value into a Canadian province/territory
 * code (ISO 3166-2 style, e.g. "ON"). Handles full names and 2-letter codes,
 * case-insensitively. Returns null for empty or unrecognized input.
 *
 * Used to look up jurisdiction rules from `jurisdictionRulesConfig`.
 */
const STATE_NAME_TO_CODE: Record<string, string> = {
  ontario: 'ON',
  on: 'ON',
  'british columbia': 'BC',
  bc: 'BC',
  alberta: 'AB',
  ab: 'AB',
  quebec: 'QC',
  québec: 'QC',
  qc: 'QC',
  manitoba: 'MB',
  mb: 'MB',
  saskatchewan: 'SK',
  sk: 'SK',
  'nova scotia': 'NS',
  ns: 'NS',
  'new brunswick': 'NB',
  nb: 'NB',
  'prince edward island': 'PE',
  pe: 'PE',
  'newfoundland and labrador': 'NL',
  newfoundland: 'NL',
  nl: 'NL',
  'northwest territories': 'NT',
  nt: 'NT',
  nunavut: 'NU',
  nu: 'NU',
  yukon: 'YT',
  yt: 'YT',
};

export function normalizeStateToCode(state?: string | null): string | null {
  if (!state || typeof state !== 'string') return null;
  const key = state.trim().toLowerCase();
  if (!key) return null;
  return STATE_NAME_TO_CODE[key] ?? null;
}

const CANADA_COUNTRY_VALUES = ['canada', 'ca'];

/**
 * The province of a property address: its `state` field, or else the province named in the full
 * address text (e.g. ", ON M5V 2T6"). Null outside Canada or when no province can be found.
 * A plain string is read as the full address.
 */
export function resolveProvinceCode(
  address?:
    | { state?: string | null; country?: string | null; fullAddress?: string | null }
    | string
    | null
): string | null {
  if (!address) return null;
  if (typeof address === 'string') return findProvinceInText(address);
  const country = address.country?.trim().toLowerCase();
  if (country && !CANADA_COUNTRY_VALUES.includes(country)) return null;
  return normalizeStateToCode(address.state) ?? findProvinceInText(address.fullAddress);
}

// 2-letter codes must be uppercase, so words like "on" don't count
const PROVINCE_PATTERNS = Object.entries(STATE_NAME_TO_CODE).map(([name, code]) => ({
  code,
  pattern:
    name.length === 2
      ? new RegExp(`\\b${name.toUpperCase()}\\b`, 'g')
      : new RegExp(`\\b${name}\\b`, 'gi'),
}));

// The last province named wins, since streets can be named after one ("Alberta St, Vancouver, BC")
function findProvinceInText(text?: string | null): string | null {
  if (!text || typeof text !== 'string') return null;
  let found: { code: string; index: number } | null = null;
  for (const { code, pattern } of PROVINCE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      if (!found || match.index > found.index) found = { code, index: match.index };
    }
  }
  return found?.code ?? null;
}
