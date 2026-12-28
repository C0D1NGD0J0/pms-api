import { Types } from 'mongoose';
import { ClientDAO } from '@dao/clientDAO';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { BadRequestError } from '@shared/customErrors';
import { IRequestContext } from '@interfaces/utils.interface';
import { IClientDocument } from '@interfaces/client.interface';
import { SubscriptionService } from '@services/subscription/subscription.service';

describe('SubscriptionService - Plan Usage with Verification', () => {
  let subscriptionService: SubscriptionService;
  let mockSubscriptionDAO: jest.Mocked<SubscriptionDAO>;
  let mockClientDAO: jest.Mocked<ClientDAO>;

  const mockUserId = new Types.ObjectId().toString();
  const mockClientId = new Types.ObjectId();

  const mockContext: IRequestContext = {
    currentuser: {
      sub: mockUserId,
      email: 'admin@example.com',
      client: { cuid: 'TEST123', role: 'super-admin' },
    },
    request: {
      params: { cuid: 'TEST123' },
      url: '/api/v1/subscriptions/TEST123/plan-usage',
    },
    requestId: 'req-123',
  } as any;

  beforeEach(() => {
    mockSubscriptionDAO = {
      findFirst: jest.fn(),
      update: jest.fn(),
    } as any;

    mockClientDAO = {
      findFirst: jest.fn(),
      getClientByCuid: jest.fn(),
      list: jest.fn().mockResolvedValue({ items: [] }),
    } as any;

    subscriptionService = new SubscriptionService({
      subscriptionDAO: mockSubscriptionDAO,
      clientDAO: mockClientDAO,
      authCache: {} as any,
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: {
        getProviderForClient: jest.fn().mockResolvedValue('stripe'),
      } as any,
      sseService: {} as any,
      userDAO: { countDocuments: jest.fn().mockResolvedValue(0) } as any,
      emitterService: { on: jest.fn(), off: jest.fn(), emit: jest.fn() } as any,
      propertyDAO: { countDocuments: jest.fn().mockResolvedValue(0) } as any,
      propertyUnitDAO: { countDocuments: jest.fn().mockResolvedValue(0) } as any,
      paymentProcessorDAO: { findFirst: jest.fn().mockResolvedValue(null) } as any,
      emailQueue: {} as any,
      subscriptionWebhookService: {} as any,
    });
  });

  describe('getSubscriptionPlanUsage - Verification Status', () => {
    it('should return correct verification status for verified account', async () => {
      const createdAt = new Date();
      createdAt.setDate(createdAt.getDate() - 10); // 10 days ago

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: true,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.isVerified).toBe(true);
      expect(result.data!.verification.requiresVerification).toBe(false);
      expect(result.data!.verification.gracePeriodExpired).toBe(false);
      expect(result.data!.verification.daysRemaining).toBeNull();
    });

    it('should calculate grace period correctly for unverified account within 3 days', async () => {
      const createdAt = new Date();
      createdAt.setDate(createdAt.getDate() - 1); // 1 day ago

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.isVerified).toBe(false);
      expect(result.data!.verification.requiresVerification).toBe(true);
      expect(result.data!.verification.gracePeriodExpired).toBe(false);
      expect(result.data!.verification.daysRemaining).toBe(2); // 3 - 1 = 2 days remaining
    });

    it.each([
      ['stripe', 'identity'],
      ['paystack', 'bank_account'],
    ])('tells a %s account to verify by %s', async (provider, method) => {
      const mockClient = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt: new Date(),
      };
      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue({
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
      } as any);
      (subscriptionService as any).paymentGatewayService.getProviderForClient.mockResolvedValue(
        provider
      );

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification.method).toBe(method);
    });

    it('should indicate grace period expired for unverified account older than 5 days', async () => {
      const createdAt = new Date();
      createdAt.setDate(createdAt.getDate() - 7); // 7 days ago

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.isVerified).toBe(false);
      expect(result.data!.verification.requiresVerification).toBe(true);
      expect(result.data!.verification.gracePeriodExpired).toBe(true);
      expect(result.data!.verification.daysRemaining).toBe(0);
    });

    it('blocks a 3-day-old account, as requireVerification does (boundary case)', async () => {
      const createdAt = new Date();
      createdAt.setDate(createdAt.getDate() - 3); // Exactly 3 days ago

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.isVerified).toBe(false);
      expect(result.data!.verification.requiresVerification).toBe(true);
      expect(result.data!.verification.gracePeriodExpired).toBe(true);
      expect(result.data!.verification.daysRemaining).toBe(0);
    });

    it('should handle brand new account (0 days old)', async () => {
      const createdAt = new Date(); // Just created

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.isVerified).toBe(false);
      expect(result.data!.verification.requiresVerification).toBe(true);
      expect(result.data!.verification.gracePeriodExpired).toBe(false);
      expect(result.data!.verification.daysRemaining).toBe(3);
      expect(result.data!.verification.deadline).toEqual(
        new Date(createdAt.getTime() + 3 * 24 * 60 * 60 * 1000)
      );
    });

    it('should return null data when subscription record not found', async () => {
      mockSubscriptionDAO.findFirst.mockResolvedValue(null);
      mockClientDAO.findFirst.mockResolvedValue(null);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.success).toBe(true);
      expect(result.data).toBeNull();
    });

    it('should throw BadRequestError when client not found', async () => {
      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);
      mockClientDAO.getClientByCuid.mockResolvedValue(null);
      mockClientDAO.findFirst.mockResolvedValue(null);

      await expect(subscriptionService.getSubscriptionPlanUsage(mockContext)).rejects.toThrow(
        BadRequestError
      );
      await expect(subscriptionService.getSubscriptionPlanUsage(mockContext)).rejects.toThrow(
        'common.errors.notFound'
      );
    });

    it('should include accountCreatedAt in verification response', async () => {
      const createdAt = new Date('2024-01-01');

      const mockClient: Partial<IClientDocument> = {
        _id: mockClientId,
        cuid: 'TEST123',
        isVerified: false,
        createdAt,
      };

      const mockSubscription = {
        _id: new Types.ObjectId(),
        cuid: 'TEST123',
        planName: 'growth',
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        billingInterval: 'monthly',
        status: 'active',
        startDate: new Date(),
        endDate: new Date(),
      };

      mockClientDAO.findFirst.mockResolvedValue(mockClient as IClientDocument);
      mockClientDAO.getClientByCuid.mockResolvedValue(mockClient as IClientDocument);
      mockSubscriptionDAO.findFirst.mockResolvedValue(mockSubscription as any);

      const result = await subscriptionService.getSubscriptionPlanUsage(mockContext);

      expect(result.data!.verification).toBeDefined();
      expect(result.data!.verification.accountCreatedAt).toEqual(createdAt);
    });
  });
});

