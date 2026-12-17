import { Types } from 'mongoose';
import { faker } from '@faker-js/faker';
import { UserService } from '@services/user/user.service';
import { beforeAll, describe, expect, it } from '@jest/globals';
import { PropertyUnit, Subscription, Property, Profile, Client, User } from '@models/index';
import {
  PropertyUnitDAO,
  SubscriptionDAO,
  PropertyDAO,
  ProfileDAO,
  ClientDAO,
  UserDAO,
} from '@dao/index';

import {
  setupAllExternalMocks,
  createTestProperty,
  createTestProfile,
  createTestClient,
  createTestUser,
} from '../../helpers';

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);

const setupService = () => {
  const userDAO = new UserDAO({ userModel: User });
  const propertyUnitDAO = new PropertyUnitDAO({ propertyUnitModel: PropertyUnit });
  return new UserService({
    userDAO,
    clientDAO: new ClientDAO({ clientModel: Client, userModel: User }),
    profileDAO: new ProfileDAO({ profileModel: Profile }),
    propertyDAO: new PropertyDAO({ propertyModel: Property, propertyUnitDAO }),
    subscriptionDAO: new SubscriptionDAO(),
    propertyUnitDAO,
    userCache: {} as any,
    permissionService: {} as any,
    vendorService: {} as any,
    leaseDAO: {} as any,
    paymentDAO: {} as any,
    inspectionDAO: {} as any,
    paymentProcessorDAO: {} as any,
    maintenanceRequestDAO: {} as any,
    emitterService: { on: jest.fn(), emit: jest.fn(), off: jest.fn() } as any,
    queueFactory: { getQueue: jest.fn() } as any,
  } as any);
};

/** A self-service signup: the account owner, their client, profile and subscription. */
const createSignup = async (opts: { ageInDays: number; activated?: boolean }) => {
  const client = await createTestClient();
  const owner = await createTestUser(client.cuid, {
    email: `signup-${faker.string.alphanumeric(10)}@test.com`,
    isActive: !!opts.activated,
  });
  const subscriptionId = new Types.ObjectId();
  await Subscription.collection.insertOne({
    _id: subscriptionId,
    suid: `suid-${faker.string.alphanumeric(10)}`,
    cuid: client.cuid,
    client: client._id,
    planName: 'essential',
  });
  await Client.updateOne(
    { _id: client._id },
    { $set: { accountAdmin: owner._id, subscription: subscriptionId } }
  );
  await createTestProfile(owner._id, client._id);
  await User.collection.updateOne(
    { _id: owner._id },
    {
      $set: {
        createdAt: daysAgo(opts.ageInDays),
        ...(opts.activated && {
          consent: { acceptedOn: daysAgo(opts.ageInDays), acceptedBy: 'x' },
        }),
      },
    }
  );
  return { client, owner, subscriptionId };
};

const stillExists = async ({
  client,
  owner,
  subscriptionId,
}: Awaited<ReturnType<typeof createSignup>>) => ({
  user: !!(await User.exists({ _id: owner._id })),
  client: !!(await Client.exists({ _id: client._id })),
  profile: !!(await Profile.exists({ user: owner._id })),
  subscription: !!(await Subscription.exists({ _id: subscriptionId })),
});

describe('UserService — removing signups that were never activated', () => {
  let runCleanup: () => Promise<void>;

  beforeAll(() => {
    setupAllExternalMocks();
    const job = setupService()
      .getCronJobs()
      .find((cronJob) => cronJob.name === 'user:delete-unactivated-signups');
    runCleanup = job!.handler as () => Promise<void>;
  });

  it('removes a signup left unactivated for over 7 days, with its client, profile and plan', async () => {
    const stale = await createSignup({ ageInDays: 8 });

    await runCleanup();

    expect(await stillExists(stale)).toEqual({
      user: false,
      client: false,
      profile: false,
      subscription: false,
    });
  });

  it('keeps a recent signup that still has time to activate', async () => {
    const recent = await createSignup({ ageInDays: 2 });

    await runCleanup();

    expect((await stillExists(recent)).user).toBe(true);
  });

  it('never touches an account that was activated', async () => {
    const activated = await createSignup({ ageInDays: 30, activated: true });

    await runCleanup();

    expect(await stillExists(activated)).toEqual({
      user: true,
      client: true,
      profile: true,
      subscription: true,
    });
  });

  it('keeps an unactivated signup whose account somehow has properties', async () => {
    const withData = await createSignup({ ageInDays: 30 });
    await createTestProperty(withData.client.cuid, withData.client._id);

    await runCleanup();

    expect((await stillExists(withData)).user).toBe(true);
  });
});
