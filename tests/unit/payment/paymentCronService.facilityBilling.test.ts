import dayjs from 'dayjs';
import { Types } from 'mongoose';

jest.mock('@shared/middlewares', () => ({
  preventTenantConflict: jest.requireActual('@shared/middlewares/middleware').preventTenantConflict,
}));
jest.mock('@di/index', () => ({ container: {} }));

import { FacilityService } from '@services/facility/facility.service';
import { PaymentCronService } from '@services/payments/paymentCron.service';
import { PaymentRecordType, PaymentMethod } from '@interfaces/payments.interface';
import {
  FacilityBillingFrequency,
  FacilityAccountType,
  FacilityItemKind,
} from '@interfaces/facility.interface';

const CUID = 'CLIENT_NG';
const PERIOD_START = dayjs().startOf('day').subtract(10, 'day').toDate();

const makeLease = () => ({
  _id: new Types.ObjectId(),
  luid: 'LEASE0000001',
  cuid: CUID,
  tenantId: new Types.ObjectId(),
  property: { id: new Types.ObjectId() },
  duration: { startDate: new Date('2025-01-01'), endDate: dayjs().add(1, 'year').toDate() },
  fees: { currency: 'NGN', acceptedPaymentMethod: 'bank-transfer', facility: { enabled: true } },
});

const makeProperty = () => ({
  _id: new Types.ObjectId(),
  facility: {
    billingFrequency: FacilityBillingFrequency.QUARTERLY,
    lowBalanceThresholdInCents: 0,
    items: [{ key: 'SECURITY0001' }],
  },
});

const effectiveItems = [
  { key: 'SECURITY0001', name: 'Security', kind: FacilityItemKind.FIXED, amountInCents: 150000 },
  { key: 'DIESEL000001', name: 'Diesel', kind: FacilityItemKind.VARIABLE, amountInCents: 300000 },
];

// An external owner's wallet: billed through the unit, with no lease
const makeOwnerAccount = () => ({
  accountType: FacilityAccountType.OWNER,
  accountId: 'OWNERWALLET1',
  cuid: CUID,
  propertyId: new Types.ObjectId(),
  unitId: new Types.ObjectId(),
  unitNumber: '5',
  billedUserId: new Types.ObjectId(),
  overrides: [],
  currency: 'NGN',
  acceptedPaymentMethod: 'bank-transfer',
  periodAnchorDate: new Date('2025-01-01'),
});

const makeService = (
  opts: { available?: boolean; existingBill?: boolean; leases?: boolean; owners?: boolean } = {}
) => {
  const lease = makeLease();
  const ownerAccount = makeOwnerAccount();
  const property = makeProperty();
  const paymentDAO = {
    findFirst: jest.fn().mockResolvedValue(opts.existingBill ? { pytuid: 'PYT-OLD' } : null),
    insert: jest.fn().mockResolvedValue({ pytuid: 'PYT-NEW', currency: 'NGN' }),
  };
  const ownerProfileId = new Types.ObjectId();
  const realFacility = new FacilityService({
    profileDAO: { findFirst: jest.fn().mockResolvedValue({ _id: ownerProfileId }) },
  } as any);
  const facilityService = {
    isAvailableForClient: jest.fn().mockResolvedValue(opts.available ?? true),
    getPeriodStart: jest.fn().mockReturnValue(PERIOD_START),
    getEffectiveItems: jest.fn().mockReturnValue(effectiveItems),
    chargeFixedItemsForPeriod: jest.fn().mockResolvedValue(1),
    leaseToAccount: jest.fn((l: any) => realFacility.leaseToAccount(l)),
    billFilterFor: jest.fn((a: any) => realFacility.billFilterFor(a)),
    listEnrolledOwnerAccounts: jest
      .fn()
      .mockResolvedValue({ accounts: opts.owners ? [ownerAccount] : [], hasMore: false }),
  };
  const emitterService = { emit: jest.fn(), on: jest.fn() };

  const service = new PaymentCronService({
    maintenancePaymentService: {} as any,
    paystackPaymentService: {} as any,
    subscriptionPlanConfig: {} as any,
    paymentGatewayService: {} as any,
    paystackService: {} as any,
    paymentProcessorDAO: {} as any,
    emitterService: emitterService as any,
    subscriptionDAO: {} as any,
    queueFactory: {} as any,
    smsService: {} as any,
    invoiceDAO: {} as any,
    profileDAO: { findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }) } as any,
    paymentDAO: paymentDAO as any,
    clientDAO: {} as any,
    leaseDAO: {
      list: jest.fn().mockResolvedValue({ items: (opts.leases ?? true) ? [lease] : [] }),
    } as any,
    propertyDAO: { findFirst: jest.fn().mockResolvedValue(property) } as any,
    facilityService: facilityService as any,
  });

  return {
    service: service as any,
    paymentDAO,
    facilityService,
    emitterService,
    lease,
    ownerAccount,
    ownerProfileId,
  };
};