describe('SubscriptionService - Plan Usage with unlimited (-1) limits', () => {
  it('reports enterprise unlimited limits as never reached with null remaining', async () => {
    const mockSubscriptionDAO = { findFirst: jest.fn(), update: jest.fn() } as any;
    const mockClientDAO = {
      findFirst: jest.fn(),
      getClientByCuid: jest.fn(),
      list: jest.fn().mockResolvedValue({ items: [] }),
    } as any;
    const service = new SubscriptionService({
      subscriptionDAO: mockSubscriptionDAO,
      clientDAO: mockClientDAO,
      authCache: {} as any,
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      } as any,
      paymentGatewayService: {
        getProviderForClient: jest.fn().mockResolvedValue('stripe'),
      } as any,
      sseService: {} as any,
      userDAO: { countDocuments: jest.fn().mockResolvedValue(0) } as any,
      emitterService: { on: jest.fn(), off: jest.fn(), emit: jest.fn() } as any,
      propertyDAO: { countDocuments: jest.fn().mockResolvedValue(40) } as any,
      propertyUnitDAO: { countDocuments: jest.fn().mockResolvedValue(0) } as any,
      paymentProcessorDAO: { findFirst: jest.fn().mockResolvedValue(null) } as any,
      emailQueue: {} as any,
      subscriptionWebhookService: {} as any,
    });

    mockClientDAO.findFirst.mockResolvedValue({
      _id: new Types.ObjectId(),
      cuid: 'TEST123',
      isVerified: true,
      createdAt: new Date(),
    });
    mockSubscriptionDAO.findFirst.mockResolvedValue({
      _id: new Types.ObjectId(),
      cuid: 'TEST123',
      planName: 'enterprise',
      resourceTracker: { propertyCount: 40, unitCount: 0, seatCount: 0 },
      seats: { additional: 0, additionalCost: 0 },
      manualRecords: { countThisPeriod: 12 },
      reportGenerationUsage: { countThisPeriod: 7 },
      billingInterval: 'monthly',
      status: 'active',
      startDate: new Date(),
    });

    const result = await service.getSubscriptionPlanUsage({
      request: { params: { cuid: 'TEST123' } },
    } as any);
    const usage = result.data!;

    expect(usage.limits.properties).toBe(-1);
    expect(usage.isLimitReached.properties).toBe(false);
    expect(usage.manualRecords).toEqual(
      expect.objectContaining({
        countThisPeriod: 12,
        quota: -1,
        remaining: null,
        overageCount: 0,
        projectedOverageCents: 0,
      })
    );
    expect(usage.reportGenerationUsage).toEqual(
      expect.objectContaining({ countThisPeriod: 7, quota: -1, remaining: null, percentUsed: 0 })
    );
  });
});

