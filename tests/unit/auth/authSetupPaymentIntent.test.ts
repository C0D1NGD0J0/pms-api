// Break the circular import chain: auth.service → @shared/middlewares → @di/index → registerResources → auth.service (undefined)
jest.mock('@shared/middlewares', () => ({ preventTenantConflict: jest.fn() }));
jest.mock('@di/index', () => ({ container: {} }));
jest.mock('@shared/languages', () => ({ t: jest.fn((k: string) => k) }));
jest.mock('@utils/index', () => ({
  // Real helper: the saved-card tests check what it returns
  readPaystackSavedCard: jest.requireActual('@utils/helpers').readPaystackSavedCard,
  createLogger: jest.fn(() => ({
    error: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
    warn: jest.fn(),
  })),
  httpStatusCodes: {
    OK: 200,
    CREATED: 201,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    BAD_REQUEST: 400,
    UNAUTHORIZED: 401,
    RATE_LIMITER: 429,
    UNPROCESSABLE: 422,
    NOT_IMPLEMENTED: 501,
    EXPIRED_AUTH_TOKEN: 419,
    SERVICE_UNAVAILABLE: 503,
    INTERNAL_SERVER_ERROR: 500,
  },
  JWT_KEY_NAMES: { ACCESS_TOKEN: 'accessToken', REFRESH_TOKEN: 'refreshToken' },
  generateShortUID: jest.fn(() => 'short-uid'),
  hashGenerator: jest.fn(),
  JOB_NAME: {},
  STRIPE_SUPPORTED_COUNTRY_CODES: [],
  getCountryCodeFromLocation: jest.fn(),
  getLocationDetails: jest.fn(),
}));

import { Types } from 'mongoose';
import { AuthService } from '@services/auth/auth.service';
import { ICurrentUser } from '@interfaces/user.interface';
import { BadRequestError, NotFoundError } from '@shared/customErrors';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';

// ── Constants ─────────────────────────────────────────────────────────────────

const CUID = 'MMQHHVX09JJT';
const TENANT_SUB = new Types.ObjectId().toString();
const ACCOUNT_ID = 'acct_stripe_123';
const EXISTING_CUSTOMER_ID = 'cus_existing_456';
const NEW_CUSTOMER_ID = 'cus_new_789';
const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_abc';
const RETURN_URL = 'https://app.example.com/onboarding/MMQHHVX09JJT?payment_setup=complete';
const CANCEL_URL = 'https://app.example.com/onboarding/MMQHHVX09JJT';

// ── Shared helpers ─────────────────────────────────────────────────────────────

const makeTenantUser = (overrides: Partial<ICurrentUser['client']> = {}): ICurrentUser =>
  ({
    sub: TENANT_SUB,
    email: 'tenant@example.com',
    client: {
      cuid: CUID,
      role: 'tenant',
      displayname: 'Test Tenant',
      isVerified: true,
      ...overrides,
    },
  }) as ICurrentUser;

const makeProcessor = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  accountId: ACCOUNT_ID,
  ...overrides,
});

const makeProfile = (customerId?: string) => {
  const map = new Map<string, string>();
  if (customerId) {
    map.set('platform', customerId);
  }
  return {
    _id: new Types.ObjectId(),
    tenantInfo: {
      paymentGatewayCustomers: map,
    },
  };
};

const makeLease = (acceptedPaymentMethod?: string) => ({
  _id: new Types.ObjectId(),
  fees: {
    acceptedPaymentMethod,
  },
});

