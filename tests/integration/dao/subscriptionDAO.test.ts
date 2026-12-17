import { Types } from 'mongoose';
import { clearTestDatabase } from '@tests/helpers';
import { Subscription, Client } from '@models/index';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { IPaymentGatewayProvider, ISubscriptionStatus } from '@interfaces/subscription.interface';

describe('SubscriptionDAO - updateResourceCount', () => {
  let subscriptionDAO: SubscriptionDAO;
  let testClientId: Types.ObjectId;

  beforeAll(async () => {
    subscriptionDAO = new SubscriptionDAO();
  });
  beforeEach(async () => {
    await clearTestDatabase();
    testClientId = new Types.ObjectId();

    // Create test subscription
    await Subscription.create({
      client: testClientId,
      cuid: 'TEST_CLIENT',
      planName: 'growth',
      status: ISubscriptionStatus.ACTIVE,
      resourceTracker: { propertyCount: 2, unitCount: 5, seatCount: 1 },
      startDate: new Date(),
      billingInterval: 'monthly',
      totalMonthlyPrice: 0,
      billing: {
        provider: IPaymentGatewayProvider.NONE,
        customerId: 'none',
        planId: 'none',
      },
    });
  });

  describe("linked account — uses the owner's first account's subscription", () => {
    let sharedId: Types.ObjectId;
    let linkedClientId: Types.ObjectId;

    beforeEach(async () => {
      sharedId = (await Subscription.findOne({ cuid: 'TEST_CLIENT' }).lean())!
        ._id as Types.ObjectId;
      linkedClientId = (
        await Client.collection.insertOne({
          cuid: 'LINKED_CLIENT',
          displayName: 'Lagos Homes',
          accountAdmin: new Types.ObjectId(),
          settings: { defaultCurrency: 'NGN' },
          subscription: sharedId,
        })
      ).insertedId;
    });

    it('finds the shared subscription by the linked account', async () => {
      const found = await subscriptionDAO.findFirst({ cuid: 'LINKED_CLIENT' });
      expect(found?._id).toEqual(sharedId);
    });

    it('updates the shared subscription by the linked account', async () => {
      await subscriptionDAO.update({ cuid: 'LINKED_CLIENT' }, { $set: { totalMonthlyPrice: 99 } });
      expect((await Subscription.findById(sharedId).lean())?.totalMonthlyPrice).toBe(99);
    });

    it('counts usage and limits on the shared subscription', async () => {
      await subscriptionDAO.incrementUsageCounter('LINKED_CLIENT', 'manualRecords.countThisPeriod');
      const underLimit = await subscriptionDAO.incrementUsageCounterIfUnder(
        'LINKED_CLIENT',
        'manualRecords.countThisPeriod',
        2
      );
      const atLimit = await subscriptionDAO.incrementUsageCounterIfUnder(
        'LINKED_CLIENT',
        'manualRecords.countThisPeriod',
        2
      );

      expect(underLimit).not.toBeNull();
      expect(atLimit).toBeNull();
      expect((await Subscription.findById(sharedId).lean())?.manualRecords?.countThisPeriod).toBe(
        2
      );
    });

    it('adds resources from the linked account to the shared count', async () => {
      await subscriptionDAO.updateResourceCount('property', linkedClientId, 1, 3);
      expect((await Subscription.findById(sharedId).lean())?.resourceTracker?.propertyCount).toBe(
        3
      );
    });

    it('sets flags and usage fields on the shared subscription', async () => {
      await subscriptionDAO.setFlagIfFalse('LINKED_CLIENT', 'smsUsage.notifiedAt80');
      await subscriptionDAO.setUsageFields(
        { cuid: 'LINKED_CLIENT' },
        { 'reportGenerationUsage.countThisPeriod': 4 }
      );

      const shared = (await Subscription.findById(sharedId).lean()) as any;
      expect(shared.smsUsage?.notifiedAt80).toBe(true);
      expect(shared.reportGenerationUsage?.countThisPeriod).toBe(4);
    });

    it('goes straight to the shared subscription once the link is known', async () => {
      const linkedDAO = new SubscriptionDAO();
      await linkedDAO.findFirst({ cuid: 'LINKED_CLIENT' });
      const clientLookups = jest.spyOn(Client, 'findOne');
      const subscriptionReads = jest.spyOn(Subscription, 'findOne');

      const found = await linkedDAO.findFirst({ cuid: 'LINKED_CLIENT' });

      expect(found?._id).toEqual(sharedId);
      expect(clientLookups).not.toHaveBeenCalled();
      expect(subscriptionReads).toHaveBeenCalledTimes(1);
      clientLookups.mockRestore();
      subscriptionReads.mockRestore();
    });

    it("doesn't look for a link again when an account's own capped counter is full", async () => {
      const ownDAO = new SubscriptionDAO();
      await ownDAO.incrementUsageCounterIfUnder('TEST_CLIENT', 'manualRecords.countThisPeriod', 0);
      const clientLookups = jest.spyOn(Client, 'findOne');

      const atLimit = await ownDAO.incrementUsageCounterIfUnder(
        'TEST_CLIENT',
        'manualRecords.countThisPeriod',
        0
      );

      expect(atLimit).toBeNull();
      expect(clientLookups).not.toHaveBeenCalled();
      clientLookups.mockRestore();
    });

    it('returns nothing for an account with no subscription and no link', async () => {
      expect(await subscriptionDAO.findFirst({ cuid: 'UNKNOWN_CLIENT' })).toBeNull();
    });
  });

  describe('property resource', () => {
    it('should increment property count when below limit', async () => {
      const result = await subscriptionDAO.updateResourceCount('property', testClientId, 1, 3);

      expect(result).not.toBeNull();
      expect(result?.resourceTracker.propertyCount).toBe(3);
    });

    it('should return null when property limit reached', async () => {
      const result = await subscriptionDAO.updateResourceCount('property', testClientId, 1, 2);

      expect(result).toBeNull();

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.propertyCount).toBe(2); // Should remain unchanged
    });

    it('should prevent race condition with concurrent property additions', async () => {
      // Current: 2 properties, Limit: 3 (only 1 more allowed)
      const maxLimit = 3;

      // Simulate 5 concurrent requests
      const promises = Array(5)
        .fill(null)
        .map(() => subscriptionDAO.updateResourceCount('property', testClientId, 1, maxLimit));

      const results = await Promise.all(promises);

      // Only 1 should succeed
      const successCount = results.filter((r) => r !== null).length;
      expect(successCount).toBe(1);

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.propertyCount).toBe(3); // Should be exactly at limit
    });
  });

  describe('propertyUnit resource', () => {
    it('should increment unit count when below limit', async () => {
      const result = await subscriptionDAO.updateResourceCount('propertyUnit', testClientId, 1, 10);

      expect(result).not.toBeNull();
      expect(result?.resourceTracker.unitCount).toBe(6);
    });

    it('should return null when unit limit reached', async () => {
      const result = await subscriptionDAO.updateResourceCount('propertyUnit', testClientId, 1, 5);

      expect(result).toBeNull();

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.unitCount).toBe(5); // Should remain unchanged
    });

    it('should prevent race condition with concurrent unit additions', async () => {
      // Current: 5 units, Limit: 7 (only 2 more allowed)
      const maxLimit = 7;

      // Simulate 10 concurrent requests
      const promises = Array(10)
        .fill(null)
        .map(() => subscriptionDAO.updateResourceCount('propertyUnit', testClientId, 1, maxLimit));

      const results = await Promise.all(promises);

      // Only 2 should succeed
      const successCount = results.filter((r) => r !== null).length;
      expect(successCount).toBe(2);

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.unitCount).toBe(7); // Should be exactly at limit
    });
  });

  describe('unlimited (-1) plan limits', () => {
    it('should increment property count when the plan allows unlimited properties', async () => {
      const result = await subscriptionDAO.updateResourceCount('property', testClientId, 1, -1);

      expect(result).not.toBeNull();
      expect(result?.resourceTracker.propertyCount).toBe(3);
    });

    it('should increment inside a transaction when the limit is unlimited', async () => {
      const session = await subscriptionDAO.startSession();
      try {
        await subscriptionDAO.withTransaction(session, async (txSession) => {
          const result = await subscriptionDAO.updateResourceCount(
            'property',
            testClientId,
            1,
            -1,
            txSession
          );
          expect(result).not.toBeNull();
        });
      } finally {
        await session.endSession();
      }

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.propertyCount).toBe(3);
    });

    it('should increment a usage counter when the quota is unlimited', async () => {
      await Subscription.updateOne(
        { client: testClientId },
        { $set: { 'reportGenerationUsage.countThisPeriod': 500 } }
      );

      const result = await subscriptionDAO.incrementUsageCounterIfUnder(
        'TEST_CLIENT',
        'reportGenerationUsage.countThisPeriod',
        -1
      );

      expect(result).not.toBeNull();
      expect(result?.reportGenerationUsage?.countThisPeriod).toBe(501);
    });

    it('should still refuse a usage counter that reached a finite quota', async () => {
      await Subscription.updateOne(
        { client: testClientId },
        { $set: { 'reportGenerationUsage.countThisPeriod': 10 } }
      );

      const result = await subscriptionDAO.incrementUsageCounterIfUnder(
        'TEST_CLIENT',
        'reportGenerationUsage.countThisPeriod',
        10
      );

      expect(result).toBeNull();
    });
  });

  describe('with MongoDB transactions', () => {
    it('should work within a transaction session', async () => {
      const session = await subscriptionDAO.startSession();

      try {
        await subscriptionDAO.withTransaction(session, async (txSession) => {
          const result = await subscriptionDAO.updateResourceCount(
            'property',
            testClientId,
            1,
            5,
            txSession
          );

          expect(result).not.toBeNull();
        });

        const subscription = await Subscription.findOne({ client: testClientId });
        expect(subscription?.resourceTracker.propertyCount).toBe(3);
      } finally {
        await session.endSession();
      }
    });

    it('should rollback on transaction failure', async () => {
      const session = await subscriptionDAO.startSession();

      try {
        await subscriptionDAO.withTransaction(session, async (txSession) => {
          await subscriptionDAO.updateResourceCount('property', testClientId, 1, 5, txSession);

          // Simulate error - transaction will rollback
          throw new Error('Transaction failed');
        });
      } catch (error) {
        // Expected to throw
      } finally {
        await session.endSession();
      }

      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.resourceTracker.propertyCount).toBe(2); // Should be unchanged due to rollback
    });
  });

  describe('updateAdditionalSeats', () => {
    it('should update additional seats count and cost', async () => {
      const result = await subscriptionDAO.updateAdditionalSeats(testClientId, 5, 3995);

      expect(result).not.toBeNull();
      expect(result?.seats.additional).toBe(5);
      expect(result?.seats.additionalCost).toBe(3995);
    });

    it('should update to zero seats when removing all', async () => {
      await subscriptionDAO.updateAdditionalSeats(testClientId, 10, 7990);

      const result = await subscriptionDAO.updateAdditionalSeats(testClientId, 0, 0);

      expect(result?.seats.additional).toBe(0);
      expect(result?.seats.additionalCost).toBe(0);
    });
  });

  describe('updatePaymentGateway', () => {
    it('should update payment gateway information', async () => {
      const subscription = await Subscription.findOne({ client: testClientId });
      const newGateway = {
        provider: 'stripe' as const,
        customerId: 'cus_test123',
        planId: 'price_growth_monthly',
        seatItemId: 'si_test456',
      } as any;

      const result = await subscriptionDAO.updatePaymentGateway(subscription!._id, newGateway);
      expect(result).not.toBeNull();
    });
  });

  describe('cancelSubscription', () => {
    it('should mark subscription as inactive and set canceledAt', async () => {
      const cancelDate = new Date();
      const subscription = await Subscription.findOne({ client: testClientId });

      const result = await subscriptionDAO.cancelSubscription(subscription!._id, cancelDate);

      expect(result?.status).toBe('inactive');
      expect(result?.canceledAt).toBeDefined();
    });

    it('should use current date if no date provided', async () => {
      const subscription = await Subscription.findOne({ client: testClientId });

      const result = await subscriptionDAO.cancelSubscription(subscription!._id);

      expect(result?.status).toBe('inactive');
      expect(result?.canceledAt).toBeInstanceOf(Date);
    });
  });

  describe('updateStatus', () => {
    it('should transition from pending_payment to active', async () => {
      await Subscription.updateOne({ client: testClientId }, { status: 'pending_payment' });
      const subscription = await Subscription.findOne({ client: testClientId });

      const result = await subscriptionDAO.updateStatus(
        subscription!._id,
        ISubscriptionStatus.ACTIVE
      );

      expect(result?.status).toBe('active');
    });

    it('should transition to inactive', async () => {
      const subscription = await Subscription.findOne({ client: testClientId });

      const result = await subscriptionDAO.updateStatus(
        subscription!._id,
        ISubscriptionStatus.INACTIVE
      );

      expect(result?.status).toBe('inactive');
    });
  });

  describe('setPendingDowngrade', () => {
    it('should set pending downgrade date', async () => {
      const downgradeDate = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      const subscription = await Subscription.findOne({ client: testClientId });

      const result = await subscriptionDAO.setPendingDowngrade(subscription!._id, downgradeDate);

      expect(result?.pendingDowngradeAt).toBeDefined();
      expect(result?.pendingDowngradeAt?.getTime()).toBe(downgradeDate.getTime());
    });
  });

  describe('findPendingDowngrades', () => {
    it('should find subscriptions past downgrade threshold', async () => {
      const pastDate = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
      await Subscription.updateOne(
        { client: testClientId },
        { status: 'pending_payment', pendingDowngradeAt: pastDate }
      );

      const results = await subscriptionDAO.findPendingDowngrades(new Date());

      expect(results.length).toBe(1);
      expect(results[0].cuid).toBe('TEST_CLIENT');
    });

    it('should not return future downgrades', async () => {
      const futureDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000);
      await Subscription.updateOne(
        { client: testClientId },
        { status: 'pending_payment', pendingDowngradeAt: futureDate }
      );

      const results = await subscriptionDAO.findPendingDowngrades(new Date());

      expect(results.length).toBe(0);
    });
  });

  describe('reportGenerationUsage $inc', () => {
    it('should increment reportGenerationUsage.countThisPeriod via $inc', async () => {
      // Verify initial state
      const before = await Subscription.findOne({ client: testClientId });
      expect(before?.reportGenerationUsage?.countThisPeriod).toBe(0);

      // Increment via subscriptionDAO.update (same pattern as report.service.ts)
      const updated = await subscriptionDAO.update(
        { cuid: 'TEST_CLIENT' },
        { $inc: { 'reportGenerationUsage.countThisPeriod': 1 } }
      );

      expect(updated).not.toBeNull();
      expect(updated?.reportGenerationUsage?.countThisPeriod).toBe(1);

      // Verify persistence by re-reading from DB
      const after = await Subscription.findOne({ client: testClientId });
      expect(after?.reportGenerationUsage?.countThisPeriod).toBe(1);
    });

    it('should increment multiple times', async () => {
      await subscriptionDAO.update(
        { cuid: 'TEST_CLIENT' },
        { $inc: { 'reportGenerationUsage.countThisPeriod': 1 } }
      );
      await subscriptionDAO.update(
        { cuid: 'TEST_CLIENT' },
        { $inc: { 'reportGenerationUsage.countThisPeriod': 1 } }
      );

      const after = await Subscription.findOne({ client: testClientId });
      expect(after?.reportGenerationUsage?.countThisPeriod).toBe(2);
    });

    it('should increment even when periodStart is missing', async () => {
      // Simulate user's real scenario: reportGenerationUsage exists but without periodStart
      await Subscription.updateOne(
        { client: testClientId },
        { $set: { reportGenerationUsage: { countThisPeriod: 0 } } }
      );

      const updated = await subscriptionDAO.update(
        { cuid: 'TEST_CLIENT' },
        { $inc: { 'reportGenerationUsage.countThisPeriod': 1 } }
      );

      expect(updated).not.toBeNull();
      expect(updated?.reportGenerationUsage?.countThisPeriod).toBe(1);

      const after = await Subscription.findOne({ client: testClientId });
      expect(after?.reportGenerationUsage?.countThisPeriod).toBe(1);
    });
  });

  describe('bulkExpireSubscriptions', () => {
    it('should expire active subscriptions past end date', async () => {
      const expiredDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      await Subscription.updateOne({ client: testClientId }, { endDate: expiredDate });

      const count = await subscriptionDAO.bulkExpireSubscriptions();

      expect(count).toBe(1);
      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.status).toBe('inactive');
    });

    it('should not affect subscriptions with future end dates', async () => {
      const futureDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
      await Subscription.updateOne({ client: testClientId }, { endDate: futureDate });

      const count = await subscriptionDAO.bulkExpireSubscriptions();

      expect(count).toBe(0);
      const subscription = await Subscription.findOne({ client: testClientId });
      expect(subscription?.status).toBe('active');
    });
  });
});