describe('SubscriptionService - Plan Usage manual records', () => {
  const buildService = (subscription: Record<string, unknown>) => {
    const service = new SubscriptionService({
      subscriptionDAO: { findFirst: jest.fn().mockResolvedValue(subscription), update: jest.fn() },
      clientDAO: {
        findFirst: jest.fn().mockResolvedValue({
          _id: new Types.ObjectId(),
          cuid: 'TEST123',
          isVerified: true,
          createdAt: new Date(),
        }),
        getClientByCuid: jest.fn(),
        list: jest.fn().mockResolvedValue({ items: [] }),
      },
      authCache: {},
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      },
      paymentGatewayService: { getProviderForClient: jest.fn().mockResolvedValue('stripe') },
      sseService: {},
      userDAO: { countDocuments: jest.fn().mockResolvedValue(0) },
      emitterService: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
      propertyDAO: { countDocuments: jest.fn().mockResolvedValue(1) },
      propertyUnitDAO: { countDocuments: jest.fn().mockResolvedValue(1) },
      paymentProcessorDAO: { findFirst: jest.fn().mockResolvedValue(null) },
      emailQueue: {},
      subscriptionWebhookService: {},
    } as any);
    return service;
  };

  const baseSubscription = {
    _id: new Types.ObjectId(),
    cuid: 'TEST123',
    resourceTracker: { propertyCount: 1, unitCount: 1, seatCount: 1 },
    seats: { additional: 0, additionalCost: 0 },
    billingInterval: 'monthly',
    status: 'active',
    startDate: new Date(),
  };

  const usageFor = async (subscription: Record<string, unknown>) =>
    (
      await buildService(subscription).getSubscriptionPlanUsage({
        request: { params: { cuid: 'TEST123' } },
      } as any)
    ).data!.manualRecords;

  it('adds overage carried over from a failed invoice to the projected overage', async () => {
    const usage = await usageFor({
      ...baseSubscription,
      planName: 'growth',
      billing: { customerId: 'cus_1' },
      manualRecords: { countThisPeriod: 17, periodStart: new Date(), unbilledOverageCents: 190 },
    });

    expect(usage.overageCount).toBe(2);
    expect(usage.projectedOverageCents).toBe(2 * usage.overageFeeCents + 190);
  });

  it('shows an Essential month that has run out as empty', async () => {
    const twoMonthsAgo = new Date();
    twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);

    const usage = await usageFor({
      ...baseSubscription,
      planName: 'essential',
      manualRecords: { countThisPeriod: 3, periodStart: twoMonthsAgo },
    });

    expect(usage.countThisPeriod).toBe(0);
    expect(usage.remaining).toBe(3);
  });
});

