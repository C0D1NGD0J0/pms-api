import { Types } from 'mongoose';
import { AuthCache } from '@caching/index';
import { ClientDAO } from '@dao/clientDAO';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { SSEService } from '@services/sse/sse.service';
import { PaymentGatewayService } from '@services/paymentGateway';
import { IPaymentGatewayProvider, ISubscriptionStatus } from '@interfaces/index';
import { SubscriptionService } from '@services/subscription/subscription.service';

describe('SubscriptionService - Subscription Updates (Active → Billing/Plan Changes)', () => {
  let subscriptionService: SubscriptionService;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;
  let mockAuthCache: jest.Mocked<AuthCache>;
  let mockPaymentGatewayService: jest.Mocked<PaymentGatewayService>;
  let mockSSEService: jest.Mocked<SSEService>;
  let mockSession: any;

  const mockContext = {
    currentuser: {
      sub: new Types.ObjectId().toString(),
      email: 'admin@example.com',
      client: { cuid: 'client123', role: 'super-admin' },
    },
    request: { params: { cuid: 'client123' } },
  };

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

    mockAuthCache = {
      invalidateCurrentUser: jest.fn().mockResolvedValue({ success: true }),
      client: {
        DEL: jest.fn().mockResolvedValue(1),
      },
    } as any;

    mockSSEService = {
      sendToUser: jest.fn().mockResolvedValue(true),
    } as any;

    mockPaymentGatewayService = {
      updateSubscription: jest.fn().mockResolvedValue({ success: true, data: {} }),
    } as any;

    const mockEmitterService = {
      on: jest.fn(),
      off: jest.fn(),
      emit: jest.fn(),
    } as any;

    subscriptionService = new SubscriptionService({
      subscriptionDAO: mockSubscriptionDAO,
      clientDAO: mockClientDAO,
      authCache: mockAuthCache,
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: mockPaymentGatewayService,
      sseService: mockSSEService,
      userDAO: {} as any,
      emitterService: mockEmitterService,
      propertyDAO: {} as any,
      propertyUnitDAO: {} as any,
      paymentProcessorDAO: {} as any,
      emailQueue: {} as any,
      subscriptionWebhookService: {} as any,
    });
  });

  describe('initSubscriptionPayment - plan shared with a linked account', () => {
    const switchToFree = () =>
      subscriptionService.initSubscriptionPayment(mockContext as any, {
        planName: 'essential',
        priceId: '',
      });

    beforeEach(() => {
      mockSubscriptionDAO.findFirst.mockResolvedValue({
        _id: new Types.ObjectId(),
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
      } as any);
      (mockSubscriptionDAO as any).activateEssentialPlan = jest.fn();
    });

    it('refuses the free plan while a linked account shares it', async () => {
      (mockClientDAO as any).hasLinkedAccount = jest.fn().mockResolvedValue(true);

      await expect(switchToFree()).rejects.toMatchObject({ statusCode: 400 });
      expect((mockSubscriptionDAO as any).activateEssentialPlan).not.toHaveBeenCalled();
    });

    it('refuses the free plan from the linked account itself', async () => {
      mockClientDAO.getClientByCuid.mockResolvedValue({
        _id: new Types.ObjectId(),
        accountAdmin: new Types.ObjectId(),
        subscription: new Types.ObjectId(),
      } as any);
      (mockClientDAO as any).hasLinkedAccount = jest.fn().mockResolvedValue(false);

      await expect(switchToFree()).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('initSubscriptionPayment - Update Flow (ACTIVE subscription)', () => {
    it('should update billing interval from monthly to annual for active subscription', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        billingInterval: 'monthly',
        billing: {
          subscriberId: 'sub_stripe123',
          customerId: 'cus_stripe123',
          planId: 'price_growth_monthly',
        },
        seats: { additional: 0, additionalCost: 0 },
        resourceTracker: { propertyCount: 1, unitCount: 2, seatCount: 1 },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        billingInterval: 'annual',
        billing: {
          ...mockSubscription.billing,
          planId: 'price_growth_annual',
        },
      } as any);

      const result = await subscriptionService.initSubscriptionPayment(mockContext as any, {
        priceId: 'price_growth_annual',
        lookUpKey: 'growth_annual',
        billingInterval: 'annual',
      });

      expect(result.success).toBe(true);
      expect(result.data?.checkoutUrl).toBeUndefined(); // No redirect for updates
      expect(result.data?.message).toBe('common.success.updated');

      expect(mockPaymentGatewayService.updateSubscription).toHaveBeenCalledWith(
        IPaymentGatewayProvider.STRIPE,
        'sub_stripe123',
        'price_growth_annual'
      );

      expect(mockSubscriptionDAO.update).toHaveBeenCalledWith(
        { _id: mockSubscription._id },
        {
          $set: expect.objectContaining({
            planName: 'growth',
            billingInterval: 'annual',
            entitlements: expect.any(Object),
            'seats.additionalCost': expect.any(Number),
            totalMonthlyPrice: expect.any(Number),
            'billing.planId': 'price_growth_annual',
            'billing.planLookUpKey': 'growth_annual',
          }),
        },
        undefined,
        mockSession
      );

      expect(mockSSEService.sendToUser).toHaveBeenCalled();
    });

    it('should handle upgrade from growth to portfolio for active subscription', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          subscriberId: 'sub_stripe123',
          planId: 'price_growth_monthly',
        },
        seats: { additional: 0, additionalCost: 0 },
        resourceTracker: { propertyCount: 1, unitCount: 2, seatCount: 1 },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue({
        ...mockSubscription,
        billing: {
          ...mockSubscription.billing,
          planId: 'price_portfolio_monthly',
        },
      } as any);

      const result = await subscriptionService.initSubscriptionPayment(mockContext as any, {
        priceId: 'price_portfolio_monthly',
        lookUpKey: 'portfolio_monthly',
        billingInterval: 'monthly',
      });

      expect(result.success).toBe(true);
      expect(result.data?.checkoutUrl).toBeUndefined();
      expect(mockPaymentGatewayService.updateSubscription).toHaveBeenCalled();
    });

    it('should throw error if active subscription has no Stripe subscription ID', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          subscriberId: null, // Missing!
        },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      await expect(
        subscriptionService.initSubscriptionPayment(mockContext as any, {
          priceId: 'price_growth_annual',
          billingInterval: 'annual',
        })
      ).rejects.toThrow('common.errors.notFound');

      expect(mockPaymentGatewayService.updateSubscription).not.toHaveBeenCalled();
    });

    it('should redirect inactive subscription through checkout for reactivation', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        status: ISubscriptionStatus.INACTIVE,
        canceledAt: new Date(),
        billing: { planId: 'price_growth_monthly' },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      // Spy on the private createCheckoutSession so we don't need to wire up
      // subscriptionDAO.findById, clientDAO.findById, and Stripe mock chain.
      const checkoutSpy = jest
        .spyOn(subscriptionService as any, 'createCheckoutSession')
        .mockResolvedValue({
          success: true,
          data: {
            checkoutUrl: 'https://checkout.stripe.com/reactivate',
            sessionId: 'cs_reactivate',
          },
        });

      const result = await subscriptionService.initSubscriptionPayment(mockContext as any, {
        priceId: 'price_growth_monthly',
        billingInterval: 'monthly',
        successUrl: 'https://app.example.com/success',
        cancelUrl: 'https://app.example.com/cancel',
      });

      expect(result.success).toBe(true);
      expect(result.data?.checkoutUrl).toBe('https://checkout.stripe.com/reactivate');
      expect(checkoutSpy).toHaveBeenCalled();
      expect(mockPaymentGatewayService.updateSubscription).not.toHaveBeenCalled();

      checkoutSpy.mockRestore();
    });

    it('should invalidate billing history cache after update', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'client123',
        planName: 'growth',
        status: ISubscriptionStatus.ACTIVE,
        billing: {
          subscriberId: 'sub_stripe123',
        },
        seats: { additional: 0, additionalCost: 0 },
        resourceTracker: { propertyCount: 1, unitCount: 2, seatCount: 1 },
      };

      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockSubscriptionDAO.update.mockResolvedValue(mockSubscription as any);

      await subscriptionService.initSubscriptionPayment(mockContext as any, {
        priceId: 'price_growth_annual',
        billingInterval: 'annual',
      });

      expect(mockAuthCache.client.DEL).toHaveBeenCalledWith('billing_history:client123');
    });
  });
});
