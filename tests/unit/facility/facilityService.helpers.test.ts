/**
 * FacilityService — pure helpers (no DB)
 *
 * getPeriodStart, balanceStatus, getEffectiveItems and getTopUpAmountPerPeriod only read the
 * wallet/property objects they are given, so the service is built with empty dependencies.
 */
jest.mock('@di/index', () => ({ container: {} }));

import { Types } from 'mongoose';
import { FacilityService } from '@services/facility/facility.service';
import { IPropertyDocument, ILeaseDocument } from '@interfaces/index';
import {
  FacilityBillingFrequency,
  FacilityCategory,
  FacilityItemKind,
  IFacilityItem,
} from '@interfaces/facility.interface';

const service = new FacilityService({} as any);

// A lease's wallet account, built the way the service builds it from a real lease
const leaseWalletStarting = (startDate: Date, overrides: Record<string, any> = {}) =>
  service.leaseToAccount({
    luid: 'LUID1',
    cuid: 'CUID1',
    tenantId: new Types.ObjectId(),
    property: { id: new Types.ObjectId() },
    duration: { startDate },
    fees: { currency: 'NGN', facility: { enabled: true, overrides: [] } },
    ...overrides,
  } as unknown as ILeaseDocument);

const propertyWithItems = (items: IFacilityItem[]) =>
  ({
    facility: {
      billingFrequency: FacilityBillingFrequency.QUARTERLY,
      lowBalanceThresholdInCents: 0,
      items,
    },
  }) as unknown as IPropertyDocument;

// Local-time dates, matching the service's dayjs().startOf('day') behaviour
const localDate = (year: number, month: number, day: number, hour = 0) =>
  new Date(year, month - 1, day, hour);

const security: IFacilityItem = {
  key: 'sec',
  name: 'Security',
  category: FacilityCategory.SECURITY,
  kind: FacilityItemKind.FIXED,
  amountInCents: 30000,
};
const diesel: IFacilityItem = {
  key: 'dsl',
  name: 'Diesel',
  category: FacilityCategory.DIESEL,
  kind: FacilityItemKind.VARIABLE,
  amountInCents: 50000,
};
const water: IFacilityItem = {
  key: 'wtr',
  name: 'Borehole water',
  category: FacilityCategory.WATER,
  kind: FacilityItemKind.METERED,
  amountInCents: 10000,
  meter: { unitLabel: 'm3', ratePerUnitInCents: 250 },
};

describe('FacilityService.getPeriodStart', () => {
  const leaseStart = localDate(2026, 1, 15);

  it('should return null when the date is before the lease starts', () => {
    const lease = leaseWalletStarting(leaseStart);

    const result = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 1, 14, 23)
    );

    expect(result).toBeNull();
  });

  it('should return the lease start date on move-in day', () => {
    const lease = leaseWalletStarting(localDate(2026, 1, 15, 14));

    const result = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 1, 15, 9)
    );

    expect(result).toEqual(leaseStart);
  });

  it('should keep the first quarterly period until the day before the 3-month boundary', () => {
    const lease = leaseWalletStarting(leaseStart);

    const result = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 4, 14)
    );

    expect(result).toEqual(leaseStart);
  });

  it('should start the second quarterly period exactly 3 months after lease start', () => {
    const lease = leaseWalletStarting(leaseStart);

    const result = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 4, 15)
    );

    expect(result).toEqual(localDate(2026, 4, 15));
  });

  it('should count quarterly periods across a year boundary', () => {
    const lease = leaseWalletStarting(leaseStart);

    const result = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2027, 2, 1)
    );

    // 15 Jan 2026 + 12 months = 15 Jan 2027 (5th period)
    expect(result).toEqual(localDate(2027, 1, 15));
  });

  it('should keep the first annual period until the anniversary', () => {
    const lease = leaseWalletStarting(leaseStart);

    const dayBefore = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.ANNUAL,
      localDate(2027, 1, 14)
    );
    const anniversary = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.ANNUAL,
      localDate(2027, 1, 15)
    );

    expect(dayBefore).toEqual(leaseStart);
    expect(anniversary).toEqual(localDate(2027, 1, 15));
  });

  it('should clamp a month-end lease start to the shorter month and recover afterwards', () => {
    const lease = leaseWalletStarting(localDate(2026, 1, 31));

    const april29 = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 4, 29)
    );
    const april30 = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 4, 30)
    );
    const july31 = service.getPeriodStart(
      lease,
      FacilityBillingFrequency.QUARTERLY,
      localDate(2026, 7, 31)
    );

    expect(april29).toEqual(localDate(2026, 1, 31));
    expect(april30).toEqual(localDate(2026, 4, 30));
    expect(july31).toEqual(localDate(2026, 7, 31));
  });

  it('should return the same period start for every day inside the period (idempotent cron key)', () => {
    const lease = leaseWalletStarting(leaseStart);

    const starts = [localDate(2026, 5, 1), localDate(2026, 6, 30), localDate(2026, 7, 14)].map(
      (day) => service.getPeriodStart(lease, FacilityBillingFrequency.QUARTERLY, day)!.getTime()
    );

    expect(new Set(starts).size).toBe(1);
    expect(starts[0]).toBe(localDate(2026, 4, 15).getTime());
  });
});