describe('SubscriptionService - Plan Usage recount', () => {
  const subscription = {
    _id: new Types.ObjectId(),
    cuid: 'CAACCOUNT001',
    client: new Types.ObjectId(),
    planName: 'portfolio',
    resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
    seats: { additional: 0, additionalCost: 0 },
    billingInterval: 'monthly',
    status: 'active',
    startDate: new Date(),
  };
  const ownerId = new Types.ObjectId();

  const recount = async ({
    viewedCuid,
    accounts,
    seatsPerAccount,
    viewedAccount = null,
  }: {
    viewedCuid: string;
    accounts: { cuid: string; accountAdmin: Types.ObjectId }[];
    seatsPerAccount: Record<string, number>;
    viewedAccount?: { cuid: string; accountAdmin: Types.ObjectId } | null;
  }) => {
    const subscriptionDAO = {
      findFirst: jest.fn().mockResolvedValue({
        ...subscription,
        resourceTracker: { ...subscription.resourceTracker },
      }),
      update: jest.fn(),
    };
    const propertyDAO = { countDocuments: jest.fn().mockResolvedValue(5) };
    const userDAO = {
      countDocuments: jest.fn((filter: any) =>
        Promise.resolve(seatsPerAccount[filter.cuids.$elemMatch.cuid] ?? 0)
      ),
    };
    const service = new SubscriptionService({
      subscriptionDAO,
      clientDAO: {
        findFirst: jest.fn().mockResolvedValue({
          _id: subscription.client,
          cuid: viewedCuid,
          isVerified: true,
          createdAt: new Date(),
        }),
        getClientByCuid: jest.fn().mockResolvedValue(viewedAccount),
        list: jest.fn().mockResolvedValue({ items: accounts }),
      },
      authCache: {},
      subscriptionCache: {
        getEntitlements: jest.fn().mockResolvedValue({ success: false, data: null }),
        cacheEntitlements: jest.fn().mockResolvedValue({ success: true }),
        invalidate: jest.fn().mockResolvedValue({ success: true }),
      },
      paymentGatewayService: { getProviderForClient: jest.fn().mockResolvedValue('stripe') },
      sseService: {},
      userDAO,
      emitterService: { on: jest.fn(), off: jest.fn(), emit: jest.fn() },
      propertyDAO,
      propertyUnitDAO: { countDocuments: jest.fn().mockResolvedValue(12) },
      paymentProcessorDAO: { findFirst: jest.fn().mockResolvedValue(null) },
      emailQueue: {},
      subscriptionWebhookService: {},
    } as any);

    const result = await service.getSubscriptionPlanUsage({
      request: { params: { cuid: viewedCuid } },
    } as any);
    return { result, subscriptionDAO, propertyDAO, userDAO };
  };

  it('counts every account sharing a linked subscription, whichever one is viewed', async () => {
    const { result, subscriptionDAO, propertyDAO, userDAO } = await recount({
      viewedCuid: 'NGACCOUNT001',
      accounts: [
        { cuid: 'CAACCOUNT001', accountAdmin: ownerId },
        { cuid: 'NGACCOUNT001', accountAdmin: ownerId },
      ],
      seatsPerAccount: { CAACCOUNT001: 2, NGACCOUNT001: 1 },
    });

    expect(propertyDAO.countDocuments).toHaveBeenCalledWith({
      cuid: { $in: ['NGACCOUNT001', 'CAACCOUNT001'] },
      deletedAt: null,
    });
    expect(userDAO.countDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ _id: { $nin: [ownerId] } })
    );
    expect(subscriptionDAO.update).toHaveBeenCalledWith(
      { _id: subscription._id },
      {
        $set: {
          'resourceTracker.propertyCount': 5,
          'resourceTracker.unitCount': 12,
          'resourceTracker.seatCount': 3,
        },
      }
    );
    expect(result.data!.usage.seats).toBe(3);
  });

  it("still leaves the owner out when the viewed account isn't in the shared list", async () => {
    const { userDAO } = await recount({
      viewedCuid: 'CAACCOUNT001',
      accounts: [],
      seatsPerAccount: { CAACCOUNT001: 2 },
      viewedAccount: { cuid: 'CAACCOUNT001', accountAdmin: ownerId },
    });

    expect(userDAO.countDocuments).toHaveBeenCalledTimes(1);
    expect(userDAO.countDocuments).toHaveBeenCalledWith(
      expect.objectContaining({ _id: { $nin: [ownerId] } })
    );
  });

  it('counts more than 20 staff seats', async () => {
    const { result } = await recount({
      viewedCuid: 'CAACCOUNT001',
      accounts: [{ cuid: 'CAACCOUNT001', accountAdmin: ownerId }],
      seatsPerAccount: { CAACCOUNT001: 25 },
    });

    expect(result.data!.usage.seats).toBe(25);
  });
});
