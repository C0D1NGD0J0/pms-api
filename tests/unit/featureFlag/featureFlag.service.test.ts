import { envVariables } from '@shared/config';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';

describe('FeatureFlagService', () => {
  const service = new FeatureFlagService();
  const original = { ...envVariables.FEATURES };

  afterEach(() => {
    Object.assign(envVariables.FEATURES, original);
  });

  it('handles every flag in the enum (no unhandled-flag error)', () => {
    for (const flag of Object.values(FeatureFlag)) {
      expect(() => service.isEnabled(flag)).not.toThrow();
    }
  });

  describe('AI_METER_READING', () => {
    it.each([
      [true, true, true],
      [true, false, false],
      [false, true, false],
      [false, false, false],
    ])('AI_ENABLED=%s and AI_METER_READING_ENABLED=%s → %s', (ai, meter, expected) => {
      envVariables.FEATURES.AI_ENABLED = ai;
      envVariables.FEATURES.AI_METER_READING_ENABLED = meter;
      expect(service.isEnabled(FeatureFlag.AI_METER_READING)).toBe(expected);
    });
  });

  it('turns FACILITY_WALLET on and off with its own switch only', () => {
    envVariables.FEATURES.AI_ENABLED = false;
    envVariables.FEATURES.FACILITY_WALLET_ENABLED = true;
    expect(service.isEnabled(FeatureFlag.FACILITY_WALLET)).toBe(true);
    envVariables.FEATURES.FACILITY_WALLET_ENABLED = false;
    expect(service.isEnabled(FeatureFlag.FACILITY_WALLET)).toBe(false);
  });
});
