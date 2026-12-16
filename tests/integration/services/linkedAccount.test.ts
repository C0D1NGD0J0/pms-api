import { Types } from 'mongoose';
import { clearTestDatabase } from '@tests/helpers';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { AuthService } from '@services/auth/auth.service';
import { ProfileDAO, ClientDAO, UserDAO } from '@dao/index';
import { IUserRole } from '@shared/constants/roles.constants';
import { Subscription, Profile, Client, User } from '@models/index';

/**
 * Linked accounts against real collections: one owner adds a second account in the other
 * market. It shares the first account's subscription (plan, entitlements and limits) and gets
 * its own currency, while payouts stay per account.
 */
describe('AuthService — linked second account (integration)', () => {
  const CA_CUID = 'LINK_CA';
  let ownerId: Types.ObjectId;
  let subscriptionId: Types.ObjectId;
  let authService: AuthService;
  let clientDAO: ClientDAO;
  let subscriptionDAO: SubscriptionDAO;
  let profileDAO: ProfileDAO;

  const insertSubscription = (overrides: Record<string, unknown> = {}) =>
    Subscription.collection.insertOne({
      cuid: CA_CUID,
      client: new Types.ObjectId(),
      planName: 'growth',
      status: 'active',
      resourceTracker: { propertyCount: 3, unitCount: 0, seatCount: 1 },
      manualRecords: { countThisPeriod: 0 },
      ...overrides,
    });

  beforeEach(async () => {
    await clearTestDatabase();
    ownerId = new Types.ObjectId();

    const client = await Client.collection.insertOne({
      cuid: CA_CUID,
      displayName: 'Toronto Homes',
      accountAdmin: ownerId,
      accountType: { category: 'individual', isEnterpriseAccount: false },
      settings: { defaultCurrency: 'CAD' },
      dataProcessingConsent: true,
    });
    subscriptionId = (await insertSubscription({ client: client.insertedId })).insertedId;

    await User.collection.insertOne({
      _id: ownerId,
      uid: 'OWNER-UID',
      email: 'owner@example.com',
      activecuid: CA_CUID,
      isActive: true,
      deletedAt: null,
      cuids: [
        {
          cuid: CA_CUID,
          isConnected: true,
          roles: [IUserRole.SUPER_ADMIN],
          primaryRole: IUserRole.SUPER_ADMIN,
          clientDisplayName: 'Toronto Homes',
        },
      ],
    });
    await Profile.collection.insertOne({
      user: ownerId,
      puid: 'OWNER-PUID',
      personalInfo: { firstName: 'Ada', lastName: 'Obi', displayName: 'Ada Obi' },
      settings: { lang: 'en' },
    });

    clientDAO = new ClientDAO({ clientModel: Client, userModel: User });
    subscriptionDAO = new SubscriptionDAO();
    profileDAO = new ProfileDAO({ profileModel: Profile });
    authService = new AuthService({
      userDAO: new UserDAO({ userModel: User }),
      clientDAO,
      subscriptionDAO,
      profileDAO,
      featureFlagService: { isEnabled: jest.fn().mockReturnValue(true) },
      webAuthnService: {},
      queueFactory: {},
      tokenService: {},
      authCache: {},
      userCache: {},
      vendorService: {},
      subscriptionService: {},
      emitterService: { on: jest.fn(), emit: jest.fn() },
      leaseDAO: {},
      paymentProcessorDAO: {},
      paymentGatewayService: {},
      paymentService: {},
      twilioService: {},
    } as any);
  });

  const addLagosAccount = () =>
    authService.addLinkedAccount(ownerId.toString(), CA_CUID, {
      displayName: 'Lagos Homes',
      location: 'Lekki, Lagos, Nigeria',
    });

  it('creates a naira account that shares the first account’s subscription', async () => {
    const { data } = await addLagosAccount();

    const linked = await Client.findOne({ cuid: data.cuid }).lean();
    expect(linked).toMatchObject({
      accountAdmin: ownerId,
      displayName: 'Lagos Homes',
      settings: expect.objectContaining({ defaultCurrency: 'NGN' }),
      subscription: subscriptionId,
    });
    expect(await Subscription.countDocuments()).toBe(1);

    const owner = await User.findById(ownerId).lean();
    expect(owner?.cuids).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cuid: data.cuid,
          isConnected: true,
          roles: [IUserRole.SUPER_ADMIN],
          clientDisplayName: 'Lagos Homes',
        }),
      ])
    );

    // Every lookup by the linked account reads the shared plan
    const shared = await subscriptionDAO.findFirst({ cuid: data.cuid });
    expect(shared?._id).toEqual(subscriptionId);
    expect(shared?.planName).toBe('growth');
  });

  it('shows the shared plan on the linked account’s current user', async () => {
    const { data } = await addLagosAccount();

    const currentuser = await profileDAO.generateCurrentUserInfo(ownerId.toString(), data.cuid);

    expect(currentuser?.client.cuid).toBe(data.cuid);
    expect(currentuser?.subscription?.plan?.name).toBe('growth');
  });

  it('counts usage in the linked account toward the one shared plan', async () => {
    const { data } = await addLagosAccount();
    const linked = await Client.findOne({ cuid: data.cuid }).lean();

    await subscriptionDAO.updateResourceCount('property', linked!._id, 1, 10);
    await subscriptionDAO.incrementUsageCounter(data.cuid, 'manualRecords.countThisPeriod');

    const subscription = await Subscription.findById(subscriptionId).lean();
    expect(subscription?.resourceTracker?.propertyCount).toBe(4);
    expect(subscription?.manualRecords?.countThisPeriod).toBe(1);
  });

  it('stops the linked account at the shared limit', async () => {
    const { data } = await addLagosAccount();
    const linked = await Client.findOne({ cuid: data.cuid }).lean();

    const result = await subscriptionDAO.updateResourceCount('property', linked!._id, 1, 3);

    expect(result).toBeNull();
    expect(
      (await Subscription.findById(subscriptionId).lean())?.resourceTracker?.propertyCount
    ).toBe(3);
  });

  it('allows only one linked account per owner', async () => {
    await addLagosAccount();

    await expect(addLagosAccount()).rejects.toMatchObject({ statusCode: 400 });
    expect(await Client.countDocuments({ accountAdmin: ownerId })).toBe(2);
  });

  it('refuses a linked account in the same market', async () => {
    await expect(
      authService.addLinkedAccount(ownerId.toString(), CA_CUID, {
        displayName: 'Vancouver Homes',
        location: 'Vancouver, Canada',
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('asks for the country when only a city is given', async () => {
    await expect(
      authService.addLinkedAccount(ownerId.toString(), CA_CUID, {
        // The old lookup accepted a bare "Lagos" (it also exists in Portugal)
        displayName: 'Lagos Homes',
        location: 'Lagos',
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(await Client.countDocuments({ accountAdmin: ownerId })).toBe(1);
  });

  it('refuses owners on the free plan', async () => {
    await Subscription.updateOne({ _id: subscriptionId }, { $set: { planName: 'essential' } });

    await expect(addLagosAccount()).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses anyone but the account owner', async () => {
    await expect(
      authService.addLinkedAccount(new Types.ObjectId().toString(), CA_CUID, {
        displayName: 'Lagos Homes',
        location: 'Lekki, Lagos, Nigeria',
      })
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('marks only the first account as having a linked account', async () => {
    const { data } = await addLagosAccount();

    const first = await Client.findOne({ cuid: CA_CUID }).lean();
    const linked = await Client.findOne({ cuid: data.cuid }).lean();
    expect(await clientDAO.hasLinkedAccount(first as any)).toBe(true);
    expect(await clientDAO.hasLinkedAccount(linked as any)).toBe(false);
  });
});
