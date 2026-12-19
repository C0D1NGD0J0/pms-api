import { join } from 'path';
import { Types } from 'mongoose';
import { readFileSync } from 'fs';
import { t } from '@shared/languages';

// Break the circular import chain: payments.service → @shared/middlewares → @di/index → registerResources → payments.service (undefined)
jest.mock('@shared/middlewares', () => ({
  preventTenantConflict: jest.requireActual('@shared/middlewares/middleware').preventTenantConflict,
}));
jest.mock('@di/index', () => ({ container: {} }));

import { InvoiceDAO } from '@dao/invoiceDAO';
import { envVariables } from '@shared/config';
import { EventTypes } from '@interfaces/events.interface';
import { EventEmitterService } from '@services/eventEmitter';
import { PaymentService } from '@services/payments/payments.service';
import { StripeService } from '@services/external/stripe/stripe.service';
import { PaymentCronService } from '@services/payments/paymentCron.service';
import { RentPaymentService } from '@services/payments/rentPayment.service';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { PayoutAccountService } from '@services/payments/payoutAccount.service';
import { PaymentWebhookService } from '@services/payments/paymentWebhook.service';
import { TenantPaymentStatus, InvoiceStatus } from '@interfaces/invoice.interface';
import { SubscriptionPlanConfig, subscriptionPlanConfig } from '@services/subscription';
import { MaintenancePaymentService } from '@services/payments/maintenancePayment.service';
import {
  PaymentGatewayService,
  PROVIDER_UNAVAILABLE,
} from '@services/paymentGateway/paymentGateway.service';
import {
  ServiceUnavailableError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentErrorCode,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  PaymentProcessorDAO,
  SubscriptionDAO,
  PaymentDAO,
  ProfileDAO,
  ClientDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';

// ── Shared constants ──────────────────────────────────────────────────────────

const CUID = 'MMQHHVX09JJT';
const PYTUID = 'PYT001';

// ── Shared helpers ────────────────────────────────────────────────────────────

const makePayment = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  pytuid: PYTUID,
  cuid: CUID,
  status: PaymentRecordStatus.PENDING,
  paymentType: PaymentRecordType.RENT,
  baseAmount: 150000,
  processingFee: 2900,
  dueDate: new Date('2026-03-01'),
  tenant: new Types.ObjectId(),
  notes: [],
  ...overrides,
});

const makeServiceWithMocks = (
  overrides: Partial<{
    paymentDAO: jest.Mocked<PaymentDAO>;
    clientDAO: jest.Mocked<ClientDAO>;
    profileDAO: jest.Mocked<ProfileDAO>;
    leaseDAO: jest.Mocked<LeaseDAO>;
    paymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
    paymentGatewayService: jest.Mocked<PaymentGatewayService>;
    paystackService: Record<string, jest.Mock>;
    subscriptionDAO: jest.Mocked<SubscriptionDAO>;
    emitterService: { emit: jest.Mock; on: jest.Mock };
    stripeService: { createPaymentCheckoutSession: jest.Mock };
    userDAO: jest.Mocked<UserDAO>;
  }> = {}
) => {
  const paymentDAO = (overrides.paymentDAO ?? {
    list: jest.fn().mockResolvedValue({ items: [], pagination: null }),
    startSession: jest.fn().mockResolvedValue({}),
    withTransaction: jest.fn((_session: unknown, cb: (s: unknown) => unknown) => cb(_session)),
  }) as jest.Mocked<PaymentDAO>;
  const clientDAO = (overrides.clientDAO ?? {}) as jest.Mocked<ClientDAO>;
  const profileDAO = (overrides.profileDAO ?? {
    findFirst: jest.fn().mockResolvedValue(null),
  }) as jest.Mocked<ProfileDAO>;
  const leaseDAO = (overrides.leaseDAO ?? {}) as jest.Mocked<LeaseDAO>;
  const paymentProcessorDAO = (overrides.paymentProcessorDAO ?? {
    findFirst: jest.fn().mockResolvedValue(null),
    findClientProcessor: jest.fn().mockResolvedValue(null),
    findByVuid: jest.fn().mockResolvedValue(null),
  }) as jest.Mocked<PaymentProcessorDAO>;
  const paymentGatewayService = (overrides.paymentGatewayService ??
    {}) as jest.Mocked<PaymentGatewayService>;
  const paystackService = (overrides.paystackService ?? {}) as any;
  const emitterService = (overrides.emitterService ?? { emit: jest.fn(), on: jest.fn() }) as any;
  const subscriptionDAO = (overrides.subscriptionDAO ?? {
    findFirst: jest.fn().mockResolvedValue(null),
    incrementUsageCounter: jest.fn().mockResolvedValue({ matched: true, modified: true }),
  }) as jest.Mocked<SubscriptionDAO>;
  const userDAO = (overrides.userDAO ?? {}) as jest.Mocked<UserDAO>;
  const stripeService = (overrides.stripeService ?? {
    createPaymentCheckoutSession: jest.fn(),
    getPaymentIntentReceiptUrl: jest.fn().mockResolvedValue(null),
    getPaymentIntentChargeInfo: jest.fn().mockResolvedValue({ chargeId: null, receiptUrl: null }),
    getInvoicePaymentDetails: jest.fn().mockResolvedValue({ chargeId: null }),
  }) as any;
  const subscriptionPlanConfig = {
    calculatePaymentGatewayFee: jest.fn().mockReturnValue(80),
    calculateAchApplicationFee: jest.fn().mockReturnValue(100),
    getTransactionFeePercent: jest.fn().mockReturnValue(2.5),
    getManualRecordQuota: jest.fn().mockReturnValue(3),
    calculateRentFees: SubscriptionPlanConfig.prototype.calculateRentFees,
  } as unknown as jest.Mocked<SubscriptionPlanConfig>;
  const queueFactory = { getQueue: jest.fn() } as any;
  const invoiceDAO = {} as any;

  const paymentWebhookService = new PaymentWebhookService({
    paymentGatewayService,
    paymentProcessorDAO,
    subscriptionPlanConfig,
    subscriptionDAO,
    emitterService,
    stripeService: stripeService as unknown as StripeService,
    smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
    userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
    profileDAO,
    paymentDAO,
    invoiceDAO,
  });

  const payoutAccountService = new PayoutAccountService({
    paymentGatewayService,
    paystackService,
    emitterService,
    paymentProcessorDAO,
    profileDAO,
    clientDAO,
    vendorDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve(null)) } as any,
    authCache: { invalidateCurrentUser: jest.fn().mockResolvedValue(undefined) } as any,
  });

  const maintenancePaymentService = new MaintenancePaymentService({
    maintenanceRequestDAO: {} as any,
    paymentGatewayService,
    paystackService,
    paymentProcessorDAO,
    subscriptionPlanConfig,
    emitterService,
    subscriptionDAO,
    smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
    invoiceDAO,
    profileDAO,
    paymentDAO,
    clientDAO,
    vendorDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve(null)) } as any,
    leaseDAO,
    userDAO,
  });

  const paymentCronService = new PaymentCronService({
    paystackPaymentService: ((overrides as any).paystackPaymentService ?? {}) as any,
    maintenancePaymentService,
    paymentGatewayService,
    paystackService,
    paymentProcessorDAO,
    subscriptionPlanConfig,
    emitterService,
    subscriptionDAO,
    stripeService: stripeService as unknown as StripeService,
    smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
    invoiceDAO,
    queueFactory,
    profileDAO,
    paymentDAO,
    clientDAO,
    leaseDAO,
  });

  const rentPaymentService = new RentPaymentService({
    propertyUnitDAO: { findFirst: jest.fn().mockResolvedValue(null) } as any,
    paystackPaymentService: ((overrides as any).paystackPaymentService ?? {}) as any,
    subscriptionPlanConfig,
    paymentGatewayService,
    paymentWebhookService,
    paymentProcessorDAO,
    emitterService,
    subscriptionDAO,
    paymentCronService,
    queueFactory,
    paymentDAO,
    profileDAO,
    userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
    clientDAO,
    leaseDAO,
  });

  return new PaymentService({
    s3Service: (overrides as any).s3Service,
    maintenancePaymentService,
    paymentWebhookService,
    payoutAccountService,
    paystackPaymentService: ((overrides as any).paystackPaymentService ?? {}) as any,
    paymentCronService,
    rentPaymentService,
    subscriptionPlanConfig,
    paymentGatewayService,
    paymentProcessorDAO,
    emitterService,
    subscriptionDAO,
    stripeService: stripeService as unknown as StripeService,
    invoiceDAO,
    paymentDAO,
    profileDAO,
    propertyDAO: {} as any,
    propertyUnitDAO: {} as any,
    maintenanceRequestDAO: {} as any,
    vendorDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve(null)) } as any,
    clientDAO,
    leaseDAO,
    userDAO,
  });
};

// ═════════════════════════════════════════════════════════════════════════════
// setup payment method webhooks
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - setup payment method webhooks', () => {
  const tenantId = new Types.ObjectId().toString();
  const pmAccountId = 'acct_pm_123';
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn().mockResolvedValue({ accountId: pmAccountId }),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      retrievePaymentMethod: jest.fn().mockResolvedValue({
        success: true,
        data: { type: 'acss_debit' },
      }),
      updateCustomerDefaultPaymentMethod: jest.fn().mockResolvedValue({
        success: true,
      }),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockProfileDAO = {
      update: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
      profileDAO: mockProfileDAO,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('saves payment method and mandate from setup_intent.succeeded', async () => {
    await paymentService.handleSetupIntentSucceeded({
      id: 'seti_123',
      metadata: { tenantId, cuid: CUID },
      customer: 'cus_123',
      payment_method: 'pm_123',
      mandate: 'mandate_123',
    });

    expect(mockProfileDAO.update).toHaveBeenCalledWith(
      {
        user: new Types.ObjectId(tenantId),
        [`tenantInfo.padMandateDetails.${pmAccountId}.mandateId`]: { $ne: 'mandate_123' },
      },
      {
        $set: expect.objectContaining({
          [`tenantInfo.paymentMethods.${pmAccountId}`]: 'pm_123',
          [`tenantInfo.paymentMandates.${pmAccountId}`]: 'mandate_123',
          [`tenantInfo.padMandateDetails.${pmAccountId}`]: expect.objectContaining({
            mandateId: 'mandate_123',
            frequency: 'monthly',
            amount: 0,
          }),
        }),
      }
    );
    expect(mockPaymentGatewayService.updateCustomerDefaultPaymentMethod).toHaveBeenCalledWith(
      expect.anything(),
      'cus_123',
      'pm_123'
    );
  });

  it('does not save a bank debit payment method when the mandate is missing', async () => {
    await paymentService.handleSetupIntentSucceeded({
      id: 'seti_123',
      metadata: { tenantId, cuid: CUID },
      customer: 'cus_123',
      payment_method: 'pm_123',
      mandate: null,
    });

    expect(mockProfileDAO.update).not.toHaveBeenCalled();
    expect(mockPaymentGatewayService.updateCustomerDefaultPaymentMethod).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// cancelPayment
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - cancelPayment', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const mockTenantUserId = new Types.ObjectId();
  const mockTenantProfile = { _id: new Types.ObjectId(), user: mockTenantUserId };

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      updateById: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = { findById: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentGatewayService = {
      cancelCharge: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };

    mockProfileDAO.findById.mockResolvedValue(mockTenantProfile as any);
    mockPaymentGatewayService.cancelCharge.mockResolvedValue({ success: true, data: null } as any);

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      paymentGatewayService: mockPaymentGatewayService,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should cancel a pending payment', async () => {
    const payment = makePayment();
    const cancelled = { ...payment, status: PaymentRecordStatus.CANCELLED };

    mockClientDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId(), cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue(cancelled as any);

    const result = await paymentService.cancelPayment(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(result.data.status).toBe(PaymentRecordStatus.CANCELLED);
  });

  it('should cancel an overdue payment', async () => {
    const payment = makePayment({ status: PaymentRecordStatus.OVERDUE });
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    const result = await paymentService.cancelPayment(CUID, PYTUID);
    expect(result.success).toBe(true);
  });

  it('should include a cancellation note when reason is provided', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID, 'Tenant moved out');

    expect(mockPaymentDAO.updateById.mock.calls[0][1]).toMatchObject({
      status: PaymentRecordStatus.CANCELLED,
      $push: { notes: expect.objectContaining({ note: 'Cancelled: Tenant moved out' }) },
    });
  });

  it('should not add notes when no reason is provided', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID);

    expect(mockPaymentDAO.updateById.mock.calls[0][1].$push).toBeUndefined();
  });

  it('should throw BadRequestError when cuid or pytuid is missing', async () => {
    await expect(paymentService.cancelPayment('', PYTUID)).rejects.toThrow(BadRequestError);
    await expect(paymentService.cancelPayment(CUID, '')).rejects.toThrow(BadRequestError);
  });

  it('should throw NotFoundError when client or payment does not exist', async () => {
    mockClientDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.cancelPayment(CUID, PYTUID)).rejects.toThrow(NotFoundError);

    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.cancelPayment(CUID, PYTUID)).rejects.toThrow(NotFoundError);
  });

  describe('voiding a PAID manual entry', () => {
    const MANAGER_ID = new Types.ObjectId().toString();
    const makeManualPaid = (overrides: Record<string, any> = {}) =>
      makePayment({ status: PaymentRecordStatus.PAID, isManualEntry: true, ...overrides });

    beforeEach(() => {
      mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
      (mockPaymentDAO as any).update = jest.fn();
    });

    it('lets a manager void a manual PAID entry with a reason, without any gateway call', async () => {
      const payment = makeManualPaid();
      mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
      (mockPaymentDAO as any).update.mockReturnValue(
        Promise.resolve({ ...payment, status: PaymentRecordStatus.CANCELLED })
      );

      const result = await paymentService.cancelPayment(CUID, PYTUID, 'Entered twice', {
        role: 'manager',
        userId: MANAGER_ID,
      });

      expect(result.data.status).toBe(PaymentRecordStatus.CANCELLED);
      expect((mockPaymentDAO as any).update).toHaveBeenCalledWith(
        expect.objectContaining({ status: PaymentRecordStatus.PAID, isManualEntry: true }),
        expect.objectContaining({
          $set: expect.objectContaining({ status: PaymentRecordStatus.CANCELLED }),
          $push: {
            notes: expect.objectContaining({
              note: 'Manual entry voided: Entered twice',
              author: MANAGER_ID,
            }),
          },
        })
      );
      expect(mockPaymentGatewayService.cancelCharge).not.toHaveBeenCalled();
    });

    it('rejects staff and callers without a role', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(makeManualPaid() as any);

      await expect(
        paymentService.cancelPayment(CUID, PYTUID, 'oops', { role: 'staff', userId: MANAGER_ID })
      ).rejects.toThrow(ForbiddenError);
      await expect(paymentService.cancelPayment(CUID, PYTUID, 'oops')).rejects.toThrow(
        ForbiddenError
      );
      expect((mockPaymentDAO as any).update).not.toHaveBeenCalled();
    });

    it('requires a reason', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(makeManualPaid() as any);
      await expect(
        paymentService.cancelPayment(CUID, PYTUID, '  ', { role: 'admin', userId: MANAGER_ID })
      ).rejects.toThrow(BadRequestError);
    });

    it('never voids a paid online payment', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(
        makeManualPaid({ isManualEntry: false, gatewayChargeId: 'ch_1' }) as any
      );
      await expect(
        paymentService.cancelPayment(CUID, PYTUID, 'x', { role: 'super-admin', userId: MANAGER_ID })
      ).rejects.toThrow('refund it instead');
    });
  });

  it('should throw BadRequestError when payment is already PAID or CANCELLED', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);

    mockPaymentDAO.findFirst.mockResolvedValue(
      makePayment({ status: PaymentRecordStatus.PAID }) as any
    );
    await expect(paymentService.cancelPayment(CUID, PYTUID)).rejects.toThrow(BadRequestError);

    mockPaymentDAO.findFirst.mockResolvedValue(
      makePayment({ status: PaymentRecordStatus.CANCELLED }) as any
    );
    await expect(paymentService.cancelPayment(CUID, PYTUID)).rejects.toThrow(BadRequestError);
  });

  it('should call updateById with the correct payment _id', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID);

    expect(mockPaymentDAO.updateById).toHaveBeenCalledWith(
      payment._id.toString(),
      expect.objectContaining({ status: PaymentRecordStatus.CANCELLED })
    );
  });

  // ── Stripe invoice voiding ──────────────────────────────────────────────────

  it('should void the Stripe invoice when gatewayPaymentId exists', async () => {
    const payment = makePayment({ gatewayPaymentId: 'in_test_abc123' });
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID);

    expect(mockPaymentGatewayService.cancelCharge).toHaveBeenCalledWith('stripe', 'in_test_abc123');
  });

  it('should skip Stripe void when no gatewayPaymentId exists', async () => {
    const payment = makePayment({ gatewayPaymentId: undefined });
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID);

    expect(mockPaymentGatewayService.cancelCharge).not.toHaveBeenCalled();
  });

  it('should still cancel locally when Stripe void fails', async () => {
    const payment = makePayment({ gatewayPaymentId: 'in_test_fail' });
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);
    mockPaymentGatewayService.cancelCharge.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe error',
    } as any);

    const result = await paymentService.cancelPayment(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(mockPaymentDAO.updateById).toHaveBeenCalled();
  });

  it('should $unset gatewayPaymentId in the DB update', async () => {
    const payment = makePayment({ gatewayPaymentId: 'in_test_clear' });
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID);

    expect(mockPaymentDAO.updateById.mock.calls[0][1]).toMatchObject({
      $unset: { gatewayPaymentId: 1 },
    });
  });

  // ── SSE notification ────────────────────────────────────────────────────────

  it('should emit PAYMENT_CANCELLED event with tenant user ID', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);

    await paymentService.cancelPayment(CUID, PYTUID, 'Duplicate');

    expect(mockProfileDAO.findById).toHaveBeenCalledWith(payment.tenant.toString());
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:cancelled',
      expect.objectContaining({
        tenantUserId: mockTenantUserId.toString(),
        amountInCents: 150000,
        reason: 'Duplicate',
        pytuid: PYTUID,
        cuid: CUID,
      })
    );
  });

  it('should not emit event when tenant profile has no user', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);
    mockProfileDAO.findById.mockResolvedValue({ _id: new Types.ObjectId(), user: null } as any);

    const result = await paymentService.cancelPayment(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should still cancel when SSE emit throws', async () => {
    const payment = makePayment();
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.CANCELLED,
    } as any);
    mockProfileDAO.findById.mockRejectedValue(new Error('DB down'));

    const result = await paymentService.cancelPayment(CUID, PYTUID);

    expect(result.success).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPaymentByUid
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPaymentByUid', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;

  const mockClient = { _id: new Types.ObjectId(), cuid: CUID };

  const makeMockPayment = (overrides: Record<string, any> = {}) => ({
    pytuid: PYTUID,
    cuid: CUID,
    invoiceNumber: 'INV-2026-0041',
    paymentType: PaymentRecordType.RENT,
    status: PaymentRecordStatus.PAID,
    baseAmount: 185000,
    processingFee: 2775,
    dueDate: new Date('2026-02-01'),
    paidAt: new Date('2026-02-01T10:22:00Z'),
    tenant: {
      puid: 'PUID001',
      personalInfo: { firstName: 'Marcus', lastName: 'Johnson', phoneNumber: '+1234567890' },
      user: { email: 'marcus.j@email.com' },
    },
    lease: {
      luid: 'LEASE001',
      leaseNumber: 'LSE-2025-0014',
      status: 'active',
      duration: { startDate: new Date('2025-03-01'), endDate: new Date('2026-02-28') },
      property: {
        id: {
          _id: new Types.ObjectId(),
          propertyType: 'residential',
          specifications: { bedrooms: 2, bathrooms: 1 },
          status: 'active',
          managedBy: new Types.ObjectId(),
        },
        address: '12 Sunset Blvd, Los Angeles, CA 90028',
        // The unit number lives on the unit record, populated through property.unitId
        unitId: { unitNumber: '4A', specifications: { bedrooms: 2, bathrooms: 1 } },
        name: 'Sunset Apartments',
      },
    },
    toObject() {
      const { tenant, lease, toObject, ...rest } = this as any;
      return { ...rest };
    },
    ...overrides,
  });

  beforeEach(() => {
    mockClientDAO = { findFirst: jest.fn().mockResolvedValue(mockClient) } as any;
    mockPaymentDAO = { findFirst: jest.fn(), findByCuid: jest.fn(), update: jest.fn() } as any;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({
        personalInfo: { firstName: 'John', lastName: 'Manager', phoneNumber: '+1987654321' },
        user: { email: 'manager@property.com' },
      }),
    } as any;

    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return payment with full leaseInfo and tenant', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeMockPayment() as any);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(result.data.tenant).toEqual({
      uid: 'PUID001',
      fullName: 'Marcus Johnson',
      email: 'marcus.j@email.com',
      phoneNumber: '+1234567890',
    });
    expect(result.data.leaseInfo).toMatchObject({
      address: '12 Sunset Blvd, Los Angeles, CA 90028',
      leaseNumber: 'LSE-2025-0014',
      unitNumber: '4A',
      propertyName: 'Sunset Apartments',
      bedrooms: 2,
      bathrooms: 1,
    });
  });

  it("signs both receipt links and shows the lease's offline payment instructions", async () => {
    const payment = makeMockPayment({
      receipt: { url: 'https://bucket.s3/raw-landlord.pdf', key: 'payment/landlord.pdf' },
      tenantProof: {
        status: 'submitted',
        receipt: { url: 'https://bucket.s3/raw-tenant.pdf', key: 'payment/tenant.pdf' },
      },
    });
    (payment.lease as any).fees = {
      acceptedPaymentMethod: 'bank-transfer',
      paymentInstructions: 'GTBank 0123456789, ref your unit number',
    } as any;
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    const s3Service = {
      signFileUrls: jest.fn(async (files: { url?: string; key?: string }[]) => {
        files.forEach((file) => (file.url = `https://signed.example/${file.key}`));
        return files;
      }),
    };
    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      s3Service,
    } as any);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.data.receipt.url).toBe('https://signed.example/payment/landlord.pdf');
    expect(result.data.tenantProof.receipt.url).toBe('https://signed.example/payment/tenant.pdf');
    expect(result.data.leaseInfo).toMatchObject({
      acceptedPaymentMethod: 'bank-transfer',
      paymentInstructions: 'GTBank 0123456789, ref your unit number',
    });
  });

  it('should return leaseInfo as null when payment has no lease', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeMockPayment({ lease: null }) as any);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(result.data.leaseInfo).toBeNull();
  });

  it('should handle property with no manager', async () => {
    const payment = makeMockPayment();
    (payment.lease.property.id as any).managedBy = undefined;
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockProfileDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.data.leaseInfo?.propertyManager).toBeNull();
  });

  it('should throw BadRequestError when cuid or pytuid is missing', async () => {
    await expect(paymentService.getPaymentByUid('', PYTUID)).rejects.toThrow(BadRequestError);
    await expect(paymentService.getPaymentByUid(CUID, '')).rejects.toThrow(BadRequestError);
  });

  it('should throw NotFoundError when client or payment does not exist', async () => {
    mockClientDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.getPaymentByUid(CUID, PYTUID)).rejects.toThrow(NotFoundError);

    mockClientDAO.findFirst.mockResolvedValue(mockClient as any);
    mockPaymentDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.getPaymentByUid(CUID, PYTUID)).rejects.toThrow(NotFoundError);
  });

  describe('external roles only read their own payments', () => {
    const asRole = (role: string, sub = new Types.ObjectId().toString()) =>
      ({ currentuser: { sub, client: { cuid: CUID, role } } }) as any;

    it("answers 404 (not 403) when a tenant asks for someone else's payment", async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(
        makeMockPayment({ tenant: { _id: new Types.ObjectId(), personalInfo: {} } }) as any
      );
      mockProfileDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId() } as any);

      await expect(paymentService.getPaymentByUid(CUID, PYTUID, asRole('tenant'))).rejects.toThrow(
        NotFoundError
      );
    });

    it('returns the payment when it belongs to the tenant', async () => {
      const profileId = new Types.ObjectId();
      mockPaymentDAO.findFirst.mockResolvedValue(
        makeMockPayment({
          tenant: { _id: profileId, puid: 'PUID001', personalInfo: {}, user: {} },
        }) as any
      );
      mockProfileDAO.findFirst.mockResolvedValue({ _id: profileId } as any);

      const result = await paymentService.getPaymentByUid(CUID, PYTUID, asRole('tenant'));

      expect(result.success).toBe(true);
    });

    it('answers 404 when a vendor asks for a payment not linked to them', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(
        makeMockPayment({ vendorId: new Types.ObjectId() }) as any
      );

      await expect(paymentService.getPaymentByUid(CUID, PYTUID, asRole('vendor'))).rejects.toThrow(
        NotFoundError
      );
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPaymentStats
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPaymentStats', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  const makeStat = (
    status: PaymentRecordStatus,
    baseAmount: number,
    overrides: Record<string, any> = {}
  ) => ({
    pytuid: `PYT-${Math.random()}`,
    cuid: CUID,
    status,
    paymentType: PaymentRecordType.RENT,
    baseAmount,
    processingFee: 0,
    ...overrides,
  });

  beforeEach(() => {
    mockClientDAO = {
      findFirst: jest.fn().mockResolvedValue({ cuid: CUID }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockPaymentDAO = { list: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    paymentService = makeServiceWithMocks({ clientDAO: mockClientDAO, paymentDAO: mockPaymentDAO });
  });

  afterEach(() => jest.clearAllMocks());

  it('should aggregate mixed statuses: collected, pending, overdue, refunded, expectedRevenue', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 200000),
        makeStat(PaymentRecordStatus.PAID, 150000),
        makeStat(PaymentRecordStatus.PENDING, 100000),
        makeStat(PaymentRecordStatus.OVERDUE, 50000),
        makeStat(PaymentRecordStatus.CANCELLED, 80000),
        makeStat(PaymentRecordStatus.REFUNDED, 120000),
      ],
      total: 6,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collected).toBe(350000);
    expect(result.data.pending).toBe(100000);
    expect(result.data.overdue).toBe(50000);
    expect(result.data.refunded).toBe(120000);
    expect(result.data.expectedRevenue).toBe(500000); // CANCELLED and REFUNDED excluded
  });

  it("totals only the account's own currency, never adding USD into naira", async () => {
    mockClientDAO.findFirst.mockResolvedValue({
      cuid: CUID,
      settings: { defaultCurrency: 'NGN' },
    } as any);
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 250000000, { currency: 'NGN' }),
        makeStat(PaymentRecordStatus.PENDING, 8000000, { currency: 'USD' }),
      ],
      total: 2,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.currency).toBe('NGN');
    expect(result.data.collected).toBe(250000000);
    expect(result.data.pending).toBe(0);
    expect(result.data.expectedRevenue).toBe(250000000);
  });

  it("uses the charges' currency when every charge in view is in it (tenant on a USD lease)", async () => {
    mockClientDAO.findFirst.mockResolvedValue({
      cuid: CUID,
      settings: { defaultCurrency: 'NGN' },
    } as any);
    mockPaymentDAO.list.mockResolvedValue({
      items: [makeStat(PaymentRecordStatus.PENDING, 8000000, { currency: 'USD' })],
      total: 1,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.currency).toBe('USD');
    expect(result.data.pending).toBe(8000000);
  });

  it('should use refund.amount (not baseAmount) for partial refunds', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [makeStat(PaymentRecordStatus.REFUNDED, 100000, { refund: { amount: 40000 } })],
      total: 1,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.refunded).toBe(40000);
  });

  it('should count a staged PENDING_REFUND deposit as still collected, not refunded', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PENDING_REFUND, 150000, {
          paymentType: PaymentRecordType.SECURITY_DEPOSIT,
          refund: { amount: 100000 },
        }),
      ],
      total: 1,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collected).toBe(150000);
    expect(result.data.expectedRevenue).toBe(150000);
    expect(result.data.refunded).toBe(0);
  });

  it('should page through every payment instead of stopping at the DAO page cap', async () => {
    const fullPage = Array.from({ length: 1000 }, () => ({
      ...makeStat(PaymentRecordStatus.PAID, 100),
      _id: new Types.ObjectId(),
    }));
    mockPaymentDAO.list
      .mockResolvedValueOnce({ items: fullPage } as any)
      .mockResolvedValueOnce({ items: [makeStat(PaymentRecordStatus.PAID, 500)] } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(mockPaymentDAO.list).toHaveBeenCalledTimes(2);
    expect(mockPaymentDAO.list).toHaveBeenLastCalledWith(
      {
        $and: [
          {
            cuid: CUID,
            deletedAt: null,
            vendorId: { $exists: false },
            // Facility wallet top-ups are prepaid tenant money, not revenue
            paymentType: { $ne: PaymentRecordType.FACILITY_TOPUP },
          },
          { _id: { $gt: fullPage[999]._id } },
        ],
      },
      expect.objectContaining({ sort: { _id: 1 }, limit: 1000 })
    );
    expect(result.data.collected).toBe(100500);
  });

  it('should calculate collectionRate as percentage of collected vs expected', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 75000),
        makeStat(PaymentRecordStatus.PENDING, 25000),
      ],
      total: 2,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collectionRate).toBe(75); // 75000 / 100000 = 75%
  });

  it('should return 0 for all stats when there are no payments', async () => {
    mockPaymentDAO.list.mockResolvedValue({ items: [], total: 0 } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collectionRate).toBe(0);
    expect(result.data.expectedRevenue).toBe(0);
    expect(result.data.collected).toBe(0);
  });

  it('should throw NotFoundError when client does not exist', async () => {
    mockClientDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.getPaymentStats(CUID)).rejects.toThrow(NotFoundError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPaymentStats — tenant auto-scope
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPaymentStats (tenant auto-scope)', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockUserDAO: jest.Mocked<UserDAO>;

  const TENANT_USER_ID = new Types.ObjectId().toString();
  const TENANT_PROFILE_ID = new Types.ObjectId().toString();
  const OTHER_TENANT_USER_ID = new Types.ObjectId().toString();
  const OTHER_TENANT_PROFILE_ID = new Types.ObjectId().toString();
  const OTHER_TENANT_UID = 'OTHER-TENANT-UID';

  beforeEach(() => {
    mockClientDAO = {
      findFirst: jest.fn().mockResolvedValue({ cuid: CUID }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockPaymentDAO = {
      list: jest.fn().mockResolvedValue({ items: [], total: 0 }),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(TENANT_PROFILE_ID) }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(OTHER_TENANT_USER_ID) }),
    } as unknown as jest.Mocked<UserDAO>;
    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      userDAO: mockUserDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('ignores a requested tenant and auto-scopes to the requesting tenant profile when role is tenant', async () => {
    const context = {
      currentuser: {
        sub: TENANT_USER_ID,
        client: { role: 'tenant', cuid: CUID },
      },
    } as any;

    await paymentService.getPaymentStats(CUID, context, OTHER_TENANT_UID);

    // The requester's own profile is used — the requested tenant uid is never looked up
    expect(mockProfileDAO.findFirst).toHaveBeenCalledWith({
      user: new Types.ObjectId(TENANT_USER_ID),
    });
    expect(mockUserDAO.findFirst).not.toHaveBeenCalled();
    expect(mockPaymentDAO.list).toHaveBeenCalledWith(
      expect.objectContaining({ cuid: CUID, tenant: TENANT_PROFILE_ID }),
      expect.anything()
    );
  });

  it('fails closed when the requesting tenant has no profile', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(null);
    const context = {
      currentuser: { sub: TENANT_USER_ID, client: { role: 'tenant', cuid: CUID } },
    } as any;

    await expect(paymentService.getPaymentStats(CUID, context)).rejects.toThrow(NotFoundError);
    expect(mockPaymentDAO.list).not.toHaveBeenCalled();
  });

  it('resolves a requested tenant uid within the client when role is not tenant (PM/admin)', async () => {
    mockProfileDAO.findFirst.mockResolvedValue({
      _id: new Types.ObjectId(OTHER_TENANT_PROFILE_ID),
    } as any);
    const context = {
      currentuser: {
        sub: 'admin-user-id',
        client: { role: 'admin', cuid: CUID },
      },
    } as any;

    await paymentService.getPaymentStats(CUID, context, OTHER_TENANT_UID);

    expect(mockUserDAO.findFirst).toHaveBeenCalledWith({
      uid: OTHER_TENANT_UID,
      'cuids.cuid': CUID,
    });
    expect(mockProfileDAO.findFirst).toHaveBeenCalledWith({
      user: new Types.ObjectId(OTHER_TENANT_USER_ID),
    });
    expect(mockPaymentDAO.list).toHaveBeenCalledWith(
      expect.objectContaining({ cuid: CUID, tenant: OTHER_TENANT_PROFILE_ID }),
      expect.anything()
    );
  });

  it('rejects a requested tenant uid that does not belong to the client', async () => {
    mockUserDAO.findFirst.mockResolvedValue(null);
    const context = { currentuser: { sub: 'admin-user-id', client: { role: 'admin' } } } as any;

    await expect(paymentService.getPaymentStats(CUID, context, 'FOREIGN-UID')).rejects.toThrow(
      'Tenant not found for this account'
    );
    expect(mockPaymentDAO.list).not.toHaveBeenCalled();
  });

  it('returns client-wide stats (no tenant filter) when no context and no tenant uid provided', async () => {
    await paymentService.getPaymentStats(CUID);

    expect(mockProfileDAO.findFirst).not.toHaveBeenCalled();
    expect(mockPaymentDAO.list).toHaveBeenCalledWith(
      expect.not.objectContaining({ tenant: expect.anything() }),
      expect.anything()
    );
  });
});

