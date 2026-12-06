/**
 * AuthService — signup event emission tests
 *
 * Verifies that USER_SIGNUP_INITIATED is emitted after a successful
 * signup so downstream workflows (analytics, onboarding) can trigger.
 */
import { Types } from 'mongoose';

jest.mock('@di/index', () => ({ container: {} }));

import { ISignupData } from '@interfaces/user.interface';
import { AuthService } from '@services/auth/auth.service';
import { EventTypes } from '@interfaces/events.interface';

const USER_ID = new Types.ObjectId();
const CLIENT_ID = new Types.ObjectId();
const SUBSCRIPTION_ID = new Types.ObjectId();
const TEST_EMAIL = 'signup-test@example.com';

const makeSignupData = (overrides: Record<string, any> = {}): ISignupData => ({
  email: TEST_EMAIL,
  password: 'Test_Fixture_Not_Real!1', // nosec — test fixture only
  firstName: 'Test',
  lastName: 'User',
  displayName: 'Test User',
  location: 'Toronto, Ontario, Canada',
  phoneNumber: '+14165551234',
  lang: 'en',
  timeZone: 'America/Toronto',
  termsAccepted: true,
  accountType: {
    category: 'individual',
    planName: 'essential',
    planId: 'price_essential',
    lookUpKey: 'essential_monthly',
    billingInterval: 'monthly',
    totalMonthlyPrice: 0,
    isEnterpriseAccount: false,
  },
  ...overrides,
});

const makeMocks = () => {
  const userDAO = {
    startSession: jest.fn().mockReturnValue(Promise.resolve({ endSession: jest.fn() })),
    withTransaction: jest.fn().mockImplementation(async (_session: any, fn: any) => fn(_session)),
    isEmailTaken: jest.fn().mockReturnValue(Promise.resolve(false)),
    insert: jest.fn().mockReturnValue(
      Promise.resolve({
        _id: USER_ID,
        email: TEST_EMAIL,
        activationToken: 'mock-token',
      })
    ),
  } as any;

  const clientDAO = {
    insert: jest.fn().mockReturnValue(
      Promise.resolve({
        _id: CLIENT_ID,
        cuid: 'MOCK_CUID',
      })
    ),
  } as any;

  const profileDAO = {
    createUserProfile: jest.fn().mockReturnValue(
      Promise.resolve({
        fullname: 'Test User',
      })
    ),
  } as any;

  const subscriptionService = {
    createSubscription: jest.fn().mockReturnValue(
      Promise.resolve({
        success: true,
        data: { _id: SUBSCRIPTION_ID },
      })
    ),
  } as any;

  const emitterService = {
    emit: jest.fn(),
    on: jest.fn(),
  } as any;

  const queueFactory = {
    getQueue: jest.fn().mockReturnValue({
      addToEmailQueue: jest.fn(),
    }),
  } as any;

  return {
    userDAO,
    clientDAO,
    profileDAO,
    subscriptionService,
    emitterService,
    queueFactory,
  };
};

const makeService = (mocks: ReturnType<typeof makeMocks>, { paystackEnabled = false } = {}) =>
  new AuthService({
    ...mocks,
    tokenService: {} as any,
    authCache: {} as any,
    userCache: {} as any,
    vendorService: {} as any,
    leaseDAO: {} as any,
    paymentProcessorDAO: {} as any,
    paymentGatewayService: {} as any,
    paymentService: {} as any,
    twilioService: {} as any,
    featureFlagService: { isEnabled: jest.fn().mockReturnValue(paystackEnabled) } as any,
  } as any);

