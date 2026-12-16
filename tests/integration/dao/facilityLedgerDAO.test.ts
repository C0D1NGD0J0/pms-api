/**
 * FacilityLedgerDAO Integration Tests
 *
 * Wallets are keyed by accountId (a lease's luid, or an owner wallet's id), so lease and
 * owner wallets on the same property must never mix balances, history or meter readings.
 */
import { Types } from 'mongoose';
import { clearTestDatabase } from '@tests/helpers';
import { FacilityLedgerEntry } from '@models/index';
import { FacilityLedgerDAO } from '@dao/facilityLedgerDAO';
import {
  FacilityAccountType,
  FacilityEntryType,
  FacilityCategory,
} from '@interfaces/facility.interface';

describe('FacilityLedgerDAO Integration Tests', () => {
  const CUID = 'LEDGER_DAO_CUID';
  const PROPERTY_ID = new Types.ObjectId();
  const LEASE_WALLET = 'LEASEWALLET1';
  const OWNER_WALLET = 'OWNERWALLET1';
  let facilityLedgerDAO: FacilityLedgerDAO;

  const leaseEntry = (overrides: Record<string, any> = {}) => ({
    cuid: CUID,
    propertyId: PROPERTY_ID,
    leaseId: new Types.ObjectId(),
    accountType: FacilityAccountType.LEASE,
    accountId: LEASE_WALLET,
    tenant: new Types.ObjectId(),
    type: FacilityEntryType.TOPUP,
    amountInCents: 10000,
    currency: 'NGN',
    description: 'Top-up',
    ...overrides,
  });

  const ownerEntry = (overrides: Record<string, any> = {}) => ({
    cuid: CUID,
    propertyId: PROPERTY_ID,
    unitId: new Types.ObjectId(),
    accountType: FacilityAccountType.OWNER,
    accountId: OWNER_WALLET,
    tenant: new Types.ObjectId(),
    type: FacilityEntryType.TOPUP,
    amountInCents: 20000,
    currency: 'NGN',
    description: 'Top-up',
    ...overrides,
  });

  const meterReading = (accountId: string, currentReading: number, usage: number) =>
    accountId === OWNER_WALLET
      ? ownerEntry({
          type: FacilityEntryType.CHARGE,
          category: FacilityCategory.WATER,
          itemKey: 'WTR',
          amountInCents: -usage * 100,
          meterReading: {
            previousReading: currentReading - usage,
            currentReading,
            usage,
            ratePerUnitInCents: 100,
            unitLabel: 'm3',
          },
        })
      : leaseEntry({
          type: FacilityEntryType.CHARGE,
          category: FacilityCategory.WATER,
          itemKey: 'WTR',
          amountInCents: -usage * 100,
          meterReading: {
            previousReading: currentReading - usage,
            currentReading,
            usage,
            ratePerUnitInCents: 100,
            unitLabel: 'm3',
          },
        });

  beforeAll(() => {
    facilityLedgerDAO = new FacilityLedgerDAO({ facilityLedgerEntryModel: FacilityLedgerEntry });
  });

  beforeEach(async () => {
    await clearTestDatabase();
  });

  describe('balances', () => {
    it('keeps lease and owner wallets on the same property separate', async () => {
      await FacilityLedgerEntry.create([
        leaseEntry(),
        leaseEntry({ type: FacilityEntryType.CHARGE, amountInCents: -2500 }),
        ownerEntry(),
        ownerEntry({ type: FacilityEntryType.CHARGE, amountInCents: -5000 }),
      ]);

      const balances = await facilityLedgerDAO.getBalancesForAccounts(CUID, [
        LEASE_WALLET,
        OWNER_WALLET,
      ]);

      expect(balances.get(LEASE_WALLET)).toBe(7500);
      expect(balances.get(OWNER_WALLET)).toBe(15000);
      await expect(facilityLedgerDAO.getBalance(CUID, OWNER_WALLET)).resolves.toBe(15000);
    });

    it('ignores soft-deleted rows and other clients', async () => {
      await FacilityLedgerEntry.create([
        ownerEntry(),
        ownerEntry({ amountInCents: 99999, deletedAt: new Date() }),
        ownerEntry({ cuid: 'OTHER_CUID', amountInCents: 55555 }),
      ]);

      await expect(facilityLedgerDAO.getBalance(CUID, OWNER_WALLET)).resolves.toBe(20000);
    });

    it('is zero for a wallet with no rows', async () => {
      await expect(facilityLedgerDAO.getBalance(CUID, 'EMPTYWALLET1')).resolves.toBe(0);
      await expect(facilityLedgerDAO.getBalancesForAccounts(CUID, [])).resolves.toEqual(new Map());
    });
  });

  describe('listForAccount', () => {
    it("returns only the wallet's own rows, newest first", async () => {
      await FacilityLedgerEntry.create(ownerEntry({ description: 'first' }));
      await FacilityLedgerEntry.create(leaseEntry({ description: 'lease row' }));
      await FacilityLedgerEntry.create(ownerEntry({ description: 'second' }));

      const { items } = await facilityLedgerDAO.listForAccount(CUID, OWNER_WALLET, { limit: 10 });

      expect(items.map((entry) => entry.description)).toEqual(['second', 'first']);
    });
  });

  describe('getCategoryTotals', () => {
    it('totals one wallet when given an accountId', async () => {
      await FacilityLedgerEntry.create([
        ownerEntry(),
        ownerEntry({
          type: FacilityEntryType.CHARGE,
          category: FacilityCategory.DIESEL,
          amountInCents: -4000,
        }),
        leaseEntry({
          type: FacilityEntryType.CHARGE,
          category: FacilityCategory.DIESEL,
          amountInCents: -9000,
        }),
      ]);

      const totals = await facilityLedgerDAO.getCategoryTotals(
        CUID,
        { accountId: OWNER_WALLET },
        {}
      );

      expect(totals).toEqual(
        expect.arrayContaining([
          { type: FacilityEntryType.TOPUP, category: null, amountInCents: 20000 },
          {
            type: FacilityEntryType.CHARGE,
            category: FacilityCategory.DIESEL,
            amountInCents: -4000,
          },
        ])
      );
      expect(totals).toHaveLength(2);
    });
  });

  describe('meter readings', () => {
    it('returns the latest reading per wallet', async () => {
      await FacilityLedgerEntry.create(meterReading(OWNER_WALLET, 100, 100));
      await FacilityLedgerEntry.create(meterReading(OWNER_WALLET, 130, 30));
      await FacilityLedgerEntry.create(meterReading(LEASE_WALLET, 50, 50));

      const latest = await facilityLedgerDAO.getLastMeterReadings(
        CUID,
        [OWNER_WALLET, LEASE_WALLET],
        'WTR'
      );

      expect(latest.get(OWNER_WALLET)?.meterReading?.currentReading).toBe(130);
      expect(latest.get(LEASE_WALLET)?.meterReading?.currentReading).toBe(50);
    });

    it("averages usage from the wallet's own readings only", async () => {
      await FacilityLedgerEntry.create(meterReading(OWNER_WALLET, 10, 10));
      await FacilityLedgerEntry.create(meterReading(OWNER_WALLET, 40, 30));
      await FacilityLedgerEntry.create(meterReading(LEASE_WALLET, 500, 500));

      await expect(facilityLedgerDAO.getAverageMeterUsage(CUID, OWNER_WALLET, 'WTR')).resolves.toBe(
        20
      );
    });
  });

  describe('unique indexes', () => {
    it('allows one refund per wallet', async () => {
      const refund = ownerEntry({ type: FacilityEntryType.REFUND, amountInCents: -100 });

      const [first] = await facilityLedgerDAO.insertEntriesOnce([refund]);
      const second = await facilityLedgerDAO.insertEntriesOnce([refund]);

      expect(first).toBeDefined();
      expect(second).toEqual([]);
    });

    it('charges a fixed item once per wallet per period, but separately per wallet', async () => {
      const periodStart = new Date('2026-01-01');
      const fixed = {
        type: FacilityEntryType.CHARGE,
        itemKey: 'SEC',
        amountInCents: -3000,
        periodStart,
      };

      await facilityLedgerDAO.insertEntriesOnce([leaseEntry(fixed), ownerEntry(fixed)]);
      const rerun = await facilityLedgerDAO.insertEntriesOnce([ownerEntry(fixed)]);

      expect(rerun).toEqual([]);
      await expect(FacilityLedgerEntry.countDocuments({ itemKey: 'SEC' })).resolves.toBe(2);
    });

    it('requires a leaseId only on lease wallets', async () => {
      await expect(FacilityLedgerEntry.create(ownerEntry())).resolves.toBeDefined();
      await expect(FacilityLedgerEntry.create(leaseEntry({ leaseId: undefined }))).rejects.toThrow(
        /leaseId/
      );
    });
  });
});