describe('PaymentCronService — facility wallet billing', () => {
  it('registers the daily facility-billing job', async () => {
    const { service } = makeService();
    const jobs = await service.getCronJobs();
    expect(jobs.map((job: any) => job.name)).toContain('payment.facility-billing');
  });

  it('creates a separate facility top-up bill (never rent) and charges fixed items', async () => {
    const { service, paymentDAO, facilityService, lease } = makeService();

    await service.processFacilityBilling();

    expect(paymentDAO.insert).toHaveBeenCalledTimes(1);
    const bill = paymentDAO.insert.mock.calls[0][0];
    expect(bill.paymentType).toBe(PaymentRecordType.FACILITY_TOPUP);
    expect(bill.baseAmount).toBe(450000);
    expect(bill.lineItems).toEqual([
      { description: 'Security', amountInCents: 150000 },
      { description: 'Diesel', amountInCents: 300000 },
    ]);
    expect(bill.paymentMethod).toBe(PaymentMethod.BANK_TRANSFER);
    expect(bill.period).toEqual({
      month: PERIOD_START.getMonth() + 1,
      year: PERIOD_START.getFullYear(),
    });
    // Period started in the past, so the bill is due today rather than already overdue
    expect(dayjs(bill.dueDate).isSame(dayjs().startOf('day'), 'day')).toBe(true);
    expect(facilityService.chargeFixedItemsForPeriod).toHaveBeenCalledWith(
      expect.objectContaining({ accountType: FacilityAccountType.LEASE, accountId: lease.luid }),
      expect.anything(),
      PERIOD_START
    );
    expect(bill.lease).toEqual(lease._id);
  });

  it('bills an external owner through their unit, with no lease', async () => {
    const { service, paymentDAO, facilityService, ownerAccount, ownerProfileId } = makeService({
      leases: false,
      owners: true,
    });

    await service.processFacilityBilling();

    expect(paymentDAO.insert).toHaveBeenCalledTimes(1);
    const bill = paymentDAO.insert.mock.calls[0][0];
    expect(bill).toMatchObject({
      paymentType: PaymentRecordType.FACILITY_TOPUP,
      baseAmount: 450000,
      currency: 'NGN',
      propertyId: ownerAccount.propertyId,
      unitId: ownerAccount.unitId,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
    });
    expect(bill.lease).toBeUndefined();
    // The duplicate check looks for this owner's lease-less bill on the unit, so a previous
    // owner's bill for the same period never stops a new owner's first bill. Bills store the
    // owner's profile, not their user id, or every run would add another bill.
    expect(paymentDAO.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        lease: null,
        unitId: ownerAccount.unitId,
        tenant: ownerProfileId,
      })
    );
    expect(facilityService.chargeFixedItemsForPeriod).toHaveBeenCalledWith(
      ownerAccount,
      expect.anything(),
      PERIOD_START
    );
  });

  it('does not create a second bill for a period that already has one', async () => {
    const { service, paymentDAO, facilityService } = makeService({ existingBill: true });

    await service.processFacilityBilling();

    expect(paymentDAO.insert).not.toHaveBeenCalled();
    // Fixed charges are still checked — the ledger's unique index keeps them to one per period
    expect(facilityService.chargeFixedItemsForPeriod).toHaveBeenCalled();
  });

  it('skips clients whose plan or platform flag does not include the facility wallet', async () => {
    const { service, paymentDAO, facilityService } = makeService({ available: false });

    await service.processFacilityBilling();

    expect(paymentDAO.insert).not.toHaveBeenCalled();
    expect(facilityService.chargeFixedItemsForPeriod).not.toHaveBeenCalled();
  });
});