const makeService = (overrides: Record<string, any> = {}) =>
  new AuthService({
    leaseDAO: (overrides.leaseDAO ?? {}) as any,
    profileDAO: (overrides.profileDAO ?? {}) as any,
    paymentProcessorDAO: (overrides.paymentProcessorDAO ?? {}) as any,
    paymentGatewayService: (overrides.paymentGatewayService ?? {}) as any,
    paystackService: (overrides.paystackService ?? {}) as any,
    paymentService: {} as any,
    userDAO: {} as any,
    clientDAO: {} as any,
    queueFactory: { getQueue: jest.fn() } as any,
    tokenService: {} as any,
    authCache: {} as any,
    userCache: { invalidateUserDetail: jest.fn().mockResolvedValue(undefined) } as any,
    vendorService: {} as any,
    subscriptionService: {} as any,
    emitterService: { emit: jest.fn(), on: jest.fn() } as any,
    twilioService: {} as any,
    featureFlagService: { isEnabled: jest.fn().mockReturnValue(false) } as any,
    webAuthnService: {} as any,
    subscriptionDAO: {} as any,
  });

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — non-tenant role
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — non-tenant role', () => {
  afterEach(() => jest.clearAllMocks());

  it('throws BadRequestError when currentuser.client.role is not tenant', async () => {
    const service = makeService();
    const user = makeTenantUser({ role: 'staff' as any });

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      BadRequestError
    );
  });

  it('throws BadRequestError with correct message for non-tenant role', async () => {
    const service = makeService();
    const user = makeTenantUser({ role: 'admin' as any });

    await expect(
      service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /tenantOnlyPaymentSetup|Only tenants can set up a payment method/
      ),
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — no active lease
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — no active lease', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('returns requiresSetup: false with reason no_active_lease when lease is null', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(null);

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: { requiresSetup: false, reason: 'no_active_lease' },
    });
  });

  it('calls leaseDAO.getActiveLeaseByTenant with cuid and currentuser.sub', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(null);

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(leaseDAO.getActiveLeaseByTenant).toHaveBeenCalledWith(CUID, TENANT_SUB);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — non-electronic payment method
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — non-electronic payment method', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('returns requiresSetup: false with paymentMethod check for check payment method', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('check'));

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: { requiresSetup: false, paymentMethod: 'check' },
    });
  });

  it('returns requiresSetup: false with paymentMethod cash for cash payment method', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('cash'));

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: { requiresSetup: false, paymentMethod: 'cash' },
    });
  });

  it('returns requiresSetup: false with paymentMethod unspecified when acceptedPaymentMethod is undefined', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease(undefined));

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: { requiresSetup: false, paymentMethod: 'unspecified' },
    });
  });

  it('returns requiresSetup: false with paymentMethod unspecified when acceptedPaymentMethod is null', async () => {
    leaseDAO.getActiveLeaseByTenant.mockReturnValue(
      Promise.resolve({ _id: new Types.ObjectId(), fees: { acceptedPaymentMethod: null } })
    );

    const service = makeService({ leaseDAO });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: { requiresSetup: false, paymentMethod: 'unspecified' },
    });
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — electronic lease / processor not found
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — electronic lease, processor not found', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };
  let paymentProcessorDAO: { findClientProcessor: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
    paymentProcessorDAO = { findClientProcessor: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('throws NotFoundError when paymentProcessorDAO.findClientProcessor returns null', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    const service = makeService({ leaseDAO, paymentProcessorDAO });
    const user = makeTenantUser();

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      NotFoundError
    );
  });

  it('throws NotFoundError with correct message when processor not found', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    const service = makeService({ leaseDAO, paymentProcessorDAO });
    const user = makeTenantUser();

    await expect(
      service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)
    ).rejects.toMatchObject({
      message: expect.stringMatching(
        /operationFailedContact|Client payment processor not configured/
      ),
    });
  });

  it('calls paymentProcessorDAO.findClientProcessor with correct filter', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(null);

    const service = makeService({ leaseDAO, paymentProcessorDAO });
    const user = makeTenantUser();

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      NotFoundError
    );

    expect(paymentProcessorDAO.findClientProcessor).toHaveBeenCalledWith(CUID);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — electronic lease / profile not found
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — electronic lease, profile not found', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };
  let paymentProcessorDAO: { findClientProcessor: jest.Mock };
  let profileDAO: { findFirst: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
    paymentProcessorDAO = { findClientProcessor: jest.fn() };
    profileDAO = { findFirst: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('throws NotFoundError when profileDAO.findFirst returns null', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(null);

    const service = makeService({ leaseDAO, paymentProcessorDAO, profileDAO });
    const user = makeTenantUser();

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      NotFoundError
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — electronic lease / existing customer
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — electronic lease, existing customer', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };
  let paymentProcessorDAO: { findClientProcessor: jest.Mock };
  let profileDAO: { findFirst: jest.Mock };
  let paymentGatewayService: { createCustomer: jest.Mock; createSetupCheckoutSession: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
    paymentProcessorDAO = { findClientProcessor: jest.fn() };
    profileDAO = { findFirst: jest.fn() };
    paymentGatewayService = { createCustomer: jest.fn(), createSetupCheckoutSession: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('uses existing customerId from tenantProfile map without calling createCustomer', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(paymentGatewayService.createCustomer).not.toHaveBeenCalled();
  });

  it('calls createSetupCheckoutSession with STRIPE provider, existing customerId, returnUrl, and cancelUrl', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(paymentGatewayService.createSetupCheckoutSession).toHaveBeenCalledWith(
      IPaymentGatewayProvider.STRIPE,
      expect.objectContaining({
        customerId: EXISTING_CUSTOMER_ID,
        successUrl: RETURN_URL,
        cancelUrl: CANCEL_URL,
      })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — electronic lease / new customer creation
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — electronic lease, new customer creation', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };
  let paymentProcessorDAO: { findClientProcessor: jest.Mock };
  let profileDAO: { findFirst: jest.Mock; updateById: jest.Mock };
  let paymentGatewayService: { createCustomer: jest.Mock; createSetupCheckoutSession: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
    paymentProcessorDAO = { findClientProcessor: jest.fn() };
    profileDAO = { findFirst: jest.fn(), updateById: jest.fn() };
    paymentGatewayService = { createCustomer: jest.fn(), createSetupCheckoutSession: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('calls createCustomer with correct arguments when customer is not in map', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile());
    paymentGatewayService.createCustomer.mockReturnValue(
      Promise.resolve({ success: true, data: { customerId: NEW_CUSTOMER_ID } })
    );
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );
    profileDAO.updateById.mockResolvedValue({});

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(paymentGatewayService.createCustomer).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: IPaymentGatewayProvider.STRIPE,
        email: user.email,
      })
    );
  });

  it('saves new customerId via profileDAO.updateById after customer creation', async () => {
    const profile = makeProfile();
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(profile);
    paymentGatewayService.createCustomer.mockReturnValue(
      Promise.resolve({ success: true, data: { customerId: NEW_CUSTOMER_ID } })
    );
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );
    profileDAO.updateById.mockResolvedValue({});

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(profileDAO.updateById).toHaveBeenCalledWith(profile._id.toString(), {
      $set: { ['tenantInfo.paymentGatewayCustomers.platform']: NEW_CUSTOMER_ID },
    });
  });

  it('throws BadRequestError when createCustomer returns success: false', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile());
    paymentGatewayService.createCustomer.mockReturnValue(
      Promise.resolve({ success: false, data: null })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      BadRequestError
    );
  });

  it('throws BadRequestError with correct message when createCustomer fails', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile());
    paymentGatewayService.createCustomer.mockReturnValue(
      Promise.resolve({ success: false, data: null })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await expect(
      service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)
    ).rejects.toMatchObject({
      message: expect.stringMatching(/operationFailed|Failed to create payment customer/),
    });
  });

  it('calls createSetupCheckoutSession with new customerId after customer creation', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile());
    paymentGatewayService.createCustomer.mockReturnValue(
      Promise.resolve({ success: true, data: { customerId: NEW_CUSTOMER_ID } })
    );
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );
    profileDAO.updateById.mockResolvedValue({});

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(paymentGatewayService.createSetupCheckoutSession).toHaveBeenCalledWith(
      IPaymentGatewayProvider.STRIPE,
      expect.objectContaining({
        customerId: NEW_CUSTOMER_ID,
        successUrl: RETURN_URL,
        cancelUrl: CANCEL_URL,
      })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// setupPaymentIntent — checkout session
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService.setupPaymentIntent — checkout session', () => {
  let leaseDAO: { getActiveLeaseByTenant: jest.Mock };
  let paymentProcessorDAO: { findClientProcessor: jest.Mock };
  let profileDAO: { findFirst: jest.Mock; updateById: jest.Mock };
  let paymentGatewayService: { createCustomer: jest.Mock; createSetupCheckoutSession: jest.Mock };

  beforeEach(() => {
    leaseDAO = { getActiveLeaseByTenant: jest.fn() };
    paymentProcessorDAO = { findClientProcessor: jest.fn() };
    profileDAO = { findFirst: jest.fn(), updateById: jest.fn() };
    paymentGatewayService = { createCustomer: jest.fn(), createSetupCheckoutSession: jest.fn() };
  });

  afterEach(() => jest.clearAllMocks());

  it('throws BadRequestError when createSetupCheckoutSession returns success: false', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: false, data: null })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await expect(service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)).rejects.toThrow(
      BadRequestError
    );
  });

  it('throws BadRequestError with correct message when createSetupCheckoutSession fails', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: false, data: null })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    await expect(
      service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL)
    ).rejects.toMatchObject({
      message: expect.stringMatching(/operationFailed|Failed to create payment setup session/),
    });
  });

  it('returns requiresSetup: true with url and paymentMethod on success', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result).toEqual({
      success: true,
      data: {
        requiresSetup: true,
        url: CHECKOUT_URL,
        paymentMethod: 'auto-debit',
      },
    });
  });

  it('verifies url comes from sessionResult.data.url', async () => {
    const specificUrl = 'https://checkout.stripe.com/c/pay/cs_specific_xyz';
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: specificUrl } })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result.data.url).toBe(specificUrl);
  });

  it('returns correct paymentMethod in success response for mobile_payment', async () => {
    leaseDAO.getActiveLeaseByTenant.mockResolvedValue(makeLease('auto-debit'));
    paymentProcessorDAO.findClientProcessor.mockResolvedValue(makeProcessor());
    profileDAO.findFirst.mockResolvedValue(makeProfile(EXISTING_CUSTOMER_ID));
    paymentGatewayService.createSetupCheckoutSession.mockReturnValue(
      Promise.resolve({ success: true, data: { url: CHECKOUT_URL } })
    );

    const service = makeService({
      leaseDAO,
      paymentProcessorDAO,
      profileDAO,
      paymentGatewayService,
    });
    const user = makeTenantUser();

    const result = await service.setupPaymentIntent(CUID, user, RETURN_URL, CANCEL_URL);

    expect(result.data.paymentMethod).toBe('auto-debit');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Paystack accounts: the card is saved on the first card payment
// ═════════════════════════════════════════════════════════════════════════════

describe('AuthService — Paystack accounts', () => {
  const PAYSTACK_PROCESSOR = { accountId: 'ACCT_landlord1', provider: 'paystack' };

  it('needs no setup step: the card is saved when the tenant first pays by card', async () => {
    const paymentGatewayService = {
      createCustomer: jest.fn(),
      createSetupCheckoutSession: jest.fn(),
    };
    const service = makeService({
      leaseDAO: { getActiveLeaseByTenant: jest.fn().mockResolvedValue(makeLease('auto-debit')) },
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(PAYSTACK_PROCESSOR) },
      paymentGatewayService,
    });

    const result = await service.setupPaymentIntent(CUID, makeTenantUser(), RETURN_URL, CANCEL_URL);

    expect(result.data).toEqual({
      requiresSetup: false,
      reason: 'card_saved_on_first_payment',
      paymentMethod: 'auto-debit',
    });
    expect(paymentGatewayService.createCustomer).not.toHaveBeenCalled();
    expect(paymentGatewayService.createSetupCheckoutSession).not.toHaveBeenCalled();
  });

  it('shows the saved card as brand and last 4 only, never the authorization code', async () => {
    const profileDAO = {
      findFirst: jest.fn().mockResolvedValue({
        tenantInfo: {
          paystackCards: new Map([
            [
              'ACCT_landlord1',
              {
                authorizationCode: 'AUTH_8dfhjjdt',
                email: 'tenant@example.com',
                brand: 'visa',
                last4: '4081',
              },
            ],
          ]),
        },
      }),
    };
    const service = makeService({
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(PAYSTACK_PROCESSOR) },
      profileDAO,
    });

    const result = await service.getPaymentMethod(CUID, makeTenantUser());

    expect(profileDAO.findFirst).toHaveBeenCalledWith(
      { user: new Types.ObjectId(TENANT_SUB) },
      { select: '+tenantInfo.paystackCards' }
    );
    expect(result.data).toEqual({
      hasPaymentMethod: true,
      provider: 'paystack',
      card: { hasCard: true, brand: 'visa', last4: '4081' },
    });
    expect(JSON.stringify(result)).not.toContain('AUTH_');
    expect(JSON.stringify(result)).not.toContain('ACCT_');
  });

  it('reports no card when the tenant has not paid by card yet', async () => {
    const service = makeService({
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(PAYSTACK_PROCESSOR) },
      profileDAO: { findFirst: jest.fn().mockResolvedValue({ tenantInfo: {} }) },
    });

    const result = await service.getPaymentMethod(CUID, makeTenantUser());

    expect(result.data).toEqual({
      hasPaymentMethod: false,
      provider: 'paystack',
      card: { hasCard: false },
    });
  });

  it("names the account's provider even before its payout account is set up", async () => {
    const getProviderForClient = jest.fn().mockResolvedValue('paystack');
    const service = makeService({
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(null) },
      paymentGatewayService: { getProviderForClient },
    });

    const result = await service.getPaymentMethod(CUID, makeTenantUser());

    expect(getProviderForClient).toHaveBeenCalledWith(CUID, { processor: null });
    expect(result.data).toEqual({
      hasPaymentMethod: false,
      provider: 'paystack',
      card: { hasCard: false },
    });
  });
});