describe('PaymentService - listPayments (tenant scope)', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockUserDAO: jest.Mocked<UserDAO>;

  const TENANT_USER_ID = new Types.ObjectId();
  const TENANT_PROFILE_ID = new Types.ObjectId();
  const TENANT_UID = 'TENANT-UID-1';

  beforeEach(() => {
    mockPaymentDAO = {
      list: jest.fn().mockResolvedValue({ items: [], pagination: null }),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: TENANT_PROFILE_ID }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: TENANT_USER_ID }),
    } as unknown as jest.Mocked<UserDAO>;
    paymentService = makeServiceWithMocks({
      clientDAO: {
        findFirst: jest.fn().mockResolvedValue({ cuid: CUID }),
      } as unknown as jest.Mocked<ClientDAO>,
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      userDAO: mockUserDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  const staffContext = { currentuser: { sub: 'pm-id', client: { role: 'manager' } } } as any;

  it('filters by the profile of the requested tenant uid, scoped to the client', async () => {
    await paymentService.listPayments(CUID, { tenantUid: TENANT_UID }, staffContext);

    expect(mockUserDAO.findFirst).toHaveBeenCalledWith({ uid: TENANT_UID, 'cuids.cuid': CUID });
    expect(mockProfileDAO.findFirst).toHaveBeenCalledWith({ user: TENANT_USER_ID });
    expect(mockPaymentDAO.list.mock.calls[0][0]).toEqual(
      expect.objectContaining({ tenant: TENANT_PROFILE_ID })
    );
  });

  it('rejects a tenant uid from another client', async () => {
    mockUserDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.listPayments(CUID, { tenantUid: 'FOREIGN-UID' }, staffContext)
    ).rejects.toThrow('Tenant not found for this account');
    expect(mockPaymentDAO.list).not.toHaveBeenCalled();
  });

  it('scopes a tenant to their own payments without a tenant uid', async () => {
    const tenantContext = {
      currentuser: { sub: TENANT_USER_ID.toString(), client: { role: 'tenant' } },
    } as any;

    await paymentService.listPayments(CUID, { tenantUid: 'SOMEONE-ELSE' }, tenantContext);

    expect(mockUserDAO.findFirst).not.toHaveBeenCalled();
    expect(mockPaymentDAO.list.mock.calls[0][0]).toEqual(
      expect.objectContaining({ tenant: TENANT_PROFILE_ID })
    );
  });

  it('scopes a unit owner to their own payments, ignoring a requested tenant', async () => {
    const ownerContext = {
      currentuser: { sub: TENANT_USER_ID.toString(), client: { role: 'owner' } },
    } as any;

    await paymentService.listPayments(CUID, { tenantUid: 'SOMEONE-ELSE' }, ownerContext);

    expect(mockUserDAO.findFirst).not.toHaveBeenCalled();
    expect(mockPaymentDAO.list.mock.calls[0][0]).toEqual(
      expect.objectContaining({ tenant: TENANT_PROFILE_ID })
    );
  });

  it('labels every charge on a property with its address, whatever the charge type', async () => {
    const address = { fullAddress: '235 Queens Quay West, Toronto' };
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        { pytuid: 'RENT', lease: { property: { address } } },
        { pytuid: 'BILL', propertyId: { name: 'Harbourfront Lofts', address } },
        { pytuid: 'NAMED', propertyId: { name: 'Harbourfront Lofts' } },
      ],
      pagination: null,
    } as any);

    const result = await paymentService.listPayments(CUID, {}, staffContext);

    expect(result.data.items.map((item: any) => item.property)).toEqual([
      address.fullAddress,
      address.fullAddress,
      'Harbourfront Lofts',
    ]);
  });

  it('fails closed when the requesting tenant has no profile', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(null);
    const tenantContext = {
      currentuser: { sub: TENANT_USER_ID.toString(), client: { role: 'tenant' } },
    } as any;

    await expect(paymentService.listPayments(CUID, {}, tenantContext)).rejects.toThrow(
      NotFoundError
    );
    expect(mockPaymentDAO.list).not.toHaveBeenCalled();
  });
});

