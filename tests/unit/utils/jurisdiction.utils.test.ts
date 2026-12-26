import { normalizeStateToCode, resolveProvinceCode } from '@utils/jurisdiction.utils';

describe('normalizeStateToCode', () => {
  it('maps full province names to codes', () => {
    expect(normalizeStateToCode('Ontario')).toBe('ON');
    expect(normalizeStateToCode('British Columbia')).toBe('BC');
    expect(normalizeStateToCode('Quebec')).toBe('QC');
  });

  it('is case-insensitive and trims whitespace', () => {
    expect(normalizeStateToCode('  ontario ')).toBe('ON');
    expect(normalizeStateToCode('ON')).toBe('ON');
    expect(normalizeStateToCode('bc')).toBe('BC');
  });

  it('returns null for unknown, empty, or nullish input', () => {
    expect(normalizeStateToCode('Texas')).toBeNull();
    expect(normalizeStateToCode('')).toBeNull();
    expect(normalizeStateToCode('   ')).toBeNull();
    expect(normalizeStateToCode(undefined)).toBeNull();
    expect(normalizeStateToCode(null)).toBeNull();
  });
});

describe('resolveProvinceCode', () => {
  it('uses the state field when it is a known province', () => {
    expect(resolveProvinceCode({ state: 'Ontario', country: 'Canada' })).toBe('ON');
  });

  it('falls back to the province in the full address', () => {
    const fullAddress = '100 King St W, Toronto, ON M5X 1A9, Canada';
    expect(resolveProvinceCode({ state: '', country: 'Canada', fullAddress })).toBe('ON');
    expect(resolveProvinceCode({ state: 'Onterio', fullAddress })).toBe('ON');
    expect(resolveProvinceCode(fullAddress)).toBe('ON');
  });

  it('takes the last province named, not a street named after one', () => {
    expect(resolveProvinceCode({ fullAddress: '12 Alberta St, Vancouver, BC V5Y 3L9' })).toBe('BC');
  });

  it('ignores lowercase words that look like codes', () => {
    expect(resolveProvinceCode({ fullAddress: '5 Main St on the corner, Calgary' })).toBeNull();
  });

  it('trusts the state when the country is not set', () => {
    expect(resolveProvinceCode({ state: 'ON' })).toBe('ON');
  });

  it('returns null outside Canada or when no province is found', () => {
    expect(resolveProvinceCode({ state: 'ON', country: 'United States' })).toBeNull();
    expect(resolveProvinceCode({ state: '', fullAddress: '1 Somewhere Rd' })).toBeNull();
    expect(resolveProvinceCode(null)).toBeNull();
  });
});