describe('AuthService.removePaymentMethod — Paystack saved card', () => {
  const PAYSTACK_PROCESSOR = { accountId: 'ACCT_landlord1', provider: 'paystack' };
  const savedCardProfile = () => ({
    tenantInfo: {
      paystackCards: new Map([
        ['ACCT_landlord1', { authorizationCode: 'AUTH_8dfhjjdt', brand: 'visa', last4: '4081' }],
      ]),
    },
  });

  const makeRemoval = (
    profile: Record<string, unknown> | null,
    deactivateAuthorization = jest.fn().mockResolvedValue(undefined)
  ) => {
    const profileDAO = {
      findFirst: jest.fn().mockResolvedValue(profile),
      update: jest.fn().mockResolvedValue({}),
    };
    const service = makeService({
      paymentProcessorDAO: { findClientProcessor: jest.fn().mockResolvedValue(PAYSTACK_PROCESSOR) },
      paystackService: { deactivateAuthorization },
      profileDAO,
    });
    return { service, profileDAO, deactivateAuthorization };
  };

  it('deactivates the card at Paystack and removes it from the profile', async () => {
    const { service, profileDAO, deactivateAuthorization } = makeRemoval(savedCardProfile());

    await expect(service.removePaymentMethod(CUID, makeTenantUser())).resolves.toEqual({
      success: true,
      data: null,
    });

    expect(profileDAO.findFirst).toHaveBeenCalledWith(
      { user: new Types.ObjectId(TENANT_SUB) },
      { select: '+tenantInfo.paystackCards' }
    );
    expect(deactivateAuthorization).toHaveBeenCalledWith('AUTH_8dfhjjdt');
    expect(profileDAO.update).toHaveBeenCalledWith(
      { user: new Types.ObjectId(TENANT_SUB) },
      { $unset: { 'tenantInfo.paystackCards.ACCT_landlord1': '' } }
    );
  });

  it('still removes the card when Paystack cannot be reached', async () => {
    const { service, profileDAO } = makeRemoval(
      savedCardProfile(),
      jest.fn().mockRejectedValue(new Error('Paystack down'))
    );

    await expect(service.removePaymentMethod(CUID, makeTenantUser())).resolves.toMatchObject({
      success: true,
    });
    expect(profileDAO.update).toHaveBeenCalled();
  });

  it('reports no card on file when the tenant has none saved', async () => {
    const { service, profileDAO, deactivateAuthorization } = makeRemoval({ tenantInfo: {} });

    await expect(service.removePaymentMethod(CUID, makeTenantUser())).rejects.toThrow(
      NotFoundError
    );
    expect(deactivateAuthorization).not.toHaveBeenCalled();
    expect(profileDAO.update).not.toHaveBeenCalled();
  });
});