describe('PaymentService - createRentPayment (tenant uid)', () => {
  const TENANT_USER_ID = new Types.ObjectId();

  it('resolves tenantUid to the internal user id before delegating to the rent service', async () => {
    const mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: TENANT_USER_ID }),
    } as unknown as jest.Mocked<UserDAO>;
    const paymentService = makeServiceWithMocks({ userDAO: mockUserDAO });
    const delegate = jest
      .spyOn((paymentService as any).rentPaymentService, 'createRentPayment')
      .mockResolvedValue({ success: true, data: {} } as any);

    await paymentService.createRentPayment(CUID, {
      paymentType: PaymentRecordType.RENT,
      leaseId: 'LUID-1',
      tenantUid: 'TENANT-UID-1',
      dueDate: new Date('2026-04-01'),
    });

    expect(mockUserDAO.findFirst).toHaveBeenCalledWith({
      uid: 'TENANT-UID-1',
      'cuids.cuid': CUID,
    });
    const forwarded = delegate.mock.calls[0][1] as Record<string, unknown>;
    expect(forwarded.tenantId).toBe(TENANT_USER_ID.toString());
    expect(forwarded).not.toHaveProperty('tenantUid');
  });

  it('rejects a tenantUid that does not belong to the client', async () => {
    const paymentService = makeServiceWithMocks({
      userDAO: { findFirst: jest.fn().mockResolvedValue(null) } as unknown as jest.Mocked<UserDAO>,
    });
    const delegate = jest.spyOn((paymentService as any).rentPaymentService, 'createRentPayment');

    await expect(
      paymentService.createRentPayment(CUID, {
        paymentType: PaymentRecordType.RENT,
        leaseId: 'LUID-1',
        tenantUid: 'FOREIGN-UID',
        dueDate: new Date('2026-04-01'),
      })
    ).rejects.toThrow('Tenant not found for this account');
    expect(delegate).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// recordManualPayment
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - recordManualPayment', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;

  const USER_ID = new Types.ObjectId().toString();
  const TENANT_ID = new Types.ObjectId().toString();
  const TENANT_UID = 'TENANT-UID-1';
  const LEASE_ID = new Types.ObjectId().toString();

  const makeProfile = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    user: TENANT_ID,
    ...overrides,
  });
  const makeLease = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    luid: LEASE_ID,
    cuid: CUID,
    tenantId: new Types.ObjectId(TENANT_ID),
    ...overrides,
  });
  const makeClient = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    deletedAt: null,
    ...overrides,
  });

  const makeData = (overrides: Record<string, any> = {}) => ({
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.CASH,
    baseAmount: 150000,
    paidAt: new Date('2026-03-01'),
    tenantUid: TENANT_UID,
    leaseId: LEASE_ID,
    period: { month: 3, year: 2026 },
    description: 'March rent - cash payment',
    ...overrides,
  });

  let mockUserDAO: jest.Mocked<UserDAO>;

  beforeEach(() => {
    mockPaymentDAO = {
      insert: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      list: jest.fn().mockResolvedValue({ items: [] }),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockLeaseDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<LeaseDAO>;
    mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(TENANT_ID) }),
    } as unknown as jest.Mocked<UserDAO>;
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      leaseDAO: mockLeaseDAO,
      userDAO: mockUserDAO,
      subscriptionDAO: {
        findFirst: jest.fn().mockResolvedValue(null),
        incrementUsageCounter: jest.fn().mockResolvedValue({ matched: true, modified: true }),
      } as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should create a manual payment with status PAID, processingFee 0, and isManualEntry true', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease() as any);
    mockPaymentDAO.insert.mockResolvedValue({
      pytuid: 'PYT001',
      cuid: CUID,
      status: PaymentRecordStatus.PAID,
      paymentMethod: PaymentMethod.CASH,
      isManualEntry: true,
      baseAmount: 150000,
      processingFee: 0,
    } as any);

    const result = await paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData());

    expect(result.success).toBe(true);
    expect(result.data.status).toBe(PaymentRecordStatus.PAID);
    expect(result.data.isManualEntry).toBe(true);
    expect(result.data.processingFee).toBe(0);
  });

  it('should set dueDate and paidAt to the provided paidAt date', async () => {
    const paidAt = new Date('2026-03-15');
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData({ paidAt }));

    const insertCall = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertCall.dueDate).toEqual(paidAt);
    expect(insertCall.paidAt).toEqual(paidAt);
  });

  it('should work without leaseId (optional field)', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    const result = await paymentService.recordManualPayment(
      CUID,
      USER_ID,
      USER_ID,
      makeData({ leaseId: undefined })
    );

    expect(result.success).toBe(true);
    expect(mockLeaseDAO.findFirst).not.toHaveBeenCalled();
  });

  it('should include receipt data when provided', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(
      CUID,
      USER_ID,
      USER_ID,
      makeData({
        receipt: {
          url: 'https://s3.aws.com/receipts/receipt.pdf',
          filename: 'receipt.pdf',
          key: 'receipts/abc123.pdf',
        },
      })
    );

    const insertCall = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertCall.receipt?.url).toBe('https://s3.aws.com/receipts/receipt.pdf');
  });

  it('should throw NotFoundError when client, profile, or lease is not found', async () => {
    mockClientDAO.findFirst.mockResolvedValue(null);
    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow(NotFoundError);

    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(null);
    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow(NotFoundError);

    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(null);
    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow(NotFoundError);
  });

  it('should throw NotFoundError when lease belongs to a different client', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    // The DAO query includes cuid as a filter, so a cross-client lease returns null
    mockLeaseDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow(NotFoundError);
  });

  it('should derive currency from lease.fees.currency', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease({ fees: { currency: 'CAD' } }) as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData());
    expect(mockPaymentDAO.insert.mock.calls[0][0].currency).toBe('CAD');
  });

  it('should default currency to USD when no lease and no client currency', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(
      CUID,
      USER_ID,
      USER_ID,
      makeData({ leaseId: undefined })
    );
    expect(mockPaymentDAO.insert.mock.calls[0][0].currency).toBe('USD');
  });

  it('should set propertyId/unitId for property-tied entry without lease', async () => {
    const propId = new Types.ObjectId();
    const unitObjId = new Types.ObjectId();
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);
    (paymentService as any).propertyDAO.findFirst = jest
      .fn()
      .mockResolvedValue({ _id: propId, pid: 'P1', cuid: CUID });
    (paymentService as any).propertyUnitDAO.findFirst = jest
      .fn()
      .mockResolvedValue({ _id: unitObjId, puid: 'U1', propertyId: propId });

    await paymentService.recordManualPayment(
      CUID,
      USER_ID,
      USER_ID,
      makeData({ leaseId: undefined, propertyId: 'P1', unitId: 'U1' })
    );

    const insert = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insert.propertyId).toEqual(propId);
    expect(insert.unitId).toEqual(unitObjId);
    expect(insert.lease).toBeUndefined();
  });

  it('should derive currency from client settings.defaultCurrency when there is no lease', async () => {
    mockClientDAO.findFirst.mockResolvedValue(
      makeClient({ settings: { defaultCurrency: 'CAD' } }) as any
    );
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(
      CUID,
      USER_ID,
      USER_ID,
      makeData({ leaseId: undefined })
    );
    expect(mockPaymentDAO.insert.mock.calls[0][0].currency).toBe('CAD');
  });

  it('should reject a tenant who does not belong to the client', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockUserDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow(NotFoundError);
    expect(mockUserDAO.findFirst).toHaveBeenCalledWith({ uid: TENANT_UID, 'cuids.cuid': CUID });
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('should resolve the tenant uid to the profile stored on the payment', async () => {
    const tenantProfile = makeProfile();
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(tenantProfile as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease() as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData());

    expect(mockProfileDAO.findFirst).toHaveBeenCalledWith({
      user: new Types.ObjectId(TENANT_ID),
    });
    expect(mockPaymentDAO.insert.mock.calls[0][0].tenant).toEqual(tenantProfile._id);
  });

  it('should reject recording a payment where the requester is the tenant', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockUserDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId(USER_ID) } as any);

    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow('where you are the tenant');
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('should reject when the tenant is not the tenant on the lease', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease({ tenantId: new Types.ObjectId() }) as any);

    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData())
    ).rejects.toThrow('not the tenant on this lease');
    expect(mockLeaseDAO.findFirst).toHaveBeenCalledWith({
      luid: LEASE_ID,
      cuid: CUID,
      deletedAt: null,
    });
  });

  it.each([
    [{ status: PaymentRecordStatus.PENDING }, 'only be recorded as paid'],
    [{ paymentMethod: PaymentMethod.ONLINE }, 'cannot be entered manually'],
    [{ paidAt: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000) }, 'cannot be in the future'],
  ])('should reject invalid manual entries %#', async (overrides, message) => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    await expect(
      paymentService.recordManualPayment(CUID, USER_ID, USER_ID, makeData(overrides))
    ).rejects.toThrow(message);
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('should throw NotFoundError for invalid propertyId', async () => {
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    (paymentService as any).propertyDAO.findFirst = jest.fn().mockResolvedValue(null);

    await expect(
      paymentService.recordManualPayment(
        CUID,
        USER_ID,
        USER_ID,
        makeData({ leaseId: undefined, propertyId: 'BAD' })
      )
    ).rejects.toThrow(NotFoundError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// refundPayment
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - refundPayment', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const ADMIN_ID = new Types.ObjectId().toString();
  const TENANT_USER_ID = new Types.ObjectId();

  const makePaidPayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    status: PaymentRecordStatus.PAID,
    paymentType: PaymentRecordType.RENT,
    baseAmount: 150000,
    processingFee: 0,
    currency: 'CAD',
    tenant: new Types.ObjectId(),
    gatewayChargeId: 'ch_test_abc123',
    dueDate: new Date('2026-03-01'),
    paidAt: new Date('2026-02-28'),
    ...overrides,
  });

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    cuid: CUID,
    accountId: 'acct_test_123',
    ...overrides,
  });

  const finalUpdate = () => mockPaymentDAO.updateById.mock.calls[0][1] as any;

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      updateById: jest.fn().mockResolvedValue({}),
      // atomic refund claim / claim release
      update: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn().mockResolvedValue(makeProcessor()),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      // The real routing rule: a psk- reference is Paystack, anything else Stripe
      providerForPayment: PaymentGatewayService.prototype.providerForPayment,
      createRefund: jest.fn().mockResolvedValue({
        success: true,
        data: { refundId: 're_test_123', status: 'succeeded', amount: 150000, currency: 'cad' },
      }),
      createTransferReversal: jest.fn().mockResolvedValue({
        success: true,
        data: { reversalId: 'trr_123', amount: 1 },
      }),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(), user: TENANT_USER_ID }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
      profileDAO: mockProfileDAO,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should refund a PAID payment in full and set status to REFUNDED', async () => {
    const payment = makePaidPayment();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.updateById.mockResolvedValue({
      ...payment,
      status: PaymentRecordStatus.REFUNDED,
      refund: { refundedAt: new Date(), amount: 150000 },
    } as any);

    const result = await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {});

    expect(result.success).toBe(true);
    expect(finalUpdate().$set).toMatchObject({
      status: PaymentRecordStatus.REFUNDED,
      'refund.amount': 150000,
      'refund.gatewayRefundId': 're_test_123',
    });
    expect(finalUpdate().$set['refund.refundedAt']).toBeInstanceOf(Date);
  });

  it('should route refund through paymentGatewayService with an idempotency key tied to the new total', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment() as any);

    await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {
      amount: 50000,
      reason: 'Partial refund',
    });

    expect(mockPaymentGatewayService.createRefund).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({
        chargeId: 'ch_test_abc123',
        amountInCents: 50000,
        reason: 'requested_by_customer',
        note: 'Partial refund',
        idempotencyKey: `refund:${PYTUID}:50000`,
      })
    );
  });

  it('sends the refund to Paystack for a payment made through Paystack', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makePaidPayment({
        gatewayPaymentId: 'psk-0a1b2c3d4e5f6a7b8c9d',
        gatewayChargeId: '4099260516',
      }) as any
    );

    await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { amount: 50000 });

    expect(mockPaymentGatewayService.createRefund).toHaveBeenCalledWith(
      'paystack',
      expect.objectContaining({ chargeId: '4099260516', amountInCents: 50000 })
    );
  });

  it('keeps a partially refunded payment PAID with the cumulative refund amount', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment({ baseAmount: 200000 }) as any);

    await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { amount: 75000 });

    expect(finalUpdate().$set).toMatchObject({
      status: PaymentRecordStatus.PAID,
      'refund.amount': 75000,
    });
  });

  it('allows a further refund up to the remaining amount and marks REFUNDED when complete', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makePaidPayment({ baseAmount: 200000, refund: { amount: 75000 } }) as any
    );

    await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {});

    expect(mockPaymentGatewayService.createRefund).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ amountInCents: 125000, idempotencyKey: `refund:${PYTUID}:200000` })
    );
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: PaymentRecordStatus.PAID, 'refund.amount': 75000 }),
      { $set: { 'refund.amount': 200000 } }
    );
    expect(finalUpdate().$set).toMatchObject({
      status: PaymentRecordStatus.REFUNDED,
      'refund.amount': 200000,
    });
  });

  it('rejects a refund larger than the remaining refundable amount', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makePaidPayment({ baseAmount: 200000, refund: { amount: 150000 } }) as any
    );
    await expect(
      paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { amount: 60000 })
    ).rejects.toThrow('remaining refundable amount of 50000');
    expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
  });

  it('does not call Stripe when the atomic claim fails (concurrent refund)', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment() as any);
    mockPaymentDAO.update.mockResolvedValue(null);

    await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
      'another refund is in progress'
    );
    expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
  });

  it("releases the claim when the provider fails, without showing the provider's message", async () => {
    const payment = makePaidPayment({ refund: { amount: 10000 } });
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentGatewayService.createRefund.mockResolvedValue({
      success: false,
      data: null,
      message: 'card_declined',
    } as any);

    await expect(
      paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { amount: 5000 })
    ).rejects.toThrow(t('payment.errors.refundFailed'));

    expect(mockPaymentDAO.update).toHaveBeenLastCalledWith(
      { _id: payment._id, 'refund.amount': 15000 },
      { $set: { 'refund.amount': 10000 } }
    );
    expect(mockPaymentDAO.updateById).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('emits PAYMENT_REFUNDED with the tenant user, currency and partial flag', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment() as any);

    await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {
      amount: 50000,
      reason: 'Goodwill',
    });

    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      EventTypes.PAYMENT_REFUNDED,
      expect.objectContaining({
        cuid: CUID,
        pytuid: PYTUID,
        tenantId: TENANT_USER_ID.toString(),
        amount: 50000,
        refundAmount: 50000,
        totalRefunded: 50000,
        currency: 'CAD',
        isPartial: true,
        reason: 'Goodwill',
      })
    );
  });

  describe('maintenance refunds after the vendor was paid', () => {
    const makeMaintenancePayment = () =>
      makePaidPayment({ paymentType: PaymentRecordType.MAINTENANCE, maintenanceRequestUid: 'MR1' });

    beforeEach(() => {
      (paymentService as any).invoiceDAO = {
        findByMaintenanceRequest: jest.fn().mockResolvedValue({
          vendorPayoutStatus: 'paid',
          vendorPayoutTransferId: 'tr_vendor_1',
          amountInCents: 120000,
        }),
        update: jest.fn().mockResolvedValue({}),
      };
    });

    it('refuses by default so the platform does not fund the refund', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

      await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toMatchObject({
        message: expect.stringContaining('vendor has already been paid'),
        code: PaymentErrorCode.VENDOR_PAYOUT_REVERSAL_REQUIRED,
      });
      expect(mockPaymentDAO.update).not.toHaveBeenCalled();
      expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
    });

    it('refuses when the vendor was paid by Paystack bank transfer, even if the PM opts in', async () => {
      // Paystack transfers can't be reversed from the app; the landlord settles it outside
      (paymentService as any).invoiceDAO.findByMaintenanceRequest.mockResolvedValue({
        vendorPayoutStatus: 'paid',
        vendorPayoutTransferId: 'TRF_vendor_1',
        vendorPayoutReference: 'vpo_inv1_1',
        amountInCents: 120000,
      });
      mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

      await expect(
        paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { reverseVendorTransfer: true })
      ).rejects.toThrow(BadRequestError);
      expect(mockPaymentGatewayService.createTransferReversal).not.toHaveBeenCalled();
      expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
      expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    });

    it('reverses the vendor transfer first when the PM opts in', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

      await paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { reverseVendorTransfer: true });

      expect(mockPaymentGatewayService.createTransferReversal).toHaveBeenCalledWith(
        'stripe',
        'tr_vendor_1',
        120000,
        expect.objectContaining({ idempotencyKey: `refund-vendor-reversal:${PYTUID}:150000` })
      );
      expect(mockPaymentGatewayService.createRefund).toHaveBeenCalled();
      expect(finalUpdate().$set['refund.vendorTransferReversalId']).toBe('trr_123');
    });

    it('does not refund when the reversal fails', async () => {
      mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);
      mockPaymentGatewayService.createTransferReversal.mockResolvedValue({
        success: false,
        data: null,
        message: 'insufficient funds',
      } as any);

      await expect(
        paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { reverseVendorTransfer: true })
      ).rejects.toThrow('Could not reverse the vendor payout');
      expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
    });
  });

  it('should throw BadRequestError when cuid or pytuid is missing', async () => {
    await expect(paymentService.refundPayment('', PYTUID, ADMIN_ID, {})).rejects.toThrow(
      BadRequestError
    );
    await expect(paymentService.refundPayment(CUID, '', ADMIN_ID, {})).rejects.toThrow(
      BadRequestError
    );
  });

  it('should throw NotFoundError when payment does not exist', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);
    await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
      NotFoundError
    );
  });

  it('should throw BadRequestError when payment is not PAID (PENDING, CANCELLED, REFUNDED)', async () => {
    for (const status of [
      PaymentRecordStatus.PENDING,
      PaymentRecordStatus.CANCELLED,
      PaymentRecordStatus.REFUNDED,
    ]) {
      mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment({ status }) as any);
      await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
        BadRequestError
      );
    }
  });

  it('should throw BadRequestError when payment has no gatewayChargeId (manual entry)', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment({ gatewayChargeId: null }) as any);
    await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
      BadRequestError
    );
  });

  it('should throw BadRequestError when partial refund amount exceeds baseAmount', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment({ baseAmount: 100000 }) as any);
    await expect(
      paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, { amount: 200000 })
    ).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.createRefund).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when payment processor is not configured or has no accountId', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaidPayment() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
      BadRequestError
    );

    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ accountId: null }) as any
    );
    await expect(paymentService.refundPayment(CUID, PYTUID, ADMIN_ID, {})).rejects.toThrow(
      BadRequestError
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleDisputeCreated
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleDisputeCreated', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const DISPUTE_ID = 'dp_test_123';
  const CHARGE_ID = 'ch_test_abc';
  const TRANSFER_ID = 'tr_test_xyz';

  const makeDisputeData = (overrides: Record<string, any> = {}) => ({
    charge: CHARGE_ID,
    amount: 150000,
    currency: 'usd',
    reason: 'fraudulent',
    ...overrides,
  });

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    gatewayChargeId: CHARGE_ID,
    invoiceNumber: 'INV-2026-0001',
    status: PaymentRecordStatus.PAID,
    ...overrides,
  });

  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
      startSession: jest.fn().mockResolvedValue({}),
      withTransaction: jest.fn((_session: unknown, cb: (s: unknown) => unknown) => cb(_session)),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockPaymentProcessorDAO = {
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      getCharge: jest.fn(),
      createTransferReversal: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should reverse transfer, update payment record, and emit event', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentGatewayService.getCharge.mockResolvedValue({
      success: true,
      data: { transfer: TRANSFER_ID },
    } as any);
    mockPaymentGatewayService.createTransferReversal.mockResolvedValue({
      success: true,
      data: { reversalId: 'trr_test', amount: 150000 },
    } as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);
    mockPaymentProcessorDAO.update.mockResolvedValue({} as any);

    const result = await paymentService.handleDisputeCreated(DISPUTE_ID, makeDisputeData());

    expect(result.success).toBe(true);
    expect(mockPaymentGatewayService.createTransferReversal).toHaveBeenCalledWith(
      'stripe',
      TRANSFER_ID,
      150000,
      { metadata: { disputeId: DISPUTE_ID }, idempotencyKey: `dispute-reversal:${DISPUTE_ID}` }
    );
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      expect.objectContaining({ _id: payment._id }),
      {
        $set: expect.objectContaining({
          'dispute.disputeId': DISPUTE_ID,
          'dispute.amount': 150000,
          'dispute.reason': 'fraudulent',
          'dispute.disputedAt': expect.any(Date),
        }),
      },
      undefined,
      expect.anything()
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:dispute:created',
      expect.objectContaining({ cuid: CUID, disputeId: DISPUTE_ID, amount: 150000 })
    );
  });

  it('should return success:false when payment record is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleDisputeCreated(DISPUTE_ID, makeDisputeData());

    expect(result.success).toBe(false);
    expect(result.message).toBe('No charge ID or payment record not found');
    expect(mockPaymentGatewayService.getCharge).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should skip transfer reversal when charge has no transfer, still update and emit event', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentGatewayService.getCharge.mockResolvedValue({
      success: true,
      data: { transfer: null },
    } as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);
    mockPaymentProcessorDAO.update.mockResolvedValue({} as any);

    const result = await paymentService.handleDisputeCreated(DISPUTE_ID, makeDisputeData());

    expect(result.success).toBe(true);
    expect(mockPaymentGatewayService.createTransferReversal).not.toHaveBeenCalled();
    expect(mockPaymentDAO.update).toHaveBeenCalled();
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:dispute:created',
      expect.any(Object)
    );
  });

  it('should correctly extract chargeId when disputeData.charge is an object', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentGatewayService.getCharge.mockResolvedValue({
      success: true,
      data: { transfer: TRANSFER_ID },
    } as any);
    mockPaymentGatewayService.createTransferReversal.mockResolvedValue({
      success: true,
      data: {},
    } as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);
    mockPaymentProcessorDAO.update.mockResolvedValue({} as any);

    await paymentService.handleDisputeCreated(
      DISPUTE_ID,
      makeDisputeData({ charge: { id: CHARGE_ID } })
    );

    expect(mockPaymentDAO.findFirst).toHaveBeenCalledWith({
      gatewayChargeId: CHARGE_ID,
      deletedAt: null,
    });
  });

  it('should block payouts and emit an event when the transfer reversal fails', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentGatewayService.getCharge.mockResolvedValue({
      success: true,
      data: { transfer: TRANSFER_ID },
    } as any);
    // The gateway reports failures as success:false rather than throwing
    mockPaymentGatewayService.createTransferReversal.mockResolvedValue({
      success: false,
      data: null,
      message: 'insufficient funds',
    } as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);
    mockPaymentProcessorDAO.update.mockResolvedValue({} as any);

    await paymentService.handleDisputeCreated(DISPUTE_ID, makeDisputeData());

    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { cuid: CUID },
      { $set: expect.objectContaining({ payoutsBlocked: true }) }
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:dispute:reversal:failed',
      expect.objectContaining({ disputeId: DISPUTE_ID, transferId: TRANSFER_ID })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleDisputeWon
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleDisputeWon', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const DISPUTE_ID = 'dp_won_123';
  const CHARGE_ID = 'ch_won_abc';
  const ACCOUNT_ID = 'acct_pm_xyz';

  const makeDisputeWonData = (overrides: Record<string, any> = {}) => ({
    charge: CHARGE_ID,
    amount: 150000,
    currency: 'usd',
    ...overrides,
  });

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    gatewayChargeId: CHARGE_ID,
    invoiceNumber: 'INV-2026-0001',
    status: PaymentRecordStatus.PAID,
    ...overrides,
  });

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    cuid: CUID,
    accountId: ACCOUNT_ID,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
      startSession: jest.fn().mockResolvedValue({}),
      withTransaction: jest.fn((_session: unknown, cb: (s: unknown) => unknown) => cb(_session)),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      createTransfer: jest.fn(),
      getCharge: jest.fn().mockResolvedValue({ success: true, data: { transfer: 'tr_orig_1' } }),
      getDisputeReversedAmount: jest.fn().mockResolvedValue({ success: true, data: 150000 }),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should re-transfer funds to PM and emit event on dispute won', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentProcessorDAO.update.mockResolvedValue({} as any);
    mockPaymentGatewayService.createTransfer.mockResolvedValue({
      success: true,
      data: { transferId: 'tr_new_123', amount: 150000 },
    } as any);

    const result = await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(result.success).toBe(true);
    expect(mockPaymentGatewayService.createTransfer).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({
        amountInCents: 150000,
        currency: 'usd',
        destination: ACCOUNT_ID,
        metadata: expect.objectContaining({ disputeId: DISPUTE_ID, reason: 'dispute_won' }),
        idempotencyKey: `dispute-won:${DISPUTE_ID}`,
      })
    );
    expect(mockPaymentGatewayService.getDisputeReversedAmount).toHaveBeenCalledWith(
      'stripe',
      'tr_orig_1',
      DISPUTE_ID
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:dispute:won',
      expect.objectContaining({ cuid: CUID, disputeId: DISPUTE_ID, amount: 150000 })
    );
  });

  it('should return success:false when payment record is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(result.success).toBe(false);
    expect(result.message).toBe('No charge ID or payment record not found');
    expect(mockPaymentGatewayService.createTransfer).not.toHaveBeenCalled();
  });

  it('should re-transfer only the amount that was reversed for this dispute', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    (mockPaymentGatewayService.getDisputeReversedAmount as jest.Mock).mockResolvedValue({
      success: true,
      data: 40000,
    });
    mockPaymentGatewayService.createTransfer.mockResolvedValue({ success: true, data: {} } as any);

    await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(mockPaymentGatewayService.createTransfer).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ amountInCents: 40000 })
    );
  });

  it('should not pay the PM again when nothing was reversed (reversal had failed)', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    (mockPaymentGatewayService.getDisputeReversedAmount as jest.Mock).mockResolvedValue({
      success: true,
      data: 0,
    });

    const result = await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(result.success).toBe(true);
    expect(mockPaymentGatewayService.createTransfer).not.toHaveBeenCalled();
  });

  it('should throw (so Stripe redelivers) and not mark the dispute won when the re-transfer fails', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.createTransfer.mockResolvedValue({
      success: false,
      data: null,
      message: 'balance insufficient',
    } as any);

    await expect(paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData())).rejects.toThrow(
      'Re-transfer to PM failed'
    );
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should return success:false when payment processor is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    const result = await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(result.success).toBe(false);
    expect(result.message).toBe('Payment processor not found');
    expect(mockPaymentGatewayService.createTransfer).not.toHaveBeenCalled();
  });

  it('should return success:false when payment processor has no accountId', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ accountId: null }) as any
    );

    const result = await paymentService.handleDisputeWon(DISPUTE_ID, makeDisputeWonData());

    expect(result.success).toBe(false);
    expect(mockPaymentGatewayService.createTransfer).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createConnectAccount
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - createConnectAccount', () => {
  let paymentService: PaymentService;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeClient = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountAdmin: new Types.ObjectId(),
    accountType: { isEnterpriseAccount: false },
    ...overrides,
  });

  const makeGatewayResult = (overrides: Record<string, any> = {}) => ({
    success: true,
    data: {
      accountId: 'acct_new_123',
      chargesEnabled: false,
      payoutsEnabled: false,
      detailsSubmitted: false,
    },
    ...overrides,
  });

  beforeEach(() => {
    mockClientDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
      insert: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      createConnectAccount: jest.fn(),
      getProviderForClient: jest.fn().mockResolvedValue(IPaymentGatewayProvider.STRIPE),
    } as unknown as jest.Mocked<PaymentGatewayService>;

    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  it('should refuse Stripe Connect for a Paystack (Nigerian) client', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockPaymentGatewayService.getProviderForClient.mockResolvedValue(
      IPaymentGatewayProvider.PAYSTACK
    );

    await expect(
      paymentService.createConnectAccount(CUID, { email: 'pm@example.com', country: 'NG' })
    ).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.createConnectAccount).not.toHaveBeenCalled();
  });

  afterEach(() => jest.clearAllMocks());

  it('should create a Connect account and persist a PaymentProcessor record', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue({
      personalInfo: { firstName: 'Jane', lastName: 'Doe', phoneNumber: '+11234567890' },
    } as any);
    mockPaymentGatewayService.createConnectAccount.mockResolvedValue(makeGatewayResult() as any);
    mockPaymentProcessorDAO.insert.mockResolvedValue({} as any);

    const result = await paymentService.createConnectAccount(CUID, {
      email: 'jane@example.com',
      country: 'US',
    });

    expect(result.success).toBe(true);
    expect(result.data.accountId).toBe('acct_new_123');
    expect(mockPaymentProcessorDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ cuid: CUID, accountId: 'acct_new_123' })
    );
  });

  it('should use businessType "company" for enterprise accounts', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(
      makeClient({ accountType: { isEnterpriseAccount: true }, companyName: 'Acme Corp' }) as any
    );
    mockProfileDAO.findFirst.mockResolvedValue(null);
    mockPaymentGatewayService.createConnectAccount.mockResolvedValue(makeGatewayResult() as any);
    mockPaymentProcessorDAO.insert.mockResolvedValue({} as any);

    await paymentService.createConnectAccount(CUID, { email: 'corp@example.com', country: 'US' });

    expect(mockPaymentGatewayService.createConnectAccount).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ businessType: 'company' })
    );
  });

  it('should use businessType "individual" for non-enterprise accounts', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(null);
    mockPaymentGatewayService.createConnectAccount.mockResolvedValue(makeGatewayResult() as any);
    mockPaymentProcessorDAO.insert.mockResolvedValue({} as any);

    await paymentService.createConnectAccount(CUID, { email: 'user@example.com', country: 'US' });

    expect(mockPaymentGatewayService.createConnectAccount).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ businessType: 'individual' })
    );
  });

  it.each([
    ['US', 'full'],
    ['CA', 'full'],
    ['NG', 'recipient'],
  ])(
    'should create a %s landlord account under %s Stripe terms and record it',
    async (country, serviceAgreement) => {
      mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
      mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
      mockProfileDAO.findFirst.mockResolvedValue(null);
      mockPaymentGatewayService.createConnectAccount.mockResolvedValue(makeGatewayResult() as any);
      mockPaymentProcessorDAO.insert.mockResolvedValue({} as any);

      await paymentService.createConnectAccount(CUID, { email: 'pm@example.com', country });

      expect(mockPaymentGatewayService.createConnectAccount).toHaveBeenCalledWith(
        'stripe',
        expect.objectContaining({ serviceAgreement })
      );
      expect(mockPaymentProcessorDAO.insert).toHaveBeenCalledWith(
        expect.objectContaining({ serviceAgreement })
      );
    }
  );

  it("should ignore a vendor's processor when checking for an existing client account", async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(null);
    mockPaymentGatewayService.createConnectAccount.mockResolvedValue(makeGatewayResult() as any);
    mockPaymentProcessorDAO.insert.mockResolvedValue({} as any);

    await paymentService.createConnectAccount(CUID, { email: 'pm@example.com', country: 'US' });

    expect(mockPaymentProcessorDAO.findClientProcessor).toHaveBeenCalledWith(CUID);
  });

  it('should throw BadRequestError when a Connect account already exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'acct_existing',
    } as any);

    await expect(
      paymentService.createConnectAccount(CUID, { email: 'a@b.com', country: 'US' })
    ).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.createConnectAccount).not.toHaveBeenCalled();
  });

  it('should throw NotFoundError when client is not found', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.createConnectAccount(CUID, { email: 'a@b.com', country: 'US' })
    ).rejects.toThrow(NotFoundError);
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    mockClientDAO.findFirst.mockResolvedValue(makeClient() as any);
    mockProfileDAO.findFirst.mockResolvedValue(null);
    mockPaymentGatewayService.createConnectAccount.mockResolvedValue({
      success: false,
      message: 'Gateway error',
      data: null,
    } as any);

    await expect(
      paymentService.createConnectAccount(CUID, { email: 'a@b.com', country: 'US' })
    ).rejects.toThrow(BadRequestError);
    expect(mockPaymentProcessorDAO.insert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getKycOnboardingLink
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getKycOnboardingLink', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    cuid: CUID,
    accountId: 'acct_pm_123',
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      createKycOnboardingLink: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return an onboarding URL', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.createKycOnboardingLink.mockResolvedValue({
      success: true,
      data: { url: 'https://connect.stripe.com/onboard/test' },
    } as any);

    const result = await paymentService.getKycOnboardingLink(CUID);

    expect(result.success).toBe(true);
    expect(result.data.url).toBe('https://connect.stripe.com/onboard/test');
    expect(mockPaymentGatewayService.createKycOnboardingLink).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ accountId: 'acct_pm_123' })
    );
  });

  it('should use urlOverrides when provided', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.createKycOnboardingLink.mockResolvedValue({
      success: true,
      data: { url: 'https://connect.stripe.com/onboard/custom' },
    } as any);

    await paymentService.getKycOnboardingLink(CUID, {
      returnUrl: 'https://custom.example.com/return',
      refreshUrl: 'https://custom.example.com/refresh',
    });

    expect(mockPaymentGatewayService.createKycOnboardingLink).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({
        returnUrl: 'https://custom.example.com/return',
        refreshUrl: 'https://custom.example.com/refresh',
      })
    );
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(paymentService.getKycOnboardingLink(CUID)).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.createKycOnboardingLink).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when processor has no accountId', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ accountId: null }) as any
    );

    await expect(paymentService.getKycOnboardingLink(CUID)).rejects.toThrow(BadRequestError);
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.createKycOnboardingLink.mockResolvedValue({
      success: false,
      message: 'Gateway error',
      data: null,
    } as any);

    await expect(paymentService.getKycOnboardingLink(CUID)).rejects.toThrow(BadRequestError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getAccountUpdateLink
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getAccountUpdateLink', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      createKycOnboardingLink: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return an account update URL using createKycOnboardingLink', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      cuid: CUID,
      accountId: 'acct_pm_123',
    } as any);
    mockPaymentGatewayService.createKycOnboardingLink.mockResolvedValue({
      success: true,
      data: { url: 'https://connect.stripe.com/update/test' },
    } as any);

    const result = await paymentService.getAccountUpdateLink(CUID);

    expect(result.success).toBe(true);
    expect(result.data.url).toBe('https://connect.stripe.com/update/test');
    // Express accounts use account_onboarding type — verified by calling createKycOnboardingLink, not createAccountUpdateLink
    expect(mockPaymentGatewayService.createKycOnboardingLink).toHaveBeenCalledWith(
      'stripe',
      expect.objectContaining({ accountId: 'acct_pm_123' })
    );
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    await expect(paymentService.getAccountUpdateLink(CUID)).rejects.toThrow(BadRequestError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getExternalDashboardLoginLink
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getExternalDashboardLoginLink', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      createDashboardLoginLink: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return a dashboard login URL', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      cuid: CUID,
      accountId: 'acct_pm_123',
    } as any);
    mockPaymentGatewayService.createDashboardLoginLink.mockResolvedValue({
      success: true,
      data: { url: 'https://dashboard.stripe.com/express/test' },
    } as any);

    const result = await paymentService.getExternalDashboardLoginLink(CUID);

    expect(result.success).toBe(true);
    expect(result.data.url).toBe('https://dashboard.stripe.com/express/test');
    expect(mockPaymentGatewayService.createDashboardLoginLink).toHaveBeenCalledWith(
      'stripe',
      'acct_pm_123'
    );
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);
    await expect(paymentService.getExternalDashboardLoginLink(CUID)).rejects.toThrow(
      BadRequestError
    );
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      cuid: CUID,
      accountId: 'acct_pm_123',
    } as any);
    mockPaymentGatewayService.createDashboardLoginLink.mockResolvedValue({
      success: false,
      message: 'Link creation failed',
      data: null,
    } as any);

    await expect(paymentService.getExternalDashboardLoginLink(CUID)).rejects.toThrow(
      BadRequestError
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleInvoicePaymentSucceeded
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleInvoicePaymentSucceeded', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const INVOICE_ID = 'in_test_123';
  const _CHARGE_ID = 'ch_test_abc';

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    baseAmount: 150000,
    status: PaymentRecordStatus.PENDING,
    gatewayPaymentId: INVOICE_ID,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      emitterService: mockEmitterService,
      paymentGatewayService: {
        getChargeDetails: jest.fn().mockResolvedValue({ success: true, data: {} }),
      } as unknown as jest.Mocked<PaymentGatewayService>,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should mark payment as PAID and emit PAYMENT_SUCCEEDED event with receipt fields', async () => {
    const payment = makePaymentRecord({ paymentType: 'rent', tenant: new Types.ObjectId() });
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);

    const result = await paymentService.handleInvoicePaymentSucceeded(INVOICE_ID, {
      hosted_invoice_url: 'https://stripe.com/receipt/123',
    });

    expect(result.success).toBe(true);
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      { _id: payment._id, cuid: payment.cuid },
      {
        $set: expect.objectContaining({
          status: PaymentRecordStatus.PAID,
          paidAt: expect.any(Date),
        }),
      }
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:succeeded',
      expect.objectContaining({
        cuid: CUID,
        pytuid: PYTUID,
        invoiceId: INVOICE_ID,
        paymentType: 'rent',
        receiptUrl: 'https://stripe.com/receipt/123',
      })
    );
  });

  it('should return success:false when payment record is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(result.success).toBe(false);
    expect(result.message).toBe('Payment record not found');
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should return early with success:true when payment is already PAID', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makePaymentRecord({ status: PaymentRecordStatus.PAID }) as any
    );

    const result = await paymentService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(result.success).toBe(true);
    expect(result.message).toBe('Payment already paid');
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
  });

  it('should still update when invoiceData has no charge id', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);

    const result = await paymentService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(result.success).toBe(true);
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      { _id: payment._id, cuid: payment.cuid },
      expect.objectContaining({
        $set: expect.objectContaining({ status: PaymentRecordStatus.PAID }),
      })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleInvoicePaymentFailed
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleInvoicePaymentFailed', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const INVOICE_ID = 'in_failed_123';

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    gatewayPaymentId: INVOICE_ID,
    status: PaymentRecordStatus.PENDING,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should mark payment as FAILED and emit PAYMENT_FAILED event once retries are exhausted', async () => {
    // MAX_CHARGE_ATTEMPTS is 2 — this decline is the second attempt.
    const payment = makePaymentRecord({ failure: { retryCount: 1 } });
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);

    const result = await paymentService.handleInvoicePaymentFailed(INVOICE_ID, {
      attempt_count: 2,
      next_payment_attempt: undefined,
    });

    expect(result.success).toBe(true);
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      { _id: payment._id, cuid: payment.cuid },
      {
        $set: expect.objectContaining({
          status: PaymentRecordStatus.FAILED,
          'failure.lastFailedAt': expect.any(Date),
        }),
      }
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:failed',
      expect.objectContaining({ cuid: CUID, pytuid: PYTUID, invoiceId: INVOICE_ID })
    );
  });

  it('should return success:false when payment record is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleInvoicePaymentFailed(INVOICE_ID, {});

    expect(result.success).toBe(false);
    expect(result.message).toBe('Payment record not found');
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleChargeRefunded
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleChargeRefunded', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const CHARGE_ID = 'ch_refunded_123';

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    gatewayChargeId: CHARGE_ID,
    status: PaymentRecordStatus.PAID,
    baseAmount: 150000,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should mark payment as REFUNDED, store refund amount, and emit PAYMENT_REFUNDED event', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);

    const result = await paymentService.handleChargeRefunded(CHARGE_ID, {
      amount_refunded: 150000,
    });

    expect(result.success).toBe(true);
    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      { _id: payment._id, cuid: payment.cuid },
      {
        $set: expect.objectContaining({
          status: PaymentRecordStatus.REFUNDED,
          'refund.amount': 150000,
          'refund.refundedAt': expect.any(Date),
        }),
      }
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:refunded',
      expect.objectContaining({
        cuid: CUID,
        pytuid: PYTUID,
        chargeId: CHARGE_ID,
        refundAmount: 150000,
      })
    );
  });

  it('should return success:false when payment record is not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleChargeRefunded(CHARGE_ID, { amount_refunded: 100 });

    expect(result.success).toBe(false);
    expect(result.message).toBe('Payment record not found');
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should ignore the event when amount_refunded is absent', async () => {
    const payment = makePaymentRecord();
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);
    mockPaymentDAO.update.mockResolvedValue(payment as any);

    await paymentService.handleChargeRefunded(CHARGE_ID, {});

    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleAccountUpdated
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleAccountUpdated', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockEmitterService: { emit: jest.Mock; on: jest.Mock };

  const ACCOUNT_ID = 'acct_updated_123';

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: ACCOUNT_ID,
    chargesEnabled: false,
    payoutsEnabled: false,
    detailsSubmitted: false,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockEmitterService = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      emitterService: mockEmitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should update PaymentProcessor fields from webhook data', async () => {
    const processor = makeProcessor();
    mockPaymentProcessorDAO.findFirst.mockResolvedValue(processor as any);
    mockPaymentProcessorDAO.update.mockResolvedValue(processor as any);

    const result = await paymentService.handleAccountUpdated(ACCOUNT_ID, {
      charges_enabled: true,
      payouts_enabled: false,
      details_submitted: true,
    });

    expect(result.success).toBe(true);
    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      {
        $set: expect.objectContaining({
          chargesEnabled: true,
          payoutsEnabled: false,
          detailsSubmitted: true,
        }),
      }
    );
  });

  it('should emit PAYMENT_PROCESSOR_VERIFIED and set onboardedAt when account first enables payouts', async () => {
    const processor = makeProcessor({ payoutsEnabled: false });
    mockPaymentProcessorDAO.findFirst.mockResolvedValue(processor as any);
    mockPaymentProcessorDAO.update.mockResolvedValue(processor as any);

    await paymentService.handleAccountUpdated(ACCOUNT_ID, {
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });

    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      {
        $set: expect.objectContaining({
          payoutsEnabled: true,
          onboardedAt: expect.any(Date),
        }),
      }
    );
    expect(mockEmitterService.emit).toHaveBeenCalledWith(
      'payment:processor:verified',
      expect.objectContaining({ cuid: CUID, accountId: ACCOUNT_ID, verifiedAt: expect.any(Date) })
    );
  });

  it('should NOT emit PAYMENT_PROCESSOR_VERIFIED when payouts were already enabled', async () => {
    const processor = makeProcessor({ payoutsEnabled: true });
    mockPaymentProcessorDAO.findFirst.mockResolvedValue(processor as any);
    mockPaymentProcessorDAO.update.mockResolvedValue(processor as any);

    await paymentService.handleAccountUpdated(ACCOUNT_ID, {
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });

    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });

  it('should include requirements in the update when provided', async () => {
    const processor = makeProcessor();
    mockPaymentProcessorDAO.findFirst.mockResolvedValue(processor as any);
    mockPaymentProcessorDAO.update.mockResolvedValue(processor as any);

    await paymentService.handleAccountUpdated(ACCOUNT_ID, {
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      requirements: {
        currently_due: ['individual.id_number'],
        eventually_due: [],
        past_due: [],
        disabled_reason: 'requirements.past_due',
      },
    });

    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      {
        $set: expect.objectContaining({
          requirements: expect.objectContaining({
            currentlyDue: ['individual.id_number'],
            disabledReason: 'requirements.past_due',
          }),
        }),
      }
    );
  });

  it('should return success:false when PaymentProcessor is not found', async () => {
    mockPaymentProcessorDAO.findFirst.mockResolvedValue(null);

    const result = await paymentService.handleAccountUpdated(ACCOUNT_ID, {
      charges_enabled: true,
      payouts_enabled: true,
    });

    expect(result.success).toBe(false);
    expect(result.message).toBe('PaymentProcessor record not found');
    expect(mockPaymentProcessorDAO.update).not.toHaveBeenCalled();
    expect(mockEmitterService.emit).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPayoutBalance
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPayoutBalance', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: 'acct_test_123',
    payoutsEnabled: true,
    chargesEnabled: true,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      getConnectBalance: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return available and pending balances', async () => {
    const processor = makeProcessor();
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(processor as any);
    mockPaymentGatewayService.getConnectBalance.mockResolvedValue({
      success: true,
      data: {
        available: [{ amount: 50000, currency: 'usd' }],
        pending: [{ amount: 12000, currency: 'usd' }],
      },
    } as any);

    const result = await paymentService.getPayoutBalance(CUID);

    expect(result.success).toBe(true);
    expect(result.data.available).toEqual([{ amount: 50000, currency: 'usd' }]);
    expect(result.data.pending).toEqual([{ amount: 12000, currency: 'usd' }]);
    expect(mockPaymentGatewayService.getConnectBalance).toHaveBeenCalledWith(
      'stripe',
      processor.accountId
    );
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(paymentService.getPayoutBalance(CUID)).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.getConnectBalance).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when payoutsEnabled is false', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ payoutsEnabled: false }) as any
    );

    await expect(paymentService.getPayoutBalance(CUID)).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.getConnectBalance).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.getConnectBalance.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe error',
    } as any);

    await expect(paymentService.getPayoutBalance(CUID)).rejects.toThrow(BadRequestError);
  });

  it('answers "try again later" (503) when the provider is down, not a bad request', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.getConnectBalance.mockResolvedValue({
      success: false,
      data: null,
      message: 'connection reset',
      error: PROVIDER_UNAVAILABLE,
    } as any);

    await expect(paymentService.getPayoutBalance(CUID)).rejects.toMatchObject({
      statusCode: 503,
      message: t('payment.errors.serviceUnavailable'),
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPayoutHistory
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPayoutHistory', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: 'acct_test_123',
    payoutsEnabled: true,
    chargesEnabled: true,
    ...overrides,
  });

  const makeStripePayout = (id: string, overrides: Record<string, any> = {}) => ({
    id,
    amount: 30000,
    currency: 'usd',
    status: 'paid',
    arrival_date: Math.floor(new Date('2026-04-01').getTime() / 1000),
    created: Math.floor(new Date('2026-03-28').getTime() / 1000),
    description: null,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      listConnectPayouts: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return formatted payout list with pagination info', async () => {
    const payout = makeStripePayout('po_001');
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.listConnectPayouts.mockResolvedValue({
      success: true,
      data: { data: [payout], has_more: false },
    } as any);

    const result = await paymentService.getPayoutHistory(CUID, { limit: 20 });

    expect(result.success).toBe(true);
    expect(result.data.payouts).toHaveLength(1);
    expect(result.data.payouts[0]).toMatchObject({
      id: 'po_001',
      amount: 30000,
      currency: 'usd',
      status: 'paid',
    });
    expect(result.data.hasMore).toBe(false);
    expect(result.data.nextCursor).toBeUndefined();
  });

  it('should set nextCursor when hasMore is true', async () => {
    const payouts = [makeStripePayout('po_001'), makeStripePayout('po_002')];
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.listConnectPayouts.mockResolvedValue({
      success: true,
      data: { data: payouts, has_more: true },
    } as any);

    const result = await paymentService.getPayoutHistory(CUID, { limit: 2 });

    expect(result.data.hasMore).toBe(true);
    expect(result.data.nextCursor).toBe('po_002');
  });

  it('should pass cursor to gateway as starting_after', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.listConnectPayouts.mockResolvedValue({
      success: true,
      data: { data: [], has_more: false },
    } as any);

    await paymentService.getPayoutHistory(CUID, { limit: 5, cursor: 'po_cursor_abc' });

    expect(mockPaymentGatewayService.listConnectPayouts).toHaveBeenCalledWith(
      'stripe',
      'acct_test_123',
      { limit: 5, starting_after: 'po_cursor_abc' }
    );
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(paymentService.getPayoutHistory(CUID, {})).rejects.toThrow(BadRequestError);
  });

  it('should throw BadRequestError when payoutsEnabled is false', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ payoutsEnabled: false }) as any
    );

    await expect(paymentService.getPayoutHistory(CUID, {})).rejects.toThrow(BadRequestError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPayoutSchedule
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPayoutSchedule', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: 'acct_test_123',
    payoutsEnabled: true,
    chargesEnabled: true,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      getPayoutSchedule: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return the current payout schedule', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.getPayoutSchedule.mockResolvedValue({
      success: true,
      data: { interval: 'weekly', weeklyAnchor: 'monday', delayDays: 2 },
    } as any);

    const result = await paymentService.getPayoutSchedule(CUID);

    expect(result.success).toBe(true);
    expect(result.data.interval).toBe('weekly');
    expect(result.data.weeklyAnchor).toBe('monday');
    expect(result.data.delayDays).toBe(2);
    expect(mockPaymentGatewayService.getPayoutSchedule).toHaveBeenCalledWith(
      'stripe',
      'acct_test_123'
    );
  });

  it('should return daily schedule when interval is daily', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.getPayoutSchedule.mockResolvedValue({
      success: true,
      data: { interval: 'daily', delayDays: 1 },
    } as any);

    const result = await paymentService.getPayoutSchedule(CUID);

    expect(result.data.interval).toBe('daily');
    expect(result.data.weeklyAnchor).toBeUndefined();
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(paymentService.getPayoutSchedule(CUID)).rejects.toThrow(BadRequestError);
    expect(mockPaymentGatewayService.getPayoutSchedule).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.getPayoutSchedule.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe error',
    } as any);

    await expect(paymentService.getPayoutSchedule(CUID)).rejects.toThrow(BadRequestError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// updatePayoutSchedule
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - updatePayoutSchedule', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: 'acct_test_123',
    payoutsEnabled: true,
    chargesEnabled: true,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
      update: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      updatePayoutSchedule: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should update to weekly with anchor', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.updatePayoutSchedule.mockResolvedValue({
      success: true,
      data: null,
    } as any);

    const result = await paymentService.updatePayoutSchedule(CUID, 'weekly', 'friday');

    expect(result.success).toBe(true);
    expect(mockPaymentGatewayService.updatePayoutSchedule).toHaveBeenCalledWith(
      'stripe',
      'acct_test_123',
      'weekly',
      'friday'
    );
  });

  it('should save the weekday so a paused schedule resumes on the same day', async () => {
    const processor = makeProcessor();
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(processor as any);
    mockPaymentGatewayService.updatePayoutSchedule.mockResolvedValue({
      success: true,
      data: null,
    } as any);

    await paymentService.updatePayoutSchedule(CUID, 'weekly', 'wednesday');

    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      { $set: { payoutWeeklyAnchor: 'wednesday' } }
    );
  });

  it('should not save the weekday when Stripe rejects the update', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.updatePayoutSchedule.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe update failed',
    } as any);

    await expect(paymentService.updatePayoutSchedule(CUID, 'weekly', 'tuesday')).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaymentProcessorDAO.update).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when no Connect account exists', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(paymentService.updatePayoutSchedule(CUID, 'weekly', 'monday')).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaymentGatewayService.updatePayoutSchedule).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when payoutsEnabled is false', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ payoutsEnabled: false }) as any
    );

    await expect(paymentService.updatePayoutSchedule(CUID, 'weekly', 'monday')).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaymentGatewayService.updatePayoutSchedule).not.toHaveBeenCalled();
  });

  it('should throw BadRequestError when gateway returns failure', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockPaymentGatewayService.updatePayoutSchedule.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe update failed',
    } as any);

    await expect(paymentService.updatePayoutSchedule(CUID, 'weekly', 'monday')).rejects.toThrow(
      BadRequestError
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Instant payouts (getPayoutBalance quote + requestInstantPayout)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - instant payouts', () => {
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;

  const makeProcessor = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    accountId: 'acct_landlord_1',
    serviceAgreement: 'full',
    payoutsEnabled: true,
    payoutsBlocked: false,
    payoutsPaused: false,
    disputeStats: { total: 0, open: 0 },
    ...overrides,
  });

  // $1,000 instant-eligible; the Platform Pricing Tool's 2.5% leaves $975
  const makeBalance = (overrides: Record<string, any> = {}) => ({
    available: [{ amount: 100000, currency: 'usd' }],
    pending: [{ amount: 0, currency: 'usd' }],
    instant_available: [
      {
        amount: 100000,
        currency: 'usd',
        net_available: [{ amount: 97500, destination: 'card_debit_1' }],
      },
    ],
    ...overrides,
  });

  const mockBalance = (balance: Record<string, any>) =>
    mockPaymentGatewayService.getConnectBalance.mockResolvedValue({
      success: true,
      data: balance,
    } as any);

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      getConnectBalance: jest.fn(),
      createInstantPayout: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should quote the instant payout from Stripe net figures', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockBalance(makeBalance());

    const result = await paymentService.getPayoutBalance(CUID);

    expect(result.data.instant).toEqual({
      eligible: true,
      available: 100000,
      net: 97500,
      fee: 2500,
      currency: 'usd',
      destination: 'card_debit_1',
    });
  });

  it.each([
    ['country_not_supported', { serviceAgreement: 'recipient' }, {}],
    ['payouts_blocked', { payoutsBlocked: true }, {}],
    ['payouts_paused', { payoutsPaused: true }, {}],
    ['open_disputes', { disputeStats: { total: 1, open: 1 } }, {}],
    ['no_instant_balance', {}, { instant_available: [] }],
    ['pricing_unavailable', {}, { instant_available: [{ amount: 100000, currency: 'usd' }] }],
  ])(
    'should mark instant payout ineligible (%s)',
    async (reason, processorOverrides, balanceOverrides) => {
      mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
        makeProcessor(processorOverrides) as any
      );
      mockBalance(makeBalance(balanceOverrides));

      const result = await paymentService.getPayoutBalance(CUID);

      expect(result.data.instant).toEqual(expect.objectContaining({ eligible: false, reason }));
    }
  );

  it('should pay out the net amount to the listed destination with a per-request Stripe key', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockBalance(makeBalance());
    mockPaymentGatewayService.createInstantPayout.mockResolvedValue({
      success: true,
      data: {
        payoutId: 'po_instant_1',
        amount: 97500,
        currency: 'usd',
        applicationFeeAmount: 2500,
        arrivalDate: new Date(1760000000 * 1000),
      },
    } as any);

    const result = await paymentService.requestInstantPayout(CUID, 'user-1', 'req-key-1');

    expect(mockPaymentGatewayService.createInstantPayout).toHaveBeenCalledWith(
      'stripe',
      'acct_landlord_1',
      {
        amount: 97500,
        currency: 'usd',
        destination: 'card_debit_1',
        idempotencyKey: 'instant-payout:acct_landlord_1:req-key-1',
      }
    );
    expect(result.data).toEqual(
      expect.objectContaining({ payoutId: 'po_instant_1', amount: 97500, fee: 2500 })
    );
  });

  it("should cap the instant payout at Stripe's per-payout maximum", async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    // $20,000 instant balance, 2.5% fee → $19,500 net, above the $9,999 maximum
    mockBalance(
      makeBalance({
        instant_available: [
          {
            amount: 2000000,
            currency: 'usd',
            net_available: [{ amount: 1950000, destination: 'card_debit_1' }],
          },
        ],
      })
    );
    mockPaymentGatewayService.createInstantPayout.mockResolvedValue({
      success: true,
      data: {
        payoutId: 'po_capped',
        amount: 999900,
        currency: 'usd',
        applicationFeeAmount: 25638,
        arrivalDate: new Date(1760000000 * 1000),
      },
    } as any);

    const quote = (await paymentService.getPayoutBalance(CUID)).data.instant;
    expect(quote).toEqual(
      expect.objectContaining({ eligible: true, capped: true, net: 999900, fee: 25638 })
    );

    const result = await paymentService.requestInstantPayout(CUID, 'user-1', 'req-key-cap');

    expect(mockPaymentGatewayService.createInstantPayout).toHaveBeenCalledWith(
      'stripe',
      'acct_landlord_1',
      expect.objectContaining({ amount: 999900 })
    );
    expect(result.data.amount).toBe(999900);
  });

  it('should refuse an instant payout when the account is not eligible', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(
      makeProcessor({ serviceAgreement: 'recipient' }) as any
    );
    mockBalance(makeBalance());

    await expect(paymentService.requestInstantPayout(CUID, 'user-1', 'req-key-2')).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaymentGatewayService.createInstantPayout).not.toHaveBeenCalled();
  });

  it("should surface a provider failure as a neutral BadRequestError, not the provider's text", async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor() as any);
    mockBalance(makeBalance());
    mockPaymentGatewayService.createInstantPayout.mockResolvedValue({
      success: false,
      data: null,
      message: 'Stripe: debit card does not support instant payouts',
    } as any);

    const error = await paymentService
      .requestInstantPayout(CUID, 'user-1', 'req-key-3')
      .catch((err) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(t('payment.payout.errors.instantPayoutFailed'));
    expect(error.message).not.toMatch(/stripe/i);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// chargeForMaintenance
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - chargeForMaintenance', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;

  const CURRENT_USER_ID = new Types.ObjectId().toString();
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const MRUID = 'MR-TEST-001';
  const TENANT_UID = 'TENANTUID001';
  const PROFILE_OID = new Types.ObjectId();

  const makeBody = (overrides: Record<string, any> = {}) => ({
    mruid: MRUID,
    tenantUid: TENANT_UID,
    amount: 45000,
    description: 'Fix leaking pipe',
    ...overrides,
  });

  beforeEach(() => {
    mockClientDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = { getProfileByUserId: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentDAO = {
      insert: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockSubscriptionDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<SubscriptionDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;

    mockSubscriptionDAO.findFirst.mockResolvedValue({ status: 'active', planName: 'basic' } as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'acct_test123',
      chargesEnabled: true,
      payoutsEnabled: true,
      payoutsBlocked: false,
    } as any);

    const mockLeaseDAO = {
      getActiveLeaseByTenant: jest.fn().mockResolvedValue({ fees: { currency: 'USD' } }),
    } as any;

    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      paymentDAO: mockPaymentDAO,
      subscriptionDAO: mockSubscriptionDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      leaseDAO: mockLeaseDAO,
    });

    // Inject subscription plan config with getTransactionFeePercent for MaintenancePaymentService
    (paymentService as any).maintenancePaymentService.subscriptionPlanConfig = {
      getTransactionFeePercent: jest.fn().mockReturnValue(0),
    };
    // Charges are derived from the MR's approved invoice and require the tenant to belong to the client
    (paymentService as any).maintenancePaymentService.maintenanceRequestDAO = {
      getByMruid: jest.fn().mockResolvedValue({
        mruid: MRUID,
        cuid: CUID,
        isBillable: true,
        tenantId: new Types.ObjectId(TENANT_USER_ID),
        propertyId: new Types.ObjectId(),
        title: 'Leaking pipe',
      }),
    };
    (paymentService as any).maintenancePaymentService.invoiceDAO = {
      findByMaintenanceRequest: jest.fn().mockResolvedValue({
        status: InvoiceStatus.APPROVED,
        amountInCents: 45000,
        currency: 'USD',
        lineItems: [],
      }),
    };
    (paymentService as any).maintenancePaymentService.userDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(TENANT_USER_ID) }),
    };
    // The endpoint takes the tenant's uid; PaymentService resolves it to the User._id
    (paymentService as any).userDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId(TENANT_USER_ID) }),
    };
  });

  afterEach(() => jest.clearAllMocks());

  it('should create a PENDING maintenance payment with a 5-day grace period', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue({ _id: PROFILE_OID } as any);
    mockPaymentDAO.insert.mockResolvedValue({
      pytuid: 'PYT-MR-001',
      cuid: CUID,
      status: PaymentRecordStatus.PENDING,
      paymentType: PaymentRecordType.MAINTENANCE,
      maintenanceRequestUid: MRUID,
      baseAmount: 45000,
    } as any);

    const before = new Date();
    const result = await paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody());
    const after = new Date();

    expect(result.success).toBe(true);

    const insertCall = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertCall.paymentType).toBe(PaymentRecordType.MAINTENANCE);
    expect(insertCall.status).toBe(PaymentRecordStatus.PENDING);
    expect(insertCall.maintenanceRequestUid).toBe(MRUID);
    expect(insertCall.baseAmount).toBe(45000);
    expect(insertCall.isManualEntry).toBe(false);
    expect(insertCall.tenant).toEqual(PROFILE_OID);

    // dueDate should be ~5 days from now
    const dueDateMs = (insertCall.dueDate as Date).getTime();
    const minDue = before.getTime() + 4 * 24 * 60 * 60 * 1000;
    const maxDue = after.getTime() + 6 * 24 * 60 * 60 * 1000;
    expect(dueDateMs).toBeGreaterThanOrEqual(minDue);
    expect(dueDateMs).toBeLessThanOrEqual(maxDue);
  });

  it('should use the provided description on the payment record', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue({ _id: PROFILE_OID } as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.chargeForMaintenance(
      CUID,
      CURRENT_USER_ID,
      makeBody({ description: 'Roof repair charge' })
    );

    expect(mockPaymentDAO.insert.mock.calls[0][0].description).toBe('Roof repair charge');
  });

  it('should fall back to a default description when none is provided', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue({ _id: PROFILE_OID } as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.chargeForMaintenance(
      CUID,
      CURRENT_USER_ID,
      makeBody({ description: undefined })
    );

    const insertCall = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertCall.description).toContain(MRUID);
  });

  it('should set recordedBy to the current user ObjectId', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue({ _id: PROFILE_OID } as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody());

    const insertCall = mockPaymentDAO.insert.mock.calls[0][0];
    expect((insertCall.recordedBy as Types.ObjectId).toString()).toBe(CURRENT_USER_ID);
  });

  it('should throw NotFoundError when the client does not exist', async () => {
    mockClientDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody())
    ).rejects.toThrow(NotFoundError);

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('should throw NotFoundError when the tenant profile does not exist', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue(null);

    await expect(
      paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody())
    ).rejects.toThrow(NotFoundError);

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('should resolve the tenant by uid within the client', async () => {
    mockClientDAO.findFirst.mockResolvedValue({ cuid: CUID } as any);
    mockProfileDAO.getProfileByUserId.mockResolvedValue({ _id: PROFILE_OID } as any);
    mockPaymentDAO.insert.mockResolvedValue({} as any);

    await paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody());

    expect((paymentService as any).userDAO.findFirst).toHaveBeenCalledWith({
      uid: TENANT_UID,
      'cuids.cuid': CUID,
    });
    expect(mockProfileDAO.getProfileByUserId).toHaveBeenCalledWith(TENANT_USER_ID);
  });

  it('should throw NotFoundError for a tenant uid outside the client', async () => {
    (paymentService as any).userDAO.findFirst.mockResolvedValue(null);

    await expect(
      paymentService.chargeForMaintenance(CUID, CURRENT_USER_ID, makeBody())
    ).rejects.toThrow(NotFoundError);

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// markOverduePayments (private — accessed via any cast)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - markOverduePayments', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  const makeOverduePayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: `PYT-${Math.random()}`,
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.RENT,
    baseAmount: 100000,
    dueDate: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000), // 2 days ago
    // Cron tracking record (cash / cheque lease) — PM-recorded manual entries are never touched
    isManualEntry: false,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findOverduePayments: jest.fn(),
      updateById: jest.fn(),
      update: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<PaymentDAO>;

    mockEmitter = { emit: jest.fn(), on: jest.fn() };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      emitterService: mockEmitter,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should flip PENDING → OVERDUE and emit an event per payment', async () => {
    const p1 = makeOverduePayment();
    const p2 = makeOverduePayment();
    mockPaymentDAO.findOverduePayments.mockResolvedValue({ items: [p1, p2], total: 2 } as any);
    mockPaymentDAO.updateById.mockResolvedValue(undefined as any);

    await (paymentService as any).paymentCronService.markOverduePayments();

    expect((mockPaymentDAO as any).update).toHaveBeenCalledTimes(2);
    expect((mockPaymentDAO as any).update).toHaveBeenCalledWith(
      { _id: p1._id, status: PaymentRecordStatus.PENDING, deletedAt: null },
      {
        $set: {
          status: PaymentRecordStatus.OVERDUE,
          overdueAt: expect.any(Date),
        },
      }
    );
    expect(mockEmitter.emit).toHaveBeenCalledTimes(2);
  });

  it('should skip auto-debit payments and PM-recorded manual entries', async () => {
    const manual = makeOverduePayment({ isManualEntry: true, gatewayPaymentId: 'inv_abc' });
    const autoDebit = makeOverduePayment({ isManualEntry: false, gatewayPaymentId: 'inv_xyz' });
    const noGateway = makeOverduePayment({ isManualEntry: false, gatewayPaymentId: undefined });

    mockPaymentDAO.findOverduePayments.mockResolvedValue({
      items: [manual, autoDebit, noGateway],
      total: 3,
    } as any);

    await (paymentService as any).paymentCronService.markOverduePayments();

    // Only the cron tracking record without a Stripe invoice is flipped
    const updatedIds = (mockPaymentDAO as any).update.mock.calls.map((c: any) => c[0]._id);
    expect(updatedIds).toEqual([noGateway._id]);
    expect(mockPaymentDAO.findOverduePayments.mock.calls[0][0]).toEqual(
      expect.objectContaining({ isManualEntry: { $ne: true } })
    );
  });

  it('should do nothing when there are no past-due payments', async () => {
    mockPaymentDAO.findOverduePayments.mockResolvedValue({ items: [], total: 0 } as any);

    await (paymentService as any).paymentCronService.markOverduePayments();

    expect(mockPaymentDAO.updateById).not.toHaveBeenCalled();
    expect(mockEmitter.emit).not.toHaveBeenCalled();
  });

  it('should do nothing when all past-due payments are already OVERDUE', async () => {
    const alreadyOverdue = makeOverduePayment({ status: PaymentRecordStatus.OVERDUE });
    mockPaymentDAO.findOverduePayments.mockResolvedValue({
      items: [alreadyOverdue],
      total: 1,
    } as any);

    await (paymentService as any).paymentCronService.markOverduePayments();

    expect(mockPaymentDAO.updateById).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPaymentStats — collection rate is RENT-only
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPaymentStats (RENT-only collection rate)', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  const makeStat = (
    status: PaymentRecordStatus,
    baseAmount: number,
    paymentType: PaymentRecordType = PaymentRecordType.RENT,
    overrides: Record<string, any> = {}
  ) => ({
    pytuid: `PYT-${Math.random()}`,
    cuid: CUID,
    status,
    paymentType,
    baseAmount,
    processingFee: 0,
    ...overrides,
  });

  beforeEach(() => {
    mockClientDAO = {
      findFirst: jest.fn().mockResolvedValue({ cuid: CUID }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockPaymentDAO = { list: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    paymentService = makeServiceWithMocks({ clientDAO: mockClientDAO, paymentDAO: mockPaymentDAO });
  });

  afterEach(() => jest.clearAllMocks());

  it('should exclude MAINTENANCE payments from the collection rate calculation', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        // RENT: 60k collected out of 100k expected → 60%
        makeStat(PaymentRecordStatus.PAID, 60000, PaymentRecordType.RENT),
        makeStat(PaymentRecordStatus.PENDING, 40000, PaymentRecordType.RENT),
        // MAINTENANCE: fully collected, but must NOT inflate the collection rate
        makeStat(PaymentRecordStatus.PAID, 200000, PaymentRecordType.MAINTENANCE),
      ],
      total: 3,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    // If MAINTENANCE were included: (60k + 200k) / (100k + 200k) = ~87%
    // Correct (RENT-only): 60k / 100k = 60%
    expect(result.data.collectionRate).toBe(60);
  });

  it('should exclude LATE_FEE payments from the collection rate', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 100000, PaymentRecordType.RENT),
        makeStat(PaymentRecordStatus.PAID, 5000, PaymentRecordType.LATE_FEE),
        makeStat(PaymentRecordStatus.OVERDUE, 5000, PaymentRecordType.LATE_FEE),
      ],
      total: 3,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    // RENT: 100k paid / 100k expected = 100%
    expect(result.data.collectionRate).toBe(100);
    // But total collected still includes late fees
    expect(result.data.collected).toBe(105000);
  });

  it('should return 0 collection rate when no RENT payments exist', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 30000, PaymentRecordType.MAINTENANCE),
        makeStat(PaymentRecordStatus.PAID, 5000, PaymentRecordType.LATE_FEE),
      ],
      total: 2,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collectionRate).toBe(0);
    expect(result.data.collected).toBe(35000); // overall collected still includes all types
  });

  it('should include SECURITY_DEPOSIT and DEPOSIT_REFUND in totals but not collection rate', async () => {
    mockPaymentDAO.list.mockResolvedValue({
      items: [
        makeStat(PaymentRecordStatus.PAID, 50000, PaymentRecordType.RENT),
        makeStat(PaymentRecordStatus.PAID, 150000, PaymentRecordType.SECURITY_DEPOSIT),
      ],
      total: 2,
    } as any);

    const result = await paymentService.getPaymentStats(CUID);

    expect(result.data.collectionRate).toBe(100); // 50k RENT paid / 50k RENT expected
    expect(result.data.collected).toBe(200000); // overall collected includes deposit
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// autoChargeDueRentPayments (private — accessed via any cast)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - autoChargeDueRentPayments', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockGateway: jest.Mocked<PaymentGatewayService>;

  const ACCOUNT_ID = 'acct_test_123';

  const makeDueRentPayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: `PYT-${Math.random().toString(36).slice(2)}`,
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.RENT,
    baseAmount: 150000,
    processingFee: 2900,
    dueDate: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago
    isManualEntry: false,
    gatewayPaymentId: 'in_stripe_invoice_001',
    ...overrides,
  });

  const makeClient = (onlinePayments = true) => ({
    cuid: CUID,
    settings: { tenantFeatures: { onlinePayments } },
  });

  beforeEach(() => {
    mockPaymentDAO = {
      list: jest.fn(),
      updateById: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      // The cron re-reads each payment before charging — return the listed (still open) record
      findFirst: jest.fn().mockImplementation(async (filter: any) => {
        const listed = await mockPaymentDAO.list.mock.results[0]?.value;
        return listed?.items.find((p: any) => p._id.equals(filter._id)) ?? null;
      }),
    } as unknown as jest.Mocked<PaymentDAO>;

    mockClientDAO = {
      getClientByCuid: jest.fn(),
    } as unknown as jest.Mocked<ClientDAO>;

    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;

    mockGateway = {
      payCharge: jest.fn(),
      retrievePaymentMethod: jest.fn().mockResolvedValue({ success: true, data: { type: 'card' } }),
    } as unknown as jest.Mocked<PaymentGatewayService>;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockGateway,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('does nothing when there are no due rent payments', async () => {
    mockPaymentDAO.list.mockResolvedValue({ items: [], total: 0 } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).not.toHaveBeenCalled();
  });

  it('queries only PENDING/OVERDUE rent with a gatewayPaymentId due by the end of the client-local day', async () => {
    mockPaymentDAO.list.mockResolvedValue({ items: [], total: 0 } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    const [query] = mockPaymentDAO.list.mock.calls[0] as [any];
    expect(query.paymentType).toEqual({
      $in: [PaymentRecordType.RENT, PaymentRecordType.SECURITY_DEPOSIT],
    });
    expect(query.status.$in).toEqual(
      expect.arrayContaining([PaymentRecordStatus.PENDING, PaymentRecordStatus.OVERDUE])
    );
    expect(query.isManualEntry).toBe(false);
    expect(query.gatewayPaymentId.$exists).toBe(true);
    expect(query.dueDate.$lt).toBeInstanceOf(Date);
  });

  it('calls payCharge for each due payment with the connected account id', async () => {
    const p1 = makeDueRentPayment({ gatewayPaymentId: 'in_aaa' });
    const p2 = makeDueRentPayment({ gatewayPaymentId: 'in_bbb' });
    mockPaymentDAO.list.mockResolvedValue({ items: [p1, p2], total: 2 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({ accountId: ACCOUNT_ID } as any);
    mockGateway.payCharge.mockResolvedValue({ success: true } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).toHaveBeenCalledTimes(2);
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), 'in_aaa');
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), 'in_bbb');
  });

  it('handles OVERDUE payments as well as PENDING', async () => {
    const overdue = makeDueRentPayment({ status: PaymentRecordStatus.OVERDUE });
    mockPaymentDAO.list.mockResolvedValue({ items: [overdue], total: 1 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({ accountId: ACCOUNT_ID } as any);
    mockGateway.payCharge.mockResolvedValue({ success: true } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).toHaveBeenCalledTimes(1);
  });

  it('skips payments when online payments are disabled for the client', async () => {
    const p = makeDueRentPayment();
    mockPaymentDAO.list.mockResolvedValue({ items: [p], total: 1 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient(false) as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).not.toHaveBeenCalled();
    expect(mockPaymentProcessorDAO.findClientProcessor).not.toHaveBeenCalled();
  });

  it('caches the online-payments flag and processor per cuid to avoid redundant DB lookups', async () => {
    const payments = [makeDueRentPayment(), makeDueRentPayment(), makeDueRentPayment()];
    mockPaymentDAO.list.mockResolvedValue({ items: payments, total: 3 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({ accountId: ACCOUNT_ID } as any);
    mockGateway.payCharge.mockResolvedValue({ success: true } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockClientDAO.getClientByCuid).toHaveBeenCalledTimes(1);
    expect(mockPaymentProcessorDAO.findClientProcessor).toHaveBeenCalledTimes(1);
  });

  it('skips and increments failed when no payment processor is configured', async () => {
    const p = makeDueRentPayment();
    mockPaymentDAO.list.mockResolvedValue({ items: [p], total: 1 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).not.toHaveBeenCalled();
  });

  it('continues processing remaining payments after one Stripe charge fails', async () => {
    const p1 = makeDueRentPayment({ gatewayPaymentId: 'in_fail' });
    const p2 = makeDueRentPayment({ gatewayPaymentId: 'in_ok' });
    mockPaymentDAO.list.mockResolvedValue({ items: [p1, p2], total: 2 } as any);
    mockClientDAO.getClientByCuid.mockResolvedValue(makeClient() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({ accountId: ACCOUNT_ID } as any);
    mockGateway.payCharge
      .mockRejectedValueOnce(new Error('card_declined'))
      .mockResolvedValueOnce({ success: true } as any);

    await (paymentService as any).paymentCronService.autoChargeDueRentPayments();

    expect(mockGateway.payCharge).toHaveBeenCalledTimes(2);
  });

  it('is registered in getCronJobs with the correct schedule and service name', async () => {
    const jobs = await paymentService.getCronJobs();
    const job = jobs.find((j) => j.name === 'payment.auto-charge-due-rent.hourly');
    expect(job).toBeDefined();
    // Runs hourly in UTC; each run charges the clients whose local time is 6 AM
    expect(job!.schedule).toBe('0 * * * *');
    expect(job!.service).toBe('PaymentCronService');
    expect(job!.enabled).toBe(true);
    expect(typeof job!.handler).toBe('function');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// autoChargeOverdueMaintenancePayments (private — accessed via any cast)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - autoChargeOverdueMaintenancePayments', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;

  const TENANT_PROFILE_ID = new Types.ObjectId();
  const TENANT_USER_ID = new Types.ObjectId();

  const makeDueNonRentPayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: `PYT-${Math.random().toString(36).slice(2)}`,
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.MAINTENANCE,
    baseAmount: 15000,
    dueDate: new Date(Date.now() - 60 * 60 * 1000),
    tenant: TENANT_PROFILE_ID,
    isManualEntry: false,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = {
      list: jest.fn(),
      updateById: jest.fn().mockResolvedValue({} as any),
      update: jest.fn().mockResolvedValue({} as any),
      // The cron re-reads each payment before charging — return the listed (still open) record
      findFirst: jest.fn().mockImplementation(async (filter: any) => {
        const listed = await mockPaymentDAO.list.mock.results[0]?.value;
        return listed?.items.find((p: any) => p._id.equals(filter._id)) ?? null;
      }),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = {
      getClientByCuid: jest.fn().mockResolvedValue({
        settings: { tenantFeatures: { onlinePayments: true } },
      }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: TENANT_PROFILE_ID, user: TENANT_USER_ID }),
    } as unknown as jest.Mocked<ProfileDAO>;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
    });
    jest
      .spyOn((paymentService as any).paymentCronService as any, 'payPendingChargeInternal')
      .mockResolvedValue({ success: true } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('queries due maintenance and late fee payments, including existing open invoices', async () => {
    mockPaymentDAO.list.mockResolvedValue({ items: [], total: 0 } as any);

    await (paymentService as any).paymentCronService.autoChargeOverdueMaintenancePayments();

    const [query] = mockPaymentDAO.list.mock.calls[0] as [any];
    expect(query.$or[0].paymentType.$in).toEqual(
      expect.arrayContaining([PaymentRecordType.MAINTENANCE, PaymentRecordType.LATE_FEE])
    );
    expect(query.gatewayPaymentId).toBeUndefined();
    expect(query.gatewayChargeId.$exists).toBe(false);
    expect(query.dueDate.$lt).toBeInstanceOf(Date);
  });

  it('auto-charges due late fee payments through payPendingChargeInternal', async () => {
    const lateFee = makeDueNonRentPayment({
      paymentType: PaymentRecordType.LATE_FEE,
      gatewayPaymentId: 'in_existing_open_late_fee',
    });
    mockPaymentDAO.list.mockResolvedValue({ items: [lateFee], total: 1 } as any);

    await (paymentService as any).paymentCronService.autoChargeOverdueMaintenancePayments();

    expect(
      (paymentService as any).paymentCronService.payPendingChargeInternal
    ).toHaveBeenCalledWith(lateFee, TENANT_USER_ID.toString());
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// buildLineItemsFromFees
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - buildLineItemsFromFees', () => {
  let paymentService: PaymentService;

  beforeEach(() => {
    paymentService = makeServiceWithMocks();
  });

  const baseFees = {
    monthly: { rent: 150000, petFee: 0, total: 150000 },
    late: { daysLate: 0, fee: 0, type: 'fixed', percentage: 0, gracePeriod: 5 },
    deposits: { security: 0, pet: 0, total: 0 },
    currency: 'USD',
  };

  const callBuild = (fees: any, options?: any) =>
    (paymentService as any).rentPaymentService.buildLineItemsFromFees(fees, options);

  it('should produce a single rent line item for standard monthly rent', () => {
    const items = callBuild(baseFees);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({ description: 'Monthly Rent', amountInCents: 150000 });
  });

  it('should include pet fee when present', () => {
    const fees = { ...baseFees, monthly: { rent: 150000, petFee: 5000, total: 155000 } };
    const items = callBuild(fees);
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({ description: 'Pet Fee', amountInCents: 5000 });
  });

  it('should NOT add a late fee to rent line items — late fees are billed as their own charge', () => {
    const fees = {
      ...baseFees,
      late: { daysLate: 10, fee: 7500, type: 'fixed', percentage: 0, gracePeriod: 5 },
    };
    const items = callBuild(fees);
    expect(items).toHaveLength(1);
    expect(items.find((i: any) => i.description.includes('Late Fee'))).toBeUndefined();
  });

  it('should NOT include deposits in line items (deposits invoiced separately)', () => {
    const fees = {
      ...baseFees,
      deposits: { security: 150000, pet: 25000, total: 175000 },
    };
    const items = callBuild(fees, { isFirstPayment: true });
    // Deposits are now invoiced as a separate payment record, not included in rent line items
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('Monthly Rent');
    expect(items.find((i: any) => i.description === 'Security Deposit')).toBeUndefined();
    expect(items.find((i: any) => i.description === 'Pet Deposit')).toBeUndefined();
  });

  it('should NOT include deposits when isFirstPayment is false', () => {
    const fees = {
      ...baseFees,
      deposits: { security: 150000, pet: 25000, total: 175000 },
    };
    const items = callBuild(fees, { isFirstPayment: false });
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('Monthly Rent');
  });

  it('should include management fee when provided', () => {
    const items = callBuild(baseFees, { managementFee: 12000 });
    expect(items).toHaveLength(2);
    expect(items[1]).toEqual({ description: 'Management Fee', amountInCents: 12000 });
  });

  it('should NOT include management fee when zero', () => {
    const items = callBuild(baseFees, { managementFee: 0 });
    expect(items).toHaveLength(1);
  });

  it('pro-rates the management fee on a mid-month first payment, like rent', () => {
    // March 15: 17 of 31 days → ceil(12000 × 17 / 31) = 6581
    const items = callBuild(baseFees, {
      isFirstPayment: true,
      startDate: new Date(2024, 2, 15),
      managementFee: 12000,
    });
    expect(items[1]).toEqual({
      description: 'Pro-rated Management Fee (17 of 31 days)',
      amountInCents: 6581,
    });
  });

  it('charges the full management fee when the first payment starts on the 1st', () => {
    const items = callBuild(baseFees, {
      isFirstPayment: true,
      startDate: new Date(2024, 2, 1),
      managementFee: 12000,
    });
    expect(items[1]).toEqual({ description: 'Management Fee', amountInCents: 12000 });
  });

  it('should throw when no valid fees produce line items', () => {
    const fees = {
      monthly: { rent: 0, petFee: 0, total: 0 },
      late: { daysLate: 0, fee: 0, type: 'fixed', percentage: 0, gracePeriod: 5 },
      deposits: { security: 0, pet: 0, total: 0 },
      currency: 'USD',
    };
    expect(() => callBuild(fees)).toThrow('No valid fees found on lease');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// getPaymentByUid — lineItems
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getPaymentByUid lineItems', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;

  beforeEach(() => {
    mockPaymentDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('should return lineItems in the response when present on the payment', async () => {
    const lineItems = [
      { description: 'Monthly Rent', amountInCents: 150000 },
      { description: 'Pet Fee', amountInCents: 5000 },
    ];
    const payment = makePayment({
      lineItems,
      toObject: function () {
        return { ...this };
      },
      tenant: {
        personalInfo: { firstName: 'Jane', lastName: 'Doe', phoneNumber: '555-1234' },
        user: { email: 'jane@test.com' },
        puid: 'PUID001',
      },
      lease: null,
    });

    mockClientDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId(), cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(result.data.lineItems).toEqual(lineItems);
  });

  it('should return empty lineItems array for manual entries without line items', async () => {
    const payment = makePayment({
      isManualEntry: true,
      toObject: function () {
        return { ...this };
      },
      tenant: {
        personalInfo: { firstName: 'John', lastName: 'Smith' },
        user: { email: 'john@test.com' },
        puid: 'PUID002',
      },
      lease: null,
    });

    mockClientDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId(), cuid: CUID } as any);
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    const result = await paymentService.getPaymentByUid(CUID, PYTUID);

    expect(result.success).toBe(true);
    expect(result.data.lineItems).toBeUndefined();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createManualTrackingPayment
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - createManualTrackingPayment', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  const profileId = new Types.ObjectId();
  const leaseObjectId = new Types.ObjectId();

  const makeProfile = () => ({ _id: profileId });
  const makeTrackedPayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: 'PYT-TRACK-001',
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.CASH,
    baseAmount: 350000,
    processingFee: 0,
    isManualEntry: false,
    ...overrides,
  });

  beforeEach(() => {
    mockPaymentDAO = { insert: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      emitterService: mockEmitter,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('creates a PENDING payment record with isManualEntry false and no gatewayPaymentId', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue(makeTrackedPayment() as any);

    const dueDate = new Date('2026-05-01');
    await (paymentService as any).rentPaymentService.createManualTrackingPayment({
      cuid: CUID,
      tenantId: 'user-id-123',
      dueDate,
      baseAmount: 350000,
      paymentType: PaymentRecordType.RENT,
      paymentMethod: PaymentMethod.CASH,
      leaseId: leaseObjectId.toString(),
      period: { month: 5, year: 2026 },
    });

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        status: PaymentRecordStatus.PENDING,
        isManualEntry: false,
        processingFee: 0,
        baseAmount: 350000,
        paymentMethod: PaymentMethod.CASH,
        paymentType: PaymentRecordType.RENT,
      })
    );
    expect(mockPaymentDAO.insert.mock.calls[0][0].gatewayPaymentId).toBeUndefined();
  });

  it('emits PAYMENT_REQUEST_CREATED after inserting the record', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    const payment = makeTrackedPayment({ pytuid: 'PYT-EMIT' });
    mockPaymentDAO.insert.mockResolvedValue(payment as any);

    const dueDate = new Date('2026-05-01');
    await (paymentService as any).rentPaymentService.createManualTrackingPayment({
      cuid: CUID,
      tenantId: 'user-id-123',
      dueDate,
      baseAmount: 350000,
      paymentType: PaymentRecordType.RENT,
      paymentMethod: PaymentMethod.CASH,
    });

    expect(mockEmitter.emit).toHaveBeenCalledWith(
      'payment:request:created',
      expect.objectContaining({
        tenantUserId: 'user-id-123',
        amountInCents: 350000,
        dueDate,
        pytuid: 'PYT-EMIT',
        cuid: CUID,
      })
    );
  });

  it('maps MAINTENANCE paymentType correctly', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(makeProfile() as any);
    mockPaymentDAO.insert.mockResolvedValue(
      makeTrackedPayment({ paymentType: PaymentRecordType.MAINTENANCE }) as any
    );

    await (paymentService as any).rentPaymentService.createManualTrackingPayment({
      cuid: CUID,
      tenantId: 'user-id-123',
      dueDate: new Date(),
      baseAmount: 50000,
      paymentType: PaymentRecordType.MAINTENANCE,
      paymentMethod: PaymentMethod.OTHER,
      maintenanceRequestUid: 'MR-001',
    });

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentType: PaymentRecordType.MAINTENANCE,
        maintenanceRequestUid: 'MR-001',
      })
    );
  });

  it('throws NotFoundError when tenant profile is not found', async () => {
    mockProfileDAO.findFirst.mockResolvedValue(null);

    await expect(
      (paymentService as any).rentPaymentService.createManualTrackingPayment({
        cuid: CUID,
        tenantId: 'missing-user',
        dueDate: new Date(),
        baseAmount: 350000,
        paymentType: PaymentRecordType.RENT,
        paymentMethod: PaymentMethod.CASH,
      })
    ).rejects.toThrow(NotFoundError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleLeaseActivated
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleLeaseActivated', () => {
  let paymentService: PaymentService;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  const leaseId = new Types.ObjectId().toString();
  const luid = 'LS-001';
  const tenantId = 'user-tenant-id';

  const makeLease = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    luid,
    cuid: CUID,
    fees: { acceptedPaymentMethod: 'cash', rentAmount: 350000, securityDeposit: 0 },
    duration: { startDate: new Date('2026-05-01') },
    includeManagementFee: false,
    ...overrides,
  });

  beforeEach(() => {
    mockLeaseDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<LeaseDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentDAO = {
      insert: jest.fn(),
      findFirst: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      leaseDAO: mockLeaseDAO,
      profileDAO: mockProfileDAO,
      paymentDAO: mockPaymentDAO,
      emitterService: mockEmitter,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('calls createManualTrackingPayment for non-auto-debit leases', async () => {
    mockLeaseDAO.findFirst.mockResolvedValue(
      makeLease({
        fees: { acceptedPaymentMethod: 'cash', rentAmount: 350000, securityDeposit: 0 },
      }) as any
    );
    mockProfileDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId() } as any);
    mockPaymentDAO.insert.mockResolvedValue({ pytuid: 'PYT-TRACK' } as any);

    await (paymentService as any).rentPaymentService.handleLeaseActivated({
      leaseId,
      luid,
      cuid: CUID,
      tenantId,
    });

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        status: PaymentRecordStatus.PENDING,
        isManualEntry: false,
        paymentType: PaymentRecordType.RENT,
        paymentMethod: PaymentMethod.CASH,
      })
    );
  });

  it('calls createManualTrackingPayment with CHECK method for check leases', async () => {
    mockLeaseDAO.findFirst.mockResolvedValue(
      makeLease({
        fees: { acceptedPaymentMethod: 'check', rentAmount: 350000, securityDeposit: 0 },
      }) as any
    );
    mockProfileDAO.findFirst.mockResolvedValue({ _id: new Types.ObjectId() } as any);
    mockPaymentDAO.insert.mockResolvedValue({ pytuid: 'PYT-CHECK' } as any);

    await (paymentService as any).rentPaymentService.handleLeaseActivated({
      leaseId,
      luid,
      cuid: CUID,
      tenantId,
    });

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: PaymentMethod.CHECK })
    );
  });

  it('does not throw when payment creation fails — never blocks activation', async () => {
    mockLeaseDAO.findFirst.mockResolvedValue(makeLease() as any);
    mockProfileDAO.findFirst.mockResolvedValue(null); // will cause NotFoundError inside

    await expect(
      (paymentService as any).rentPaymentService.handleLeaseActivated({
        leaseId,
        luid,
        cuid: CUID,
        tenantId,
      })
    ).resolves.not.toThrow();
  });

  it('returns early without creating a payment when lease is not found', async () => {
    mockLeaseDAO.findFirst.mockResolvedValue(null);

    await (paymentService as any).rentPaymentService.handleLeaseActivated({
      leaseId,
      luid,
      cuid: CUID,
      tenantId,
    });

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// queueWeeklyRentInvoices / queueDailySafetyNetInvoices
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - queueWeeklyRentInvoices', () => {
  let paymentService: PaymentService;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };
  let mockQueueFactory: { getQueue: jest.Mock };
  let mockPaymentQueue: { addCreateRentInvoiceJob: jest.Mock };

  // Rent due tomorrow so it falls within the 7-day window
  const rentDueDay = new Date().getDate() + 1 > 28 ? 1 : new Date().getDate() + 1;

  const makeAutoDebitLease = () => ({
    _id: new Types.ObjectId(),
    luid: 'LS-AUTO',
    cuid: CUID,
    tenantId: new Types.ObjectId(),
    fees: {
      acceptedPaymentMethod: 'auto-debit',
      rentDueDay,
      rentAmount: 350000,
      securityDeposit: 0,
    },
    includeManagementFee: false,
    duration: { startDate: new Date('2020-01-01'), endDate: new Date('2030-12-31') },
  });

  const makeCashLease = () => ({
    _id: new Types.ObjectId(),
    luid: 'LS-CASH',
    cuid: CUID,
    tenantId: new Types.ObjectId(),
    fees: { acceptedPaymentMethod: 'cash', rentDueDay, rentAmount: 350000, securityDeposit: 0 },
    includeManagementFee: false,
    duration: { startDate: new Date('2020-01-01'), endDate: new Date('2030-12-31') },
  });

  beforeEach(() => {
    mockPaymentQueue = { addCreateRentInvoiceJob: jest.fn() };
    mockQueueFactory = { getQueue: jest.fn().mockReturnValue(mockPaymentQueue) };

    mockLeaseDAO = { list: jest.fn() } as unknown as jest.Mocked<LeaseDAO>;
    mockPaymentDAO = {
      findByPeriod: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = {
      getClientByCuid: jest
        .fn()
        .mockResolvedValue({ settings: { tenantFeatures: { onlinePayments: true } } }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      leaseDAO: mockLeaseDAO,
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      emitterService: mockEmitter,
    });
    // queueFactory lives on paymentCronService after the refactor
    (paymentService as any).paymentCronService.queueFactory = mockQueueFactory;
  });

  afterEach(() => jest.clearAllMocks());

  it('queues a Stripe invoice job for auto-debit leases', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeAutoDebitLease()], total: 1 } as any);
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueWeeklyRentInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).toHaveBeenCalledTimes(1);
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('creates a manual tracking record for cash leases instead of queuing a Stripe job', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeCashLease()], total: 1 } as any);
    mockPaymentDAO.insert = jest.fn().mockResolvedValue({ pytuid: 'PYT-CASH' } as any);

    await (paymentService as any).paymentCronService.queueWeeklyRentInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).not.toHaveBeenCalled();
    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethod: PaymentMethod.CASH,
        status: PaymentRecordStatus.PENDING,
        isManualEntry: false,
      })
    );
  });

  it('skips a lease when a payment record already exists for the period', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeCashLease()], total: 1 } as any);
    mockPaymentDAO.findByPeriod = jest.fn().mockResolvedValue({ pytuid: 'EXISTING' });
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueWeeklyRentInvoices();

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
    expect(mockPaymentQueue.addCreateRentInvoiceJob).not.toHaveBeenCalled();
  });

  it('skips auto-debit lease when online payments are disabled for the client', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeAutoDebitLease()], total: 1 } as any);
    mockClientDAO.getClientByCuid = jest
      .fn()
      .mockResolvedValue({ settings: { tenantFeatures: { onlinePayments: false } } });
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueWeeklyRentInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).not.toHaveBeenCalled();
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });
});