describe('PaymentCronService — collecting the move-out facility bill', () => {
  const captureFilter = async (
    method: 'autoChargeOverdueMaintenancePayments' | 'sendPadPreDebitNotices'
  ) => {
    const { service } = makeService();
    let captured: any;
    service.iteratePaymentBatches = jest.fn((filter: any) => {
      captured = filter;
      return (async function* () {})();
    });
    service.buildCuidFilter = jest.fn().mockResolvedValue({});
    await service[method]('UTC');
    return captured;
  };

  const finalBill = {
    paymentType: PaymentRecordType.FACILITY_TOPUP,
    paymentSource: 'pm_initiated',
  };

  it('auto-charges the overdue move-out bill like a maintenance charge', async () => {
    const filter = await captureFilter('autoChargeOverdueMaintenancePayments');
    expect(filter.$or).toEqual(expect.arrayContaining([finalBill]));
    // Regular cron top-ups never match: they are created with paymentSource 'cron'
    expect(filter.$or).not.toEqual(
      expect.arrayContaining([{ paymentType: PaymentRecordType.FACILITY_TOPUP }])
    );
  });

  it('sends the PAD pre-debit notice for the move-out bill before a bank debit', async () => {
    const filter = await captureFilter('sendPadPreDebitNotices');
    expect(filter.$or).toEqual(expect.arrayContaining([finalBill]));
  });
});

describe('PaymentCronService — no platform fee when auto-charging facility money', () => {
  const runCharge = async (paymentType: PaymentRecordType) => {
    const { service } = makeService();
    const tenantUserId = new Types.ObjectId().toString();
    service.profileDAO.findFirst = jest.fn().mockResolvedValue({
      tenantInfo: {
        paymentGatewayCustomers: new Map([['platform', 'cus_1']]),
        paymentMethods: new Map([['acct_1', 'pm_card']]),
        paymentMandates: new Map(),
      },
    });
    service.paymentProcessorDAO.findClientProcessor = jest
      .fn()
      .mockResolvedValue({ accountId: 'acct_1', chargesEnabled: true });
    service.subscriptionDAO.findFirst = jest.fn().mockResolvedValue({ planName: 'portfolio' });
    const calculateRentFees = jest.fn().mockReturnValue({ applicationFee: 0 });
    service.subscriptionPlanConfig.getTransactionFeePercent = jest.fn().mockReturnValue(3.9);
    service.subscriptionPlanConfig.calculateRentFees = calculateRentFees;
    service.createTenantCharge = jest.fn().mockResolvedValue({ chargeId: 'ch_1' });
    service.paymentDAO.updateById = jest.fn().mockResolvedValue({});
    service.payInvoice = jest.fn().mockResolvedValue({});

    await service
      .payPendingChargeInternal(
        {
          cuid: CUID,
          pytuid: 'PYT-1',
          paymentType,
          baseAmount: 7000,
          currency: 'NGN',
          lineItems: [{ description: 'Final facility balance', amountInCents: 7000 }],
        },
        tenantUserId
      )
      .catch(() => undefined);
    return calculateRentFees.mock.calls[0];
  };

  it('uses a 0% platform rate for the move-out facility bill', async () => {
    expect(await runCharge(PaymentRecordType.FACILITY_TOPUP)).toEqual([7000, 0]);
  });

  it('keeps the plan rate for maintenance charges', async () => {
    expect(await runCharge(PaymentRecordType.MAINTENANCE)).toEqual([7000, 3.9]);
  });
});