describe('FacilityService.balanceStatus', () => {
  it('should be owing when the balance is negative', () => {
    expect(service.balanceStatus(-1, 5000)).toBe('owing');
  });

  it('should be low when the balance equals the threshold', () => {
    expect(service.balanceStatus(5000, 5000)).toBe('low');
  });

  it('should be low when the balance is zero and the threshold is zero', () => {
    expect(service.balanceStatus(0, 0)).toBe('low');
  });

  it('should be healthy when the balance is one cent above the threshold', () => {
    expect(service.balanceStatus(5001, 5000)).toBe('healthy');
  });
});

describe('FacilityService.getEffectiveItems', () => {
  it('should return the property items unchanged when the lease has no overrides', () => {
    const property = propertyWithItems([security, diesel]);
    const lease = leaseWalletStarting(new Date());

    const items = service.getEffectiveItems(property, lease);

    expect(items).toEqual([security, diesel]);
  });

  it('should apply lease amount overrides by item key', () => {
    const property = propertyWithItems([security, diesel]);
    const lease = leaseWalletStarting(new Date(), {
      fees: {
        currency: 'NGN',
        facility: { enabled: true, overrides: [{ itemKey: 'dsl', amountInCents: 80000 }] },
      },
    });

    const items = service.getEffectiveItems(property, lease);

    expect(items.find((item) => item.key === 'dsl')!.amountInCents).toBe(80000);
    expect(items.find((item) => item.key === 'sec')!.amountInCents).toBe(30000);
  });

  it('should honour an override of zero', () => {
    const property = propertyWithItems([security]);
    const lease = leaseWalletStarting(new Date(), {
      fees: {
        currency: 'NGN',
        facility: { enabled: true, overrides: [{ itemKey: 'sec', amountInCents: 0 }] },
      },
    });

    const [item] = service.getEffectiveItems(property, lease);

    expect(item.amountInCents).toBe(0);
  });

  it('should ignore overrides for item keys the property no longer has', () => {
    const property = propertyWithItems([security]);
    const lease = leaseWalletStarting(new Date(), {
      fees: {
        currency: 'NGN',
        facility: { enabled: true, overrides: [{ itemKey: 'gone', amountInCents: 999 }] },
      },
    });

    const items = service.getEffectiveItems(property, lease);

    expect(items).toEqual([security]);
  });

  it('should copy the meter settings onto metered items only', () => {
    const property = propertyWithItems([water, security]);
    const lease = leaseWalletStarting(new Date());

    const [meteredItem, fixedItem] = service.getEffectiveItems(property, lease);

    expect(meteredItem.meter).toEqual({ unitLabel: 'm3', ratePerUnitInCents: 250 });
    expect(meteredItem.meter).not.toBe(water.meter);
    expect(fixedItem).not.toHaveProperty('meter');
  });

  it('should return an empty list when the property has no facility settings', () => {
    const lease = leaseWalletStarting(new Date(), { fees: { currency: 'NGN' } });

    const items = service.getEffectiveItems({} as IPropertyDocument, lease);

    expect(items).toEqual([]);
  });
});

describe('FacilityService.getTopUpAmountPerPeriod', () => {
  it('should sum every item amount (fixed, variable and metered)', () => {
    const property = propertyWithItems([security, diesel, water]);
    const lease = leaseWalletStarting(new Date());

    expect(service.getTopUpAmountPerPeriod(property, lease)).toBe(30000 + 50000 + 10000);
  });

  it('should use overridden amounts in the total', () => {
    const property = propertyWithItems([security, diesel]);
    const lease = leaseWalletStarting(new Date(), {
      fees: {
        currency: 'NGN',
        facility: { enabled: true, overrides: [{ itemKey: 'sec', amountInCents: 45000 }] },
      },
    });

    expect(service.getTopUpAmountPerPeriod(property, lease)).toBe(45000 + 50000);
  });

  it('should be zero when the property has no items', () => {
    expect(
      service.getTopUpAmountPerPeriod(propertyWithItems([]), leaseWalletStarting(new Date()))
    ).toBe(0);
  });
});

describe('summariseTotals', () => {
  it('holds every entry, refunds and adjustments included', () => {
    const totals = (service as any).summariseTotals([
      { type: 'topup', category: null, amountInCents: 60000 },
      { type: 'charge', category: 'cleaning', amountInCents: -30000 },
      { type: 'adjustment', category: null, amountInCents: -2500 },
      { type: 'refund', category: null, amountInCents: -16800 },
    ]);

    expect(totals.toppedUpInCents).toBe(60000);
    expect(totals.spentInCents).toBe(30000);
    expect(totals.heldInCents).toBe(10700);
  });
});
