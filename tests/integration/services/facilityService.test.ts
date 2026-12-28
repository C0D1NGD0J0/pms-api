/**
 * FacilityService — prepaid facility wallet (integration)
 *
 * Real DAOs + mongodb-memory-server. Only the SSE broadcaster, the notification service, the
 * event emitter and the feature-flag switch are stubbed — they sit outside the ledger logic.
 */
import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { faker } from '@faker-js/faker';
import { ROLES } from '@shared/constants/roles.constants';
import { FacilityService } from '@services/facility/facility.service';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors';
import { ExpensePaymentMethod, ExpenseCategory } from '@interfaces/expense.interface';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';
import { IPropertyDocument, ILeaseDocument, LeaseStatus, EventTypes } from '@interfaces/index';
import { IPaymentGatewayProvider, ISubscriptionStatus } from '@interfaces/subscription.interface';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  FacilityLedgerEntry,
  PropertyUnit,
  Subscription,
  Property,
  Expense,
  Payment,
  Profile,
  Client,
  Lease,
  User,
} from '@models/index';
import {
  FacilityBillingFrequency,
  FacilityAccountType,
  FacilityEntryType,
  FacilityCategory,
  FacilityItemKind,
} from '@interfaces/facility.interface';
import {
  FacilityLedgerDAO,
  PropertyUnitDAO,
  SubscriptionDAO,
  PropertyDAO,
  ExpenseDAO,
  ProfileDAO,
  PaymentDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';

import {
  createTestPropertyUnit,
  createTestTenantUser,
  createTestProperty,
  clearTestDatabase,
  createTestProfile,
  createTestLease,
  createTestUser,
} from '../../helpers';

const CUID = 'FAC_INT_CUID';
const CLIENT_ID = new Types.ObjectId();
// The acting staff member is never one of the tenants, so preventTenantConflict stays quiet
const MANAGER_ID = new Types.ObjectId().toString();
const STAFF_READER = { role: ROLES.STAFF, sub: MANAGER_ID };
const THRESHOLD = 15000;

const ITEM = {
  security: 'sec',
  cleaning: 'cln',
  diesel: 'dsl',
  water: 'wtr',
};

const facilitySettings = {
  billingFrequency: FacilityBillingFrequency.QUARTERLY,
  lowBalanceThresholdInCents: THRESHOLD,
  items: [
    {
      key: ITEM.security,
      name: 'Security',
      category: FacilityCategory.SECURITY,
      kind: FacilityItemKind.FIXED,
      amountInCents: 30000,
    },
    {
      key: ITEM.cleaning,
      name: 'Cleaning',
      category: FacilityCategory.CLEANING,
      kind: FacilityItemKind.FIXED,
      amountInCents: 20000,
    },
    {
      key: ITEM.diesel,
      name: 'Diesel',
      category: FacilityCategory.DIESEL,
      kind: FacilityItemKind.VARIABLE,
      amountInCents: 50000,
    },
    {
      key: ITEM.water,
      name: 'Borehole water',
      category: FacilityCategory.WATER,
      kind: FacilityItemKind.METERED,
      amountInCents: 10000,
      meter: { unitLabel: 'm3', ratePerUnitInCents: 333 },
    },
  ],
};

describe('FacilityService (integration)', () => {
  const notificationService = { createNotification: jest.fn() };
  const sseService = { broadcastToClient: jest.fn(), sendToUser: jest.fn() };
  const featureFlagService = { isEnabled: jest.fn() };
  const emitterService = { on: jest.fn(), emit: jest.fn(), off: jest.fn() };

  const facilityLedgerDAO = new FacilityLedgerDAO({
    facilityLedgerEntryModel: FacilityLedgerEntry,
  });
  const propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
  const propertyDAO = new PropertyDAO({ propertyModel: Property, propertyUnitDAO });
  const profileDAO = new ProfileDAO({ profileModel: Profile });
  const paymentDAO = new PaymentDAO({ paymentModel: Payment });
  const leaseDAO = new LeaseDAO({ leaseModel: Lease });
  const expenseDAO = new ExpenseDAO({ expenseModel: Expense });
  const subscriptionDAO = new SubscriptionDAO();
  // Reads what SubscriptionService.getSubscriptionEntitlements does: the client's subscription
  // record, its plan's features, and the platform flag that switches the wallet off
  const subscriptionService = {
    getSubscriptionEntitlements: async (cuid: string) => {
      const subscription = await subscriptionDAO.findFirst({ cuid });
      if (!subscription) return { success: false, data: null };
      const entitlements = { ...subscriptionPlanConfig.getConfig(subscription.planName).features };
      if (!featureFlagService.isEnabled()) entitlements.facilityWallet = false;
      return { success: true, data: { entitlements } };
    },
  } as any;
  const clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
  const userDAO = new UserDAO({ userModel: User });
  const authCache = { invalidateCurrentUser: jest.fn() };
  const s3Service = {
    signFileUrls: jest.fn(async (items: any[]) =>
      items.map((item) => Object.assign(item, { url: `https://signed/${item.key}` }))
    ),
  };
  const meterReadingAIService = { isEnabled: jest.fn(), extractReading: jest.fn() };

  let service: FacilityService;
  let property: IPropertyDocument;

  interface TenantFixture {
    profileId: Types.ObjectId;
    userId: Types.ObjectId;
    lease: ILeaseDocument;
    uid: string;
  }

  const createSubscription = (planName: 'growth' | 'portfolio' | 'enterprise') =>
    Subscription.create({
      cuid: CUID,
      client: CLIENT_ID,
      planName,
      status: ISubscriptionStatus.ACTIVE,
      billing: {
        customerId: 'cus_test',
        subscriberId: 'sub_test',
        provider: IPaymentGatewayProvider.STRIPE,
        planId: `price_${planName}`,
      },
      totalMonthlyPrice: 9900,
      startDate: new Date(),
      endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

  const createFacilityProperty = async () => {
    const created = await createTestProperty(CUID, CLIENT_ID);
    // A real, connected manager: wallet alerts only go to people who can open the wallet
    const manager = await createTestUser(CUID, {
      roles: [ROLES.MANAGER],
      email: faker.internet.email().toLowerCase(),
    });
    await Property.updateOne(
      { _id: created._id },
      { $set: { facility: facilitySettings, managedBy: manager._id } }
    );
    return (await Property.findById(created._id))!;
  };

  /**
   * Leases must be approved, signed and documented before Mongoose lets them be ACTIVE, so they
   * are created as drafts by the shared factory and then switched on with a raw update.
   */
  const createTenantWithLease = async (
    forProperty: IPropertyDocument,
    options: {
      enabled?: boolean;
      overrides?: { itemKey: string; amountInCents: number }[];
      startDate?: Date;
      status?: LeaseStatus;
    } = {}
  ): Promise<TenantFixture> => {
    const user = await createTestTenantUser(CUID);
    const profile = await createTestProfile(user._id, CLIENT_ID, { type: 'tenant' });
    const draft = await createTestLease(forProperty._id, user._id, CUID, {
      startDate: options.startDate ?? new Date('2026-01-15T00:00:00'),
      endDate: new Date('2028-01-14T00:00:00'),
    });
    await Lease.collection.updateOne(
      { _id: draft._id },
      {
        $set: {
          status: options.status ?? LeaseStatus.ACTIVE,
          'fees.currency': 'USD',
          'fees.facility': {
            enabled: options.enabled ?? true,
            overrides: options.overrides ?? [],
          },
        },
      }
    );
    const lease = (await Lease.findById(draft._id))!;
    return { userId: user._id, uid: user.uid, profileId: profile._id as Types.ObjectId, lease };
  };

  const createTopUpPayment = (tenant: TenantFixture, overrides: Record<string, any> = {}) =>
    Payment.create({
      cuid: CUID,
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      status: PaymentRecordStatus.PAID,
      baseAmount: 100000,
      currency: 'USD',
      tenant: tenant.profileId,
      lease: tenant.lease._id,
      dueDate: new Date(),
      paidAt: new Date(),
      ...overrides,
    });

  const fundWallet = async (tenant: TenantFixture, amountInCents: number) => {
    const payment = await createTopUpPayment(tenant, { baseAmount: amountInCents });
    await service.creditTopUp(payment);
    return payment;
  };

  const endLease = (tenant: TenantFixture, status = LeaseStatus.TERMINATED) =>
    Lease.collection.updateOne({ _id: tenant.lease._id }, { $set: { status } });

  const createExpense = (propertyId: Types.ObjectId, overrides: Record<string, any> = {}) =>
    Expense.create({
      cuid: CUID,
      propertyId,
      amount: 40000,
      currency: 'USD',
      category: ExpenseCategory.REPAIRS_MAINTENANCE,
      date: new Date(),
      description: 'Generator diesel',
      paymentMethod: ExpensePaymentMethod.CASH,
      createdBy: new Types.ObjectId(MANAGER_ID),
      ...overrides,
    });

  const liveEntries = (lease: ILeaseDocument) =>
    FacilityLedgerEntry.find({ accountId: lease.luid, deletedAt: null }).lean();

  const balanceOf = (lease: ILeaseDocument) => facilityLedgerDAO.getBalance(CUID, lease.luid);

  const chargeDiesel = (charges: { accountId: string; amountInCents: number }[]) =>
    service.chargeUnits(
      CUID,
      property.pid,
      { itemKey: ITEM.diesel, description: 'Diesel purchase', charges },
      MANAGER_ID
    );

  const alertsSentTo = (userId: Types.ObjectId) =>
    notificationService.createNotification.mock.calls
      .map((call: any[]) => call[2])
      .filter((payload: any) => payload.recipient === userId.toString())
      .map((payload: any) => payload.metadata.facilityAlert);

  beforeAll(async () => {
    // The ledger's partial unique indexes are what make credits/charges idempotent
    await FacilityLedgerEntry.init();
  });

  beforeEach(async () => {
    await clearTestDatabase();
    jest.clearAllMocks();
    featureFlagService.isEnabled.mockReturnValue(true);
    notificationService.createNotification.mockResolvedValue({ success: true });
    sseService.broadcastToClient.mockResolvedValue(undefined);
    sseService.sendToUser.mockResolvedValue(undefined);

    await createSubscription('portfolio');
    property = await createFacilityProperty();

    service = new FacilityService({
      notificationService,
      facilityLedgerDAO,
      emitterService,
      subscriptionService,
      propertyDAO,
      propertyUnitDAO,
      profileDAO,
      paymentDAO,
      expenseDAO,
      sseService,
      leaseDAO,
      clientDAO,
      userDAO,
      authCache,
      s3Service,
      meterReadingAIService,
    } as any);
  });

  // ── Availability ───────────────────────────────────────────────────────────

  describe('isAvailableForClient', () => {
    it('should be true for a portfolio plan with the flag on', async () => {
      await expect(service.isAvailableForClient(CUID)).resolves.toBe(true);
    });

    it('should be false when the plan is growth', async () => {
      await Subscription.updateOne({ cuid: CUID }, { $set: { planName: 'growth' } });

      await expect(service.isAvailableForClient(CUID)).resolves.toBe(false);
    });

    it('should be false when the platform flag is off', async () => {
      featureFlagService.isEnabled.mockReturnValue(false);

      await expect(service.isAvailableForClient(CUID)).resolves.toBe(false);
    });

    it('should be false when the client has no subscription', async () => {
      await expect(service.isAvailableForClient('NO_SUB_CUID')).resolves.toBe(false);
    });
  });

  // ── Property settings ──────────────────────────────────────────────────────

  describe('updatePropertySettings', () => {
    const withoutKeys = () => facilitySettings.items.map(({ key: _key, ...rest }) => rest) as any[];

    it('should keep existing keys, mint keys for new items and notify enrolled tenants', async () => {
      const tenant = await createTenantWithLease(property);
      await createTenantWithLease(property, { enabled: false });

      const result = await service.updatePropertySettings(CUID, property.pid, {
        billingFrequency: FacilityBillingFrequency.ANNUAL,
        lowBalanceThresholdInCents: 5000,
        items: [
          { ...facilitySettings.items[0], amountInCents: 35000 },
          {
            name: 'Waste',
            category: FacilityCategory.WASTE,
            kind: FacilityItemKind.FIXED,
            amountInCents: 4000,
          },
        ],
      });

      expect(result.items[0]).toMatchObject({ key: ITEM.security, amountInCents: 35000 });
      expect(result.items[1].key).toEqual(expect.any(String));
      expect(result.items[1].key).not.toBe(ITEM.security);
      const stored = (await Property.findById(property._id).lean())!;
      expect(stored.facility!.billingFrequency).toBe(FacilityBillingFrequency.ANNUAL);
      expect(stored.facility!.items.map((item) => item.key)).toEqual(
        result.items.map((item) => item.key)
      );
      const recipients = notificationService.createNotification.mock.calls.map(
        (call: any[]) => call[2].recipient
      );
      expect(recipients).toEqual([tenant.userId.toString()]);
    });

    it('should reject an item key the property does not have', async () => {
      await expect(
        service.updatePropertySettings(CUID, property.pid, {
          billingFrequency: FacilityBillingFrequency.QUARTERLY,
          lowBalanceThresholdInCents: 0,
          items: [{ ...withoutKeys()[0], key: 'forged-key' }],
        })
      ).rejects.toThrow(/itemNotFound|not found/i);
      const stored = (await Property.findById(property._id).lean())!;
      expect(stored.facility!.items).toHaveLength(4);
    });

    it('should reject the same item key submitted twice', async () => {
      await expect(
        service.updatePropertySettings(CUID, property.pid, {
          billingFrequency: FacilityBillingFrequency.QUARTERLY,
          lowBalanceThresholdInCents: 0,
          items: [facilitySettings.items[0], { ...facilitySettings.items[1], key: ITEM.security }],
        })
      ).rejects.toThrow(/duplicateItemKey|only appear once/i);
    });
  });

  // ── Money in ───────────────────────────────────────────────────────────────

  describe('creditTopUp', () => {
    it('should credit a paid facility top-up exactly once', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await createTopUpPayment(tenant, { baseAmount: 120000 });

      await service.creditTopUp(payment);
      await service.creditTopUp(payment);

      const entries = await liveEntries(tenant.lease);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        type: FacilityEntryType.TOPUP,
        amountInCents: 120000,
        currency: 'USD',
        cuid: CUID,
      });
      expect(entries[0].sourcePaymentId!.toString()).toBe(payment._id.toString());
      expect(entries[0].tenant.toString()).toBe(tenant.profileId.toString());
      expect(await balanceOf(tenant.lease)).toBe(120000);
    });

    it('should not double-credit when the PAYMENT_SUCCEEDED listener fires after a direct credit', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await createTopUpPayment(tenant, { baseAmount: 40000 });
      service.registerEventListeners();
      const [eventName, onPaymentSucceeded] = emitterService.on.mock.calls[0];
      expect(eventName).toBe(EventTypes.PAYMENT_SUCCEEDED);

      await service.creditTopUp(payment);
      await onPaymentSucceeded({
        cuid: CUID,
        pytuid: payment.pytuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        invoiceId: payment.pytuid,
        amount: 40000,
      });
      await onPaymentSucceeded({
        cuid: CUID,
        pytuid: payment.pytuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        invoiceId: payment.pytuid,
        amount: 40000,
      });

      expect(await liveEntries(tenant.lease)).toHaveLength(1);
      expect(await balanceOf(tenant.lease)).toBe(40000);
    });

    it('should skip a top-up the emitter already credited, without reading the payment', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await createTopUpPayment(tenant);
      service.registerEventListeners();
      const onPaymentSucceeded = emitterService.on.mock.calls[0][1];
      const findPayment = jest.spyOn(paymentDAO, 'findFirst');

      await onPaymentSucceeded({
        cuid: CUID,
        pytuid: payment.pytuid,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        walletCredited: true,
        invoiceId: 'inv',
        amount: 100000,
      });

      expect(findPayment).not.toHaveBeenCalled();
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
      findPayment.mockRestore();
    });

    it('should ignore PAYMENT_SUCCEEDED events for other payment types', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await createTopUpPayment(tenant);
      service.registerEventListeners();
      const onPaymentSucceeded = emitterService.on.mock.calls[0][1];

      await onPaymentSucceeded({
        cuid: CUID,
        pytuid: payment.pytuid,
        paymentType: PaymentRecordType.RENT,
        invoiceId: 'inv',
        amount: 100000,
      });

      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should skip a top-up that still needs manager review', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await createTopUpPayment(tenant, { managerReviewRequired: true });

      await service.creditTopUp(payment);

      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should skip payments that are not facility top-ups', async () => {
      const tenant = await createTenantWithLease(property);
      const rent = await createTopUpPayment(tenant, { paymentType: PaymentRecordType.RENT });

      await service.creditTopUp(rent);

      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should skip facility top-ups that are not paid yet', async () => {
      const tenant = await createTenantWithLease(property);
      const pending = await createTopUpPayment(tenant, {
        status: PaymentRecordStatus.PENDING,
        paidAt: undefined,
      });

      await service.creditTopUp(pending);

      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });
  });

  // ── Fixed charges ──────────────────────────────────────────────────────────

  describe('chargeFixedItemsForPeriod', () => {
    it('should write one negative charge per fixed item for the period', async () => {
      const tenant = await createTenantWithLease(property);
      const periodStart = service.getPeriodStart(
        service.leaseToAccount(tenant.lease),
        FacilityBillingFrequency.QUARTERLY,
        new Date('2026-05-01T12:00:00')
      )!;

      const created = await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        periodStart
      );

      expect(created).toBe(2);
      const entries = await liveEntries(tenant.lease);
      expect(entries).toHaveLength(2);
      const byKey = Object.fromEntries(entries.map((entry) => [entry.itemKey, entry]));
      expect(byKey[ITEM.security]).toMatchObject({
        type: FacilityEntryType.CHARGE,
        category: FacilityCategory.SECURITY,
        amountInCents: -30000,
      });
      expect(byKey[ITEM.cleaning].amountInCents).toBe(-20000);
      expect(byKey[ITEM.security].periodStart).toEqual(periodStart);
      expect(await balanceOf(tenant.lease)).toBe(-50000);
    });

    it('should not charge again when re-run for the same period', async () => {
      const tenant = await createTenantWithLease(property);
      const periodStart = new Date('2026-04-15T00:00:00');

      await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        periodStart
      );
      const secondRun = await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        periodStart
      );

      expect(secondRun).toBe(0);
      expect(await liveEntries(tenant.lease)).toHaveLength(2);
    });

    it('should charge again for the next period', async () => {
      const tenant = await createTenantWithLease(property);

      await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        new Date('2026-01-15T00:00:00')
      );
      const nextPeriod = await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        new Date('2026-04-15T00:00:00')
      );

      expect(nextPeriod).toBe(2);
      expect(await balanceOf(tenant.lease)).toBe(-100000);
    });

    it('should use lease overrides and skip fixed items overridden to zero', async () => {
      const tenant = await createTenantWithLease(property, {
        overrides: [
          { itemKey: ITEM.security, amountInCents: 45000 },
          { itemKey: ITEM.cleaning, amountInCents: 0 },
        ],
      });

      const created = await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        new Date('2026-01-15T00:00:00')
      );

      expect(created).toBe(1);
      const [entry] = await liveEntries(tenant.lease);
      expect(entry).toMatchObject({ itemKey: ITEM.security, amountInCents: -45000 });
    });
  });

  // ── Manager-entered charges ────────────────────────────────────────────────

  describe('chargeUnits / replaceChargeBatch / deleteChargeBatch', () => {
    it('should write each unit share under one shared batchId', async () => {
      const tenantA = await createTenantWithLease(property);
      const tenantB = await createTenantWithLease(property);

      const result = await chargeDiesel([
        { accountId: tenantA.lease.luid, amountInCents: 25000 },
        { accountId: tenantB.lease.luid, amountInCents: 15000 },
      ]);

      expect(result.count).toBe(2);
      const rows = await FacilityLedgerEntry.find({ batchId: result.batchId }).lean();
      expect(rows).toHaveLength(2);
      const byLease = new Map(rows.map((row) => [row.leaseId!.toString(), row]));
      expect(byLease.get(tenantA.lease._id.toString())).toMatchObject({
        type: FacilityEntryType.CHARGE,
        category: FacilityCategory.DIESEL,
        itemKey: ITEM.diesel,
        amountInCents: -25000,
        description: 'Diesel purchase',
      });
      expect(byLease.get(tenantB.lease._id.toString())!.amountInCents).toBe(-15000);
      expect(rows[0].createdBy!.toString()).toBe(MANAGER_ID);
      expect(rows[0].propertyId.toString()).toBe(property._id.toString());
    });

    it('should look up profiles and balances once for the whole batch, not per unit', async () => {
      const tenants = [
        await createTenantWithLease(property),
        await createTenantWithLease(property),
        await createTenantWithLease(property),
      ];
      const profileLookups = jest.spyOn(profileDAO, 'findFirst');
      const profileLists = jest.spyOn(profileDAO, 'list');
      const balanceReads = jest.spyOn(facilityLedgerDAO, 'getBalancesForAccounts');

      await chargeDiesel(
        tenants.map((tenant) => ({ accountId: tenant.lease.luid, amountInCents: 5000 }))
      );

      expect(profileLookups).not.toHaveBeenCalled();
      // Once for the wallets' tenant profiles, once for the alerted staff's departments
      expect(profileLists).toHaveBeenCalledTimes(2);
      // Once before the insert (previous balances), once after (alerts)
      expect(balanceReads).toHaveBeenCalledTimes(2);
      [profileLookups, profileLists, balanceReads].forEach((spy) => spy.mockRestore());
    });

    it('should reject a lease that belongs to another property and write nothing', async () => {
      const tenantA = await createTenantWithLease(property);
      const otherProperty = await createFacilityProperty();
      const outsider = await createTenantWithLease(otherProperty);

      await expect(
        chargeDiesel([
          { accountId: tenantA.lease.luid, amountInCents: 1000 },
          { accountId: outsider.lease.luid, amountInCents: 1000 },
        ])
      ).rejects.toThrow(BadRequestError);
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should reject a lease in the property that is not enrolled in the wallet', async () => {
      const notEnrolled = await createTenantWithLease(property, { enabled: false });

      await expect(
        chargeDiesel([{ accountId: notEnrolled.lease.luid, amountInCents: 1000 }])
      ).rejects.toThrow(BadRequestError);
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should reject a lease that is no longer active', async () => {
      const ended = await createTenantWithLease(property, { status: LeaseStatus.TERMINATED });

      await expect(
        chargeDiesel([{ accountId: ended.lease.luid, amountInCents: 1000 }])
      ).rejects.toThrow(BadRequestError);
    });

    it('should reject an unknown item key and an empty charge list', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.chargeUnits(
          CUID,
          property.pid,
          {
            itemKey: 'nope',
            description: 'x',
            charges: [{ accountId: tenant.lease.luid, amountInCents: 1 }],
          },
          MANAGER_ID
        )
      ).rejects.toThrow(NotFoundError);
      await expect(chargeDiesel([])).rejects.toThrow(BadRequestError);
    });

    // Known bug (facility.service.ts replaceChargeBatch): the meter-round guard reads
    // `entry.meterReading` on hydrated Mongoose docs, where an unset nested path is `{}` (truthy),
    // so every batch is rejected with BadRequestError. Flip back to `it` once fixed.
    it('should replace a batch: old rows soft-deleted, new amounts live under the same batchId', async () => {
      const tenantA = await createTenantWithLease(property);
      const tenantB = await createTenantWithLease(property);
      const { batchId } = await chargeDiesel([
        { accountId: tenantA.lease.luid, amountInCents: 25000 },
        { accountId: tenantB.lease.luid, amountInCents: 15000 },
      ]);

      const result = await service.replaceChargeBatch(
        CUID,
        property.pid,
        batchId,
        {
          itemKey: ITEM.diesel,
          description: 'Diesel purchase (corrected)',
          charges: [{ accountId: tenantA.lease.luid, amountInCents: 30000 }],
        },
        MANAGER_ID
      );

      expect(result).toEqual({ batchId, count: 1 });
      const live = await FacilityLedgerEntry.find({ batchId, deletedAt: null }).lean();
      expect(live).toHaveLength(1);
      expect(live[0].amountInCents).toBe(-30000);
      expect(await FacilityLedgerEntry.countDocuments({ batchId, deletedAt: { $ne: null } })).toBe(
        2
      );
      expect(await balanceOf(tenantA.lease)).toBe(-30000);
      expect(await balanceOf(tenantB.lease)).toBe(0);
    });

    it('should soft-delete a batch and restore the balances', async () => {
      const tenantA = await createTenantWithLease(property);
      const tenantB = await createTenantWithLease(property);
      await fundWallet(tenantA, 50000);
      await fundWallet(tenantB, 20000);
      const { batchId } = await chargeDiesel([
        { accountId: tenantA.lease.luid, amountInCents: 25000 },
        { accountId: tenantB.lease.luid, amountInCents: 15000 },
      ]);
      expect(await balanceOf(tenantA.lease)).toBe(25000);

      await service.deleteChargeBatch(CUID, property.pid, batchId, MANAGER_ID);

      expect(await balanceOf(tenantA.lease)).toBe(50000);
      expect(await balanceOf(tenantB.lease)).toBe(20000);
      const rows = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(rows).toHaveLength(2);
      rows.forEach((row) => expect(row.deletedAt).toBeInstanceOf(Date));
    });

    it('should return NotFoundError for an unknown or already-deleted batch', async () => {
      const tenant = await createTenantWithLease(property);
      const { batchId } = await chargeDiesel([
        { accountId: tenant.lease.luid, amountInCents: 100 },
      ]);
      await service.deleteChargeBatch(CUID, property.pid, batchId, MANAGER_ID);

      await expect(
        service.deleteChargeBatch(CUID, property.pid, batchId, MANAGER_ID)
      ).rejects.toThrow(NotFoundError);
      await expect(
        service.deleteChargeBatch(CUID, property.pid, 'missing', MANAGER_ID)
      ).rejects.toThrow(NotFoundError);
    });

    it('should not delete a batch through a different property', async () => {
      const tenant = await createTenantWithLease(property);
      const otherProperty = await createFacilityProperty();
      const { batchId } = await chargeDiesel([
        { accountId: tenant.lease.luid, amountInCents: 100 },
      ]);

      await expect(
        service.deleteChargeBatch(CUID, otherProperty.pid, batchId, MANAGER_ID)
      ).rejects.toThrow(NotFoundError);
      expect(await balanceOf(tenant.lease)).toBe(-100);
    });

    it('should keep the original batch when the replacement input is invalid', async () => {
      const tenant = await createTenantWithLease(property);
      const notEnrolled = await createTenantWithLease(property, { enabled: false });
      const { batchId } = await chargeDiesel([
        { accountId: tenant.lease.luid, amountInCents: 25000 },
      ]);

      await expect(
        service.replaceChargeBatch(
          CUID,
          property.pid,
          batchId,
          {
            itemKey: ITEM.diesel,
            description: 'bad edit',
            charges: [{ accountId: notEnrolled.lease.luid, amountInCents: 1 }],
          },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);

      expect(await balanceOf(tenant.lease)).toBe(-25000);
      expect(await FacilityLedgerEntry.countDocuments({ batchId, deletedAt: null })).toBe(1);
    });

    it('should refuse to replace a meter-reading round', async () => {
      const tenant = await createTenantWithLease(property);
      const { batchId } = await service.recordMeterReadings(
        CUID,
        property.pid,
        { itemKey: ITEM.water, readings: [{ accountId: tenant.lease.luid, currentReading: 10 }] },
        MANAGER_ID
      );

      await expect(
        service.replaceChargeBatch(
          CUID,
          property.pid,
          batchId,
          {
            itemKey: ITEM.water,
            description: 'overwrite meter round',
            charges: [{ accountId: tenant.lease.luid, amountInCents: 1 }],
          },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);
      expect(await balanceOf(tenant.lease)).toBe(-(10 * 333));
    });

    it('should link a charge to an expense recorded for the same property', async () => {
      const tenant = await createTenantWithLease(property);
      const expense = await createExpense(property._id);

      const { batchId } = await service.chargeUnits(
        CUID,
        property.pid,
        {
          itemKey: ITEM.diesel,
          description: 'Diesel from expense',
          expuid: expense.expuid,
          charges: [{ accountId: tenant.lease.luid, amountInCents: 40000 }],
        },
        MANAGER_ID
      );

      const [entry] = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(entry.sourceExpenseId!.toString()).toBe(expense._id.toString());
      // The round list names the expense by its public id
      const [round] = await service.listChargeBatches(CUID, property.pid, STAFF_READER);
      expect(round).toMatchObject({ batchId, expuid: expense.expuid });
    });

    it('should reject an expense from another property, or one that was deleted', async () => {
      const tenant = await createTenantWithLease(property);
      const otherProperty = await createFacilityProperty();
      const foreignExpense = await createExpense(otherProperty._id);
      const deletedExpense = await createExpense(property._id, { deletedAt: new Date() });
      const chargeWithExpense = (expuid: string) =>
        service.chargeUnits(
          CUID,
          property.pid,
          {
            itemKey: ITEM.diesel,
            description: 'Diesel from expense',
            expuid,
            charges: [{ accountId: tenant.lease.luid, amountInCents: 40000 }],
          },
          MANAGER_ID
        );

      await expect(chargeWithExpense(foreignExpense.expuid)).rejects.toThrow(NotFoundError);
      await expect(chargeWithExpense(deletedExpense.expuid)).rejects.toThrow(NotFoundError);
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });
  });

  // ── Conflict of interest ───────────────────────────────────────────────────

  describe('conflict of interest — staff acting on their own wallet', () => {
    it('should forbid every write when the acting user is the lease tenant', async () => {
      const tenant = await createTenantWithLease(property);
      const selfId = tenant.userId.toString();
      const { batchId } = await chargeDiesel([
        { accountId: tenant.lease.luid, amountInCents: 5000 },
      ]);
      const dieselInput = {
        itemKey: ITEM.diesel,
        description: 'self',
        charges: [{ accountId: tenant.lease.luid, amountInCents: 1 }],
      };

      await expect(service.chargeUnits(CUID, property.pid, dieselInput, selfId)).rejects.toThrow(
        ForbiddenError
      );
      await expect(
        service.replaceChargeBatch(CUID, property.pid, batchId, dieselInput, selfId)
      ).rejects.toThrow(ForbiddenError);
      await expect(service.deleteChargeBatch(CUID, property.pid, batchId, selfId)).rejects.toThrow(
        ForbiddenError
      );
      await expect(
        service.recordMeterReadings(
          CUID,
          property.pid,
          { itemKey: ITEM.water, readings: [{ accountId: tenant.lease.luid, currentReading: 1 }] },
          selfId
        )
      ).rejects.toThrow(ForbiddenError);
      await expect(
        service.adjustBalance(
          CUID,
          { luid: tenant.lease.luid },
          { amountInCents: 5000, reason: 'waive my own diesel' },
          selfId
        )
      ).rejects.toThrow(ForbiddenError);
      await endLease(tenant);
      await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, selfId)).rejects.toThrow(
        ForbiddenError
      );

      // Only the original charge made by the manager is on the ledger
      expect(await balanceOf(tenant.lease)).toBe(-5000);
      expect(await FacilityLedgerEntry.countDocuments()).toBe(1);
      expect(await Payment.countDocuments()).toBe(0);
    });

    it('should forbid deleting a batch that includes the acting user’s own lease', async () => {
      const tenantA = await createTenantWithLease(property);
      const tenantB = await createTenantWithLease(property);
      const { batchId } = await chargeDiesel([
        { accountId: tenantA.lease.luid, amountInCents: 1000 },
        { accountId: tenantB.lease.luid, amountInCents: 1000 },
      ]);

      await expect(
        service.deleteChargeBatch(CUID, property.pid, batchId, tenantB.userId.toString())
      ).rejects.toThrow(ForbiddenError);
      expect(await FacilityLedgerEntry.countDocuments({ batchId, deletedAt: null })).toBe(2);
    });
  });

  // ── Meter readings ─────────────────────────────────────────────────────────

  describe('AI meter scan', () => {
    const image = { buffer: Buffer.from('fake-jpeg'), mimeType: 'image/jpeg' };
    const photoFor = (luid: string) => ({
      key: `facility/meter|||${luid}|||_1700000000000.jpg`,
      url: 'https://bucket/raw',
    });
    const aiReads = (reading: number | null, confidence = 0.95) =>
      meterReadingAIService.extractReading.mockResolvedValue({
        success: true,
        data: { reading, confidence },
      });

    beforeEach(() => {
      meterReadingAIService.isEnabled.mockReturnValue(true);
    });

    it('suggests the reading with the previous one, and nothing is charged', async () => {
      const tenant = await createTenantWithLease(property);
      await service.recordMeterReadings(
        CUID,
        property.pid,
        { itemKey: ITEM.water, readings: [{ accountId: tenant.lease.luid, currentReading: 100 }] },
        MANAGER_ID
      );
      const before = await FacilityLedgerEntry.countDocuments();
      aiReads(112);

      const result = await service.scanMeterReading(
        CUID,
        property.pid,
        { accountId: tenant.lease.luid, itemKey: ITEM.water },
        image,
        photoFor(tenant.lease.luid),
        MANAGER_ID
      );

      expect(result).toMatchObject({
        previousReading: 100,
        unitLabel: 'm3',
        suggestion: { reading: 112, warnings: [] },
        photo: { key: photoFor(tenant.lease.luid).key },
      });
      expect(meterReadingAIService.extractReading).toHaveBeenCalledWith(
        image.buffer,
        'image/jpeg',
        CUID,
        { unitLabel: 'm3', previousReading: 100 }
      );
      expect(await FacilityLedgerEntry.countDocuments()).toBe(before);
    });

    it('warns when the reading is lower than last time or unusually high', async () => {
      const tenant = await createTenantWithLease(property);
      for (const currentReading of [100, 110, 120]) {
        await service.recordMeterReadings(
          CUID,
          property.pid,
          { itemKey: ITEM.water, readings: [{ accountId: tenant.lease.luid, currentReading }] },
          MANAGER_ID
        );
      }
      const scan = () =>
        service.scanMeterReading(
          CUID,
          property.pid,
          { accountId: tenant.lease.luid, itemKey: ITEM.water },
          image,
          null,
          MANAGER_ID
        );

      aiReads(90);
      expect((await scan()).suggestion.warnings).toContain('lower_than_last');

      // Recent usage averages ~40; 400 more is far above 5×
      aiReads(520);
      expect((await scan()).suggestion.warnings).toEqual(['unusually_high']);
    });

    it('does not pre-fill a low-confidence reading, but keeps the photo', async () => {
      const tenant = await createTenantWithLease(property);
      aiReads(55, 0.4);

      const result = await service.scanMeterReading(
        CUID,
        property.pid,
        { accountId: tenant.lease.luid, itemKey: ITEM.water },
        image,
        photoFor(tenant.lease.luid),
        MANAGER_ID
      );

      expect(result.suggestion).toMatchObject({ reading: null, warnings: ['low_confidence'] });
      expect(result.photo).not.toBeNull();
    });

    it('returns an unreadable suggestion when AI meter reading is switched off', async () => {
      const tenant = await createTenantWithLease(property);
      meterReadingAIService.isEnabled.mockReturnValue(false);

      const result = await service.scanMeterReading(
        CUID,
        property.pid,
        { accountId: tenant.lease.luid, itemKey: ITEM.water },
        image,
        null,
        MANAGER_ID
      );

      expect(result.suggestion).toEqual({ reading: null, confidence: 0, warnings: ['unreadable'] });
      expect(meterReadingAIService.extractReading).not.toHaveBeenCalled();
    });

    it('rejects a scan for a non-metered item or a lease not on the wallet', async () => {
      const tenant = await createTenantWithLease(property);
      const notEnrolled = await createTenantWithLease(property, { enabled: false });
      aiReads(10);
      const scan = (luid: string, itemKey: string) =>
        service.scanMeterReading(
          CUID,
          property.pid,
          { accountId: luid, itemKey },
          image,
          null,
          MANAGER_ID
        );

      await expect(scan(tenant.lease.luid, ITEM.security)).rejects.toThrow(BadRequestError);
      await expect(scan(notEnrolled.lease.luid, ITEM.water)).rejects.toThrow(BadRequestError);
    });

    it('saves the photo and the AI suggestion with the confirmed reading, and signs the link', async () => {
      const tenant = await createTenantWithLease(property);
      const svc = service;

      const { batchId } = await svc.recordMeterReadings(
        CUID,
        property.pid,
        {
          itemKey: ITEM.water,
          readings: [
            {
              accountId: tenant.lease.luid,
              currentReading: 113,
              aiSuggestedReading: 118,
              photoKey: photoFor(tenant.lease.luid).key,
            },
          ],
        },
        MANAGER_ID
      );

      const [entry] = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(entry.meterReading).toMatchObject({
        currentReading: 113,
        aiSuggestedReading: 118,
        photo: { key: photoFor(tenant.lease.luid).key },
      });

      const account = await svc.getLeaseAccount(CUID, tenant.lease.luid, {
        sub: tenant.userId.toString(),
        role: ROLES.TENANT,
      });
      const withPhoto = account.entries.find((e: any) => e.meterReading?.photo);
      expect(withPhoto!.meterReading!.photo!.url).toBe(
        `https://signed/${photoFor(tenant.lease.luid).key}`
      );
    });

    it('averages usage over the recent readings, skipping meter resets', async () => {
      const tenant = await createTenantWithLease(property);
      const read = (currentReading: number, meterReset = false) =>
        service.recordMeterReadings(
          CUID,
          property.pid,
          {
            itemKey: ITEM.water,
            readings: [{ accountId: tenant.lease.luid, currentReading, meterReset }],
          },
          MANAGER_ID
        );
      await read(100); // usage 100 (first reading counts from 0)
      await read(110); // 10
      await read(130); // 20
      await read(5, true); // reset — excluded
      const leaseId = tenant.lease.luid;

      await expect(facilityLedgerDAO.getAverageMeterUsage(CUID, leaseId, ITEM.water)).resolves.toBe(
        (100 + 10 + 20) / 3
      );
      await expect(
        facilityLedgerDAO.getAverageMeterUsage(CUID, leaseId, ITEM.water, 2)
      ).resolves.toBe(15);
      await expect(
        facilityLedgerDAO.getAverageMeterUsage(CUID, new Types.ObjectId().toString(), ITEM.water)
      ).resolves.toBe(0);
    });

    it("rejects a photo that was scanned for another unit's lease", async () => {
      const tenant = await createTenantWithLease(property);
      const neighbour = await createTenantWithLease(property);

      await expect(
        service.recordMeterReadings(
          CUID,
          property.pid,
          {
            itemKey: ITEM.water,
            readings: [
              {
                accountId: tenant.lease.luid,
                currentReading: 50,
                photoKey: photoFor(neighbour.lease.luid).key,
              },
            ],
          },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);
      expect(await FacilityLedgerEntry.countDocuments({ type: FacilityEntryType.CHARGE })).toBe(0);
    });
  });

  describe('recordMeterReadings', () => {
    const readWater = (
      readings: { accountId: string; currentReading: number; meterReset?: boolean }[]
    ) =>
      service.recordMeterReadings(
        CUID,
        property.pid,
        { itemKey: ITEM.water, readings },
        MANAGER_ID
      );

    it('should charge the first reading from zero and pre-fill the next sheet with it', async () => {
      const tenant = await createTenantWithLease(property);

      const { batchId } = await readWater([{ accountId: tenant.lease.luid, currentReading: 110 }]);

      const [entry] = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(entry.meterReading).toMatchObject({
        previousReading: 0,
        currentReading: 110,
        usage: 110,
        ratePerUnitInCents: 333,
        unitLabel: 'm3',
      });
      expect(entry.amountInCents).toBe(-(110 * 333));

      const sheet = await service.getMeterReadingSheet(
        CUID,
        property.pid,
        ITEM.water,
        STAFF_READER
      );
      expect(sheet.item).toEqual({ key: ITEM.water, name: 'Borehole water', unitLabel: 'm3' });
      expect(sheet.rows).toEqual([
        expect.objectContaining({
          luid: tenant.lease.luid,
          lastReading: 110,
          ratePerUnitInCents: 333,
        }),
      ]);
    });

    it('should charge round(usage × rate) from the previous reading', async () => {
      const tenant = await createTenantWithLease(property);
      await readWater([{ accountId: tenant.lease.luid, currentReading: 110 }]);

      const { batchId } = await readWater([
        { accountId: tenant.lease.luid, currentReading: 112.5 },
      ]);

      const [entry] = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(entry.meterReading).toMatchObject({ previousReading: 110, usage: 2.5 });
      // 2.5 × 333 = 832.5 → 833
      expect(entry.amountInCents).toBe(-833);
    });

    it('should reject a reading lower than the last one and write nothing', async () => {
      const tenant = await createTenantWithLease(property);
      await readWater([{ accountId: tenant.lease.luid, currentReading: 110 }]);

      await expect(
        readWater([{ accountId: tenant.lease.luid, currentReading: 90 }])
      ).rejects.toThrow(BadRequestError);
      expect(await liveEntries(tenant.lease)).toHaveLength(1);
    });

    it('should accept a lower reading when the meter was reset and count usage from zero', async () => {
      const tenant = await createTenantWithLease(property);
      await readWater([{ accountId: tenant.lease.luid, currentReading: 110 }]);

      const { batchId } = await readWater([
        { accountId: tenant.lease.luid, currentReading: 5, meterReset: true },
      ]);

      const [entry] = await FacilityLedgerEntry.find({ batchId }).lean();
      expect(entry.meterReading).toMatchObject({
        previousReading: 0,
        currentReading: 5,
        usage: 5,
        meterReset: true,
      });
      expect(entry.amountInCents).toBe(-(5 * 333));
    });

    it('should not show the reading sheet to a tenant', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.getMeterReadingSheet(CUID, property.pid, ITEM.water, {
          role: ROLES.TENANT,
          sub: tenant.userId.toString(),
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it('should reject readings for a non-metered item', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.recordMeterReadings(
          CUID,
          property.pid,
          { itemKey: ITEM.diesel, readings: [{ accountId: tenant.lease.luid, currentReading: 5 }] },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);
    });
  });

  // ── Adjustments ────────────────────────────────────────────────────────────

  describe('adjustBalance', () => {
    it('should return the stored balance after the adjustment', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 10000);

      const result = await service.adjustBalance(
        CUID,
        { luid: tenant.lease.luid },
        { amountInCents: -2500, reason: 'Duplicate diesel charge reversed' },
        MANAGER_ID
      );

      expect(result.balanceInCents).toBe(await balanceOf(tenant.lease));
      expect(result.balanceInCents).toBe(7500);
    });

    it('should require a non-blank reason', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.adjustBalance(
          CUID,
          { luid: tenant.lease.luid },
          { amountInCents: 5000, reason: '   ' },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
    });

    it('should add positive and negative corrections to the balance', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 10000);

      const credit = await service.adjustBalance(
        CUID,
        { luid: tenant.lease.luid },
        { amountInCents: 5000, reason: '  goodwill credit  ' },
        MANAGER_ID
      );
      const debit = await service.adjustBalance(
        CUID,
        { luid: tenant.lease.luid },
        { amountInCents: -18000, reason: 'missed diesel charge' },
        MANAGER_ID
      );

      expect(credit.balanceInCents).toBe(15000);
      expect(debit.balanceInCents).toBe(-3000);
      expect(await balanceOf(tenant.lease)).toBe(-3000);
      const adjustment = await FacilityLedgerEntry.findOne({
        type: FacilityEntryType.ADJUSTMENT,
        amountInCents: 5000,
      }).lean();
      expect(adjustment!.reason).toBe('goodwill credit');
      expect(adjustment!.createdBy!.toString()).toBe(MANAGER_ID);
    });

    it('should reject a lease that is not enrolled', async () => {
      const tenant = await createTenantWithLease(property, { enabled: false });

      await expect(
        service.adjustBalance(
          CUID,
          { luid: tenant.lease.luid },
          { amountInCents: 100, reason: 'x' },
          MANAGER_ID
        )
      ).rejects.toThrow(BadRequestError);
    });
  });

  // ── Low-balance alerts ─────────────────────────────────────────────────────

  describe('low-balance alerts', () => {
    it('should alert once when crossing the threshold and once when crossing below zero', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 50000);
      const charge = (amountInCents: number) =>
        chargeDiesel([{ accountId: tenant.lease.luid, amountInCents }]);

      await charge(30000); // 20000 left — still above the 15000 threshold
      expect(alertsSentTo(tenant.userId)).toEqual([]);

      await charge(10000); // 10000 — crosses the threshold
      expect(alertsSentTo(tenant.userId)).toEqual(['low']);

      await charge(5000); // 5000 — already low, no repeat
      expect(alertsSentTo(tenant.userId)).toEqual(['low']);

      await charge(10000); // -5000 — crosses zero
      expect(alertsSentTo(tenant.userId)).toEqual(['low', 'owing']);

      await charge(1000); // -6000 — already owing, no repeat
      expect(alertsSentTo(tenant.userId)).toEqual(['low', 'owing']);
    });

    it('should send only the owing alert when one debit jumps straight from healthy to owing', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 50000);

      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 60000 }]);

      expect(alertsSentTo(tenant.userId)).toEqual(['owing']);
      const [, , payload] = notificationService.createNotification.mock.calls.find(
        (call: any[]) => call[2].recipient === tenant.userId.toString()
      )!;
      expect(payload.metadata).toMatchObject({
        luid: tenant.lease.luid,
        balanceInCents: -10000,
        facilityAlert: 'owing',
      });
      expect(payload.actionUrl).toBe(`/tenants/${CUID}/${tenant.uid}/facility`);
      const staffAlert = notificationService.createNotification.mock.calls.find(
        (call: any[]) => call[2].recipient !== tenant.userId.toString()
      );
      expect(staffAlert?.[2].actionUrl).toBe(`/leases/${CUID}/${tenant.lease.luid}?tab=facility`);
    });

    it('should only alert and refresh staff who can open the wallet', async () => {
      const staffUser = async (roles: any[], department?: string) => {
        const user = await User.create({
          uid: `uid-${faker.string.alphanumeric(12)}`,
          email: faker.internet.email().toLowerCase(),
          password: '$2b$10$hashedPasswordForTesting',
          isActive: true,
          cuids: [{ cuid: CUID, roles, isConnected: true, clientDisplayName: 'Facility Test Co' }],
          activecuid: CUID,
        });
        const profile = await createTestProfile(user._id, CLIENT_ID);
        if (department) {
          await Profile.updateOne({ _id: profile._id }, { $set: { employeeInfo: { department } } });
        }
        return user._id.toString();
      };
      const managerId = await staffUser([ROLES.MANAGER]);
      const accountingId = await staffUser([ROLES.STAFF], 'accounting');
      const operationsId = await staffUser([ROLES.STAFF], 'operations');
      const maintenanceId = await staffUser([ROLES.STAFF], 'maintenance');
      const securityId = await staffUser([ROLES.STAFF], 'security');
      await Property.updateOne(
        { _id: property._id },
        {
          $set: {
            managedBy: new Types.ObjectId(managerId),
            assignedStaff: [accountingId, operationsId, maintenanceId, securityId].map(
              (id) => new Types.ObjectId(id)
            ),
          },
        }
      );
      property = (await Property.findById(property._id))!;
      service = new FacilityService({
        notificationService,
        facilityLedgerDAO,
        emitterService,
        subscriptionService,
        propertyDAO,
        propertyUnitDAO,
        profileDAO,
        paymentDAO,
        expenseDAO,
        sseService,
        leaseDAO,
        clientDAO,
        userDAO,
        authCache,
        s3Service,
        meterReadingAIService,
      } as any);
      const tenant = await createTenantWithLease(property);

      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 100 }]);

      const alerted = notificationService.createNotification.mock.calls.map(
        (call: any[]) => call[2].recipient
      );
      const refreshed = sseService.sendToUser.mock.calls.map((call: any[]) => call[0]);
      for (const recipients of [alerted, refreshed]) {
        expect(recipients).toEqual(
          expect.arrayContaining([tenant.userId.toString(), accountingId, operationsId])
        );
        expect(recipients).not.toContain(maintenanceId);
        expect(recipients).not.toContain(securityId);
      }
      expect(alerted).toContain(managerId);
    });

    it('should also alert the property manager', async () => {
      const tenant = await createTenantWithLease(property);

      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 100 }]);

      const recipients = notificationService.createNotification.mock.calls.map(
        (call: any[]) => call[2].recipient
      );
      expect(recipients).toEqual(
        expect.arrayContaining([tenant.userId.toString(), property.managedBy!.toString()])
      );
    });

    it('should alert when the cron fixed charges push the wallet below zero', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 40000);

      await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(tenant.lease),
        property,
        new Date('2026-01-15T00:00:00')
      );

      expect(alertsSentTo(tenant.userId)).toEqual(['owing']);
    });
  });

  // ── Reads ──────────────────────────────────────────────────────────────────

  describe('getLeaseAccount', () => {
    it('should forbid a tenant from reading another tenant’s wallet', async () => {
      const tenantA = await createTenantWithLease(property);
      const tenantB = await createTenantWithLease(property);

      await expect(
        service.getLeaseAccount(CUID, tenantA.lease.luid, {
          role: ROLES.TENANT,
          sub: tenantB.userId.toString(),
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it('should forbid a unit owner from reading a lease wallet', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.getLeaseAccount(CUID, tenant.lease.luid, {
          role: ROLES.OWNER,
          sub: new Types.ObjectId().toString(),
        })
      ).rejects.toThrow(ForbiddenError);
    });

    it('should return the tenant’s own balance, status and entries', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 20000);
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 8000 }]);

      const account = await service.getLeaseAccount(CUID, tenant.lease.luid, {
        role: ROLES.TENANT,
        sub: tenant.userId.toString(),
      });

      expect(account).toMatchObject({
        luid: tenant.lease.luid,
        enabled: true,
        currency: 'USD',
        balanceInCents: 12000,
        status: 'low',
        lowBalanceThresholdInCents: THRESHOLD,
        billingFrequency: FacilityBillingFrequency.QUARTERLY,
        topUpPerPeriodInCents: 30000 + 20000 + 50000 + 10000,
      });
      expect(account.entries).toHaveLength(2);
      expect(account.items).toHaveLength(4);
    });

    it('should let staff read any lease in the client', async () => {
      const tenant = await createTenantWithLease(property);

      const account = await service.getLeaseAccount(CUID, tenant.lease.luid, {
        role: ROLES.MANAGER,
        sub: MANAGER_ID,
      });

      expect(account.balanceInCents).toBe(0);
    });

    it('should not find a lease from another client', async () => {
      const tenant = await createTenantWithLease(property);
      await Subscription.create({
        cuid: 'OTHER_CUID',
        client: new Types.ObjectId(),
        planName: 'portfolio',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          customerId: 'cus_other',
          subscriberId: 'sub_other',
          provider: IPaymentGatewayProvider.STRIPE,
          planId: 'price_portfolio',
        },
        totalMonthlyPrice: 9900,
        startDate: new Date(),
        endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      await expect(
        service.getLeaseAccount('OTHER_CUID', tenant.lease.luid, {
          role: ROLES.ADMIN,
          sub: MANAGER_ID,
        })
      ).rejects.toThrow(NotFoundError);
    });
  });

  describe('listChargeBatches', () => {
    it('should list staff rounds newest first and leave out automatic and deleted charges', async () => {
      const first = await createTenantWithLease(property);
      const second = await createTenantWithLease(property);

      const { batchId: removedBatch } = await chargeDiesel([
        { accountId: first.lease.luid, amountInCents: 1000 },
      ]);
      await service.deleteChargeBatch(CUID, property.pid, removedBatch, MANAGER_ID);
      const { batchId: dieselBatch } = await chargeDiesel([
        { accountId: first.lease.luid, amountInCents: 4000 },
        { accountId: second.lease.luid, amountInCents: 6000 },
      ]);
      const { batchId: meterBatch } = await service.recordMeterReadings(
        CUID,
        property.pid,
        { itemKey: ITEM.water, readings: [{ accountId: first.lease.luid, currentReading: 10 }] },
        MANAGER_ID
      );
      // Automatic fixed charges have no batch and can't be edited here
      await service.chargeFixedItemsForPeriod(
        service.leaseToAccount(first.lease),
        property,
        new Date('2026-04-15T00:00:00')
      );

      const rounds = await service.listChargeBatches(CUID, property.pid, STAFF_READER);

      expect(rounds.map((round) => round.batchId)).toEqual([meterBatch, dieselBatch]);
      expect(rounds[0].isMeterRound).toBe(true);
      const diesel = rounds[1];
      expect(diesel).toMatchObject({
        isMeterRound: false,
        itemKey: ITEM.diesel,
        description: 'Diesel purchase',
        totalInCents: 10000,
        expuid: null,
      });
      expect(diesel.charges).toEqual(
        expect.arrayContaining([
          { accountId: first.lease.luid, amountInCents: 4000 },
          { accountId: second.lease.luid, amountInCents: 6000 },
        ])
      );
    });

    it('should forbid tenants from listing charge rounds', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.listChargeBatches(CUID, property.pid, {
          role: ROLES.TENANT,
          sub: tenant.userId.toString(),
        })
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe('sendTopUpReminder', () => {
    it('should notify the wallet holder with their balance and a link to their wallet', async () => {
      const tenant = await createTenantWithLease(property);
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 7000 }]);
      jest.clearAllMocks();

      const result = await service.sendTopUpReminder(
        CUID,
        property.pid,
        tenant.lease.luid,
        MANAGER_ID
      );

      expect(result).toEqual({ sent: true });
      expect(notificationService.createNotification).toHaveBeenCalledTimes(1);
      const [, , payload] = notificationService.createNotification.mock.calls[0];
      expect(payload.recipient).toBe(tenant.userId.toString());
      expect(payload.metadata).toMatchObject({
        balanceInCents: -7000,
        facilityReminder: true,
      });
      // Portal routes are keyed by the public uid, and the link stays in-app (relative)
      expect(payload.actionUrl).toBe(`/tenants/${CUID}/${tenant.uid}/facility`);
      // Nothing is billed by a reminder
      expect(await balanceOf(tenant.lease)).toBe(-7000);
    });

    it('should reject a wallet that is not on this property', async () => {
      const otherProperty = await createFacilityProperty();
      const elsewhere = await createTenantWithLease(otherProperty);

      await expect(
        service.sendTopUpReminder(CUID, property.pid, elsewhere.lease.luid, MANAGER_ID)
      ).rejects.toThrow(BadRequestError);
      expect(notificationService.createNotification).not.toHaveBeenCalled();
    });
  });

  describe('getClientSummary', () => {
    it('should total every facility property and list only the units needing attention', async () => {
      const second = await createFacilityProperty();
      await createTestProperty(CUID, CLIENT_ID); // no facility list — not listed
      const healthy = await createTenantWithLease(property);
      const owing = await createTenantWithLease(second);
      const low = await createTenantWithLease(property);

      await fundWallet(healthy, 60000);
      await fundWallet(low, 20000);
      await chargeDiesel([
        { accountId: healthy.lease.luid, amountInCents: 10000 },
        { accountId: low.lease.luid, amountInCents: 10000 },
      ]);
      await service.chargeUnits(
        CUID,
        second.pid,
        {
          itemKey: ITEM.diesel,
          description: 'Diesel',
          charges: [{ accountId: owing.lease.luid, amountInCents: 5000 }],
        },
        MANAGER_ID
      );

      const summary = await service.getClientSummary(CUID, STAFF_READER, {});

      expect(summary.properties.map((row) => row.pid).sort()).toEqual(
        [property.pid, second.pid].sort()
      );
      const first = summary.properties.find((row) => row.pid === property.pid)!;
      expect(first).toMatchObject({ unitsOnWallet: 2, unitsLow: 1, unitsOwing: 0 });
      expect(first.balanceInCents).toBe(60000);
      expect(summary.attention.map((unit) => unit.luid)).toEqual([
        owing.lease.luid,
        low.lease.luid,
      ]);
      expect(summary.attention[0]).toMatchObject({ pid: second.pid, status: 'owing' });
      expect(summary.unitsOnWallet).toBe(3);
      expect(summary.unitsOwing).toBe(1);
      expect(summary.toppedUpInCents).toBe(80000);
      expect(summary.spentInCents).toBe(25000);
    });

    it("should show a lease wallet's unit number, read from the lease's unit", async () => {
      const tenant = await createTenantWithLease(property);
      const unit = await createTestPropertyUnit(CUID, property._id, { unitNumber: '1203' });
      await Lease.collection.updateOne(
        { _id: tenant.lease._id },
        { $set: { 'property.unitId': unit._id } }
      );
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 5000 }]);

      const summary = await service.getClientSummary(CUID, STAFF_READER, {});

      expect(summary.attention).toHaveLength(1);
      expect(summary.attention[0]).toMatchObject({
        luid: tenant.lease.luid,
        unitNumber: '1203',
        status: 'owing',
      });
    });

    it('should forbid tenants from the account-wide view', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.getClientSummary(CUID, { role: ROLES.TENANT, sub: tenant.userId.toString() }, {})
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe('getPropertySummary', () => {
    it('should list units owing first and report spending as positive figures', async () => {
      const healthy = await createTenantWithLease(property);
      const owing = await createTenantWithLease(property);
      const low = await createTenantWithLease(property);
      await createTenantWithLease(property, { enabled: false }); // not enrolled — not listed

      await fundWallet(healthy, 60000);
      await fundWallet(low, 20000);
      await chargeDiesel([
        { accountId: healthy.lease.luid, amountInCents: 10000 },
        { accountId: owing.lease.luid, amountInCents: 5000 },
        { accountId: low.lease.luid, amountInCents: 10000 },
      ]);
      await service.chargeUnits(
        CUID,
        property.pid,
        {
          itemKey: ITEM.security,
          description: 'Extra guard',
          charges: [{ accountId: healthy.lease.luid, amountInCents: 3000 }],
        },
        MANAGER_ID
      );

      const summary = await service.getPropertySummary(CUID, property.pid, STAFF_READER, {});

      expect(summary.units.map((unit) => unit.luid)).toEqual([
        owing.lease.luid,
        low.lease.luid,
        healthy.lease.luid,
      ]);
      expect(summary.units.map((unit) => unit.status)).toEqual(['owing', 'low', 'healthy']);
      expect(summary.units.map((unit) => unit.balanceInCents)).toEqual([-5000, 10000, 47000]);
      expect(summary.unitsOwing).toBe(1);
      expect(summary.toppedUpInCents).toBe(80000);
      expect(summary.spentInCents).toBe(28000);
      expect(summary.spentByCategory).toEqual({
        [FacilityCategory.DIESEL]: 25000,
        [FacilityCategory.SECURITY]: 3000,
      });
      const ownProfile = await Profile.findById(owing.profileId).lean();
      expect(summary.units[0].billedName).toBe(
        `${ownProfile!.personalInfo.firstName} ${ownProfile!.personalInfo.lastName}`
      );
    });

    it('should forbid tenants and vendors from the property-wide view', async () => {
      const tenant = await createTenantWithLease(property);

      await expect(
        service.getPropertySummary(
          CUID,
          property.pid,
          { role: ROLES.TENANT, sub: tenant.userId.toString() },
          {}
        )
      ).rejects.toThrow(ForbiddenError);
      await expect(
        service.getPropertySummary(
          CUID,
          property.pid,
          { role: ROLES.VENDOR, sub: new Types.ObjectId().toString() },
          {}
        )
      ).rejects.toThrow(ForbiddenError);
    });

    it('should leave adjustments and refunds out of spending totals', async () => {
      const tenant = await createTenantWithLease(property);
      await service.adjustBalance(
        CUID,
        { luid: tenant.lease.luid },
        { amountInCents: -4000, reason: 'correction' },
        MANAGER_ID
      );

      const summary = await service.getPropertySummary(CUID, property.pid, STAFF_READER, {});

      expect(summary.spentInCents).toBe(0);
      expect(summary.spentByCategory).toEqual({});
      expect(summary.units[0].balanceInCents).toBe(-4000);
    });
  });

  // ── Move-out ───────────────────────────────────────────────────────────────

  describe('settleOnMoveOut', () => {
    it('should refuse to settle while the lease is still active', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 30000);

      await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID)).rejects.toThrow(
        BadRequestError
      );
      expect(await balanceOf(tenant.lease)).toBe(30000);
    });

    it.each([LeaseStatus.TERMINATED, LeaseStatus.COMPLETED, LeaseStatus.EXPIRED])(
      'should settle a %s lease',
      async (status) => {
        const tenant = await createTenantWithLease(property);
        await fundWallet(tenant, 1000);
        await endLease(tenant, status);

        await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID)).resolves.toEqual(
          { action: 'refunded', amountInCents: 1000 }
        );
      }
    );

    it('should record a refund for a positive balance and leave the wallet at zero', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 30000);
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 12000 }]);
      await endLease(tenant);

      const result = await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      expect(result).toEqual({ action: 'refunded', amountInCents: 18000 });
      expect(await balanceOf(tenant.lease)).toBe(0);
      const refund = await FacilityLedgerEntry.findOne({ type: FacilityEntryType.REFUND }).lean();
      expect(refund!.amountInCents).toBe(-18000);

      await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID)).resolves.toEqual({
        action: 'already_settled',
        amountInCents: 0,
      });
      expect(await FacilityLedgerEntry.countDocuments({ type: FacilityEntryType.REFUND })).toBe(1);
    });

    it('should write only one refund when two managers settle at the same time', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 30000);
      await endLease(tenant);

      const results = await Promise.all([
        service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID),
        service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID),
      ]);

      expect(results.map((r) => r.action).sort()).toEqual(['already_settled', 'refunded']);
      expect(await FacilityLedgerEntry.countDocuments({ type: FacilityEntryType.REFUND })).toBe(1);
      expect(await balanceOf(tenant.lease)).toBe(0);
    });

    it('should reject a second refund row for the same lease at the database level', async () => {
      const tenant = await createTenantWithLease(property);
      const base = {
        cuid: CUID,
        propertyId: property._id,
        leaseId: tenant.lease._id,
        accountType: FacilityAccountType.LEASE,
        accountId: tenant.lease.luid,
        tenant: tenant.profileId,
        type: FacilityEntryType.REFUND,
        amountInCents: -100,
        currency: 'USD',
        description: 'refund',
      };
      await FacilityLedgerEntry.create(base);
      await expect(FacilityLedgerEntry.create(base)).rejects.toMatchObject({ code: 11000 });
    });

    it('should tell the property managers to pay the tenant back', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 30000);
      await endLease(tenant);
      notificationService.createNotification.mockClear();

      await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      const recipients = notificationService.createNotification.mock.calls.map(
        (call: any[]) => call[2].recipient
      );
      expect(recipients).toContain(property.managedBy!.toString());
      expect(recipients).not.toContain(tenant.userId.toString());
    });

    it('should leave exactly one open final top-up bill for a negative balance', async () => {
      const tenant = await createTenantWithLease(property);
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 7000 }]);
      await endLease(tenant);

      const first = await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);
      const second = await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      expect(first).toEqual({ action: 'billed', amountInCents: 7000 });
      expect(second).toEqual({ action: 'already_settled', amountInCents: 0 });
      const bills = await Payment.find({
        lease: tenant.lease._id,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        status: PaymentRecordStatus.PENDING,
      }).lean();
      expect(bills).toHaveLength(1);
      expect(bills[0]).toMatchObject({
        status: PaymentRecordStatus.PENDING,
        baseAmount: 7000,
        currency: 'USD',
        // pm_initiated + not manual is what lets the overdue auto-charge job collect it
        paymentSource: 'pm_initiated',
        isManualEntry: false,
      });
      expect(bills[0].tenant.toString()).toBe(tenant.profileId.toString());
      // The tenant gets a notice period before any automatic charge
      expect(dayjs(bills[0].dueDate).diff(dayjs().startOf('day'), 'day')).toBe(5);
      expect(emitterService.emit).toHaveBeenCalledWith(
        EventTypes.PAYMENT_REQUEST_CREATED,
        expect.objectContaining({ amountInCents: 7000, pytuid: bills[0].pytuid })
      );
      expect(notificationService.createNotification).toHaveBeenCalledWith(
        CUID,
        expect.anything(),
        expect.objectContaining({ recipient: tenant.userId.toString(), required: true })
      );
    });

    it('should replace an unpaid quarterly bill with a final bill sized to what is owed', async () => {
      const tenant = await createTenantWithLease(property);
      await Payment.create({
        cuid: CUID,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        status: PaymentRecordStatus.PENDING,
        tenant: tenant.profileId,
        lease: tenant.lease._id,
        baseAmount: 110000,
        processingFee: 0,
        currency: 'USD',
        dueDate: new Date(),
      });
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 7000 }]);
      await endLease(tenant);

      await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      const open = await Payment.find({
        lease: tenant.lease._id,
        status: PaymentRecordStatus.PENDING,
      }).lean();
      expect(open).toHaveLength(1);
      expect(open[0].baseAmount).toBe(7000);
      expect(
        await Payment.countDocuments({
          lease: tenant.lease._id,
          status: PaymentRecordStatus.CANCELLED,
        })
      ).toBe(1);
    });

    it('should refuse to settle while a top-up is being paid online', async () => {
      const tenant = await createTenantWithLease(property);
      await Payment.create({
        cuid: CUID,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        status: PaymentRecordStatus.PENDING,
        tenant: tenant.profileId,
        lease: tenant.lease._id,
        baseAmount: 110000,
        processingFee: 0,
        currency: 'USD',
        dueDate: new Date(),
        gatewayPaymentId: 'in_test_123',
      });
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 7000 }]);
      await endLease(tenant);

      await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID)).rejects.toThrow(
        BadRequestError
      );
      // Nothing was claimed, so the manager can settle once the online payment finishes
      const lease = await Lease.findById(tenant.lease._id).lean();
      expect(lease!.fees.facility?.settledAt ?? null).toBeNull();
    });

    it('should bring the wallet back to zero once the final bill is paid', async () => {
      const tenant = await createTenantWithLease(property);
      await chargeDiesel([{ accountId: tenant.lease.luid, amountInCents: 7000 }]);
      await endLease(tenant);
      await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);
      const bill = (await Payment.findOne({
        lease: tenant.lease._id,
        status: PaymentRecordStatus.PENDING,
      }))!;
      bill.status = PaymentRecordStatus.PAID;
      bill.paidAt = new Date();
      await bill.save();

      await service.creditTopUp(bill);

      expect(await balanceOf(tenant.lease)).toBe(0);
    });

    it('should tell managers to correct the wallet when a top-up payment is refunded', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await fundWallet(tenant, 30000);
      service.registerEventListeners();
      const refundCall = emitterService.on.mock.calls.find(
        (call: any[]) => call[0] === EventTypes.PAYMENT_REFUNDED
      );
      notificationService.createNotification.mockClear();

      await refundCall![1]({
        cuid: CUID,
        pytuid: payment.pytuid,
        refundAmount: 30000,
        chargeId: 'ch_1',
      });

      const recipients = notificationService.createNotification.mock.calls.map(
        (call: any[]) => call[2].recipient
      );
      expect(recipients).toContain(property.managedBy!.toString());
      expect(recipients).not.toContain(tenant.userId.toString());
      // The wallet itself is left for the manager to correct
      expect(await balanceOf(tenant.lease)).toBe(30000);
    });

    it('should not ask for a wallet correction for duplicate-payment or move-out refunds', async () => {
      const tenant = await createTenantWithLease(property);
      const payment = await fundWallet(tenant, 30000);
      service.registerEventListeners();
      const refundCall = emitterService.on.mock.calls.find(
        (call: any[]) => call[0] === EventTypes.PAYMENT_REFUNDED
      );
      notificationService.createNotification.mockClear();

      // Paystack refunded a duplicate charge — the wallet was only credited once
      await refundCall![1]({
        cuid: CUID,
        pytuid: payment.pytuid,
        refundAmount: 30000,
        chargeId: 'trx_dup',
        reason: 'duplicate_payment',
      });
      // The manager paid the move-out balance back as a platform refund
      await endLease(tenant);
      await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);
      notificationService.createNotification.mockClear();
      await refundCall![1]({
        cuid: CUID,
        pytuid: payment.pytuid,
        refundAmount: 30000,
        chargeId: 'trx',
      });

      expect(notificationService.createNotification).not.toHaveBeenCalled();
    });

    it('should ignore refunds of payments that are not facility top-ups', async () => {
      service.registerEventListeners();
      const refundCall = emitterService.on.mock.calls.find(
        (call: any[]) => call[0] === EventTypes.PAYMENT_REFUNDED
      );
      notificationService.createNotification.mockClear();

      await refundCall![1]({
        cuid: CUID,
        pytuid: 'NOT-A-PAYMENT',
        refundAmount: 100,
        chargeId: 'ch',
      });

      expect(notificationService.createNotification).not.toHaveBeenCalled();
    });

    it('should do nothing when the balance is already zero', async () => {
      const tenant = await createTenantWithLease(property, { status: LeaseStatus.TERMINATED });

      const result = await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      expect(result).toEqual({ action: 'none', amountInCents: 0 });
      expect(await FacilityLedgerEntry.countDocuments()).toBe(0);
      expect(await Payment.countDocuments()).toBe(0);
    });

    it('should still settle a later correction after a zero-balance settle', async () => {
      const tenant = await createTenantWithLease(property, { status: LeaseStatus.TERMINATED });
      await service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID);

      await service.adjustBalance(
        CUID,
        { luid: tenant.lease.luid },
        { amountInCents: 500, reason: 'Missed refund of a diesel overcharge' },
        MANAGER_ID
      );

      await expect(service.settleOnMoveOut(CUID, tenant.lease.luid, MANAGER_ID)).resolves.toEqual({
        action: 'refunded',
        amountInCents: 500,
      });
    });
  });

  // ── PM's own on/off (account settings) ─────────────────────────────────────

  describe('updateClientSetting', () => {
    beforeEach(async () => {
      await Client.collection.insertOne({ cuid: CUID, displayName: 'Facility Co', settings: {} });
    });

    it('should treat a client that never touched the switch as on', async () => {
      await expect(service.isAvailableForClient(CUID)).resolves.toBe(true);
    });

    it('should switch the wallet off when every wallet is at zero, and back on', async () => {
      await createTenantWithLease(property);

      await expect(service.updateClientSetting(CUID, false)).resolves.toEqual({ enabled: false });
      // The routes refuse wallet requests while it's off (facility.routes test)
      await expect(service.isAvailableForClient(CUID)).resolves.toBe(false);

      await expect(service.updateClientSetting(CUID, true)).resolves.toEqual({ enabled: true });
      await expect(service.isAvailableForClient(CUID)).resolves.toBe(true);
    });

    it('should refuse to switch off while a wallet still holds or owes money', async () => {
      const tenant = await createTenantWithLease(property);
      await fundWallet(tenant, 5000);

      await expect(service.updateClientSetting(CUID, false)).rejects.toThrow(BadRequestError);
      await expect(service.isAvailableForClient(CUID)).resolves.toBe(true);
    });

    it('should refuse to switch on when the plan does not include the wallet', async () => {
      await Subscription.updateOne({ cuid: CUID }, { $set: { planName: 'growth' } });

      await expect(service.updateClientSetting(CUID, true)).rejects.toThrow(ForbiddenError);
    });
  });

  // ── External unit owners (no lease) ────────────────────────────────────────

  describe('owner wallets', () => {
    interface OwnerFixture {
      profileId: Types.ObjectId;
      userId: Types.ObjectId;
      unitId: Types.ObjectId;
      puid: string;
    }

    /** A building unit owned by an outside person (role `owner`), billed for facilities. */
    const createOwnerWithUnit = async (
      options: { enrol?: boolean; overrides?: { itemKey: string; amountInCents: number }[] } = {}
    ): Promise<OwnerFixture> => {
      const user = await createTestUser(CUID, { roles: [ROLES.OWNER] });
      const profile = await createTestProfile(user._id, CLIENT_ID);
      const unit = await createTestPropertyUnit(CUID, property._id);
      await PropertyUnit.updateOne(
        { _id: unit._id },
        { $set: { unitOwner: { name: 'Ada Okafor', user: user._id } } }
      );
      if (options.enrol ?? true) {
        await service.updateOwnerBilling(
          CUID,
          unit.puid,
          { enabled: true, overrides: options.overrides },
          MANAGER_ID
        );
      }
      return {
        userId: user._id,
        profileId: profile._id as Types.ObjectId,
        puid: unit.puid,
        unitId: unit._id as Types.ObjectId,
      };
    };

    const ownerReader = (owner: OwnerFixture) => ({
      role: ROLES.OWNER,
      sub: owner.userId.toString(),
    });

    const walletIdOf = async (owner: OwnerFixture) => {
      const unit = await PropertyUnit.findById(owner.unitId).select('+unitOwner').lean();
      return unit!.unitOwner!.facility!.accountId!;
    };

    const ownerTopUp = (owner: OwnerFixture, overrides: Record<string, any> = {}) =>
      Payment.create({
        cuid: CUID,
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        paymentMethod: PaymentMethod.BANK_TRANSFER,
        status: PaymentRecordStatus.PAID,
        baseAmount: 60000,
        currency: 'USD',
        tenant: owner.profileId,
        propertyId: property._id,
        unitId: owner.unitId,
        dueDate: new Date(),
        paidAt: new Date(),
        ...overrides,
      });

    it('should open a wallet when an owner is enrolled', async () => {
      const owner = await createOwnerWithUnit();

      const unit = await PropertyUnit.findById(owner.unitId).select('+unitOwner').lean();
      expect(unit!.unitOwner!.facility).toMatchObject({ enabled: true, settledAt: null });
      expect(unit!.unitOwner!.facility!.accountId).toEqual(expect.any(String));
      expect(unit!.unitOwner!.facility!.enrolledAt).toBeInstanceOf(Date);
    });

    it('should bill lease units and owner units in one charge round', async () => {
      const tenant = await createTenantWithLease(property);
      const owner = await createOwnerWithUnit();
      const ownerWalletId = await walletIdOf(owner);

      await chargeDiesel([
        { accountId: tenant.lease.luid, amountInCents: 8000 },
        { accountId: ownerWalletId, amountInCents: 6000 },
      ]);

      await expect(balanceOf(tenant.lease)).resolves.toBe(-8000);
      await expect(facilityLedgerDAO.getBalance(CUID, ownerWalletId)).resolves.toBe(-6000);
      const ownerRow = await FacilityLedgerEntry.findOne({ accountId: ownerWalletId }).lean();
      expect(ownerRow).toMatchObject({
        accountType: FacilityAccountType.OWNER,
        tenant: owner.profileId,
        unitId: owner.unitId,
      });
      expect(ownerRow!.leaseId).toBeUndefined();
    });

    it('should charge an owner the fixed items once per period', async () => {
      const owner = await createOwnerWithUnit();
      const unit = (await PropertyUnit.findById(owner.unitId).select('+unitOwner'))!;
      const account = service.ownerUnitToAccount(unit);
      const periodStart = service.getPeriodStart(
        account,
        FacilityBillingFrequency.QUARTERLY,
        new Date()
      )!;

      await expect(service.chargeFixedItemsForPeriod(account, property, periodStart)).resolves.toBe(
        2
      );
      await expect(service.chargeFixedItemsForPeriod(account, property, periodStart)).resolves.toBe(
        0
      );
      await expect(facilityLedgerDAO.getBalance(CUID, account.accountId)).resolves.toBe(-50000);
    });

    it('should credit an owner top-up that has no lease, exactly once', async () => {
      const owner = await createOwnerWithUnit();
      const payment = await ownerTopUp(owner);

      await service.creditTopUp(payment);
      await service.creditTopUp(payment);

      await expect(facilityLedgerDAO.getBalance(CUID, await walletIdOf(owner))).resolves.toBe(
        60000
      );
    });

    it('should not credit a top-up paid by someone who no longer owns the unit', async () => {
      const owner = await createOwnerWithUnit();
      const formerOwnerProfile = await createTestProfile(new Types.ObjectId(), CLIENT_ID);
      const payment = await ownerTopUp(owner, { tenant: formerOwnerProfile._id });

      await service.creditTopUp(payment);

      await expect(facilityLedgerDAO.getBalance(CUID, await walletIdOf(owner))).resolves.toBe(0);
    });

    it('should let an owner read only their own wallet', async () => {
      const owner = await createOwnerWithUnit();
      const otherOwner = await createOwnerWithUnit();
      const tenant = await createTenantWithLease(property);
      await service.creditTopUp(await ownerTopUp(owner));

      const account = await service.getOwnerAccount(CUID, owner.puid, ownerReader(owner));
      expect(account).toMatchObject({
        puid: owner.puid,
        accountType: FacilityAccountType.OWNER,
        balanceInCents: 60000,
        enabled: true,
      });

      await expect(
        service.getOwnerAccount(CUID, owner.puid, ownerReader(otherOwner))
      ).rejects.toThrow(ForbiddenError);
      await expect(
        service.getOwnerAccount(CUID, owner.puid, {
          role: ROLES.TENANT,
          sub: tenant.userId.toString(),
        })
      ).rejects.toThrow(ForbiddenError);
      await expect(service.getOwnerAccount(CUID, owner.puid, STAFF_READER)).resolves.toMatchObject({
        balanceInCents: 60000,
      });
    });

    it('should list an owner’s units with property details and wallet', async () => {
      const owner = await createOwnerWithUnit();

      const [unit] = await service.getMyOwnedUnits(CUID, ownerReader(owner));

      expect(unit).toMatchObject({
        puid: owner.puid,
        bathrooms: expect.any(Number),
        property: { pid: property.pid, name: property.name },
        facility: { enabled: true, balanceInCents: 0 },
      });
      expect(unit.facility.items).toHaveLength(facilitySettings.items.length);
      await expect(service.getMyOwnedUnits(CUID, STAFF_READER)).rejects.toThrow(ForbiddenError);
    });

    it('should show owner units in the property summary', async () => {
      await createTenantWithLease(property);
      const owner = await createOwnerWithUnit();

      const summary = await service.getPropertySummary(CUID, property.pid, STAFF_READER, {});

      expect(summary.units).toHaveLength(2);
      expect(summary.units).toContainEqual(
        expect.objectContaining({
          accountId: await walletIdOf(owner),
          accountType: FacilityAccountType.OWNER,
          luid: null,
          // The unit page and owner wallet routes are keyed by the unit's puid
          puid: owner.puid,
        })
      );
      expect(summary.units).toContainEqual(
        expect.objectContaining({ accountType: FacilityAccountType.LEASE, puid: null })
      );
    });

    describe('getUnitOwner (staff unit page)', () => {
      it('should show staff the owner and their billing settings', async () => {
        const owner = await createOwnerWithUnit();

        const result = await service.getUnitOwner(CUID, owner.puid, STAFF_READER);

        expect(result).toMatchObject({
          puid: owner.puid,
          owner: { name: 'Ada Okafor', linked: true },
          facility: { enabled: true, accountId: await walletIdOf(owner), settledAt: null },
        });
      });

      it('should work before billing is switched on', async () => {
        const owner = await createOwnerWithUnit({ enrol: false });

        const result = await service.getUnitOwner(CUID, owner.puid, STAFF_READER);

        expect(result.owner).toMatchObject({ linked: true });
        expect(result.facility).toMatchObject({ enabled: false, accountId: null });
      });

      it('should return no owner for a unit nobody owns', async () => {
        const unit = await createTestPropertyUnit(CUID, property._id);

        const result = await service.getUnitOwner(CUID, unit.puid, STAFF_READER);

        expect(result.owner).toBeNull();
      });

      it('should refuse owners and tenants', async () => {
        const owner = await createOwnerWithUnit();
        const tenant = await createTenantWithLease(property);

        await expect(service.getUnitOwner(CUID, owner.puid, ownerReader(owner))).rejects.toThrow(
          ForbiddenError
        );
        await expect(
          service.getUnitOwner(CUID, owner.puid, {
            role: ROLES.TENANT,
            sub: tenant.userId.toString(),
          })
        ).rejects.toThrow(ForbiddenError);
      });
    });

    it('should refuse to bill the owner when the unit’s tenant already pays through a lease', async () => {
      const owner = await createOwnerWithUnit({ enrol: false });
      const tenant = await createTenantWithLease(property);
      await Lease.collection.updateOne(
        { _id: tenant.lease._id },
        { $set: { 'property.unitId': owner.unitId } }
      );

      await expect(
        service.updateOwnerBilling(CUID, owner.puid, { enabled: true }, MANAGER_ID)
      ).rejects.toThrow(BadRequestError);
    });

    it('should settle only after billing is off, and start a later enrolment with a fresh wallet', async () => {
      const owner = await createOwnerWithUnit();
      const firstWalletId = await walletIdOf(owner);
      await service.creditTopUp(await ownerTopUp(owner, { baseAmount: 9000 }));

      await expect(service.settleOwnerAccount(CUID, owner.puid, MANAGER_ID)).rejects.toThrow(
        BadRequestError
      );

      await service.updateOwnerBilling(CUID, owner.puid, { enabled: false }, MANAGER_ID);
      await expect(service.settleOwnerAccount(CUID, owner.puid, MANAGER_ID)).resolves.toEqual({
        action: 'refunded',
        amountInCents: 9000,
      });
      await expect(facilityLedgerDAO.getBalance(CUID, firstWalletId)).resolves.toBe(0);

      await service.updateOwnerBilling(CUID, owner.puid, { enabled: true }, MANAGER_ID);
      const secondWalletId = await walletIdOf(owner);
      expect(secondWalletId).not.toBe(firstWalletId);
      await expect(facilityLedgerDAO.getBalance(CUID, secondWalletId)).resolves.toBe(0);
    });

    it('should say a wallet still needs settling when billing is switched off with money in it', async () => {
      const owner = await createOwnerWithUnit();
      await service.creditTopUp(await ownerTopUp(owner, { baseAmount: 5000 }));

      const result = await service.updateOwnerBilling(
        CUID,
        owner.puid,
        { enabled: false },
        MANAGER_ID
      );

      expect(result).toMatchObject({ enabled: false, needsSettlement: true });
    });

    it('should not ask to settle an empty wallet with no open bills', async () => {
      const owner = await createOwnerWithUnit();

      const result = await service.updateOwnerBilling(
        CUID,
        owner.puid,
        { enabled: false },
        MANAGER_ID
      );

      expect(result.needsSettlement).toBe(false);
    });

    it('should leave out an enrolled owner whose wallet id is missing', async () => {
      const owner = await createOwnerWithUnit();
      await PropertyUnit.updateOne(
        { _id: owner.unitId },
        { $set: { 'unitOwner.facility.accountId': null } }
      );

      const { accounts } = await service.listEnrolledOwnerAccounts(1, 50);
      const summary = await service.getPropertySummary(CUID, property.pid, STAFF_READER, {});

      expect(accounts.some((account) => account.unitId?.equals(owner.unitId))).toBe(false);
      expect(summary.units.filter((unit) => unit.accountType === 'owner')).toHaveLength(0);
    });

    it('should link staff to the owned unit page for an owner wallet', async () => {
      const owner = await createOwnerWithUnit();
      const unit = await PropertyUnit.findById(owner.unitId).select('+unitOwner');

      const url = (service as any).staffWalletUrl(service.ownerUnitToAccount(unit!), property);

      expect(url).toBe(`/properties/${CUID}/${property.pid}/units/${owner.puid}?tab=facility`);
    });

    it('should link the owner to their own portal wallet by uid', async () => {
      const owner = await createOwnerWithUnit();
      const unit = await PropertyUnit.findById(owner.unitId).select('+unitOwner');
      const ownerUser = await User.findById(owner.userId).lean();

      const url = await (service as any).walletHolderUrl(service.ownerUnitToAccount(unit!));

      expect(url).toBe(`/tenants/${CUID}/${ownerUser!.uid}/facility`);
    });

    it('should refuse to build a wallet for a unit with no enrolled owner', async () => {
      const owner = await createOwnerWithUnit({ enrol: false });
      const unit = await PropertyUnit.findById(owner.unitId).select('+unitOwner');

      expect(() => service.ownerUnitToAccount(unit!)).toThrow(BadRequestError);
    });

    it('should bill an owner who owes on settlement with a final bill tied to their unit', async () => {
      const owner = await createOwnerWithUnit();
      await chargeDiesel([{ accountId: await walletIdOf(owner), amountInCents: 4000 }]);
      await service.updateOwnerBilling(CUID, owner.puid, { enabled: false }, MANAGER_ID);

      await expect(service.settleOwnerAccount(CUID, owner.puid, MANAGER_ID)).resolves.toEqual({
        action: 'billed',
        amountInCents: 4000,
      });
      const finalBill = await Payment.findOne({ cuid: CUID, unitId: owner.unitId }).lean();
      expect(finalBill).toMatchObject({
        paymentType: PaymentRecordType.FACILITY_TOPUP,
        status: PaymentRecordStatus.PENDING,
        baseAmount: 4000,
        tenant: owner.profileId,
      });
      expect(finalBill!.lease).toBeUndefined();
    });
  });
});

