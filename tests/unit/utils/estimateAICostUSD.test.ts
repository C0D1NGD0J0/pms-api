import { estimateAICostUSD } from '@utils/helpers';

describe('estimateAICostUSD', () => {
  it('prices a dated Haiku 4.5 model ID at $1 in / $5 out per million tokens', () => {
    expect(estimateAICostUSD('claude-haiku-4-5-20251001', 1_000_000, 1_000_000)).toBe(6);
  });

  it('prices Sonnet 4.6 at $3 in / $15 out per million tokens', () => {
    expect(estimateAICostUSD('claude-sonnet-4-6', 1_000_000, 1_000_000)).toBe(18);
  });

  it('prices Opus 5.5 at $4 in / $20 out per million tokens', () => {
    expect(estimateAICostUSD('claude-opus-5-5', 1_000_000, 1_000_000)).toBe(24);
  });

  it('does not confuse Opus 5 with Opus 5.5', () => {
    expect(estimateAICostUSD('claude-opus-5', 1_000_000, 0)).toBe(5);
    expect(estimateAICostUSD('claude-opus-5-5', 1_000_000, 0)).toBe(4);
  });

  it('uses the high fallback price for an unknown model', () => {
    expect(estimateAICostUSD('some-new-model', 1_000_000, 1_000_000)).toBe(30);
  });

  it('scales with token counts', () => {
    expect(estimateAICostUSD('claude-haiku-4-5-20251001', 1200, 350)).toBeCloseTo(0.00295, 8);
  });
});