describe('PaymentService - queueDailySafetyNetInvoices', () => {
  let paymentService: PaymentService;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };
  let mockQueueFactory: { getQueue: jest.Mock };
  let mockPaymentQueue: { addCreateRentInvoiceJob: jest.Mock };

  const rentDueDay = new Date().getDate();

  const makeAutoDebitLease = () => ({
    _id: new Types.ObjectId(),
    luid: 'LS-AUTO-DAILY',
    cuid: CUID,
    tenantId: new Types.ObjectId(),
    fees: {
      acceptedPaymentMethod: 'auto-debit',
      rentDueDay,
      rentAmount: 350000,
      securityDeposit: 0,
    },
    duration: { startDate: new Date('2020-01-01') },
    includeManagementFee: false,
  });

  const makeCheckLease = () => ({
    _id: new Types.ObjectId(),
    luid: 'LS-CHECK-DAILY',
    cuid: CUID,
    tenantId: new Types.ObjectId(),
    fees: { acceptedPaymentMethod: 'check', rentDueDay, rentAmount: 350000, securityDeposit: 0 },
    duration: { startDate: new Date('2020-01-01') },
    includeManagementFee: false,
  });

  beforeEach(() => {
    mockPaymentQueue = { addCreateRentInvoiceJob: jest.fn() };
    mockQueueFactory = { getQueue: jest.fn().mockReturnValue(mockPaymentQueue) };

    mockLeaseDAO = { list: jest.fn() } as unknown as jest.Mocked<LeaseDAO>;
    mockPaymentDAO = {
      findByPeriod: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockClientDAO = {
      getClientByCuid: jest
        .fn()
        .mockResolvedValue({ settings: { tenantFeatures: { onlinePayments: true } } }),
    } as unknown as jest.Mocked<ClientDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      leaseDAO: mockLeaseDAO,
      paymentDAO: mockPaymentDAO,
      clientDAO: mockClientDAO,
      profileDAO: mockProfileDAO,
      emitterService: mockEmitter,
    });
    // queueFactory lives on paymentCronService after the refactor
    (paymentService as any).paymentCronService.queueFactory = mockQueueFactory;
  });

  afterEach(() => jest.clearAllMocks());

  it('queues a Stripe invoice job for auto-debit leases due today', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeAutoDebitLease()], total: 1 } as any);
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueDailySafetyNetInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).toHaveBeenCalledTimes(1);
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('creates a manual tracking record for check leases due today', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeCheckLease()], total: 1 } as any);
    mockPaymentDAO.insert = jest.fn().mockResolvedValue({ pytuid: 'PYT-CHECK-DAILY' } as any);

    await (paymentService as any).paymentCronService.queueDailySafetyNetInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).not.toHaveBeenCalled();
    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        paymentMethod: PaymentMethod.CHECK,
        status: PaymentRecordStatus.PENDING,
        isManualEntry: false,
      })
    );
  });

  it('skips when a payment record already exists for the period', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeCheckLease()], total: 1 } as any);
    mockPaymentDAO.findByPeriod = jest.fn().mockResolvedValue({ pytuid: 'EXISTING' });
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueDailySafetyNetInvoices();

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('skips auto-debit lease when online payments are disabled', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeAutoDebitLease()], total: 1 } as any);
    mockClientDAO.getClientByCuid = jest
      .fn()
      .mockResolvedValue({ settings: { tenantFeatures: { onlinePayments: false } } });
    mockPaymentDAO.insert = jest.fn();

    await (paymentService as any).paymentCronService.queueDailySafetyNetInvoices();

    expect(mockPaymentQueue.addCreateRentInvoiceJob).not.toHaveBeenCalled();
    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createManualTrackingPayment — lineItems persistence
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - createManualTrackingPayment lineItems', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;

  const profileId = new Types.ObjectId();

  beforeEach(() => {
    mockPaymentDAO = { insert: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
    });

    mockProfileDAO.findFirst.mockResolvedValue({ _id: profileId } as any);
    mockPaymentDAO.insert.mockResolvedValue({
      _id: new Types.ObjectId(),
      pytuid: 'PYT-LI-001',
    } as any);
  });

  afterEach(() => jest.clearAllMocks());

  it('persists lineItems on the payment record when provided', async () => {
    const lineItems = [
      { description: 'Monthly Rent', amountInCents: 200000 },
      { description: 'Late Fee', amountInCents: 5000 },
    ];

    await (paymentService as any).rentPaymentService.createManualTrackingPayment({
      cuid: CUID,
      tenantId: 'user-id-123',
      dueDate: new Date('2026-05-01'),
      baseAmount: 205000,
      paymentType: PaymentRecordType.RENT,
      paymentMethod: PaymentMethod.ONLINE,
      leaseId: new Types.ObjectId().toString(),
      period: { month: 5, year: 2026 },
      lineItems,
    });

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(expect.objectContaining({ lineItems }));
  });

  it('omits lineItems from the insert when not provided', async () => {
    await (paymentService as any).rentPaymentService.createManualTrackingPayment({
      cuid: CUID,
      tenantId: 'user-id-123',
      dueDate: new Date('2026-05-01'),
      baseAmount: 200000,
      paymentType: PaymentRecordType.RENT,
      paymentMethod: PaymentMethod.CASH,
    });

    const insertArg = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertArg.lineItems).toBeUndefined();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// payPendingCharge — lazy RENT invoice creation
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - payPendingCharge (RENT lazy invoice)', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_OID = new Types.ObjectId();
  const LAZY_ACCOUNT_ID = 'acct_test_lazy';
  const PLATFORM_CUSTOMER = 'cus_platform_tenant';
  const INVOICE_ID = 'in_lazy_001';

  const makeRentPayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: 'PYT-LAZY-001',
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.ONLINE,
    baseAmount: 200000,
    processingFee: 0,
    currency: 'CAD',
    tenant: PROFILE_OID,
    lineItems: [{ description: 'Monthly Rent', amountInCents: 200000 }],
    gatewayPaymentId: null,
    equals: (id: any) => PROFILE_OID.equals(id),
    ...overrides,
  });

  const makeTenantProfile = () => ({
    _id: PROFILE_OID,
    tenantInfo: {
      paymentGatewayCustomers: new Map([['platform', PLATFORM_CUSTOMER]]),
      paymentMandates: new Map([[LAZY_ACCOUNT_ID, 'mandate_abc']]),
      paymentMethods: new Map([[LAZY_ACCOUNT_ID, 'pm_xyz']]),
    },
  });

  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockGateway: jest.Mocked<PaymentGatewayService>;

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      updateById: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockSubscriptionDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<SubscriptionDAO>;
    mockGateway = {
      createCharge: jest.fn(),
      payCharge: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;

    const mockPlanConfig = {
      getTransactionFeePercent: jest.fn().mockReturnValue(0.029),
      getAchTransactionFeePercent: jest.fn().mockReturnValue(1.99),
      calculatePaymentGatewayFee: jest.fn().mockReturnValue(0),
    } as unknown as SubscriptionPlanConfig;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      subscriptionDAO: mockSubscriptionDAO,
      paymentGatewayService: mockGateway,
    });
    (paymentService as any).subscriptionPlanConfig = mockPlanConfig;

    mockPaymentDAO.findFirst.mockResolvedValue(makeRentPayment() as any);
    mockProfileDAO.findFirst.mockResolvedValue(makeTenantProfile() as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: LAZY_ACCOUNT_ID,
      chargesEnabled: true,
    } as any);
    mockSubscriptionDAO.findFirst.mockResolvedValue({ planName: 'basic', deletedAt: null } as any);
    mockGateway.createCharge.mockResolvedValue({
      success: true,
      data: { chargeId: INVOICE_ID },
    } as any);
    mockGateway.payCharge.mockResolvedValue({ success: true } as any);
    mockPaymentDAO.updateById.mockResolvedValue({} as any);
  });

  afterEach(() => jest.clearAllMocks());

  it('creates invoice lazily and charges when gatewayPaymentId is null', async () => {
    const result = await paymentService.payPendingCharge(CUID, 'PYT-LAZY-001', TENANT_USER_ID);

    expect(mockGateway.createCharge).toHaveBeenCalledTimes(1);
    expect(mockGateway.createCharge).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantCustomerId: PLATFORM_CUSTOMER,
        connectedAccountId: LAZY_ACCOUNT_ID,
        lineItems: [{ description: 'Monthly Rent', amountInCents: 200000 }],
        cuid: CUID,
        paymentMethodId: 'pm_xyz',
      })
    );
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), INVOICE_ID, {
      paymentMethod: 'pm_xyz',
      mandate: 'mandate_abc',
    });
    expect(mockPaymentDAO.updateById).toHaveBeenCalledWith(expect.any(String), {
      gatewayPaymentId: INVOICE_ID,
    });
    expect(result.success).toBe(true);
  });

  it('throws BadRequestError when lineItems are missing on a no-invoice payment', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeRentPayment({ lineItems: [] }) as any);

    await expect(
      paymentService.payPendingCharge(CUID, 'PYT-LAZY-001', TENANT_USER_ID)
    ).rejects.toThrow(BadRequestError);

    expect(mockGateway.createCharge).not.toHaveBeenCalled();
  });

  it('skips invoice creation and pays directly when gatewayPaymentId already exists', async () => {
    const existingInvoiceId = 'in_existing_123';
    mockPaymentDAO.findFirst.mockResolvedValue(
      makeRentPayment({ gatewayPaymentId: existingInvoiceId }) as any
    );

    const result = await paymentService.payPendingCharge(CUID, 'PYT-LAZY-001', TENANT_USER_ID);

    expect(mockGateway.createCharge).not.toHaveBeenCalled();
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), existingInvoiceId, {
      paymentMethod: 'pm_xyz',
      mandate: 'mandate_abc',
    });
    expect(result.success).toBe(true);
  });

  it('creates, finalizes, and pays a late fee invoice with the tenant payment method', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makeRentPayment({
        paymentType: PaymentRecordType.LATE_FEE,
        description: 'Late fee for April',
        baseAmount: 15000,
        lineItems: undefined,
      }) as any
    );

    const result = await paymentService.payPendingCharge(CUID, 'PYT-LAZY-001', TENANT_USER_ID);

    expect(mockGateway.createCharge).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        tenantCustomerId: PLATFORM_CUSTOMER,
        connectedAccountId: LAZY_ACCOUNT_ID,
        paymentMethodId: 'pm_xyz',
        lineItems: [{ description: 'Late fee for April', amountInCents: 15000 }],
      })
    );
    expect(mockPaymentDAO.updateById).toHaveBeenCalledWith(expect.any(String), {
      gatewayPaymentId: INVOICE_ID,
    });
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), INVOICE_ID, {
      paymentMethod: 'pm_xyz',
      mandate: 'mandate_abc',
    });
    expect(result.success).toBe(true);
  });

  it('pays an existing late fee invoice instead of rejecting the retry', async () => {
    const existingInvoiceId = 'in_existing_late_fee';
    mockPaymentDAO.findFirst.mockResolvedValue(
      makeRentPayment({
        paymentType: PaymentRecordType.LATE_FEE,
        gatewayPaymentId: existingInvoiceId,
        baseAmount: 15000,
      }) as any
    );

    const result = await paymentService.payPendingCharge(CUID, 'PYT-LAZY-001', TENANT_USER_ID);

    expect(mockGateway.createCharge).not.toHaveBeenCalled();
    expect(mockGateway.payCharge).toHaveBeenCalledWith(expect.anything(), existingInvoiceId, {
      paymentMethod: 'pm_xyz',
      mandate: 'mandate_abc',
    });
    expect(result.success).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// MaintenancePaymentService - payVendor
// Vendor payout now reads from Invoice (not a vendor expense payment record).
// ═════════════════════════════════════════════════════════════════════════════

describe('MaintenancePaymentService - payVendor', () => {
  const MRUID = 'MR-VENDOR-001';
  const INVUID = 'INV-001';
  const VENDOR_USER_OID = new Types.ObjectId();
  const VENDOR_UID = 'VENDOR-UID-ABC';
  const PM_ACCOUNT_ID = 'acct_pm_test';
  const VENDOR_ACCOUNT_ID = 'acct_vendor_test';
  const TRANSFER_ID = 'tr_test_001';

  const makeInvoice = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    invuid: INVUID,
    mruid: MRUID,
    cuid: CUID,
    status: InvoiceStatus.APPROVED,
    vendorPayoutStatus: 'pending',
    fundsAvailable: true, // default happy path — funds already confirmed settled
    amountInCents: 45000,
    currency: 'CAD',
    submittedBy: VENDOR_USER_OID,
    description: 'Plumbing repair',
    ...overrides,
  });

  let service: MaintenancePaymentService;
  let mockInvoiceDAO: jest.Mocked<InvoiceDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockVendorDAO: { findFirst: jest.Mock };
  let mockGateway: jest.Mocked<PaymentGatewayService>;
  let mockPaymentDAO: { findFirst: jest.Mock };
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };
  let mockUserDAO: jest.Mocked<UserDAO>;

  const VENDOR_VUID = 'VUID-TEST-001';

  const makeVendorRecord = (payoutAccount: Record<string, any> = {}) => ({
    vuid: VENDOR_VUID,
    connectedClients: [
      {
        cuid: CUID,
        payoutAccount: {
          isSetup: true,
          payoutsEnabled: true,
          chargesEnabled: true,
          payoutsBlocked: false,
          ...payoutAccount,
        },
      },
    ],
  });

  beforeEach(() => {
    mockInvoiceDAO = {
      findByMaintenanceRequest: jest.fn(),
      updateById: jest.fn(),
      // atomic payout claim (pending → processing)
      update: jest.fn().mockResolvedValue({ vendorPayoutStatus: 'processing' }),
    } as unknown as jest.Mocked<InvoiceDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
      findByVuid: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockVendorDAO = { findFirst: jest.fn() };
    mockGateway = {
      createTransfer: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;
    mockPaymentDAO = { findFirst: jest.fn() };
    mockEmitter = { emit: jest.fn(), on: jest.fn() };
    mockUserDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<UserDAO>;

    service = new MaintenancePaymentService({
      maintenanceRequestDAO: {} as any,
      paystackService: {} as any,
      invoiceDAO: mockInvoiceDAO,
      paymentDAO: mockPaymentDAO as any,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockGateway,
      emitterService: mockEmitter as unknown as EventEmitterService,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      userDAO: mockUserDAO,
      vendorDAO: mockVendorDAO as any,
      profileDAO: {} as any,
      clientDAO: {} as any,
      leaseDAO: {} as any,
      subscriptionDAO: {} as any,
      subscriptionPlanConfig: {} as any,
    });

    // Happy-path defaults
    mockInvoiceDAO.findByMaintenanceRequest.mockResolvedValue(makeInvoice() as any);
    mockInvoiceDAO.updateById.mockResolvedValue({} as any);
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: PM_ACCOUNT_ID,
      chargesEnabled: true,
    } as any);
    mockUserDAO.findFirst.mockResolvedValue({ _id: VENDOR_USER_OID, uid: VENDOR_UID } as any);
    mockPaymentProcessorDAO.findByVuid.mockResolvedValue({
      accountId: VENDOR_ACCOUNT_ID,
    } as any);
    mockVendorDAO.findFirst.mockResolvedValue(makeVendorRecord() as any);
    mockPaymentDAO.findFirst.mockResolvedValue({
      gatewayChargeId: 'ch_test_charge_123',
      status: 'paid',
      paymentType: 'maintenance',
    } as any);
    mockGateway.createTransfer.mockResolvedValue({
      success: true,
      data: { transferId: TRANSFER_ID, amount: 45000 },
    } as any);
  });

  afterEach(() => jest.clearAllMocks());

  it('creates a Stripe transfer and updates Invoice vendorPayoutStatus to paid', async () => {
    const result = await service.payVendor(CUID, MRUID);

    expect(mockInvoiceDAO.findByMaintenanceRequest).toHaveBeenCalledWith(MRUID, CUID);
    expect(mockGateway.createTransfer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        amountInCents: 45000,
        currency: 'cad',
        destination: VENDOR_ACCOUNT_ID,
        sourceTransaction: 'ch_test_charge_123',
        metadata: expect.objectContaining({ mruid: MRUID, cuid: CUID, invuid: INVUID }),
      })
    );
    // Marked paid only if not already, so a repeat confirmation can't notify twice
    expect(mockInvoiceDAO.update).toHaveBeenCalledWith(
      expect.objectContaining({ vendorPayoutStatus: { $ne: 'paid' } }),
      expect.objectContaining({
        $set: expect.objectContaining({
          vendorPayoutStatus: 'paid',
          vendorPayoutTransferId: TRANSFER_ID,
        }),
      })
    );
    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.MAINTENANCE_VENDOR_PAID,
      expect.objectContaining({ mruid: MRUID, cuid: CUID, transferId: TRANSFER_ID, invuid: INVUID })
    );
    expect(result.success).toBe(true);
  });

  it('throws NotFoundError when no invoice found for the mruid', async () => {
    mockInvoiceDAO.findByMaintenanceRequest.mockResolvedValue(null);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(NotFoundError);
    expect(mockGateway.createTransfer).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when invoice is not yet approved', async () => {
    mockInvoiceDAO.findByMaintenanceRequest.mockResolvedValue(
      makeInvoice({ status: InvoiceStatus.PENDING }) as any
    );

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
    expect(mockGateway.createTransfer).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when vendor already paid (idempotency guard via Invoice)', async () => {
    mockInvoiceDAO.findByMaintenanceRequest.mockResolvedValue(
      makeInvoice({ vendorPayoutStatus: 'paid' }) as any
    );

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
    expect(mockGateway.createTransfer).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when PM has no payment processor', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
  });

  it('throws NotFoundError when vendor user record not found', async () => {
    mockUserDAO.findFirst.mockResolvedValue(null);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(NotFoundError);
  });

  it('throws BadRequestError when vendor has no payout account', async () => {
    mockPaymentProcessorDAO.findByVuid.mockResolvedValue(null);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
  });

  it('throws BadRequestError when vendor payout account is not yet verified (payoutsEnabled false in connectedClients)', async () => {
    mockVendorDAO.findFirst.mockResolvedValue(
      makeVendorRecord({ isSetup: true, payoutsEnabled: false }) as any
    );

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
  });

  it('throws BadRequestError when tenant payment charge not found', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(null);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
    expect(mockGateway.createTransfer).not.toHaveBeenCalled();
  });

  it('throws BadRequestError when payment record has no gatewayChargeId', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue({ status: 'paid', gatewayChargeId: null } as any);

    await expect(service.payVendor(CUID, MRUID)).rejects.toThrow(BadRequestError);
    expect(mockGateway.createTransfer).not.toHaveBeenCalled();
  });

  it('passes sourceTransaction from payment record gatewayChargeId', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue({
      gatewayChargeId: 'ch_custom_id',
      status: 'paid',
      paymentType: 'maintenance',
    } as any);

    await service.payVendor(CUID, MRUID);

    expect(mockGateway.createTransfer).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sourceTransaction: 'ch_custom_id' })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// MaintenancePaymentService - handleMaintenanceInvoiceApproved
