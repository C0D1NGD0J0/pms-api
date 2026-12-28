import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { UserDAO } from '@dao/userDAO';
import { ClientDAO } from '@dao/clientDAO';
import { Subscription } from '@models/index';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { SSEService } from '@services/sse/sse.service';
import { RedisClient, AuthCache } from '@caching/index';
import { EventEmitterService } from '@services/eventEmitter';
import { PaymentGatewayService } from '@services/paymentGateway';
import { ISubscriptionStatus } from '@interfaces/subscription.interface';
import { SubscriptionService } from '@services/subscription/subscription.service';
import { subscriptionPlanConfig } from '@services/subscription/subscription_plans.config';
import { SubscriptionWebhookService } from '@services/subscription/subscriptionWebhook.service';

jest.mock('@models/index', () => ({
  Subscription: {
    find: jest.fn(),
  },
}));

describe('SubscriptionService - Webhook Handlers', () => {
  let subscriptionService: SubscriptionService;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockUserDAO: jest.Mocked<UserDAO>;
  let mockAuthCache: jest.Mocked<AuthCache>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockStripeService: any;
  let mockEmitterService: jest.Mocked<EventEmitterService>;
  let mockSSEService: jest.Mocked<SSEService>;
  let mockSession: any;

  beforeEach(() => {
    mockSession = {
      startTransaction: jest.fn(),
      commitTransaction: jest.fn(),
      abortTransaction: jest.fn(),
      endSession: jest.fn(),
    };

    mockSubscriptionDAO = {
      findFirst: jest.fn(),
      findById: jest.fn(),
      update: jest.fn(),
      startSession: jest.fn().mockResolvedValue(mockSession),
      withTransaction: jest.fn((session, callback) => callback(session)),
    } as any;

    mockClientDAO = {
      getClientByCuid: jest.fn().mockResolvedValue({
        _id: new Types.ObjectId(),
        accountAdmin: new Types.ObjectId(),
      }),
    } as any;

    mockUserDAO = {
      getUsersByClientId: jest.fn().mockResolvedValue({
        items: [
          { _id: new Types.ObjectId(), email: 'user1@example.com' },
          { _id: new Types.ObjectId(), email: 'user2@example.com' },
        ],
      }),
    } as any;

    mockAuthCache = {
      invalidateCurrentUser: jest.fn().mockResolvedValue({ success: true, data: null }),
      client: {
        GET: jest.fn().mockResolvedValue(null) as any,
        DEL: jest.fn().mockResolvedValue(1) as any,
        SETEX: jest.fn().mockResolvedValue('OK') as any,
      },
    } as any;

    mockSSEService = {
      sendToUser: jest.fn().mockResolvedValue(true),
    } as any;

    mockPaymentGatewayService = {
      getSubscriptionWithItems: jest.fn(),
      getCharge: jest.fn(),
      getInvoicePaymentDetails: jest.fn().mockResolvedValue({ data: null }),
    } as any;
    mockEmitterService = {
      emit: jest.fn(),
      off: jest.fn(),
      on: jest.fn(),
    } as any;

    mockStripeService = {
      getSubscription: jest.fn().mockResolvedValue({ default_payment_method: null }),
      getCustomer: jest.fn().mockResolvedValue({ invoice_settings: {} }),
      retrievePaymentMethod: jest.fn(),
    };

    const webhookService = new SubscriptionWebhookService({
      subscriptionDAO: mockSubscriptionDAO,
      clientDAO: mockClientDAO,
      userDAO: mockUserDAO,
      authCache: mockAuthCache,
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: mockPaymentGatewayService,
      sseService: mockSSEService,
      emailQueue: {} as any,
      paymentProcessorDAO: {} as any,
      stripeService: mockStripeService,
      subscriptionPlanConfig,
    });

    subscriptionService = new SubscriptionService({
      subscriptionDAO: mockSubscriptionDAO,
      clientDAO: mockClientDAO,
      userDAO: mockUserDAO,
      authCache: mockAuthCache,
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: mockPaymentGatewayService,
      emitterService: mockEmitterService,
      sseService: mockSSEService,
      propertyDAO: {} as any,
      propertyUnitDAO: {} as any,
      paymentProcessorDAO: {} as any,
      emailQueue: {} as any,
      subscriptionWebhookService: webhookService,
    });
  });

  describe('handleSubscriptionCreated', () => {
    it('should link subscriberId when not yet set', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        billing: { customerId: 'cus_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      await subscriptionService.handleSubscriptionCreated({
        stripeCustomerId: 'cus_test123',
        stripeSubscriptionId: 'sub_test123',
      });

      expect(mockSubscriptionDAO.findFirst).toHaveBeenCalledWith({
        'billing.customerId': 'cus_test123',
      });
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        { $set: { 'billing.subscriberId': 'sub_test123' } }
      );
    });

    it('should skip update if subscriberId is already set', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        billing: { customerId: 'cus_test123', subscriberId: 'sub_existing' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      await subscriptionService.handleSubscriptionCreated({
        stripeCustomerId: 'cus_test123',
        stripeSubscriptionId: 'sub_test123',
      });

      expect(mockSubscriptionDAO.update).not.toHaveBeenCalled();
    });

    it('should return without error when no local subscription found', async () => {
      mockSubscriptionDAO.findFirst.mockResolvedValue(null);

      await expect(
        subscriptionService.handleSubscriptionCreated({
          stripeCustomerId: 'cus_unknown',
          stripeSubscriptionId: 'sub_test123',
        })
      ).resolves.toBeUndefined();

      expect(mockSubscriptionDAO.update).not.toHaveBeenCalled();
    });
  });

  describe('handleInvoicePaid', () => {
    it('should return early when invoice has no subscription ID', async () => {
      await subscriptionService.handleInvoicePaid({ id: 'in_test', subscription: null });

      expect(mockSubscriptionDAO.findFirst).not.toHaveBeenCalled();
    });

    it('should return early when billing_reason is not subscription_create or subscription_cycle', async () => {
      await subscriptionService.handleInvoicePaid({
        id: 'in_test',
        subscription: 'sub_test123',
        billing_reason: 'manual',
      });

      expect(mockSubscriptionDAO.findFirst).not.toHaveBeenCalled();
    });

    it('should activate subscription and save card details on first payment (subscription_create)', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.PENDING_PAYMENT,
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);
      mockPaymentGatewayService.getInvoicePaymentDetails = jest.fn().mockResolvedValue({
        data: { chargeId: 'ch_test123' },
      });
      mockPaymentGatewayService.getCharge = jest.fn().mockResolvedValue({
        success: true,
        data: {
          payment_method_details: {
            card: { last4: '4242', brand: 'visa' },
          },
        },
      });

      await subscriptionService.handleInvoicePaid({
        id: 'in_test123',
        subscription: 'sub_test123',
        billing_reason: 'subscription_create',
      });

      expect(mockSubscriptionDAO.findFirst).toHaveBeenCalledWith({
        'billing.subscriberId': 'sub_test123',
      });
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            status: ISubscriptionStatus.ACTIVE,
            'billing.cardLast4': '4242',
            'billing.cardBrand': 'visa',
          }),
        }
      );
    });

    it('should activate subscription on renewal cycle (subscription_cycle) even if subscription.updated was missed', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.INACTIVE,
        billing: { subscriberId: 'sub_test123' },
        endDate: new Date('2026-04-01'),
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);
      mockPaymentGatewayService.getInvoicePaymentDetails = jest.fn().mockResolvedValue({
        data: { chargeId: 'ch_renewal' },
      });
      mockPaymentGatewayService.getCharge = jest.fn().mockResolvedValue({
        success: true,
        data: { payment_method_details: { card: { last4: '4444', brand: 'mastercard' } } },
      });

      const newPeriodEnd = dayjs().add(1, 'month').startOf('second').toDate();
      await subscriptionService.handleInvoicePaid({
        id: 'in_renewal',
        subscription: 'sub_test123',
        billing_reason: 'subscription_cycle',
        period_end: Math.floor(Date.now() / 1000),
        lines: { data: [{ period: { end: Math.floor(newPeriodEnd.getTime() / 1000) } }] },
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            status: ISubscriptionStatus.ACTIVE,
            endDate: newPeriodEnd,
            'billing.cardLast4': '4444',
            'billing.cardBrand': 'mastercard',
          }),
        }
      );
    });

    it('uses the paid line period, not invoice.period_end (the previous period end), for endDate', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.ACTIVE,
        billing: { subscriberId: 'sub_test123' },
        endDate: dayjs().subtract(1, 'hour').toDate(),
      };
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(mockSubscription as any);

      const invoiceCreatedAt = Math.floor(Date.now() / 1000);
      const newPeriodEnd = dayjs().add(1, 'month').startOf('second').toDate();
      await subscriptionService.handleInvoicePaid({
        id: 'in_cycle',
        subscription: 'sub_test123',
        billing_reason: 'subscription_cycle',
        // On a renewal invoice this is when the old period ended — about now
        period_end: invoiceCreatedAt,
        lines: {
          data: [
            { period: { start: invoiceCreatedAt, end: Math.floor(newPeriodEnd.getTime() / 1000) } },
          ],
        },
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        { $set: expect.objectContaining({ endDate: newPeriodEnd }) }
      );
    });

    it('does not reactivate an expired subscription when an old invoice is replayed', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.INACTIVE,
        billing: { subscriberId: 'sub_test123' },
        endDate: dayjs().subtract(10, 'day').toDate(),
      };
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      // An invoice for a period that already ended
      await subscriptionService.handleInvoicePaid({
        id: 'in_old',
        subscription: 'sub_test123',
        billing_reason: 'subscription_cycle',
        lines: { data: [{ period: { end: dayjs().subtract(7, 'day').unix() } }] },
      });

      const statusUpdates = mockSubscriptionDAO.update.mock.calls.filter(
        (call: any[]) => call[1]?.$set?.status
      );
      expect(statusUpdates).toHaveLength(0);
    });

    it('should skip charge fetch but still activate if no charge ID is provided', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.INACTIVE,
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);

      await subscriptionService.handleInvoicePaid({
        id: 'in_test123',
        subscription: 'sub_test123',
        billing_reason: 'subscription_create',
        latest_charge: null,
        charge: null,
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        { $set: expect.objectContaining({ status: ISubscriptionStatus.ACTIVE }) }
      );
      expect(mockPaymentGatewayService.getCharge).not.toHaveBeenCalled();
    });

    it('saves the card when invoice.paid arrives before the subscriberId is linked', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.PENDING_PAYMENT,
        billing: { customerId: 'cus_new' },
      };
      // No match by subscriberId yet; found by the Stripe customer instead
      mockSubscriptionDAO.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(mockSubscription as any);
      mockPaymentGatewayService.getInvoicePaymentDetails = jest.fn().mockResolvedValue({
        data: { chargeId: 'ch_new' },
      });
      mockPaymentGatewayService.getCharge = jest.fn().mockResolvedValue({
        success: true,
        data: { payment_method_details: { card: { last4: '4242', brand: 'visa' } } },
      });

      await subscriptionService.handleInvoicePaid({
        id: 'in_new',
        subscription: 'sub_new',
        customer: 'cus_new',
        billing_reason: 'subscription_create',
      });

      expect(mockSubscriptionDAO.findFirst).toHaveBeenLastCalledWith({
        'billing.customerId': 'cus_new',
      });
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            'billing.subscriberId': 'sub_new',
            'billing.cardLast4': '4242',
            'billing.cardBrand': 'visa',
          }),
        }
      );
    });

    it("falls back to the subscription's default card, where Checkout saves it", async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.ACTIVE,
        billing: { subscriberId: 'sub_test123', customerId: 'cus_test' },
        endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      };
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockStripeService.getSubscription.mockResolvedValue({ default_payment_method: 'pm_card' });
      mockStripeService.retrievePaymentMethod.mockResolvedValue({
        last4: '1881',
        bankName: 'mastercard',
        type: 'card',
      });

      await subscriptionService.handleInvoicePaid({
        id: 'in_test123',
        subscription: 'sub_test123',
        billing_reason: 'subscription_create',
      });

      expect(mockStripeService.getCustomer).not.toHaveBeenCalled();
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            'billing.cardLast4': '1881',
            'billing.cardBrand': 'mastercard',
          }),
        }
      );
    });

    it('should activate subscription even when charge has no card details', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.INACTIVE,
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);
      mockPaymentGatewayService.getCharge = jest.fn().mockResolvedValue({
        success: true,
        data: { payment_method_details: {} },
      });

      await subscriptionService.handleInvoicePaid({
        id: 'in_test123',
        subscription: 'sub_test123',
        billing_reason: 'subscription_create',
        latest_charge: 'ch_test123',
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        { $set: expect.objectContaining({ status: ISubscriptionStatus.ACTIVE }) }
      );
    });

    it('should not update when subscription is already ACTIVE and endDate is current and charge has no card', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        status: ISubscriptionStatus.ACTIVE,
        billing: { subscriberId: 'sub_test123' },
        endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockPaymentGatewayService.getCharge = jest.fn().mockResolvedValue({
        success: true,
        data: { payment_method_details: {} },
      });

      await subscriptionService.handleInvoicePaid({
        id: 'in_test123',
        subscription: 'sub_test123',
        billing_reason: 'subscription_create',
        latest_charge: 'ch_test123',
      });

      expect(mockSubscriptionDAO.update).not.toHaveBeenCalled();
    });
  });

  describe('handlePaymentFailed', () => {
    it('should mark subscription as inactive when payment fails', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          subscriberId: 'sub_test123',
          customerId: 'cus_test123',
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.INACTIVE,
      } as any);

      const result = await subscriptionService.handlePaymentFailed({
        stripeSubscriptionId: 'sub_test123',
        invoiceId: 'in_test123',
        attemptCount: 2,
      });

      expect(result.success).toBe(true);
      expect(mockSubscriptionDAO.findFirst).toHaveBeenCalledWith(
        { 'billing.subscriberId': 'sub_test123' },
        undefined,
        undefined,
        mockSession
      );
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.PAST_DUE,
            pendingDowngradeAt: expect.any(Date),
          },
        },
        undefined,
        mockSession
      );
      expect(mockClientDAO.getClientByCuid).toHaveBeenCalledWith('client123');
      expect(mockAuthCache.invalidateCurrentUser).toHaveBeenCalledTimes(1); // Called only for account admin
      expect(mockSSEService.sendToUser).toHaveBeenCalledTimes(1);
      expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
        expect.any(String),
        'client123',
        expect.objectContaining({
          action: 'REFETCH_CURRENT_USER',
          eventType: 'payment_failed',
        }),
        'resource-event'
      );
    });

    it('should throw error if subscription not found for payment failure', async () => {
      mockSubscriptionDAO.findFirst.mockResolvedValue(null);

      await expect(
        subscriptionService.handlePaymentFailed({
          stripeSubscriptionId: 'sub_notfound',
          invoiceId: 'in_test123',
        })
      ).rejects.toThrow('Subscription not found');
    });
  });

  describe('handleInvoicePaymentFailed', () => {
    it('should return early when invoice has no subscription ID', async () => {
      await subscriptionService.handleInvoicePaymentFailed({ id: 'in_test', subscription: null });

      expect(mockSubscriptionDAO.findFirst).not.toHaveBeenCalled();
    });

    it('should process subscription invoices by delegating to handlePaymentFailed', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.INACTIVE,
      } as any);

      await subscriptionService.handleInvoicePaymentFailed({
        id: 'in_test123',
        subscription: 'sub_test123',
        attempt_count: 1,
      });

      expect(mockSubscriptionDAO.findFirst).toHaveBeenCalledWith(
        { 'billing.subscriberId': 'sub_test123' },
        undefined,
        undefined,
        mockSession
      );
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.PAST_DUE,
            pendingDowngradeAt: expect.any(Date),
          },
        },
        undefined,
        mockSession
      );
    });
  });

  describe('handleSubscriptionUpdated', () => {
    it('should update subscription status to active', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.INACTIVE,
        seats: { additional: 0, additionalCost: 0 },
        totalMonthlyPrice: 29,
        endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // future endDate so guard doesn't fire
        billing: {
          subscriberId: 'sub_test123',
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);

      mockAuthCache.client = {
        DEL: jest.fn().mockResolvedValue(1),
      } as unknown as RedisClient;

      const result = await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
      });

      expect(result.success).toBe(true);
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            status: ISubscriptionStatus.ACTIVE,
            pendingDowngradeAt: null,
          }),
        }
      );
      expect(mockClientDAO.getClientByCuid).toHaveBeenCalledWith('client123');
      expect(mockAuthCache.invalidateCurrentUser).toHaveBeenCalledTimes(1); // Called only for account admin
      expect(mockAuthCache.client.DEL).toHaveBeenCalledWith('billing_history:client123');
      expect(mockSSEService.sendToUser).toHaveBeenCalledTimes(1);
      expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
        expect.any(String),
        'client123',
        expect.objectContaining({
          action: 'REFETCH_CURRENT_USER',
          eventType: 'subscription_updated',
        }),
        'resource-event'
      );
    });

    it('should update subscription status to inactive when canceled', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.INACTIVE,
      } as any);

      const result = await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'canceled',
      });

      expect(result.success).toBe(true);
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.INACTIVE,
          },
        }
      );
    });

    it('should update billing period end date when no existing endDate', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(mockSubscription as any);

      await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        currentPeriodEnd: 1702592000,
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.ACTIVE,
            pendingDowngradeAt: null,
            endDate: new Date(1702592000 * 1000),
          },
        }
      );
    });

    it('should not overwrite a future endDate with a stale past timestamp', async () => {
      const futureEndDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days from now
      const staleTimestamp = Math.floor((Date.now() - 5 * 24 * 60 * 60 * 1000) / 1000); // 5 days ago

      const mockSubscription = {
        _id: new Types.ObjectId(),
        billing: { subscriberId: 'sub_test123' },
        endDate: futureEndDate,
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(mockSubscription as any);

      await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        currentPeriodEnd: staleTimestamp,
      });

      // endDate must NOT be in the $set — stale timestamp is older than current DB endDate
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.ACTIVE,
            pendingDowngradeAt: null,
          },
        }
      );
    });

    it('should sync seat quantity changes from webhook items', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        billingInterval: 'annual',
        status: ISubscriptionStatus.ACTIVE,
        seats: { additional: 0, additionalCost: 0 },
        totalMonthlyPrice: 768,
        billing: {
          subscriberId: 'sub_test123',
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        seats: { additional: 2, additionalCost: 1598 }, // 2 * 799¢
        totalMonthlyPrice: 2366, // 768¢ + 1598¢
        billing: {
          subscriberId: 'sub_test123',
          seatItemId: 'si_seat123',
        },
      } as any);

      mockAuthCache.client = { DEL: jest.fn().mockResolvedValue(1) } as unknown as RedisClient;

      const result = await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        items: [
          { id: 'si_base123', price: { lookup_key: 'growth_annual_price' }, quantity: 1 },
          { id: 'si_seat123', price: { lookup_key: 'growth_seat_annual' }, quantity: 2 },
        ],
      });

      expect(result.success).toBe(true);
      expect(mockPaymentGatewayService.getSubscriptionWithItems).not.toHaveBeenCalled();
      // totalMonthlyPrice = growth annual base (83988) + 2 seats * 799 (1598) = 85586
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        expect.objectContaining({
          $set: expect.objectContaining({
            'seats.additional': 2,
            'seats.additionalCost': 1598,
            totalMonthlyPrice: 85586,
            'billing.seatItemId': 'si_seat123',
          }),
        })
      );
    });

    it('should sync seat removal when seat item absent from webhook items', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        billingInterval: 'monthly',
        status: ISubscriptionStatus.ACTIVE,
        seats: { additional: 5, additionalCost: 25 },
        totalMonthlyPrice: 54,
        billing: {
          subscriberId: 'sub_test123',
          seatItemId: 'si_seat123',
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        seats: { additional: 0, additionalCost: 0 },
        totalMonthlyPrice: 29,
      } as any);

      mockAuthCache.client = { DEL: jest.fn().mockResolvedValue(1) } as unknown as RedisClient;

      const result = await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        items: [{ id: 'si_base123', price: { lookup_key: 'growth_monthly_price' }, quantity: 1 }],
      });

      expect(result.success).toBe(true);
      expect(mockPaymentGatewayService.getSubscriptionWithItems).not.toHaveBeenCalled();
      // totalMonthlyPrice = growth monthly base (6999) + 0 seats = 6999
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        expect.objectContaining({
          $set: expect.objectContaining({
            'seats.additional': 0,
            'seats.additionalCost': 0,
            totalMonthlyPrice: 6999,
          }),
        })
      );
    });

    it('should skip seat sync and still update status when no items are passed', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        seats: { additional: 0, additionalCost: 0 },
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.ACTIVE,
      } as any);

      mockAuthCache.client = { DEL: jest.fn().mockResolvedValue(1) } as unknown as RedisClient;

      const result = await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        // no items
      });

      expect(result.success).toBe(true);
      expect(mockPaymentGatewayService.getSubscriptionWithItems).not.toHaveBeenCalled();
      expect(mockSubscriptionDAO.update).toHaveBeenCalled();
    });

    it('should throw error if subscription not found for update', async () => {
      mockSubscriptionDAO.findFirst.mockResolvedValue(null);

      await expect(
        subscriptionService.handleSubscriptionUpdated({
          stripeSubscriptionId: 'sub_notfound',
          status: 'active',
        })
      ).rejects.toThrow('Subscription not found');
    });
  });

  describe('handleSubscriptionCanceled', () => {
    it('should mark subscription as canceled with timestamp', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          subscriberId: 'sub_test123',
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        status: ISubscriptionStatus.INACTIVE,
        canceledAt: new Date(1700000000 * 1000),
      } as any);

      const result = await subscriptionService.handleSubscriptionCanceled({
        stripeSubscriptionId: 'sub_test123',
        canceledAt: 1700000000,
      });

      expect(result.success).toBe(true);
      expect(mockSubscriptionDAO.findFirst).toHaveBeenCalledWith(
        { 'billing.subscriberId': 'sub_test123' },
        undefined,
        undefined,
        mockSession
      );
      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: {
            status: ISubscriptionStatus.INACTIVE,
            canceledAt: new Date(1700000000 * 1000),
          },
        },
        undefined,
        mockSession
      );
      expect(mockClientDAO.getClientByCuid).toHaveBeenCalledWith('client123');
      expect(mockAuthCache.invalidateCurrentUser).toHaveBeenCalledTimes(1); // Called only for account admin
      expect(mockSSEService.sendToUser).toHaveBeenCalledTimes(1);
      expect(mockSSEService.sendToUser).toHaveBeenCalledWith(
        expect.any(String),
        'client123',
        expect.objectContaining({
          action: 'REFETCH_CURRENT_USER',
          eventType: 'subscription_canceled',
        }),
        'resource-event'
      );
    });

    it('acknowledges a canceled Stripe subscription with no local record without side effects', async () => {
      mockSubscriptionDAO.findFirst.mockResolvedValue(null);

      const result = await subscriptionService.handleSubscriptionCanceled({
        stripeSubscriptionId: 'sub_notfound',
        canceledAt: 1700000000,
      });

      expect(result).toEqual({
        data: null,
        success: true,
        message: 'No local subscription to cancel',
      });
      expect(mockSubscriptionDAO.update).not.toHaveBeenCalled();
      expect(mockSSEService.sendToUser).not.toHaveBeenCalled();
    });

    it('should throw error if update fails during cancellation', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        billing: { subscriberId: 'sub_test123' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(null);

      await expect(
        subscriptionService.handleSubscriptionCanceled({
          stripeSubscriptionId: 'sub_test123',
          canceledAt: 1700000000,
        })
      ).rejects.toThrow('Failed to update subscription');
    });
  });

  describe('processExpiredSubscriptions', () => {
    it('should mark expired active subscriptions as inactive', async () => {
      const now = new Date();
      const pastDate = new Date(now.getTime() - 86400000); // 1 day ago

      const expiredSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        endDate: pastDate,
      };

      (Subscription.find as jest.Mock).mockResolvedValue([expiredSubscription]);
      mockSubscriptionDAO.update = jest.fn().mockResolvedValue({
        ...expiredSubscription,
        status: ISubscriptionStatus.INACTIVE,
      });

      await subscriptionService.processExpiredSubscriptions();

      expect(Subscription.find).toHaveBeenCalledWith({
        status: ISubscriptionStatus.ACTIVE,
        endDate: { $lt: expect.any(Date) },
        planName: { $ne: 'essential' },
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: expiredSubscription._id },
        { $set: { status: ISubscriptionStatus.INACTIVE } }
      );

      expect(mockSSEService.sendToUser).toHaveBeenCalled();
    });

    it('should skip essential plan (free tier)', async () => {
      (Subscription.find as jest.Mock).mockResolvedValue([]);

      await subscriptionService.processExpiredSubscriptions();

      expect(Subscription.find).toHaveBeenCalledWith(
        expect.objectContaining({
          planName: { $ne: 'essential' },
        })
      );
    });

    it('should handle case when no expired subscriptions found', async () => {
      (Subscription.find as jest.Mock).mockResolvedValue([]);

      await subscriptionService.processExpiredSubscriptions();

      expect(Subscription.find).toHaveBeenCalled();
      expect(mockSubscriptionDAO.update).not.toHaveBeenCalled();
      expect(mockSSEService.sendToUser).not.toHaveBeenCalled();
    });
  });

  describe('handleSubscriptionUpdated — plan change detection', () => {
    it('should update planName and entitlements when Stripe items indicate a plan upgrade', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: 'active',
        billingInterval: 'monthly',
        billing: { subscriberId: 'sub_test123', customerId: 'cus_test' },
        seats: { additional: 0, additionalCost: 0 },
        totalMonthlyPrice: 7999,
        endDate: new Date('2026-10-01'),
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        planName: 'portfolio',
      } as any);

      await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        items: [{ price: { id: 'price_1RealStripeId', lookup_key: 'portfolio_monthly_price' } }],
      });

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        expect.objectContaining({
          $set: expect.objectContaining({
            planName: 'portfolio',
            entitlements: expect.objectContaining({ reportingAnalytics: true }),
          }),
        })
      );
    });

    it('should not update planName when Stripe items match the current plan', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: 'active',
        billingInterval: 'monthly',
        billing: { subscriberId: 'sub_test123', customerId: 'cus_test' },
        seats: { additional: 0, additionalCost: 0 },
        totalMonthlyPrice: 7999,
        endDate: new Date('2026-10-01'),
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(mockSubscription as any);

      await subscriptionService.handleSubscriptionUpdated({
        stripeSubscriptionId: 'sub_test123',
        status: 'active',
        items: [{ price: { id: 'price_growth_monthly', lookup_key: 'growth_monthly' } }],
      });

      const updateCall = mockSubscriptionDAO.update.mock.calls[0][1];
      expect(updateCall.$set.planName).toBeUndefined();
    });
  });
});