describe('AuthService — USER_SIGNUP_INITIATED event emission', () => {
  afterEach(() => jest.clearAllMocks());

  it('should emit USER_SIGNUP_INITIATED after successful signup', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks);

    await service.signup(makeSignupData());

    expect(mocks.emitterService.emit).toHaveBeenCalledWith(
      EventTypes.USER_SIGNUP_INITIATED,
      expect.objectContaining({
        subscriptionId: SUBSCRIPTION_ID.toString(),
        billingInterval: 'monthly',
        planLookUpKey: 'essential_monthly',
        planName: 'essential',
        planId: 'price_essential',
        clientId: CLIENT_ID.toString(),
        cuid: expect.any(String),
        email: TEST_EMAIL,
      })
    );

    // userId is generated internally by signup(), verify it's present
    const emittedPayload = mocks.emitterService.emit.mock.calls[0][1];
    expect(emittedPayload.userId).toBeDefined();
    expect(typeof emittedPayload.userId).toBe('string');
  });

  it('should create the subscription with the lookUpKey the signup form sends', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks);

    await service.signup(makeSignupData());

    expect(mocks.subscriptionService.createSubscription).toHaveBeenCalledWith(
      CLIENT_ID.toString(),
      expect.objectContaining({ planLookUpKey: 'essential_monthly' }),
      expect.anything()
    );
  });

  it('should NOT emit event when subscription creation fails', async () => {
    const mocks = makeMocks();
    mocks.subscriptionService.createSubscription.mockReturnValue(
      Promise.resolve({ success: false, message: 'Plan error' })
    );
    const service = makeService(mocks);

    await expect(service.signup(makeSignupData())).rejects.toThrow();
    expect(mocks.emitterService.emit).not.toHaveBeenCalledWith(
      EventTypes.USER_SIGNUP_INITIATED,
      expect.anything()
    );
  });

  it('should set profile policies from termsAccepted during signup', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks);

    await service.signup(makeSignupData({ termsAccepted: true }));

    expect(mocks.profileDAO.createUserProfile).toHaveBeenCalledWith(
      expect.any(Types.ObjectId),
      expect.objectContaining({
        policies: expect.objectContaining({
          tos: expect.objectContaining({ accepted: true, acceptedOn: expect.any(Date) }),
          privacy: expect.objectContaining({ accepted: true, acceptedOn: expect.any(Date) }),
          marketing: expect.objectContaining({ accepted: false }),
        }),
        settings: expect.objectContaining({
          gdprSettings: expect.objectContaining({
            dataProcessingConsent: true,
          }),
        }),
      }),
      expect.anything()
    );
  });

  it('should set client dataProcessingConsent from termsAccepted during signup', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks);

    await service.signup(makeSignupData({ termsAccepted: true }));

    expect(mocks.clientDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        dataProcessingConsent: true,
      }),
      expect.anything()
    );
  });

  it('should set defaultCurrency from location during signup', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks);

    await service.signup(makeSignupData({ location: 'Toronto, Canada' }));

    expect(mocks.clientDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        settings: expect.objectContaining({
          defaultCurrency: 'CAD',
        }),
      }),
      expect.anything()
    );
  });

  it('should NOT emit event when user already exists', async () => {
    const mocks = makeMocks();
    mocks.userDAO.isEmailTaken.mockReturnValue(Promise.resolve(true));
    const service = makeService(mocks);

    await expect(service.signup(makeSignupData())).rejects.toThrow();
    expect(mocks.emitterService.emit).not.toHaveBeenCalledWith(
      EventTypes.USER_SIGNUP_INITIATED,
      expect.anything()
    );
  });
});

describe('AuthService — signup country (Paystack for Nigeria)', () => {
  afterEach(() => jest.clearAllMocks());

  const nigerianSignup = () => makeSignupData({ location: 'Lekki, Lagos, Nigeria' });

  it('blocks a Nigerian signup while the Paystack switch is off', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks, { paystackEnabled: false });

    await expect(service.signup(nigerianSignup())).rejects.toThrow();
    expect(mocks.clientDAO.insert).not.toHaveBeenCalled();
  });

  it('allows a Nigerian signup when the Paystack switch is on, with a naira account', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks, { paystackEnabled: true });

    await service.signup(nigerianSignup());

    expect(mocks.clientDAO.insert).toHaveBeenCalledWith(
      expect.objectContaining({ settings: expect.objectContaining({ defaultCurrency: 'NGN' }) }),
      expect.anything()
    );
  });

  it('creates the Nigerian account subscription the same way as any other (billed on Stripe)', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks, { paystackEnabled: true });

    await service.signup(nigerianSignup());

    const [, subscriptionData] = mocks.subscriptionService.createSubscription.mock.calls[0];
    expect(subscriptionData).toEqual(
      expect.objectContaining({ planLookUpKey: 'essential_monthly', planName: 'essential' })
    );
    expect(JSON.stringify(subscriptionData)).not.toMatch(/paystack/i);
  });

  it('still blocks countries neither provider supports, even with the switch on', async () => {
    const mocks = makeMocks();
    const service = makeService(mocks, { paystackEnabled: true });

    await expect(service.signup(makeSignupData({ location: 'Accra, Ghana' }))).rejects.toThrow();
  });

  it.each(['London', 'Lagos', 'Toronto'])(
    'asks for the country when only a city is given (%s exists in several countries)',
    async (location) => {
      const mocks = makeMocks();
      const service = makeService(mocks, { paystackEnabled: true });

      await expect(service.signup(makeSignupData({ location }))).rejects.toThrow(
        expect.objectContaining({ message: expect.stringContaining('signupCountryRequired') })
      );
      expect(mocks.clientDAO.insert).not.toHaveBeenCalled();
    }
  );

  it('lists Nigeria as a signup country only while the Paystack switch is on', () => {
    const off = makeService(makeMocks(), { paystackEnabled: false }).getSignupCountries();
    const on = makeService(makeMocks(), { paystackEnabled: true }).getSignupCountries();

    expect(off.data.countries).toContain('CA');
    expect(off.data.countries).not.toContain('NG');
    expect(on.data.countries).toContain('NG');
    expect(on.data.countries).not.toContain('GH');
  });
});