describe('PaymentDAO — facility top-ups are not revenue (integration)', () => {
  const CUID = 'FAC_STATS_CUID';
  const paymentDAO = new PaymentDAO({ paymentModel: Payment });
  let tenantProfileId: Types.ObjectId;
  let leaseId: Types.ObjectId;

  const createPayment = (overrides: Record<string, any>) =>
    Payment.create({
      cuid: CUID,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      currency: 'USD',
      tenant: tenantProfileId,
      lease: leaseId,
      dueDate: new Date(),
      ...overrides,
    });

  beforeEach(async () => {
    await clearTestDatabase();
    const property = await createTestProperty(CUID, new Types.ObjectId());
    const userId = new Types.ObjectId();
    const profile = await createTestProfile(userId, new Types.ObjectId());
    tenantProfileId = profile._id as Types.ObjectId;
    const lease = await createTestLease(property._id, userId, CUID);
    leaseId = lease._id;

    await createPayment({
      paymentType: PaymentRecordType.RENT,
      status: PaymentRecordStatus.PAID,
      baseAmount: 100000,
      paidAt: new Date(),
    });
    await createPayment({
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      status: PaymentRecordStatus.PAID,
      baseAmount: 50000,
      paidAt: new Date(),
    });
    await createPayment({
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      status: PaymentRecordStatus.PENDING,
      baseAmount: 20000,
      description: faker.lorem.words(2),
    });
  });

  it('getPaymentStats should count only rent in revenue, pending and totals', async () => {
    const stats = await paymentDAO.getPaymentStats(CUID);

    const usd = stats.byCurrency.find((row) => row.currency === 'USD')!;
    expect(usd.totalRevenue).toBe(100000);
    expect(usd.monthRevenue).toBe(100000);
    expect(usd.pendingAmount).toBe(0);
    expect(stats.totalCount).toBe(1);
  });

  it('getIncomeByPropertyAndCurrency should leave facility top-ups out of P&L income', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const income = await paymentDAO.getIncomeByPropertyAndCurrency(CUID, {
      $gte: new Date(Date.now() - dayMs),
      $lte: new Date(Date.now() + dayMs),
    });

    expect(income).toHaveLength(1);
    expect(income[0].total).toBe(100000);
  });
});