// Vendor expense record no longer created — only tenant charge (if billable).
// ═════════════════════════════════════════════════════════════════════════════

describe('MaintenancePaymentService - handleMaintenanceInvoiceApproved', () => {
  const MRUID = 'MR-APPROVED-001';
  const TENANT_ID = new Types.ObjectId().toString();
  const VENDOR_ID = new Types.ObjectId().toString();

  const makePayload = (overrides: Record<string, any> = {}) => ({
    mruid: MRUID,
    cuid: CUID,
    title: 'Fix leaking pipe',
    amount: 30000,
    currency: 'USD',
    approvedBy: new Types.ObjectId().toString(),
    vendorId: VENDOR_ID,
    tenantId: TENANT_ID,
    isBillable: true,
    invoiceLineItems: [],
    requestId: new Types.ObjectId().toString(),
    ...overrides,
  });

  let service: MaintenancePaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(null),
      insert: jest.fn().mockResolvedValue({ pytuid: 'PYT-001', mruid: MRUID } as any),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = {
      getProfileByUserId: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() } as any),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockSubscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({ planName: 'growth', deletedAt: null } as any),
    } as unknown as jest.Mocked<SubscriptionDAO>;
    mockLeaseDAO = {
      getActiveLeaseByTenant: jest.fn().mockResolvedValue({ fees: { currency: 'USD' } } as any),
    } as unknown as jest.Mocked<LeaseDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    service = new MaintenancePaymentService({
      maintenanceRequestDAO: {} as any,
      paystackService: {} as any,
      invoiceDAO: {} as any,
      paymentDAO: mockPaymentDAO,
      paymentProcessorDAO: {} as any,
      paymentGatewayService: {} as any,
      emitterService: mockEmitter as unknown as EventEmitterService,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      userDAO: {} as any,
      vendorDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve(null)) } as any,
      profileDAO: mockProfileDAO,
      clientDAO: {} as any,
      leaseDAO: mockLeaseDAO,
      subscriptionDAO: mockSubscriptionDAO,
      subscriptionPlanConfig: { getTransactionFeePercent: jest.fn().mockReturnValue(4.0) } as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('does NOT create a vendor expense payment record on invoice approval', async () => {
    await (service as any).handleMaintenanceInvoiceApproved(makePayload());

    const insertCalls = mockPaymentDAO.insert.mock.calls;
    const vendorExpenseCalls = insertCalls.filter((args: any[]) => args[0]?.vendorId != null);
    expect(vendorExpenseCalls).toHaveLength(0);
  });

  it('creates a tenant charge when isBillable=true and tenantId is provided', async () => {
    await (service as any).handleMaintenanceInvoiceApproved(makePayload({ isBillable: true }));

    expect(mockPaymentDAO.insert).toHaveBeenCalledTimes(1);
    const insertArg = mockPaymentDAO.insert.mock.calls[0][0];
    expect(insertArg.vendorId).toBeUndefined();
    expect(insertArg.maintenanceRequestUid).toBe(MRUID);
  });

  it('creates NO payment records when isBillable=false', async () => {
    await (service as any).handleMaintenanceInvoiceApproved(makePayload({ isBillable: false }));

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });

  it('creates NO payment records when isBillable=true but tenantId is missing', async () => {
    await (service as any).handleMaintenanceInvoiceApproved(
      makePayload({ isBillable: true, tenantId: undefined })
    );

    expect(mockPaymentDAO.insert).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PaymentService - getVendorEarnings
// Now uses InvoiceDAO.listByVendor instead of PaymentDAO.
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - getVendorEarnings', () => {
  const VENDOR_UID = 'VENDOR-UID-EARN';
  const VENDOR_OID = new Types.ObjectId();
  const INVUID_1 = 'INV-EARN-001';
  const INVUID_2 = 'INV-EARN-002';

  const makeInvoice = (overrides: Record<string, any> = {}) => ({
    invuid: INVUID_1,
    mruid: 'MR-001',
    description: 'Roof repair',
    amountInCents: 80000,
    vendorPayoutStatus: 'pending',
    vendorPaidAt: undefined,
    createdAt: new Date('2026-03-01'),
    ...overrides,
  });

  let paymentService: PaymentService;
  let mockInvoiceDAO: jest.Mocked<InvoiceDAO>;
  let mockUserDAO: jest.Mocked<UserDAO>;

  beforeEach(() => {
    mockInvoiceDAO = {
      listByVendor: jest.fn(),
    } as unknown as jest.Mocked<InvoiceDAO>;
    mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: VENDOR_OID, uid: VENDOR_UID } as any),
    } as unknown as jest.Mocked<UserDAO>;

    paymentService = makeServiceWithMocks({
      userDAO: mockUserDAO,
      clientDAO: {
        getClientByCuid: jest.fn().mockResolvedValue({ settings: { defaultCurrency: 'USD' } }),
      } as any,
    });
    (paymentService as any).invoiceDAO = mockInvoiceDAO;
  });

  afterEach(() => jest.clearAllMocks());

  it("shows a naira vendor's earnings in naira, without adding other currencies to the totals", async () => {
    (paymentService as any).clientDAO.getClientByCuid.mockResolvedValue({
      settings: { defaultCurrency: 'NGN' },
    });
    mockInvoiceDAO.listByVendor.mockResolvedValue({
      items: [
        makeInvoice({ invuid: INVUID_1, currency: 'NGN', amountInCents: 5000000 }),
        makeInvoice({ invuid: INVUID_2, mruid: 'MR-002', currency: 'USD', amountInCents: 20000 }),
      ],
      pagination: null,
    } as any);

    const result = await paymentService.getVendorEarnings(CUID, VENDOR_UID);

    expect(result.data.items.map((i) => i.currency)).toEqual(['NGN', 'USD']);
    expect(result.data.stats.currency).toBe('NGN');
    expect(result.data.stats.pendingPayoutInCents).toBe(5000000);
  });

  it('returns invoice-based earnings with correct paid/pending split', async () => {
    mockInvoiceDAO.listByVendor.mockResolvedValue({
      items: [
        makeInvoice({
          invuid: INVUID_1,
          vendorPayoutStatus: 'paid',
          vendorPaidAt: new Date(),
          amountInCents: 80000,
        }),
        makeInvoice({
          invuid: INVUID_2,
          mruid: 'MR-002',
          description: 'AC repair',
          vendorPayoutStatus: 'pending',
          amountInCents: 45000,
        }),
      ],
      pagination: { total: 2, currentPage: 1, perPage: 50, totalPages: 1 },
    } as any);

    const result = await paymentService.getVendorEarnings(CUID, VENDOR_UID);

    expect(result.success).toBe(true);
    expect(result.data.items).toHaveLength(2);
    expect(result.data.items[0].invuid).toBe(INVUID_1);
    expect(result.data.items[0].status).toBe(PaymentRecordStatus.PAID);
    expect(result.data.items[1].invuid).toBe(INVUID_2);
    expect(result.data.items[1].status).toBe(PaymentRecordStatus.PENDING);

    expect(result.data.stats.totalPaidInCents).toBe(80000);
    expect(result.data.stats.pendingPayoutInCents).toBe(45000);
    expect(result.data.stats.completedJobs).toBe(1);
    expect(result.data.stats.expectedEarningsInCents).toBe(45000);
  });

  it('queries invoiceDAO with approved status filter', async () => {
    mockInvoiceDAO.listByVendor.mockResolvedValue({ items: [], pagination: null } as any);

    await paymentService.getVendorEarnings(CUID, VENDOR_UID);

    expect(mockInvoiceDAO.listByVendor).toHaveBeenCalledWith(
      expect.arrayContaining([VENDOR_OID.toString()]),
      CUID,
      expect.objectContaining({ status: InvoiceStatus.APPROVED })
    );
  });

  it('throws NotFoundError when vendor does not exist', async () => {
    mockUserDAO.findFirst.mockResolvedValue(null);

    await expect(paymentService.getVendorEarnings(CUID, VENDOR_UID)).rejects.toThrow(NotFoundError);
  });

  it('returns zero stats when vendor has no invoices', async () => {
    mockInvoiceDAO.listByVendor.mockResolvedValue({ items: [], pagination: null } as any);

    const result = await paymentService.getVendorEarnings(CUID, VENDOR_UID);

    expect(result.data.stats.totalPaidInCents).toBe(0);
    expect(result.data.stats.pendingPayoutInCents).toBe(0);
    expect(result.data.stats.completedJobs).toBe(0);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleInvoicePaymentFailed — failure metadata
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService — handleInvoicePaymentFailed — failure metadata', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockStripeService: any;

  const INVOICE_ID = 'in_test123';
  // One prior failed attempt — with MAX_CHARGE_ATTEMPTS = 2 the next decline exhausts retries.
  const existingPayment = makePayment({
    status: PaymentRecordStatus.OVERDUE,
    gatewayPaymentId: INVOICE_ID,
    failure: { retryCount: 1 },
  });

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(existingPayment),
      update: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockStripeService = {
      createPaymentCheckoutSession: jest.fn(),
      getPaymentIntentReceiptUrl: jest.fn().mockResolvedValue(null),
      getPaymentIntentChargeInfo: jest.fn().mockResolvedValue({ chargeId: null, receiptUrl: null }),
      getInvoicePaymentDetails: jest.fn().mockResolvedValue({ chargeId: null }),
      retrievePaymentMethod: jest.fn(),
    };
    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      stripeService: mockStripeService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('persists failure.reason and failure.lastFailedAt when retries exhausted', async () => {
    // When no default_payment_method is present on the invoice data,
    // the code uses the default failureReason ('Payment failed').
    // Our retry count (not Stripe's next_payment_attempt) drives exhaustion → FAILED.
    const invoiceData = {
      attempt_count: 1,
      next_payment_attempt: undefined,
    };

    await paymentService.handleInvoicePaymentFailed(INVOICE_ID, invoiceData);

    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      expect.objectContaining({ _id: existingPayment._id }),
      expect.objectContaining({
        $set: expect.objectContaining({
          status: PaymentRecordStatus.FAILED,
          'failure.reason': 'Payment failed',
          'failure.lastFailedAt': expect.any(Date),
        }),
      })
    );
  });

  it('includes failure.retryCount in the $set when retries exhausted', async () => {
    const invoiceData = { attempt_count: 1 };

    await paymentService.handleInvoicePaymentFailed(INVOICE_ID, invoiceData);

    const updateCall = mockPaymentDAO.update.mock.calls[0][1];
    expect(updateCall.$set['failure.retryCount']).toBeDefined();
  });

  it('stores default failure.reason when no default_payment_method in invoice data', async () => {
    // When no default_payment_method is present on the invoice data,
    // failureReason defaults to 'Payment failed'
    const invoiceData = { attempt_count: 1 };

    await paymentService.handleInvoicePaymentFailed(INVOICE_ID, invoiceData);

    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $set: expect.objectContaining({
          'failure.reason': 'Payment failed',
        }),
      })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// payPendingCharge — retry cap
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService — payPendingCharge — retry cap', () => {
  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;

  const TENANT_USER_ID = new Types.ObjectId().toString();
  const tenantProfile = { _id: new Types.ObjectId() };

  const makeFailedPayment = (retryCount?: number) =>
    makePayment({
      status: PaymentRecordStatus.FAILED,
      gatewayPaymentId: 'in_old',
      failure: retryCount !== undefined ? { retryCount } : undefined,
    });

  beforeEach(() => {
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({
        ...tenantProfile,
        tenantInfo: { paymentMandates: { get: jest.fn().mockReturnValue(null) } },
        paymentGatewayCustomers: { get: jest.fn() },
      }),
    } as unknown as jest.Mocked<ProfileDAO>;

    mockPaymentProcessorDAO = {
      findClientProcessor: jest
        .fn()
        .mockResolvedValue({ accountId: 'acct_123', chargesEnabled: true }),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;

    mockPaymentDAO = {
      findFirst: jest.fn(),
      updateById: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<PaymentDAO>;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('throws BadRequestError when retryCount is at the cap (3)', async () => {
    const payment = makeFailedPayment(3);
    // tenant must own the payment
    (payment as any).tenant = tenantProfile._id;
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    await expect(paymentService.payPendingCharge(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );

    await expect(paymentService.payPendingCharge(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      'Maximum retry attempts reached'
    );
  });

  it('increments failure.retryCount to 2 when current count is 1', async () => {
    const payment = makeFailedPayment(1);
    (payment as any).tenant = tenantProfile._id;
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    // payPendingCharge will proceed further (invoice creation etc.) — let it throw on missing gateway
    try {
      await paymentService.payPendingCharge(CUID, PYTUID, TENANT_USER_ID);
    } catch {
      // expected to fail past the retry block — we only care about the updateById call
    }

    expect(mockPaymentDAO.updateById).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ 'failure.retryCount': 2 })
    );
  });

  it("refuses someone else's failed charge without resetting it or using up a retry", async () => {
    const payment = makeFailedPayment(1);
    (payment as any).tenant = new Types.ObjectId(); // another tenant's charge
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    await expect(paymentService.payPendingCharge(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      'You do not have permission to pay this charge'
    );
    expect(mockPaymentDAO.updateById).not.toHaveBeenCalled();
  });

  it('sets failure.retryCount to 1 on the first retry (no prior failure object)', async () => {
    const payment = makeFailedPayment(undefined);
    (payment as any).tenant = tenantProfile._id;
    mockPaymentDAO.findFirst.mockResolvedValue(payment as any);

    try {
      await paymentService.payPendingCharge(CUID, PYTUID, TENANT_USER_ID);
    } catch {
      // expected
    }

    expect(mockPaymentDAO.updateById).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ 'failure.retryCount': 1 })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// queueWeeklyRentInvoices / queueDailySafetyNetInvoices — currency propagation
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService — cron currency propagation', () => {
  let paymentService: PaymentService;
  let mockLeaseDAO: jest.Mocked<LeaseDAO>;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Build a lease whose rentDueDay falls today. Uses non-auto-debit so it hits createManualTrackingPayment.
  const makeLease = (currency: string) => ({
    _id: new Types.ObjectId(),
    cuid: CUID,
    tenantId: new Types.ObjectId(),
    fees: {
      rentDueDay: today.getDate(),
      currency,
      acceptedPaymentMethod: 'bank_transfer', // non-auto-debit → createManualTrackingPayment path
      rentAmount: 150000,
      managementFee: 0,
      lateFeeType: 'fixed',
      lateFeeAmount: 0,
      lateFeeDays: 5,
    },
    duration: { startDate: new Date('2020-01-01') },
    status: 'active',
    deletedAt: null,
  });

  const tenantProfile = { _id: new Types.ObjectId() };

  beforeEach(() => {
    mockLeaseDAO = {
      list: jest.fn(),
    } as unknown as jest.Mocked<LeaseDAO>;

    mockPaymentDAO = {
      findByPeriod: jest.fn().mockResolvedValue(null), // no existing record → proceed
      insert: jest.fn().mockResolvedValue({ pytuid: 'PYT-TEST', cuid: CUID }),
    } as unknown as jest.Mocked<PaymentDAO>;

    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue(tenantProfile),
    } as unknown as jest.Mocked<ProfileDAO>;

    mockClientDAO = {
      getClientByCuid: jest
        .fn()
        .mockResolvedValue({ settings: { tenantFeatures: { onlinePayments: true } } }),
    } as unknown as jest.Mocked<ClientDAO>;

    paymentService = makeServiceWithMocks({
      leaseDAO: mockLeaseDAO,
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      clientDAO: mockClientDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('queueWeeklyRentInvoices — passes lease.fees.currency to paymentDAO.insert', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeLease('CAD')], total: 1 } as any);

    await (paymentService as any).paymentCronService.queueWeeklyRentInvoices();

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'CAD' })
    );
  });

  it('queueDailySafetyNetInvoices — passes lease.fees.currency to paymentDAO.insert', async () => {
    mockLeaseDAO.list.mockResolvedValue({ items: [makeLease('GBP')], total: 1 } as any);

    await (paymentService as any).paymentCronService.queueDailySafetyNetInvoices();

    expect(mockPaymentDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ currency: 'GBP' })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// payPendingCharge — ACSS per-transaction limit pre-flight check
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - payPendingCharge (ACSS per-transaction limit)', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_OID = new Types.ObjectId();
  const ACCOUNT_ID = 'acct_acss_test';
  const PLATFORM_CUSTOMER = 'cus_acss_tenant';
  const INVOICE_ID = 'in_acss_001';

  const makeAcssPayment = (baseAmount: number, overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: 'PYT-ACSS-001',
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.ONLINE,
    baseAmount,
    processingFee: 80,
    currency: 'CAD',
    tenant: PROFILE_OID,
    lineItems: [{ description: 'Monthly Rent', amountInCents: baseAmount }],
    gatewayPaymentId: null,
    equals: (id: any) => PROFILE_OID.equals(id),
    ...overrides,
  });

  // Profile with mandate present — signals ACSS debit
  const makeAcssProfile = () => ({
    _id: PROFILE_OID,
    tenantInfo: {
      paymentGatewayCustomers: new Map([['platform', PLATFORM_CUSTOMER]]),
      paymentMandates: new Map([[ACCOUNT_ID, 'mandate_acss_xyz']]),
      paymentMethods: new Map([[ACCOUNT_ID, 'pm_acss_xyz']]),
    },
  });

  // Profile without a mandate — no ACSS limit check should run
  const makeCardProfile = () => ({
    _id: PROFILE_OID,
    tenantInfo: {
      paymentGatewayCustomers: new Map([['platform', PLATFORM_CUSTOMER]]),
      paymentMandates: new Map(),
      paymentMethods: new Map([[ACCOUNT_ID, 'pm_card_xyz']]),
    },
  });

  let paymentService: PaymentService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockGateway: jest.Mocked<PaymentGatewayService>;
  let originalAcssLimit: number;

  beforeEach(() => {
    // Temporarily lower the limit so tests don't need multi-million cent amounts
    const { envVariables } = jest.requireActual('@shared/config') as any;
    originalAcssLimit = envVariables.STRIPE.ACSS_PER_TXN_LIMIT_CAD;
    envVariables.STRIPE.ACSS_PER_TXN_LIMIT_CAD = 200_000; // $2,000 CAD

    mockPaymentDAO = {
      findFirst: jest.fn(),
      updateById: jest.fn().mockResolvedValue({} as any),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn(),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockSubscriptionDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<SubscriptionDAO>;
    mockGateway = {
      createCharge: jest
        .fn()
        .mockResolvedValue({ success: true, data: { chargeId: INVOICE_ID } } as any),
      payCharge: jest.fn().mockResolvedValue({ success: true } as any),
      retrievePaymentMethod: jest.fn(),
      cancelCharge: jest.fn(),
    } as unknown as jest.Mocked<PaymentGatewayService>;

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      subscriptionDAO: mockSubscriptionDAO,
      paymentGatewayService: mockGateway,
    });
    (paymentService as any).subscriptionPlanConfig = {
      getTransactionFeePercent: jest.fn().mockReturnValue(4.5),
      getAchTransactionFeePercent: jest.fn().mockReturnValue(1.99),
      calculatePaymentGatewayFee: jest.fn().mockReturnValue(80),
    };

    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: ACCOUNT_ID,
      chargesEnabled: true,
    } as any);
    mockSubscriptionDAO.findFirst.mockResolvedValue({
      planName: 'essential',
      deletedAt: null,
    } as any);
  });

  afterEach(() => {
    // Restore original limit
    const { envVariables } = jest.requireActual('@shared/config') as any;
    envVariables.STRIPE.ACSS_PER_TXN_LIMIT_CAD = originalAcssLimit;
    jest.clearAllMocks();
  });

  it('proceeds with invoice creation when ACSS mandate exists and amount exceeds limit (no preemptive block)', async () => {
    // The preemptive ACSS limit check was removed. The code now proceeds to
    // create and pay the invoice. If the bank debit fails, Stripe returns an
    // error and the webhook handler retries with card. With mocks returning
    // success, the payment goes through normally.
    mockPaymentDAO.findFirst.mockResolvedValue(makeAcssPayment(300_000) as any); // $3,000 > $2,000 limit
    mockProfileDAO.findFirst.mockResolvedValue(makeAcssProfile() as any);

    const result = await paymentService.payPendingCharge(CUID, 'PYT-ACSS-001', TENANT_USER_ID);

    expect(result.success).toBe(true);
    expect(result.routeToCard).toBeUndefined();
    expect(mockGateway.createCharge).toHaveBeenCalledTimes(1);
    expect(mockGateway.payCharge).toHaveBeenCalledTimes(1);
  });

  it('proceeds normally when ACSS mandate exists but amount is within limit', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeAcssPayment(150_000) as any); // $1,500 < $2,000 limit
    mockProfileDAO.findFirst.mockResolvedValue(makeAcssProfile() as any);

    const result = await paymentService.payPendingCharge(CUID, 'PYT-ACSS-001', TENANT_USER_ID);

    expect(result.routeToCard).toBeUndefined();
    expect(mockGateway.createCharge).toHaveBeenCalledTimes(1);
    expect(mockGateway.payCharge).toHaveBeenCalledTimes(1);
  });

  it('proceeds normally when amount is exactly at the limit', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeAcssPayment(200_000) as any); // exactly $2,000
    mockProfileDAO.findFirst.mockResolvedValue(makeAcssProfile() as any);

    const result = await paymentService.payPendingCharge(CUID, 'PYT-ACSS-001', TENANT_USER_ID);

    expect(result.routeToCard).toBeUndefined();
    expect(mockGateway.payCharge).toHaveBeenCalledTimes(1);
  });

  it('skips ACSS limit check when no mandate exists (card payment path)', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeAcssPayment(500_000) as any); // $5,000 — would exceed limit
    mockProfileDAO.findFirst.mockResolvedValue(makeCardProfile() as any);
    // Card profile has no mandate, so the bank-debit-without-mandate block will throw.
    // We just assert the limit check itself does not intercept.
    mockGateway.retrievePaymentMethod = jest.fn().mockResolvedValue({
      success: true,
      data: { type: 'card' },
    });

    // With a card type and no mandate, the flow proceeds past the limit check.
    // The payment will attempt to create an invoice normally.
    const result = await paymentService.payPendingCharge(CUID, 'PYT-ACSS-001', TENANT_USER_ID);

    expect(result.routeToCard).toBeUndefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// PaymentService — recordManualPayment — manual record counter
