import { FacilityValidations } from '@shared/validations/FacilityValidation';

// Wallet ids come from the summary/sheet rows: a lease's luid or an owner wallet's id
const WALLET_ID = 'Q7MNXK2PL9RT';
const ITEM_KEY = 'DSL000000001';

describe('FacilityValidations — charges and readings target a wallet by accountId', () => {
  it('accepts unit charges keyed by accountId', () => {
    const result = FacilityValidations.unitCharges.safeParse({
      itemKey: ITEM_KEY,
      description: 'Diesel purchase',
      charges: [{ accountId: WALLET_ID, amountInCents: 5000 }],
    });

    expect(result.success).toBe(true);
  });

  it('rejects unit charges that still send luid instead of accountId', () => {
    const result = FacilityValidations.unitCharges.safeParse({
      itemKey: ITEM_KEY,
      description: 'Diesel purchase',
      charges: [{ luid: WALLET_ID, amountInCents: 5000 }],
    });

    expect(result.success).toBe(false);
  });

  it('accepts meter readings keyed by accountId', () => {
    const result = FacilityValidations.meterReadings.safeParse({
      itemKey: ITEM_KEY,
      readings: [{ accountId: WALLET_ID, currentReading: 120 }],
    });

    expect(result.success).toBe(true);
  });

  it('accepts a meter scan keyed by accountId', () => {
    const result = FacilityValidations.meterScan.safeParse({
      accountId: WALLET_ID,
      itemKey: ITEM_KEY,
    });

    expect(result.success).toBe(true);
  });
});

describe('FacilityValidations.ownerBilling', () => {
  it('accepts switching billing on with overrides, a payment method and instructions', () => {
    const result = FacilityValidations.ownerBilling.safeParse({
      enabled: true,
      overrides: [{ itemKey: ITEM_KEY, amountInCents: 0 }],
      acceptedPaymentMethod: 'bank-transfer',
      paymentInstructions: 'GTBank 0123456789 · Sunrise Mgt Ltd',
    });

    expect(result.success).toBe(true);
  });

  it('accepts switching billing off on its own', () => {
    expect(FacilityValidations.ownerBilling.safeParse({ enabled: false }).success).toBe(true);
  });

  it('requires the enabled flag', () => {
    expect(FacilityValidations.ownerBilling.safeParse({}).success).toBe(false);
  });

  it('rejects an unknown payment method', () => {
    const result = FacilityValidations.ownerBilling.safeParse({
      enabled: true,
      acceptedPaymentMethod: 'crypto',
    });

    expect(result.success).toBe(false);
  });

  it('rejects a negative override amount', () => {
    const result = FacilityValidations.ownerBilling.safeParse({
      enabled: true,
      overrides: [{ itemKey: ITEM_KEY, amountInCents: -1 }],
    });

    expect(result.success).toBe(false);
  });

  it('rejects payment instructions over 1000 characters', () => {
    const result = FacilityValidations.ownerBilling.safeParse({
      enabled: true,
      paymentInstructions: 'x'.repeat(1001),
    });

    expect(result.success).toBe(false);
  });
});