// ═══════════════════════════════════════════════════════════════════════════════

describe('PaymentService — recordManualPayment — manual record counter', () => {
  const TENANT_ID = new Types.ObjectId().toString();
  const REQUESTING_USER = new Types.ObjectId().toString();
  const PROFILE_ID = new Types.ObjectId();

  const makeTenantUserDAO = () =>
    ({
      findFirst: jest.fn().mockReturnValue(Promise.resolve({ _id: new Types.ObjectId(TENANT_ID) })),
    }) as any;

  const makeManualPaymentData = () => ({
    tenantId: TENANT_ID,
    paymentType: PaymentRecordType.RENT,
    paymentMethod: PaymentMethod.CASH,
    baseAmount: 100000,
    processingFee: 0,
    paidAt: new Date(),
    period: { month: 3, year: 2026 },
    description: 'Cash rent payment',
  });

  const makeService = (mockSubscriptionDAO: any, insert = jest.fn()) => {
    insert.mockResolvedValue(makePayment({ isManualEntry: true }));
    return {
      insert,
      service: makeServiceWithMocks({
        paymentDAO: { insert } as any,
        clientDAO: { findFirst: jest.fn().mockReturnValue(Promise.resolve({ cuid: CUID })) } as any,
        profileDAO: {
          findFirst: jest
            .fn()
            .mockReturnValue(Promise.resolve({ _id: PROFILE_ID, user: TENANT_ID })),
        } as any,
        userDAO: makeTenantUserDAO(),
        subscriptionDAO: mockSubscriptionDAO,
      }),
    };
  };

  const record = (service: PaymentService) =>
    service.recordManualPayment(
      CUID,
      REQUESTING_USER,
      'different-sub-id',
      makeManualPaymentData() as any
    );

  it('counts the record on a paid plan without blocking — overage is billed by Stripe', async () => {
    const mockSubscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({
        cuid: CUID,
        planName: 'growth',
        billing: { customerId: 'cus_123' },
        manualRecords: { countThisPeriod: 20, periodStart: new Date() },
      }),
      incrementUsageCounter: jest.fn().mockResolvedValue({ matched: true, modified: true }),
      incrementUsageCounterIfUnder: jest.fn(),
      setUsageFields: jest.fn(),
    } as any;
    const { service, insert } = makeService(mockSubscriptionDAO);

    await record(service);

    expect(insert).toHaveBeenCalled();
    expect(mockSubscriptionDAO.incrementUsageCounter).toHaveBeenCalledWith(
      CUID,
      'manualRecords.countThisPeriod'
    );
    expect(mockSubscriptionDAO.incrementUsageCounterIfUnder).not.toHaveBeenCalled();
    expect(mockSubscriptionDAO.setUsageFields).not.toHaveBeenCalled();
  });

  it('blocks an unbilled (Essential) account once the monthly quota is used', async () => {
    const mockSubscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        cuid: CUID,
        planName: 'essential',
        billing: { customerId: null },
        manualRecords: { countThisPeriod: 3, periodStart: new Date() },
      }),
      incrementUsageCounterIfUnder: jest.fn().mockResolvedValue(null),
      setUsageFields: jest.fn(),
    } as any;
    const { service, insert } = makeService(mockSubscriptionDAO);

    await expect(record(service)).rejects.toThrow(/manualRecordLimitReached/);
    expect(insert).not.toHaveBeenCalled();
    expect(mockSubscriptionDAO.setUsageFields).not.toHaveBeenCalled();
  });

  it('starts a new month for an unbilled account whose period is over a month old', async () => {
    const twoMonthsAgo = new Date();
    twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);
    const subId = new Types.ObjectId();
    const mockSubscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({
        _id: subId,
        cuid: CUID,
        planName: 'essential',
        billing: { customerId: null },
        manualRecords: { countThisPeriod: 3, periodStart: twoMonthsAgo },
      }),
      setUsageFields: jest.fn().mockResolvedValue(1),
      incrementUsageCounterIfUnder: jest.fn().mockResolvedValue({}),
    } as any;
    const { service, insert } = makeService(mockSubscriptionDAO);

    await record(service);

    expect(mockSubscriptionDAO.setUsageFields).toHaveBeenCalledWith(
      { _id: subId, 'manualRecords.periodStart': twoMonthsAgo },
      expect.objectContaining({ 'manualRecords.countThisPeriod': 0 })
    );
    expect(mockSubscriptionDAO.incrementUsageCounterIfUnder).toHaveBeenCalledWith(
      CUID,
      'manualRecords.countThisPeriod',
      3
    );
    expect(insert).toHaveBeenCalled();
  });

  it('gives the claimed record back when the payment cannot be written', async () => {
    const mockSubscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        cuid: CUID,
        planName: 'essential',
        billing: { customerId: null },
        manualRecords: { countThisPeriod: 0, periodStart: new Date() },
      }),
      incrementUsageCounterIfUnder: jest.fn().mockResolvedValue({}),
      incrementUsageCounter: jest.fn().mockResolvedValue({ matched: true, modified: true }),
    } as any;
    const insert = jest.fn();
    const { service } = makeService(mockSubscriptionDAO, insert);
    insert.mockRejectedValue(new Error('db down'));

    await expect(record(service)).rejects.toThrow('db down');
    expect(mockSubscriptionDAO.incrementUsageCounter).toHaveBeenCalledWith(
      CUID,
      'manualRecords.countThisPeriod',
      -1
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createCardPaymentSession
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - createCardPaymentSession', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_ID = new Types.ObjectId();
  const CONNECT_ACCOUNT_ID = 'acct_connect_123';
  const CHECKOUT_URL = 'https://checkout.stripe.com/pay/session_123';

  const makeDefaults = () => ({
    payment: makePayment({
      tenant: PROFILE_ID,
      period: { month: 5, year: 2026 },
      currency: 'usd',
      applicationFee: 500,
    }),
    processor: {
      accountId: CONNECT_ACCOUNT_ID,
      chargesEnabled: true,
      ownerType: 'client',
    },
    profile: { _id: PROFILE_ID, user: new Types.ObjectId(TENANT_USER_ID) },
    tenantUser: {
      _id: new Types.ObjectId(TENANT_USER_ID),
      uid: 'TENANTUID001',
      email: 'tenant@example.com',
    },
    stripeSession: { id: 'cs_123', url: CHECKOUT_URL },
  });

  it('returns checkoutUrl on success', async () => {
    const d = makeDefaults();
    const mockStripe = {
      createPaymentCheckoutSession: jest.fn().mockResolvedValue(d.stripeSession),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(d.payment) } as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(d.processor) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      stripeService: mockStripe,
    });

    const result = await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(result.success).toBe(true);
    expect(result.data.checkoutUrl).toBe(CHECKOUT_URL);
    expect(mockStripe.createPaymentCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({
        customerEmail: 'tenant@example.com',
        destinationAccountId: CONNECT_ACCOUNT_ID,
        metadata: expect.objectContaining({ pytuid: PYTUID, cuid: CUID }),
      })
    );
  });

  it('sends a Paystack account to the Paystack checkout, without touching Stripe', async () => {
    const d = makeDefaults();
    const mockStripe = { createPaymentCheckoutSession: jest.fn() };
    const paystackPaymentService = {
      createCardCheckout: jest
        .fn()
        .mockResolvedValue({ checkoutUrl: 'https://checkout.paystack.com/abc' }),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest.fn().mockResolvedValue({ ...d.payment, currency: 'NGN' }),
      } as any,
      paymentProcessorDAO: {
        findClientProcessor: jest
          .fn()
          .mockResolvedValue({ ...d.processor, accountId: 'ACCT_landlord1', provider: 'paystack' }),
      } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      stripeService: mockStripe,
      paystackPaymentService,
    } as any);

    const result = await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(result.data.checkoutUrl).toBe('https://checkout.paystack.com/abc');
    expect(paystackPaymentService.createCardCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        customerEmail: 'tenant@example.com',
        tenantUid: 'TENANTUID001',
        successUrl: expect.stringContaining('payment_success=true'),
      })
    );
    expect(mockStripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it('lets a Paystack tenant pay the deposit by card (which saves the card)', async () => {
    const d = makeDefaults();
    const deposit = {
      ...d.payment,
      paymentType: PaymentRecordType.SECURITY_DEPOSIT,
      currency: 'NGN',
      applicationFee: 0,
    };
    const paystackPaymentService = {
      createCardCheckout: jest
        .fn()
        .mockResolvedValue({ checkoutUrl: 'https://checkout.paystack.com/dep' }),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(deposit) } as any,
      paymentProcessorDAO: {
        findClientProcessor: jest
          .fn()
          .mockResolvedValue({ ...d.processor, accountId: 'ACCT_landlord1', provider: 'paystack' }),
      } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      stripeService: { createPaymentCheckoutSession: jest.fn() },
      paystackPaymentService,
    } as any);

    const result = await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(result.data.checkoutUrl).toBe('https://checkout.paystack.com/dep');
    expect(paystackPaymentService.createCardCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        payment: expect.objectContaining({ paymentType: 'security_deposit' }),
      })
    );
  });

  it('still refuses a deposit card checkout on a Stripe account (deposits are invoiced there)', async () => {
    const d = makeDefaults();
    const mockStripe = { createPaymentCheckoutSession: jest.fn() };
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...d.payment, paymentType: PaymentRecordType.SECURITY_DEPOSIT }),
      } as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(d.processor) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      stripeService: mockStripe,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      t('payment.errors.cardCheckoutTypeUnsupported')
    );
    expect(mockStripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it('voids the open invoices (including split ones) before creating the checkout session', async () => {
    const d = makeDefaults();
    const payment = {
      ...d.payment,
      gatewayPaymentId: 'in_rent_1',
      splitInvoices: [{ invoiceId: 'in_rent_1' }, { invoiceId: 'in_fees_1' }],
    };
    const mockStripe = {
      createPaymentCheckoutSession: jest.fn().mockResolvedValue(d.stripeSession),
    };
    const mockGateway = { cancelCharge: jest.fn().mockResolvedValue({ success: true }) };
    const paymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      updateById: jest.fn().mockResolvedValue({}),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: paymentDAO as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(d.processor) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      paymentGatewayService: mockGateway as any,
      stripeService: mockStripe,
    });

    await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(mockGateway.cancelCharge.mock.calls.map((call: any[]) => call[1])).toEqual([
      'in_rent_1',
      'in_fees_1',
    ]);
    expect(paymentDAO.updateById).toHaveBeenCalledWith(payment._id.toString(), {
      $unset: { gatewayPaymentId: 1, splitInvoices: 1 },
    });
    expect(mockGateway.cancelCharge.mock.invocationCallOrder[0]).toBeLessThan(
      mockStripe.createPaymentCheckoutSession.mock.invocationCallOrder[0]
    );
  });

  it('refuses card checkout when the invoice cannot be voided (already paid or debit in flight)', async () => {
    const d = makeDefaults();
    const mockStripe = { createPaymentCheckoutSession: jest.fn() };
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest.fn().mockResolvedValue({ ...d.payment, gatewayPaymentId: 'in_rent_1' }),
        updateById: jest.fn(),
      } as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(d.processor) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      paymentGatewayService: {
        cancelCharge: jest.fn().mockResolvedValue({ success: false, message: 'invoice is paid' }),
      } as any,
      stripeService: mockStripe,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      'already being processed'
    );
    expect(mockStripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it('throws NotFoundError when payment does not exist', async () => {
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(null) } as any,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      NotFoundError
    );
  });

  it('throws BadRequestError when payment is already PAID', async () => {
    const d = makeDefaults();
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest.fn().mockResolvedValue({ ...d.payment, status: PaymentRecordStatus.PAID }),
      } as any,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );
  });

  it('throws BadRequestError when payment is CANCELLED', async () => {
    const d = makeDefaults();
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...d.payment, status: PaymentRecordStatus.CANCELLED }),
      } as any,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );
  });

  it.each([PaymentRecordStatus.REFUNDED, PaymentRecordStatus.PROCESSING])(
    'refuses card checkout when payment is %s and never creates a session',
    async (status) => {
      const d = makeDefaults();
      const mockStripe = { createPaymentCheckoutSession: jest.fn() };
      const svc = makeServiceWithMocks({
        paymentDAO: { findFirst: jest.fn().mockResolvedValue({ ...d.payment, status }) } as any,
        stripeService: mockStripe,
      });

      await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
        'cannot be paid'
      );
      expect(mockStripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
    }
  );

  it('throws BadRequestError when tenant does not own the payment', async () => {
    const d = makeDefaults();
    const differentTenantId = new Types.ObjectId().toString();
    const differentProfile = {
      _id: new Types.ObjectId(),
      user: new Types.ObjectId(differentTenantId),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(d.payment) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(differentProfile) } as any,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );
  });

  it('throws BadRequestError when PM Connect account has charges disabled', async () => {
    const d = makeDefaults();
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(d.payment) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      paymentProcessorDAO: {
        findClientProcessor: jest.fn().mockResolvedValue({ ...d.processor, chargesEnabled: false }),
      } as any,
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );
  });

  it('works for OVERDUE payment', async () => {
    const d = makeDefaults();
    const mockStripe = {
      createPaymentCheckoutSession: jest.fn().mockResolvedValue(d.stripeSession),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: {
        findFirst: jest
          .fn()
          .mockResolvedValue({ ...d.payment, status: PaymentRecordStatus.OVERDUE }),
      } as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(d.processor) } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue(d.profile) } as any,
      userDAO: { findFirst: jest.fn().mockResolvedValue(d.tenantUser) } as any,
      stripeService: mockStripe,
    });

    const result = await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);
    expect(result.success).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// handleCardPaymentSessionCompleted
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - handleCardPaymentSessionCompleted', () => {
  const PROFILE_ID = new Types.ObjectId();
  const SESSION_ID = 'cs_completed_123';
  const PAYMENT_INTENT_ID = 'pi_abc123';

  const makeSession = (overrides: Record<string, any> = {}) => ({
    id: SESSION_ID,
    payment_intent: PAYMENT_INTENT_ID,
    metadata: { pytuid: PYTUID, cuid: CUID },
    payment_status: 'paid',
    ...overrides,
  });

  it('marks a PENDING payment as PAID and includes tenantId and paymentType', async () => {
    const payment = makePayment({ tenant: PROFILE_ID, paymentType: 'rent' });
    const mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      update: jest.fn().mockResolvedValue({}),
    } as any;
    const mockEmitter = { emit: jest.fn(), on: jest.fn() };

    const svc = makeServiceWithMocks({ paymentDAO: mockPaymentDAO, emitterService: mockEmitter });
    await svc.handleCardPaymentSessionCompleted(
      makeSession({ metadata: { pytuid: PYTUID, cuid: CUID, uid: 'user123' } })
    );

    expect(mockPaymentDAO.update).toHaveBeenCalledWith(
      { _id: payment._id, cuid: payment.cuid },
      {
        $set: expect.objectContaining({
          status: PaymentRecordStatus.PAID,
          paidAt: expect.any(Date),
          gatewayPaymentId: PAYMENT_INTENT_ID,
        }),
        $unset: { cardCheckoutSessionId: '' },
      }
    );
    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.PAYMENT_SUCCEEDED,
      expect.objectContaining({
        pytuid: PYTUID,
        // The profile id the receipt email can look up, not the short uid from the metadata
        tenantId: PROFILE_ID.toString(),
        paymentType: 'rent',
      })
    );
  });

  it("saves the card on the charge's tenant under the client's own payout account", async () => {
    const payment = makePayment({ tenant: PROFILE_ID, paymentType: 'rent' });
    const mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      update: jest.fn().mockResolvedValue({}),
    } as any;
    const mockProfileDAO = {
      update: jest.fn().mockResolvedValue({}),
      setTenantInfoPath: jest.fn().mockResolvedValue({}),
    } as any;
    const mockProcessorDAO = {
      findClientProcessor: jest.fn().mockResolvedValue({ accountId: 'acct_landlord' }),
    } as any;
    const mockStripe = {
      createPaymentCheckoutSession: jest.fn(),
      getPaymentIntentChargeInfo: jest
        .fn()
        .mockResolvedValue({ chargeId: 'ch_1', receiptUrl: null, paymentMethodId: 'pm_card_1' }),
    };

    const svc = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockProcessorDAO,
      stripeService: mockStripe,
    });
    await svc.handleCardPaymentSessionCompleted(
      makeSession({ metadata: { pytuid: PYTUID, cuid: CUID, uid: 'TENANTUID001' } })
    );

    expect(mockProcessorDAO.findClientProcessor).toHaveBeenCalledWith(payment.cuid);
    expect(mockProfileDAO.setTenantInfoPath).toHaveBeenCalledWith(
      { _id: PROFILE_ID },
      'cardPaymentMethods.acct_landlord',
      'pm_card_1'
    );
  });

  it('is idempotent — skips if payment already PAID', async () => {
    const payment = makePayment({ tenant: PROFILE_ID, status: PaymentRecordStatus.PAID });
    const mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      update: jest.fn(),
    } as any;

    const svc = makeServiceWithMocks({ paymentDAO: mockPaymentDAO });
    await svc.handleCardPaymentSessionCompleted(makeSession());

    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
  });

  it('skips gracefully when pytuid is missing from metadata', async () => {
    const mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as any;

    const svc = makeServiceWithMocks({ paymentDAO: mockPaymentDAO });
    await svc.handleCardPaymentSessionCompleted(makeSession({ metadata: {} }));

    expect(mockPaymentDAO.findFirst).not.toHaveBeenCalled();
    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
  });

  it('skips gracefully when payment record not found', async () => {
    const mockPaymentDAO = {
      findFirst: jest.fn().mockResolvedValue(null),
      update: jest.fn(),
    } as any;

    const svc = makeServiceWithMocks({ paymentDAO: mockPaymentDAO });
    await svc.handleCardPaymentSessionCompleted(makeSession());

    expect(mockPaymentDAO.update).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// calculateRentFees — ACH vs card fee selection
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService — calculateRentFees fee model', () => {
  let paymentService: PaymentService;

  beforeEach(() => {
    paymentService = makeServiceWithMocks();
    // Use the real subscriptionPlanConfig so platform.config.json rates apply
    (paymentService as any).rentPaymentService.subscriptionPlanConfig = subscriptionPlanConfig;
  });

  afterEach(() => jest.clearAllMocks());

  it('uses the bank-debit gateway fee (1% + $0.40, max $5) when paymentMethodType is auto-debit', () => {
    // 1.99% on $1,500 = $29.85 applicationFee; gateway cost = 1% + $0.40 capped at $5; platform nets $24.85
    const result = subscriptionPlanConfig.calculateRentFees(150000, 1.99, 'stripe', 'auto-debit');

    expect(result.baseAmount).toBe(150000);
    expect(result.applicationFee).toBe(2985); // 1.99% of $1,500 in cents
    expect(result.gatewayProcessingFee).toBe(500); // $15.40 before the $5 cap
    expect(result.platformNetRevenue).toBe(2985 - 500); // $24.85
  });

  it('uses card gateway fee (2.9% + $0.30) when paymentMethodType is card', () => {
    // 4.5% on $1,500 = $67.50; gateway = 2.9% × $1,500 + $0.30 = $43.80; platform nets $23.70
    const result = subscriptionPlanConfig.calculateRentFees(150000, 4.5, 'stripe', 'card');

    expect(result.baseAmount).toBe(150000);
    expect(result.applicationFee).toBe(6750); // 4.5% of $1,500
    expect(result.gatewayProcessingFee).toBe(4380); // 2.9% × 150000 + 30 = 4380
    expect(result.platformNetRevenue).toBe(6750 - 4380); // $23.70
  });

  it('defaults to card gateway fee when no paymentMethodType provided', () => {
    const result = subscriptionPlanConfig.calculateRentFees(150000, 4.5);

    expect(result.gatewayProcessingFee).toBe(4380);
  });

  it('ACH nets more platform revenue per transaction than card despite lower application fee', () => {
    const ach = subscriptionPlanConfig.calculateRentFees(150000, 1.99, 'stripe', 'auto-debit');
    const card = subscriptionPlanConfig.calculateRentFees(150000, 4.5, 'stripe', 'card');

    expect(ach.platformNetRevenue).toBeGreaterThan(card.platformNetRevenue);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createCardCheckoutSession — tenant charged baseAmount only
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService — createCardCheckoutSession charges baseAmount only', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_OID = new Types.ObjectId();
  const CHECKOUT_URL = 'https://checkout.stripe.com/pay/cs_test_abc';

  const makePaymentRecord = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: PYTUID,
    cuid: CUID,
    paymentType: PaymentRecordType.RENT,
    status: PaymentRecordStatus.PENDING,
    tenant: { equals: (id: any) => PROFILE_OID.equals(id) },
    baseAmount: 150000, // $1,500.00 in cents
    processingFee: 4380, // $43.80 — must NOT be added to checkout amount
    currency: 'usd',
    period: { month: 6, year: 2026 },
    dueDate: new Date('2026-06-01'),
    ...overrides,
  });

  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockProfileDAO: jest.Mocked<ProfileDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockUserDAO: jest.Mocked<UserDAO>;
  let mockStripeService: { createPaymentCheckoutSession: jest.Mock };
  let paymentService: PaymentService;

  beforeEach(() => {
    mockPaymentDAO = { findFirst: jest.fn() } as unknown as jest.Mocked<PaymentDAO>;
    mockProfileDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: PROFILE_OID }),
    } as unknown as jest.Mocked<ProfileDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest
        .fn()
        .mockResolvedValue({ accountId: 'acct_test_123', chargesEnabled: true }),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockUserDAO = {
      findFirst: jest.fn().mockResolvedValue({ uid: 'TENANTUID001', email: 'tenant@test.com' }),
    } as unknown as jest.Mocked<UserDAO>;
    mockStripeService = {
      createPaymentCheckoutSession: jest.fn().mockResolvedValue({
        url: CHECKOUT_URL,
        id: 'cs_test_abc',
      }),
    };

    paymentService = makeServiceWithMocks({
      paymentDAO: mockPaymentDAO,
      profileDAO: mockProfileDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      userDAO: mockUserDAO,
      stripeService: mockStripeService as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('passes baseAmount (not baseAmount + processingFee) to Stripe checkout line item', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);

    await paymentService.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    const callArgs = mockStripeService.createPaymentCheckoutSession.mock.calls[0][0];
    expect(callArgs.lineItems[0].amountInCents).toBe(150000); // baseAmount only — processingFee not added
  });

  it('returns checkoutUrl on success', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makePaymentRecord() as any);

    const result = await paymentService.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(result.success).toBe(true);
    expect(result.data?.checkoutUrl).toBe(CHECKOUT_URL);
  });

  it('does NOT inflate amount even when processingFee is large', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makePaymentRecord({ baseAmount: 300000, processingFee: 8730 }) as any
    );

    await paymentService.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    const callArgs = mockStripeService.createPaymentCheckoutSession.mock.calls[0][0];
    expect(callArgs.lineItems[0].amountInCents).toBe(300000); // baseAmount only, not 308730
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PaymentWebhookService - handleInvoicePaymentSucceeded (MAINTENANCE stamping)
// When a MAINTENANCE payment is paid, the linked Invoice must be stamped with
// tenantPaymentStatus: 'paid' and the Stripe charge ID.
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentWebhookService - handleInvoicePaymentSucceeded - MAINTENANCE invoice stamp', () => {
  const INVOICE_ID = 'in_maint_stamp_001';
  const CHARGE_ID = 'ch_maint_stamp_001';
  const MRUID = 'MR-STAMP-001';

  const makeMaintenancePayment = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    pytuid: 'PYT-STAMP-001',
    cuid: CUID,
    status: PaymentRecordStatus.PENDING,
    paymentType: PaymentRecordType.MAINTENANCE,
    baseAmount: 30000,
    gatewayPaymentId: INVOICE_ID,
    maintenanceRequestUid: MRUID,
    paymentMethod: PaymentMethod.OTHER,
    ...overrides,
  });

  const APPROVED_INVOICE_ID = new Types.ObjectId();

  let webhookService: PaymentWebhookService;
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;
  let mockInvoiceDAO: jest.Mocked<InvoiceDAO>;
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
      update: jest.fn().mockResolvedValue({} as any),
    } as unknown as jest.Mocked<PaymentDAO>;
    mockInvoiceDAO = {
      findFirst: jest.fn().mockResolvedValue({ _id: APPROVED_INVOICE_ID } as any),
      update: jest.fn().mockResolvedValue({} as any),
    } as unknown as jest.Mocked<InvoiceDAO>;
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    webhookService = new PaymentWebhookService({
      paymentGatewayService: {
        getChargeDetails: jest
          .fn()
          .mockResolvedValue({ success: true, data: { chargeId: CHARGE_ID } }),
      } as any,
      paymentProcessorDAO: {} as any,
      subscriptionPlanConfig: {
        getTransactionFeePercent: jest.fn().mockReturnValue(4.0),
        calculatePaymentGatewayFee: jest.fn().mockReturnValue(80),
        calculateAchApplicationFee: jest.fn().mockReturnValue(6913),
      } as any,
      subscriptionDAO: { findFirst: jest.fn().mockResolvedValue({ planName: 'growth' }) } as any,
      emitterService: mockEmitter as unknown as EventEmitterService,
      stripeService: {
        getInvoicePaymentDetails: jest.fn().mockResolvedValue({ chargeId: CHARGE_ID }),
      } as any,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
      profileDAO: {} as any,
      paymentDAO: mockPaymentDAO,
      invoiceDAO: mockInvoiceDAO,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('stamps Invoice tenantPaymentStatus=paid and stripeChargeId when a MAINTENANCE payment succeeds', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

    await webhookService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(mockInvoiceDAO.findFirst).toHaveBeenCalledWith(
      { mruid: MRUID, cuid: CUID, status: InvoiceStatus.APPROVED, isDeleted: false },
      { sort: { createdAt: -1 } }
    );
    expect(mockInvoiceDAO.update).toHaveBeenCalledWith(
      { _id: APPROVED_INVOICE_ID, cuid: CUID },
      {
        $set: expect.objectContaining({
          tenantPaymentStatus: TenantPaymentStatus.PAID,
          stripeChargeId: CHARGE_ID,
        }),
      }
    );
  });

  it('stamps Invoice tenantPaymentStatus=paid without stripeChargeId when charge is absent', async () => {
    // Override the gateway mock to return no chargeId for this test
    webhookService = new PaymentWebhookService({
      paymentGatewayService: {
        getChargeDetails: jest.fn().mockResolvedValue({ success: true, data: {} }),
      } as any,
      paymentProcessorDAO: {} as any,
      subscriptionPlanConfig: {
        getTransactionFeePercent: jest.fn().mockReturnValue(4.0),
        calculatePaymentGatewayFee: jest.fn().mockReturnValue(80),
        calculateAchApplicationFee: jest.fn().mockReturnValue(6913),
      } as any,
      subscriptionDAO: { findFirst: jest.fn().mockResolvedValue({ planName: 'growth' }) } as any,
      emitterService: mockEmitter as unknown as EventEmitterService,
      stripeService: {
        getInvoicePaymentDetails: jest.fn().mockResolvedValue({ chargeId: null }),
      } as any,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
      profileDAO: {} as any,
      paymentDAO: mockPaymentDAO,
      invoiceDAO: mockInvoiceDAO,
    });
    mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

    await webhookService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(mockInvoiceDAO.update).toHaveBeenCalledWith(
      { _id: APPROVED_INVOICE_ID, cuid: CUID },
      { $set: { tenantPaymentStatus: TenantPaymentStatus.PAID } }
    );
  });

  it('does NOT stamp Invoice for non-MAINTENANCE payment types', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(
      makeMaintenancePayment({
        paymentType: PaymentRecordType.RENT,
        maintenanceRequestUid: undefined,
      }) as any
    );

    await webhookService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(mockInvoiceDAO.update).not.toHaveBeenCalled();
  });

  it('emits MAINTENANCE_CHARGE_PAID after stamping the invoice', async () => {
    mockPaymentDAO.findFirst.mockResolvedValue(makeMaintenancePayment() as any);

    await webhookService.handleInvoicePaymentSucceeded(INVOICE_ID, {});

    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.MAINTENANCE_CHARGE_PAID,
      expect.objectContaining({ mruid: MRUID, cuid: CUID, chargeId: CHARGE_ID })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PaymentCronService - checkFundsAvailability
// Twice-daily cron: flips fundsAvailable on invoices once the tenant's maintenance
// charge has succeeded (vendor transfers use source_transaction, so no balance check).
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentCronService - checkFundsAvailability', () => {
  const INVUID = 'INV-FUNDS-001';
  const MRUID = 'MR-FUNDS-001';

  const makeSettledInvoice = (overrides: Record<string, any> = {}) => ({
    _id: new Types.ObjectId(),
    invuid: INVUID,
    mruid: MRUID,
    cuid: CUID,
    amountInCents: 50000,
    currency: 'CAD',
    vendorPayoutStatus: 'pending',
    tenantPaymentStatus: 'paid',
    fundsAvailable: false,
    isDeleted: false,
    ...overrides,
  });

  let cronService: PaymentCronService;
  let mockInvoiceDAO: jest.Mocked<InvoiceDAO>;
  let mockPaymentDAO: { findFirst: jest.Mock };
  let mockGateway: { getConnectBalance: jest.Mock };
  let mockEmitter: { emit: jest.Mock; on: jest.Mock };

  beforeEach(() => {
    mockInvoiceDAO = {
      findPendingFundsCheck: jest.fn(),
      updateById: jest.fn().mockResolvedValue({} as any),
    } as unknown as jest.Mocked<InvoiceDAO>;
    mockPaymentDAO = { findFirst: jest.fn().mockResolvedValue(null) };
    mockGateway = { getConnectBalance: jest.fn() };
    mockEmitter = { emit: jest.fn(), on: jest.fn() };

    cronService = new PaymentCronService({
      paystackPaymentService: {} as any,
      paystackService: {} as any,
      maintenancePaymentService: {
        payVendor: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: mockGateway as any,
      paymentProcessorDAO: { findClientProcessor: jest.fn() } as any,
      subscriptionPlanConfig: {} as any,
      emitterService: mockEmitter as unknown as EventEmitterService,
      subscriptionDAO: {} as any,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      invoiceDAO: mockInvoiceDAO,
      queueFactory: { getQueue: jest.fn() } as any,
      profileDAO: {} as any,
      paymentDAO: mockPaymentDAO as any,
      clientDAO: { getClientByCuid: jest.fn() } as any,
      leaseDAO: {} as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('returns early when no invoices need a funds check', async () => {
    mockInvoiceDAO.findPendingFundsCheck.mockResolvedValue([]);

    await (cronService as any).checkFundsAvailability();

    expect(mockPaymentDAO.findFirst).not.toHaveBeenCalled();
    expect(mockInvoiceDAO.updateById).not.toHaveBeenCalled();
    expect(mockEmitter.emit).not.toHaveBeenCalled();
  });

  it('flips fundsAvailable and emits MAINTENANCE_FUNDS_AVAILABLE once the tenant charge succeeded', async () => {
    mockInvoiceDAO.findPendingFundsCheck.mockResolvedValue([makeSettledInvoice()] as any);
    mockPaymentDAO.findFirst.mockResolvedValue({ gatewayChargeId: 'ch_tenant' });

    await (cronService as any).checkFundsAvailability();

    expect(mockPaymentDAO.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        maintenanceRequestUid: MRUID,
        paymentType: PaymentRecordType.MAINTENANCE,
        status: PaymentRecordStatus.PAID,
      })
    );
    expect(mockInvoiceDAO.updateById).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        $set: expect.objectContaining({ fundsAvailable: true, fundsAvailableAt: expect.any(Date) }),
      })
    );
    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.MAINTENANCE_FUNDS_AVAILABLE,
      expect.objectContaining({ mruid: MRUID, cuid: CUID, invuid: INVUID, amountInCents: 50000 })
    );
  });

  it('skips the invoice while no PAID tenant charge exists', async () => {
    mockInvoiceDAO.findPendingFundsCheck.mockResolvedValue([makeSettledInvoice()] as any);

    await (cronService as any).checkFundsAvailability();

    expect(mockInvoiceDAO.updateById).not.toHaveBeenCalled();
    expect(mockEmitter.emit).not.toHaveBeenCalled();
  });

  it("never reads the PM's Connect balance (maintenance funds sit on the platform)", async () => {
    mockInvoiceDAO.findPendingFundsCheck.mockResolvedValue([
      makeSettledInvoice({ invuid: 'INV-001' }),
      makeSettledInvoice({ invuid: 'INV-002', cuid: 'CUID_2' }),
    ] as any);
    mockPaymentDAO.findFirst.mockResolvedValue({ gatewayChargeId: 'ch_tenant' });

    await (cronService as any).checkFundsAvailability();

    expect(mockGateway.getConnectBalance).not.toHaveBeenCalled();
    expect(mockInvoiceDAO.updateById).toHaveBeenCalledTimes(2);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// PaymentCronService - getCronJobs (async timezone-aware registration)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentCronService - getCronJobs', () => {
  let cronService: PaymentCronService;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  beforeEach(() => {
    mockClientDAO = {
      getDistinctTimezones: jest.fn(),
      getClientByCuid: jest.fn(),
    } as unknown as jest.Mocked<ClientDAO>;

    cronService = new PaymentCronService({
      paystackPaymentService: {} as any,
      paystackService: {} as any,
      maintenancePaymentService: {
        payVendor: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: {} as any,
      paymentProcessorDAO: {} as any,
      subscriptionPlanConfig: {} as any,
      emitterService: { emit: jest.fn(), on: jest.fn() } as any,
      subscriptionDAO: {} as any,
      stripeService: {} as any,
      smsService: { sendToUser: jest.fn().mockResolvedValue({}) } as any,
      invoiceDAO: {} as any,
      queueFactory: { getQueue: jest.fn() } as any,
      profileDAO: {} as any,
      paymentDAO: {} as any,
      clientDAO: mockClientDAO,
      leaseDAO: {} as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('returns fixed UTC jobs plus hourly client-local-time jobs', async () => {
    mockClientDAO.getDistinctTimezones.mockResolvedValue(['America/Vancouver', 'Africa/Lagos']);

    const jobs = await cronService.getCronJobs();

    const names = jobs.map((j) => j.name);

    // Fixed UTC jobs
    expect(names).toContain('payment.weekly-rent-invoices');
    expect(names).toContain('payment.daily-rent-safety-net');
    expect(names).toContain('payment.check-funds-availability-morning');
    expect(names).toContain('payment.check-funds-availability-evening');

    // One hourly job per operation — not one per timezone
    expect(names).toContain('payment.auto-charge-overdue-maintenance.hourly');
    expect(names).toContain('payment.auto-charge-due-rent.hourly');
    expect(names).toContain('payment.mark-overdue.hourly');
    expect(names).toContain('payment.pad-pre-debit-notices.hourly');
    expect(names.some((n) => n.includes('America/Vancouver'))).toBe(false);
  });

  it('does not read client timezones at registration (they are read on each run)', async () => {
    await cronService.getCronJobs();

    expect(mockClientDAO.getDistinctTimezones).not.toHaveBeenCalled();
  });

  it('hourly client-local-time jobs run every hour in UTC', async () => {
    const jobs = await cronService.getCronJobs();

    const hourlyJob = jobs.find((j) => j.name === 'payment.auto-charge-due-rent.hourly');
    expect(hourlyJob).toBeDefined();
    expect(hourlyJob!.schedule).toBe('0 * * * *');
    expect(hourlyJob!.timezone).toBeUndefined();
  });

  it('funds availability jobs have no timezone field (fixed UTC)', async () => {
    mockClientDAO.getDistinctTimezones.mockResolvedValue(['UTC']);

    const jobs = await cronService.getCronJobs();

    const morningJob = jobs.find((j) => j.name === 'payment.check-funds-availability-morning');
    expect(morningJob).toBeDefined();
    expect(morningJob!.timezone).toBeUndefined();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// createCardPaymentSession — one payable checkout per charge, safe return URLs
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - createCardPaymentSession — session expiry and return URLs', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const TENANT_UID = 'TENANTUID001';
  const PROFILE_ID = new Types.ObjectId();
  const FRONTEND = 'https://app.example.com';
  let originalFrontendUrl: string;

  const setup = (paymentOverrides: Record<string, any> = {}) => {
    const payment = makePayment({ tenant: PROFILE_ID, currency: 'cad', ...paymentOverrides });
    const paymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      updateById: jest.fn().mockResolvedValue({}),
    };
    const gateway = {
      cancelCharge: jest.fn().mockResolvedValue({ success: true }),
      expireCheckoutSession: jest.fn().mockResolvedValue({
        success: true,
        data: { status: 'expired' },
      }),
    };
    const stripe = {
      createPaymentCheckoutSession: jest
        .fn()
        .mockResolvedValue({ id: 'cs_new', url: 'https://checkout.stripe.com/cs_new' }),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: paymentDAO as any,
      paymentProcessorDAO: {
        findClientProcessor: jest
          .fn()
          .mockResolvedValue({ accountId: 'acct_1', chargesEnabled: true }),
      } as any,
      profileDAO: {
        findFirst: jest.fn().mockResolvedValue({ _id: PROFILE_ID, user: TENANT_USER_ID }),
      } as any,
      userDAO: {
        findFirst: jest.fn().mockResolvedValue({ uid: TENANT_UID, email: 't@example.com' }),
      } as any,
      paymentGatewayService: gateway as any,
      stripeService: stripe,
    });
    return { svc, paymentDAO, gateway, stripe };
  };

  beforeAll(() => {
    originalFrontendUrl = envVariables.FRONTEND.URL;
    envVariables.FRONTEND.URL = FRONTEND;
  });
  afterAll(() => {
    envVariables.FRONTEND.URL = originalFrontendUrl;
  });

  it('stores the new checkout session id on the payment', async () => {
    const { svc, paymentDAO } = setup();

    await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(paymentDAO.updateById).toHaveBeenCalledWith(expect.any(String), {
      $set: { cardCheckoutSessionId: 'cs_new' },
    });
  });

  it('expires the previous open session before creating a new one', async () => {
    const { svc, gateway, stripe, paymentDAO } = setup({ cardCheckoutSessionId: 'cs_old' });

    await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    expect(gateway.expireCheckoutSession).toHaveBeenCalledWith('stripe', 'cs_old');
    expect(paymentDAO.updateById).toHaveBeenCalledWith(expect.any(String), {
      $unset: { cardCheckoutSessionId: 1 },
    });
    expect(gateway.expireCheckoutSession.mock.invocationCallOrder[0]).toBeLessThan(
      stripe.createPaymentCheckoutSession.mock.invocationCallOrder[0]
    );
  });

  it('refuses a new session when the previous one was already paid', async () => {
    const { svc, gateway, stripe } = setup({ cardCheckoutSessionId: 'cs_old' });
    gateway.expireCheckoutSession.mockResolvedValue({
      success: true,
      data: { status: 'complete' },
    });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      'already been completed'
    );
    expect(stripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it('refuses a new session when the previous one cannot be expired', async () => {
    const { svc, gateway, stripe } = setup({ cardCheckoutSessionId: 'cs_old' });
    gateway.expireCheckoutSession.mockResolvedValue({ success: false, data: null });

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      BadRequestError
    );
    expect(stripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it('builds the default return URLs with the tenant uid, never the User _id', async () => {
    const { svc, stripe } = setup();

    await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID);

    const { successUrl, cancelUrl } = stripe.createPaymentCheckoutSession.mock.calls[0][0];
    expect(successUrl).toBe(
      `${FRONTEND}/tenants/${CUID}/${TENANT_UID}/payments/${PYTUID}?payment_success=true`
    );
    expect(cancelUrl).toBe(
      `${FRONTEND}/tenants/${CUID}/${TENANT_UID}/payments/${PYTUID}?payment_cancelled=true`
    );
    expect(successUrl).not.toContain(TENANT_USER_ID);
  });

  it('refuses checkout when the tenant user cannot be found', async () => {
    const { svc, stripe } = setup();
    (svc as any).userDAO.findFirst = jest.fn().mockResolvedValue(null);

    await expect(svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID)).rejects.toThrow(
      'Tenant user not found'
    );
    expect(stripe.createPaymentCheckoutSession).not.toHaveBeenCalled();
  });

  it.each([
    [`/tenants/${CUID}/u1/payments?ok=1`, `${FRONTEND}/tenants/${CUID}/u1/payments?ok=1`],
    [`${FRONTEND}/tenants/${CUID}/u1/payments`, `${FRONTEND}/tenants/${CUID}/u1/payments`],
    ['https://evil.example.com/tenants/x/', null],
    ['//evil.example.com/tenants/x/', null],
    ['/tenants/OTHER_CUID/u1/payments', null],
    [`${FRONTEND}.evil.com/tenants/${CUID}/`, null],
  ])('resolves return URL %s safely', async (requested, expected) => {
    const { svc, stripe } = setup();

    await svc.createCardPaymentSession(CUID, PYTUID, TENANT_USER_ID, { successUrl: requested });

    const { successUrl } = stripe.createPaymentCheckoutSession.mock.calls[0][0];
    if (expected) {
      expect(successUrl).toBe(expected);
    } else {
      expect(successUrl).toMatch(
        new RegExp(`^${FRONTEND}/tenants/${CUID}/.+payment_success=true$`)
      );
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Paystack payout bank account (Nigerian accounts)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - Paystack payout account', () => {
  let paymentService: PaymentService;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockPaymentProcessorDAO: jest.Mocked<PaymentProcessorDAO>;
  let mockPaymentGatewayService: Record<string, jest.Mock>;
  let mockPaystackService: Record<string, jest.Mock>;

  const banks = [
    { name: 'Guaranty Trust Bank', code: '058', slug: 'gtb', currency: 'NGN', active: true },
    { name: 'Closed Bank', code: '999', slug: 'closed', currency: 'NGN', active: false },
  ];
  const bankAccount = { bankCode: '058', accountNumber: '0123456789' };

  beforeEach(() => {
    mockClientDAO = {
      findFirst: jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        cuid: CUID,
        displayName: 'Lekki Homes',
        companyProfile: { tradingName: 'Lekki Homes Ltd' },
        isVerified: false,
      }),
      updateById: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<ClientDAO>;
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn().mockResolvedValue(null),
      insert: jest.fn().mockResolvedValue({}),
    } as unknown as jest.Mocked<PaymentProcessorDAO>;
    mockPaymentGatewayService = {
      getProviderForClient: jest.fn().mockResolvedValue(IPaymentGatewayProvider.PAYSTACK),
      getConnectBalance: jest.fn(),
    };
    mockPaystackService = {
      listBanks: jest.fn().mockResolvedValue(banks),
      resolveAccount: jest
        .fn()
        .mockResolvedValue({ account_number: '0123456789', account_name: 'ADEBAYO TOLU' }),
      createSubaccount: jest.fn().mockResolvedValue({
        subaccount_code: 'ACCT_landlord1',
        settlement_bank: 'Guaranty Trust Bank',
        account_number: '0123456789',
        business_name: 'Lekki Homes Ltd',
        percentage_charge: 0,
        active: true,
      }),
      findPayoutSubaccountForClient: jest.fn().mockResolvedValue(null),
      updateSubaccount: jest.fn().mockResolvedValue({
        subaccount_code: 'ACCT_leftover1',
        settlement_bank: 'Guaranty Trust Bank',
        account_number: '0123456789',
        business_name: 'Lekki Homes Ltd',
        percentage_charge: 0,
        active: true,
      }),
    };

    paymentService = makeServiceWithMocks({
      clientDAO: mockClientDAO,
      paymentProcessorDAO: mockPaymentProcessorDAO,
      paymentGatewayService: mockPaymentGatewayService as any,
      paystackService: mockPaystackService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('lists only active banks, as name and code', async () => {
    const result = await paymentService.listPayoutBanks(CUID);

    expect(result.data).toEqual([{ name: 'Guaranty Trust Bank', code: '058' }]);
  });

  it.each(['en', 'fr'])('never names the payment provider in %s payout messages', (lang) => {
    const locale = JSON.parse(
      readFileSync(join(__dirname, `../../../app/shared/languages/locales/${lang}.json`), 'utf8')
    );
    const userFacing = JSON.stringify([locale.payment.payout, locale.payment.errors]);

    expect(userFacing).not.toMatch(/stripe|paystack|connect/i);
  });

  it('shows the payout account details masked, for the settings page', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'ACCT_landlord1234',
      provider: 'paystack',
      chargesEnabled: true,
      payoutsEnabled: true,
      onboardedAt: new Date('2026-11-20'),
      bankDetails: {
        bankCode: '058',
        bankName: 'Guaranty Trust Bank',
        accountName: 'ADEBAYO TOLU',
        accountNumberLast4: '6789',
      },
    } as any);

    const result = await paymentService.getPayoutAccountDetails(CUID);

    expect(mockPaymentProcessorDAO.findClientProcessor).toHaveBeenCalledWith(CUID);
    expect(result.data).toEqual({
      provider: 'paystack',
      account: {
        provider: 'paystack',
        accountIdLast4: '1234',
        chargesEnabled: true,
        payoutsEnabled: true,
        onboardedAt: new Date('2026-11-20'),
        bank: {
          bankName: 'Guaranty Trust Bank',
          accountName: 'ADEBAYO TOLU',
          accountNumberLast4: '6789',
        },
      },
    });
    expect(JSON.stringify(result.data)).not.toContain('ACCT_landlord');
    // The account's own provider decides; no routing lookup needed
    expect(mockPaymentGatewayService.getProviderForClient).not.toHaveBeenCalled();
  });

  it('tells a Nigerian account with no bank yet to use the bank-account setup', async () => {
    const result = await paymentService.getPayoutAccountDetails(CUID);

    expect(result).toEqual({ success: true, data: { provider: 'paystack', account: null } });
  });

  it('tells a Stripe account with nothing set up to use Stripe Connect', async () => {
    mockPaymentGatewayService.getProviderForClient.mockResolvedValue(
      IPaymentGatewayProvider.STRIPE
    );

    const result = await paymentService.getPayoutAccountDetails(CUID);

    expect(result).toEqual({ success: true, data: { provider: 'stripe', account: null } });
  });

  it('reports an existing Stripe account with no bank details', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'acct_stripe5678',
      chargesEnabled: true,
      payoutsEnabled: false,
    } as any);

    const result = await paymentService.getPayoutAccountDetails(CUID);

    expect(result.data).toEqual({
      provider: 'stripe',
      account: expect.objectContaining({
        provider: 'stripe',
        accountIdLast4: '5678',
        payoutsEnabled: false,
        onboardedAt: null,
        bank: null,
      }),
    });
  });

  it("returns the account holder's name for confirmation", async () => {
    const result = await paymentService.resolvePayoutBankAccount(CUID, bankAccount);

    expect(mockPaystackService.resolveAccount).toHaveBeenCalledWith('0123456789', '058');
    expect(result.data).toEqual({ accountName: 'ADEBAYO TOLU' });
  });

  it('refuses bank-account setup for accounts that use Stripe', async () => {
    mockPaymentGatewayService.getProviderForClient.mockResolvedValue(
      IPaymentGatewayProvider.STRIPE
    );

    await expect(paymentService.listPayoutBanks(CUID)).rejects.toThrow(BadRequestError);
    await expect(paymentService.createPaystackPayoutAccount(CUID, bankAccount)).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaystackService.listBanks).not.toHaveBeenCalled();
    expect(mockPaystackService.createSubaccount).not.toHaveBeenCalled();
  });

  it('creates the subaccount and saves a Paystack payout account with only the last 4 digits', async () => {
    const result = await paymentService.createPaystackPayoutAccount(CUID, bankAccount);

    expect(mockPaystackService.createSubaccount).toHaveBeenCalledWith(
      expect.objectContaining({
        business_name: 'Lekki Homes Ltd',
        settlement_bank: '058',
        account_number: '0123456789',
        percentage_charge: 0,
        description: `PropertyDesk client ${CUID}`,
        metadata: JSON.stringify({ cuid: CUID }),
      })
    );
    expect(mockPaymentProcessorDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        provider: 'paystack',
        accountType: 'subaccount',
        accountId: 'ACCT_landlord1',
        chargesEnabled: true,
        payoutsEnabled: true,
        detailsSubmitted: true,
        onboardedAt: expect.any(Date),
        bankDetails: {
          bankCode: '058',
          bankName: 'Guaranty Trust Bank',
          accountName: 'ADEBAYO TOLU',
          accountNumberLast4: '6789',
        },
      })
    );
    const saved = (mockPaymentProcessorDAO.insert as jest.Mock).mock.calls[0][0];
    expect(JSON.stringify(saved)).not.toContain('0123456789');
    expect(result.data).toEqual({
      accountId: 'ACCT_landlord1',
      bankName: 'Guaranty Trust Bank',
      accountName: 'ADEBAYO TOLU',
      accountNumberLast4: '6789',
    });
  });

  it('logs the new subaccount code when saving it fails, so a retry can link it', async () => {
    const outage = Object.assign(new Error('connection lost'), { name: 'MongoNetworkError' });
    (mockPaymentProcessorDAO.insert as jest.Mock).mockRejectedValue(outage);
    const payoutAccountService = (paymentService as any).payoutAccountService;
    const logError = jest.spyOn(payoutAccountService.log, 'error').mockImplementation(() => {});

    // A database outage reaches the landlord as "try again later", not a bad request
    await expect(
      paymentService.createPaystackPayoutAccount(CUID, bankAccount)
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        subaccountCode: 'ACCT_landlord1',
        accountNumberLast4: '6789',
      }),
      expect.stringContaining('retrying the setup will link it')
    );
  });

  it('links a subaccount left over from an earlier failed setup instead of creating another', async () => {
    mockPaystackService.findPayoutSubaccountForClient.mockResolvedValue({
      subaccount_code: 'ACCT_leftover1',
      description: `PropertyDesk client ${CUID}`,
    });

    const result = await paymentService.createPaystackPayoutAccount(CUID, bankAccount);

    expect(mockPaystackService.createSubaccount).not.toHaveBeenCalled();
    // Pointed at the bank chosen now, not whatever the failed attempt used
    expect(mockPaystackService.updateSubaccount).toHaveBeenCalledWith('ACCT_leftover1', {
      settlement_bank: '058',
      account_number: '0123456789',
    });
    expect(mockPaymentProcessorDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'ACCT_leftover1', provider: 'paystack' })
    );
    expect(result.data?.accountId).toBe('ACCT_leftover1');
  });

  it('checks the account name itself before creating the subaccount, with a neutral message', async () => {
    mockPaystackService.resolveAccount.mockRejectedValue(
      new BadRequestError({ message: 'Could not resolve account name' })
    );

    await expect(paymentService.createPaystackPayoutAccount(CUID, bankAccount)).rejects.toThrow(
      t('payment.payout.errors.accountNotVerified')
    );
    expect(mockPaystackService.createSubaccount).not.toHaveBeenCalled();
    expect(mockPaymentProcessorDAO.insert).not.toHaveBeenCalled();
  });

  it('rejects a bank that is not in the active list', async () => {
    await expect(
      paymentService.createPaystackPayoutAccount(CUID, { ...bankAccount, bankCode: '999' })
    ).rejects.toThrow(BadRequestError);
    expect(mockPaystackService.createSubaccount).not.toHaveBeenCalled();
  });

  it('refuses a second payout account for the same client', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'ACCT_existing',
    } as any);

    await expect(paymentService.createPaystackPayoutAccount(CUID, bankAccount)).rejects.toThrow(
      BadRequestError
    );
    expect(mockPaymentProcessorDAO.findClientProcessor).toHaveBeenCalledWith(CUID);
    expect(mockPaystackService.createSubaccount).not.toHaveBeenCalled();
  });

  it('refuses Stripe-only payout actions on a Paystack account without calling Stripe', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      accountId: 'ACCT_landlord1',
      provider: 'paystack',
      payoutsEnabled: true,
    } as any);

    await expect(paymentService.getPayoutBalance(CUID)).rejects.toThrow(
      t('payment.payout.errors.notAvailableForAccount')
    );
    expect(mockPaymentGatewayService.getConnectBalance).not.toHaveBeenCalled();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Changing the Paystack payout bank account
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - change Paystack payout bank account', () => {
  const ACTOR_ID = 'user-123';
  const processorId = new Types.ObjectId();
  const newAccount = { bankCode: '044', accountNumber: '9876543210' };
  let paymentService: PaymentService;
  let mockPaymentProcessorDAO: Record<string, jest.Mock>;
  let mockPaystackService: Record<string, jest.Mock>;
  let emitterService: { emit: jest.Mock; on: jest.Mock };

  beforeEach(() => {
    mockPaymentProcessorDAO = {
      findClientProcessor: jest.fn().mockResolvedValue({
        _id: processorId,
        accountId: 'ACCT_landlord1',
        provider: 'paystack',
        bankDetails: { accountNumberLast4: '6789' },
      }),
      update: jest.fn().mockResolvedValue({}),
    };
    mockPaystackService = {
      listBanks: jest
        .fn()
        .mockResolvedValue([
          { name: 'Access Bank', code: '044', slug: 'access', currency: 'NGN', active: true },
        ]),
      resolveAccount: jest
        .fn()
        .mockResolvedValue({ account_number: '9876543210', account_name: 'ADEBAYO TOLU' }),
      updateSubaccount: jest
        .fn()
        .mockResolvedValue({ subaccount_code: 'ACCT_landlord1', active: true }),
    };
    emitterService = { emit: jest.fn(), on: jest.fn() };

    paymentService = makeServiceWithMocks({
      paymentProcessorDAO: mockPaymentProcessorDAO as any,
      paystackService: mockPaystackService,
      emitterService,
    });
  });

  afterEach(() => jest.clearAllMocks());

  it('moves the same subaccount to the new bank and stores only the last 4 digits', async () => {
    const result = await paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount);

    expect(mockPaystackService.updateSubaccount).toHaveBeenCalledWith('ACCT_landlord1', {
      settlement_bank: '044',
      account_number: '9876543210',
    });
    expect(mockPaymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processorId },
      {
        $set: {
          bankDetails: {
            bankCode: '044',
            bankName: 'Access Bank',
            accountName: 'ADEBAYO TOLU',
            accountNumberLast4: '3210',
          },
          chargesEnabled: true,
          payoutsEnabled: true,
        },
      }
    );
    expect(JSON.stringify(mockPaymentProcessorDAO.update.mock.calls[0])).not.toContain(
      '9876543210'
    );
    expect(result.data).toEqual({
      bankName: 'Access Bank',
      accountName: 'ADEBAYO TOLU',
      accountNumberLast4: '3210',
    });
  });

  it('alerts the managers with who made the change', async () => {
    await paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount);

    expect(emitterService.emit).toHaveBeenCalledWith(EventTypes.PAYOUT_BANK_ACCOUNT_CHANGED, {
      cuid: CUID,
      changedByUserId: ACTOR_ID,
      bankName: 'Access Bank',
      accountNumberLast4: '3210',
    });
  });

  it('changes nothing when the new account cannot be verified', async () => {
    mockPaystackService.resolveAccount.mockRejectedValue(
      new BadRequestError({ message: 'Could not resolve account name' })
    );

    await expect(
      paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount)
    ).rejects.toThrow(BadRequestError);
    expect(mockPaystackService.updateSubaccount).not.toHaveBeenCalled();
    expect(mockPaymentProcessorDAO.update).not.toHaveBeenCalled();
    expect(emitterService.emit).not.toHaveBeenCalled();
  });

  it('fails without alerting when Paystack changed but the local save did not', async () => {
    mockPaymentProcessorDAO.update.mockRejectedValue(new Error('db down'));

    await expect(
      paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount)
    ).rejects.toThrow('db down');
    expect(mockPaystackService.updateSubaccount).toHaveBeenCalled();
    expect(emitterService.emit).not.toHaveBeenCalled();
  });

  it('refuses a Stripe payout account, which changes its bank inside Stripe', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue({
      _id: processorId,
      accountId: 'acct_stripe1',
      provider: 'stripe',
    });

    await expect(
      paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount)
    ).rejects.toThrow(BadRequestError);
    expect(mockPaystackService.updateSubaccount).not.toHaveBeenCalled();
  });

  it('refuses when no payout account is set up yet', async () => {
    mockPaymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    await expect(
      paymentService.updatePaystackPayoutBankAccount(CUID, ACTOR_ID, newAccount)
    ).rejects.toThrow(BadRequestError);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// confirmCardCheckout (tenant return page)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - confirmCardCheckout', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_ID = new Types.ObjectId();
  const REFERENCE = 'psk-0a1b2c3d4e5f6a7b8c9d';

  const setup = (payment: unknown) => {
    const paystackPaymentService = {
      confirmCheckout: jest
        .fn()
        .mockResolvedValue({ outcome: 'paid', status: PaymentRecordStatus.PAID }),
    };
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(payment) } as any,
      profileDAO: {
        findFirst: jest.fn().mockResolvedValue({ _id: PROFILE_ID }),
      } as any,
      paystackPaymentService,
    } as any);
    return { svc, paystackPaymentService };
  };

  it('returns NotFound when the charge does not exist', async () => {
    const { svc, paystackPaymentService } = setup(null);

    await expect(
      svc.confirmCardCheckout(CUID, PYTUID, TENANT_USER_ID, REFERENCE)
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(paystackPaymentService.confirmCheckout).not.toHaveBeenCalled();
  });

  it("refuses another tenant's charge with the same generic message", async () => {
    const { svc, paystackPaymentService } = setup(makePayment({ tenant: new Types.ObjectId() }));

    const error = await svc
      .confirmCardCheckout(CUID, PYTUID, TENANT_USER_ID, REFERENCE)
      .catch((err) => err);

    expect(error).toBeInstanceOf(BadRequestError);
    expect(error.message).toBe(t('payment.errors.checkoutNotFound'));
    expect(paystackPaymentService.confirmCheckout).not.toHaveBeenCalled();
  });

  it("confirms the tenant's own charge and returns its status", async () => {
    const payment = makePayment({ tenant: PROFILE_ID });
    const { svc, paystackPaymentService } = setup(payment);

    const result = await svc.confirmCardCheckout(CUID, PYTUID, TENANT_USER_ID, REFERENCE);

    expect(paystackPaymentService.confirmCheckout).toHaveBeenCalledWith(payment, REFERENCE);
    expect(result).toEqual({ success: true, data: { status: PaymentRecordStatus.PAID } });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// payPendingCharge on a Paystack account (saved card)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - payPendingCharge (Paystack saved card)', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const PROFILE_OID = new Types.ObjectId();

  const setup = (outcome: string) => {
    const payment = makePayment({
      tenant: PROFILE_OID,
      paymentType: PaymentRecordType.RENT,
      status: PaymentRecordStatus.PENDING,
      currency: 'NGN',
    });
    const paystackPaymentService = { chargeSavedCard: jest.fn().mockResolvedValue(outcome) };
    const gateway = { payCharge: jest.fn(), createCharge: jest.fn() };
    const svc = makeServiceWithMocks({
      paymentDAO: { findFirst: jest.fn().mockResolvedValue(payment), updateById: jest.fn() } as any,
      profileDAO: { findFirst: jest.fn().mockResolvedValue({ _id: PROFILE_OID }) } as any,
      paymentProcessorDAO: {
        findClientProcessor: jest.fn().mockResolvedValue({
          accountId: 'ACCT_landlord1',
          provider: 'paystack',
          chargesEnabled: true,
        }),
      } as any,
      paymentGatewayService: gateway as any,
      paystackPaymentService,
    } as any);
    return { svc, payment, paystackPaymentService, gateway };
  };

  it('charges the saved card instead of a Stripe invoice', async () => {
    const { svc, payment, paystackPaymentService, gateway } = setup('paid');

    const result = await svc.payPendingCharge(CUID, payment.pytuid, TENANT_USER_ID);

    expect(paystackPaymentService.chargeSavedCard).toHaveBeenCalledWith(payment);
    expect(result.message).toBe(t('payment.success.cardCharged'));
    expect(gateway.payCharge).not.toHaveBeenCalled();
    expect(gateway.createCharge).not.toHaveBeenCalled();
  });

  it('asks the tenant to pay by card once when no card is saved', async () => {
    const { svc, payment } = setup('no_saved_card');

    await expect(svc.payPendingCharge(CUID, payment.pytuid, TENANT_USER_ID)).rejects.toThrow(
      t('payment.errors.payByCardFirst')
    );
  });

  it('reports a declined card with a neutral message', async () => {
    const { svc, payment } = setup('declined');

    await expect(svc.payPendingCharge(CUID, payment.pytuid, TENANT_USER_ID)).rejects.toThrow(
      t('payment.errors.cardDeclined')
    );
  });

  it('answers "try again later" (503) when the card could not be charged because of an outage', async () => {
    const { svc, payment } = setup('unavailable');

    await expect(svc.payPendingCharge(CUID, payment.pytuid, TENANT_USER_ID)).rejects.toMatchObject({
      statusCode: 503,
      message: t('payment.errors.serviceUnavailable'),
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Tenant proof of an offline payment (uses the existing review queue)
// ═════════════════════════════════════════════════════════════════════════════

describe('PaymentService - tenant proof of payment', () => {
  const TENANT_USER_ID = new Types.ObjectId().toString();
  const REVIEWER_ID = new Types.ObjectId().toString();
  const PROFILE_ID = new Types.ObjectId();
  const RECEIPT = { url: 'https://bucket.s3/r.pdf', key: 'payment/r.pdf', filename: 'r.pdf' };
  const PROOF = {
    amount: 150000,
    paidAt: new Date('2026-11-27'),
    bankName: 'RBC',
    senderName: 'Ada Obi',
    reference: 'TRF-88213',
  };

  const setup = (
    paymentOverrides: Record<string, any> = {},
    leaseMethod = 'bank-transfer',
    services: Record<string, any> = {}
  ) => {
    const payment = makePayment({
      tenant: PROFILE_ID,
      baseAmount: 150000,
      currency: 'CAD',
      lease: new Types.ObjectId(),
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      ...paymentOverrides,
    });
    const paymentDAO = {
      findFirst: jest.fn().mockResolvedValue(payment),
      update: jest.fn().mockResolvedValue({ ...payment }),
      updateById: jest.fn().mockResolvedValue({ ...payment }),
    };
    const emitterService = { emit: jest.fn(), on: jest.fn() };
    const svc = makeServiceWithMocks({
      paymentDAO: paymentDAO as any,
      profileDAO: {
        findFirst: jest.fn(async (filter: any) =>
          filter._id ? { _id: PROFILE_ID, user: { uid: 'TENANTUID' } } : { _id: PROFILE_ID }
        ),
      } as any,
      leaseDAO: {
        findFirst: jest.fn().mockResolvedValue({ fees: { acceptedPaymentMethod: leaseMethod } }),
      } as any,
      emitterService: emitterService as any,
      ...services,
    });
    return { svc, payment, paymentDAO, emitterService };
  };

  describe('submitPaymentProof', () => {
    it('puts the charge in the review queue with the receipt and details, without marking it paid', async () => {
      const { svc, payment, paymentDAO, emitterService } = setup();

      await svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT);

      const [filter, update] = paymentDAO.update.mock.calls[0];
      expect(filter).toMatchObject({
        status: payment.status,
        managerReviewRequired: { $ne: true },
      });
      expect(update.$set).toMatchObject({
        managerReviewRequired: true,
        receipt: { ...RECEIPT, uploadedBy: new Types.ObjectId(TENANT_USER_ID) },
        tenantProof: { bankName: 'RBC', senderName: 'Ada Obi', reference: 'TRF-88213' },
      });
      expect(update.$set.status).toBeUndefined();
      // The existing managers' "needs review" alert, with the tenant's transfer reference
      expect(emitterService.emit).toHaveBeenCalledWith(EventTypes.PAYMENT_NEEDS_REVIEW, {
        cuid: CUID,
        pytuid: payment.pytuid,
        reference: 'TRF-88213',
        amount: 150000,
        currency: 'CAD',
      });
    });

    it('requires the receipt', async () => {
      const { svc, payment, paymentDAO } = setup();

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, undefined)
      ).rejects.toThrow(t('payment.errors.proofReceiptRequired'));
      expect(paymentDAO.update).not.toHaveBeenCalled();
    });

    it("hides another tenant's charge", async () => {
      const { svc, payment } = setup({ tenant: new Types.ObjectId() });

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT)
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('requires the full amount of the charge', async () => {
      const { svc, payment } = setup();

      await expect(
        svc.submitPaymentProof(
          CUID,
          payment.pytuid,
          TENANT_USER_ID,
          { ...PROOF, amount: 1 },
          RECEIPT
        )
      ).rejects.toThrow(t('payment.errors.amountMustMatchCharge'));
    });

    it('refuses a second proof while one is in review', async () => {
      const { svc, payment } = setup({ managerReviewRequired: true });

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT)
      ).rejects.toThrow(t('payment.errors.proofAlreadySubmitted'));
    });

    it.each([
      ['a paid charge', { status: PaymentRecordStatus.PAID }],
      ['a charge being collected', { status: PaymentRecordStatus.PROCESSING }],
      ['a charge paid online', { gatewayChargeId: 'ch_1' }],
      ['a vendor record', { vendorId: new Types.ObjectId() }],
      ['a deposit refund', { paymentType: PaymentRecordType.DEPOSIT_REFUND }],
    ])('refuses proof for %s', async (_label, overrides) => {
      const { svc, payment, paymentDAO } = setup(overrides);

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT)
      ).rejects.toThrow(t('payment.errors.proofNotAllowed'));
      expect(paymentDAO.update).not.toHaveBeenCalled();
    });

    it('refuses proof on an auto-debit lease', async () => {
      const { svc, payment } = setup({}, 'auto-debit');

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT)
      ).rejects.toThrow(t('payment.errors.proofNotAllowed'));
    });
    it('closes an open card checkout first, so the charge cannot also be paid by card', async () => {
      const expireCheckoutSession = jest
        .fn()
        .mockResolvedValue({ success: true, data: { status: 'expired' } });
      const { svc, payment, paymentDAO } = setup({ cardCheckoutSessionId: 'cs_open' }, undefined, {
        paymentGatewayService: { expireCheckoutSession },
      });

      await svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT);

      expect(expireCheckoutSession).toHaveBeenCalledWith('stripe', 'cs_open');
      expect(paymentDAO.updateById).toHaveBeenCalledWith(payment._id.toString(), {
        $unset: { cardCheckoutSessionId: 1 },
      });
    });

    it('refuses proof when a card checkout for the charge was already paid', async () => {
      const expireCheckoutSession = jest
        .fn()
        .mockResolvedValue({ success: true, data: { status: 'complete' } });
      const { svc, payment, paymentDAO } = setup({ cardCheckoutSessionId: 'cs_paid' }, undefined, {
        paymentGatewayService: { expireCheckoutSession },
      });

      await expect(
        svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT)
      ).rejects.toBeInstanceOf(BadRequestError);
      expect(paymentDAO.update).not.toHaveBeenCalled();
    });

    it('removes the receipt of a rejected earlier proof when a new one is sent', async () => {
      const deleteFile = jest.fn().mockResolvedValue({});
      const oldReceipt = { url: 'https://bucket.s3/old.pdf', key: 'payment/old.pdf' };
      const { svc, payment } = setup(
        { receipt: oldReceipt, tenantProof: { ...PROOF, submittedAt: new Date() } },
        undefined,
        { s3Service: { deleteFile } }
      );

      await svc.submitPaymentProof(CUID, payment.pytuid, TENANT_USER_ID, PROOF, RECEIPT);

      expect(deleteFile).toHaveBeenCalledWith('payment/old.pdf');
    });
  });

  describe('reviewManualPayment — tenant proof', () => {
    const inReview = (overrides: Record<string, any> = {}) => ({
      managerReviewRequired: true,
      receipt: RECEIPT,
      tenantProof: { ...PROOF, submittedAt: new Date() },
      ...overrides,
    });

    it("approving records the charge as a manual payment with the tenant's receipt", async () => {
      const { svc, payment, paymentDAO, emitterService } = setup(inReview());
      const recordManualPayment = jest
        .spyOn(svc, 'recordManualPayment')
        .mockResolvedValue({ success: true, data: payment } as any);

      await svc.reviewManualPayment(CUID, payment.pytuid, REVIEWER_ID, { decision: 'approve' });

      expect(recordManualPayment).toHaveBeenCalledWith(
        CUID,
        REVIEWER_ID,
        REVIEWER_ID,
        expect.objectContaining({
          pytuid: payment.pytuid,
          tenantUid: 'TENANTUID',
          baseAmount: 150000,
          paidAt: PROOF.paidAt,
          receipt: RECEIPT,
          paymentMethod: PaymentMethod.BANK_TRANSFER,
          // The reviewer is saved in the same write that settles the charge
          managerReview: expect.objectContaining({
            reviewedBy: new Types.ObjectId(REVIEWER_ID),
            reviewedAt: expect.any(Date),
          }),
        }),
        'pm_initiated'
      );
      expect(paymentDAO.update).not.toHaveBeenCalled(); // no second, separate write
      expect(emitterService.emit).toHaveBeenCalledWith(
        EventTypes.PAYMENT_SUCCEEDED,
        expect.objectContaining({ pytuid: payment.pytuid, tenantId: PROFILE_ID.toString() })
      );
    });

    it('rejecting leaves the charge owed, keeps the reason and tells the tenant', async () => {
      const { svc, payment, paymentDAO, emitterService } = setup(inReview());

      await svc.reviewManualPayment(CUID, payment.pytuid, REVIEWER_ID, {
        decision: 'reject',
        notes: 'Reference not on our statement',
      });

      const [filter, update] = paymentDAO.update.mock.calls[0];
      expect(filter).toMatchObject({ managerReviewRequired: true, status: payment.status });
      expect(update.$set).toMatchObject({
        managerReviewRequired: false,
        'managerReview.notes': 'Reference not on our statement',
      });
      expect(update.$set.status).toBeUndefined();
      expect(emitterService.emit).toHaveBeenCalledWith(
        EventTypes.PAYMENT_PROOF_REJECTED,
        expect.objectContaining({
          pytuid: payment.pytuid,
          reason: 'Reference not on our statement',
        })
      );
    });

    it('still just confirms a staff manual entry, and refuses to reject one', async () => {
      const { svc, payment, paymentDAO } = setup({
        status: PaymentRecordStatus.PAID,
        managerReviewRequired: true,
      });
      const recordManualPayment = jest.spyOn(svc, 'recordManualPayment');

      await expect(
        svc.reviewManualPayment(CUID, payment.pytuid, REVIEWER_ID, {
          decision: 'reject',
          notes: 'x',
        })
      ).rejects.toThrow(t('payment.errors.onlyProofCanBeRejected'));

      await svc.reviewManualPayment(CUID, payment.pytuid, REVIEWER_ID, {});
      expect(paymentDAO.updateById).toHaveBeenCalledWith(payment._id.toString(), {
        $set: expect.objectContaining({ managerReviewRequired: false }),
      });
      expect(recordManualPayment).not.toHaveBeenCalled();
    });
  });

  it('refuses a card checkout while a proof of the same charge is in review', async () => {
    const { svc, payment } = setup({
      managerReviewRequired: true,
      tenantProof: { ...PROOF, submittedAt: new Date() },
    });

    await expect(
      svc.createCardPaymentSession(CUID, payment.pytuid, TENANT_USER_ID)
    ).rejects.toThrow(t('payment.errors.proofAlreadySubmitted'));
  });
});
