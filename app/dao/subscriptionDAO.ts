import { Types } from 'mongoose';
import { createLogger } from '@utils/index';
import { Subscription, Client } from '@models/index';
import { isUnlimited } from '@utils/planLimits.utils';
import { ClientSession, QueryFilter, UpdateQuery } from 'mongoose';
import {
  IPaymentGatewayProvider,
  ISubscriptionDocument,
  ISubscriptionStatus,
  IPaymentGateway,
} from '@interfaces/subscription.interface';

import { BaseDAO } from './baseDAO';
import { IFindOptions } from './interfaces/baseDAO.interface';
import { ISubscriptionDAO } from './interfaces/subscriptionDAO.interface';

export class SubscriptionDAO extends BaseDAO<ISubscriptionDocument> implements ISubscriptionDAO {
  constructor() {
    super(Subscription);
    this.logger = createLogger('SubscriptionDAO');
  }

  /**
   * A linked account (an owner's second account, in the other market) has no subscription of its
   * own: its client record points at the first account's subscription, and both share that plan
   * and its limits. Turns a filter by account (cuid or client id) into one for the shared
   * subscription, or null when the account isn't linked. Only called after a lookup by account
   * matched nothing, so accounts with their own subscription never pay for it.
   */
  private async sharedSubscriptionFilter(
    filter: Record<string, any>
  ): Promise<Record<string, any> | null> {
    const { cuid, client, ...rest } = filter ?? {};
    if (typeof cuid !== 'string' && !client) return null;
    const account = await Client.findOne(typeof cuid === 'string' ? { cuid } : { _id: client }, {
      subscription: 1,
    }).lean();
    if (!account?.subscription) return null;
    return { ...rest, _id: account.subscription };
  }

  async findFirst(
    filter: QueryFilter<ISubscriptionDocument>,
    opts?: IFindOptions,
    select?: Record<string, number>,
    session?: ClientSession
  ): Promise<ISubscriptionDocument | null> {
    const own = await super.findFirst(filter, opts, select, session);
    if (own) return own;
    const shared = await this.sharedSubscriptionFilter(filter);
    return shared ? super.findFirst(shared as any, opts, select, session) : null;
  }

  async update(
    filter: QueryFilter<ISubscriptionDocument>,
    updateOperation: UpdateQuery<ISubscriptionDocument>,
    opts?: Record<string, any>,
    session?: ClientSession
  ): Promise<ISubscriptionDocument | null> {
    const own = await super.update(filter, updateOperation, opts, session);
    if (own) return own;
    const shared = await this.sharedSubscriptionFilter(filter);
    return shared ? super.update(shared as any, updateOperation, opts, session) : null;
  }

  /**
   * Atomically increment a usage counter on the subscription.
   * Uses updateOne instead of findOneAndUpdate to avoid Mongoose 9 strict-mode
   * quirks with $inc on nested subdocument paths via findOneAndUpdate.
   */
  async incrementUsageCounter(
    cuid: string,
    field:
      | 'reportGenerationUsage.countThisPeriod'
      | 'smsUsage.countThisPeriod'
      | 'manualRecords.countThisPeriod',
    amount = 1
  ): Promise<{ matched: boolean; modified: boolean }> {
    let result = await Subscription.updateOne({ cuid }, { $inc: { [field]: amount } });
    if (!result.matchedCount) {
      const shared = await this.sharedSubscriptionFilter({ cuid });
      if (shared) result = await Subscription.updateOne(shared, { $inc: { [field]: amount } });
    }
    return {
      matched: result.matchedCount > 0,
      modified: result.modifiedCount > 0,
    };
  }

  /**
   * Atomically increment a usage counter only if it's below the given limit.
   * Returns the updated document or null if the limit was already reached.
   * An unlimited limit (-1) always increments.
   * Used by SMS and report services for atomic quota enforcement.
   */
  async incrementUsageCounterIfUnder(
    cuid: string,
    field:
      | 'smsUsage.countThisPeriod'
      | 'manualRecords.countThisPeriod'
      | 'reportGenerationUsage.countThisPeriod',
    limit: number
  ): Promise<ISubscriptionDocument | null> {
    const underLimitFilter = isUnlimited(limit) ? {} : { [field]: { $lt: limit } };
    const own = await Subscription.findOneAndUpdate(
      { cuid, ...underLimitFilter },
      { $inc: { [field]: 1 } },
      { returnDocument: 'after' }
    ).exec();
    if (own) return own;
    const shared = await this.sharedSubscriptionFilter({ cuid });
    if (!shared) return null;
    return Subscription.findOneAndUpdate(
      { ...shared, ...underLimitFilter },
      { $inc: { [field]: 1 } },
      { returnDocument: 'after' }
    ).exec();
  }

  /**
   * Atomically set a nested boolean flag on a subscription (only if currently false).
   * Returns true if a document was modified (flag was flipped).
   * Used for SMS threshold notifications (notifiedAt80, notifiedAt100).
   */
  async setFlagIfFalse(cuid: string, field: string, value: unknown = true): Promise<boolean> {
    let result = await Subscription.updateOne(
      { cuid, [field]: false },
      { $set: { [field]: value } }
    );
    if (!result.matchedCount) {
      const shared = await this.sharedSubscriptionFilter({ cuid });
      if (shared) {
        result = await Subscription.updateOne(
          { ...shared, [field]: false },
          { $set: { [field]: value } }
        );
      }
    }
    return result.modifiedCount > 0;
  }

  /**
   * Directly set usage counter fields on a subscription.
   * Uses updateOne to bypass findOneAndUpdate strict-mode issues.
   */
  async setUsageFields(
    filter: Record<string, unknown>,
    setFields: Record<string, unknown>
  ): Promise<number> {
    let result = await Subscription.updateOne(filter, { $set: setFields });
    if (!result.matchedCount) {
      const shared = await this.sharedSubscriptionFilter(filter);
      if (shared) result = await Subscription.updateOne(shared, { $set: setFields });
    }
    return result.modifiedCount;
  }

  /**
   * Bulk-reset usage counters for subscriptions matching the filter.
   */
  async bulkResetUsageCounters(
    filter: Record<string, unknown>,
    setFields: Record<string, unknown>
  ): Promise<number> {
    const result = await Subscription.updateMany(filter, { $set: setFields });
    return result.modifiedCount;
  }

  async findByPaymentGatewayId(
    paymentGatewayId: string,
    opts?: IFindOptions
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.findFirst({ 'paymentGateway.id': paymentGatewayId }, opts);
    } catch (error) {
      this.logger.error({ error, paymentGatewayId }, 'Error finding subscription by gateway ID');
      this.throwErrorHandler(error);
    }
  }

  async updateStatus(
    subscriptionId: string | Types.ObjectId,
    status: ISubscriptionStatus
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: { status },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId, status }, 'Error updating subscription status');
      this.throwErrorHandler(error);
    }
  }

  async downgradeToStarter(
    subscriptionId: string | Types.ObjectId
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: {
            planName: 'starter',
            status: 'active',
            totalMonthlyPrice: 0,
            pendingDowngradeAt: null,
            paymentGateway: {
              id: 'none',
              provider: 'none',
              planId: 'none',
            },
          },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId }, 'Error downgrading subscription');
      this.throwErrorHandler(error);
    }
  }

  async activateEssentialPlan(
    subscriptionId: string | Types.ObjectId
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: {
            planName: 'essential',
            status: ISubscriptionStatus.ACTIVE,
            totalMonthlyPrice: 0,
            pendingDowngradeAt: null,
            'billing.subscriberId': null,
            'billing.customerId': null,
            'billing.provider': IPaymentGatewayProvider.NONE,
          },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId }, 'Error activating essential plan');
      this.throwErrorHandler(error);
    }
  }

  async cancelSubscription(
    subscriptionId: string | Types.ObjectId,
    canceledAt: Date = new Date()
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: {
            status: 'inactive',
            canceledAt,
          },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId }, 'Error canceling subscription');
      this.throwErrorHandler(error);
    }
  }

  async updatePaymentGateway(
    subscriptionId: string | Types.ObjectId,
    paymentGateway: IPaymentGateway
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: { paymentGateway },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId }, 'Error updating payment gateway');
      this.throwErrorHandler(error);
    }
  }

  async updateEndDate(
    subscriptionId: string | Types.ObjectId,
    endDate: Date
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: { endDate },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId, endDate }, 'Error updating end date');
      this.throwErrorHandler(error);
    }
  }

  async updateUsage(
    subscriptionId: string | Types.ObjectId,
    properties: number,
    units: number
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: {
            'resourceTracker.propertyCount': properties,
            'resourceTracker.unitCount': units,
          },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId, properties, units }, 'Error updating usage');
      this.throwErrorHandler(error);
    }
  }

  async bulkExpireSubscriptions(expiredDate: Date = new Date()): Promise<number> {
    try {
      const result = await this.updateMany(
        {
          endDate: { $lt: expiredDate },
          status: ISubscriptionStatus.ACTIVE,
        },
        {
          $set: {
            status: 'inactive',
          },
        }
      );

      this.logger.info({ modifiedCount: result.modifiedCount }, 'Bulk expired subscriptions');
      return result.modifiedCount;
    } catch (error) {
      this.logger.error({ error, expiredDate }, 'Error bulk expiring subscriptions');
      this.throwErrorHandler(error);
    }
  }

  async updateResourceCount(
    resourceName: 'property' | 'propertyUnit' | 'seat',
    clientId: string | Types.ObjectId,
    delta: number,
    maxLimit?: number,
    session?: any
  ): Promise<ISubscriptionDocument | null> {
    try {
      const fieldName = {
        property: 'resourceTracker.propertyCount',
        propertyUnit: 'resourceTracker.unitCount',
        seat: 'resourceTracker.seatCount',
      }[resourceName];

      if (maxLimit !== undefined && !isUnlimited(maxLimit) && delta > 0) {
        // Incrementing with max limit check
        const result = await this.update(
          {
            client: new Types.ObjectId(clientId),
            [fieldName]: { $lt: maxLimit },
          },
          { $inc: { [fieldName]: delta } },
          { returnDocument: 'after' as const },
          session
        );
        return result;
      }

      if (delta < 0) {
        // Decrementing - prevent going below zero
        const result = await this.update(
          {
            client: new Types.ObjectId(clientId),
            [fieldName]: { $gte: Math.abs(delta) }, // Ensure current value >= amount to subtract
          },
          { $inc: { [fieldName]: delta } },
          { returnDocument: 'after' as const },
          session
        );
        return result;
      }

      // Incrementing without limit check
      return await this.update(
        { client: new Types.ObjectId(clientId) },
        { $inc: { [fieldName]: delta } },
        { returnDocument: 'after' as const },
        session
      );
    } catch (error) {
      this.logger.error(
        { error, resourceName, clientId, delta, maxLimit },
        'Error updating resource count'
      );
      this.throwErrorHandler(error);
    }
  }

  async updatePlanAndPrice(
    clientId: string | Types.ObjectId,
    planName: 'essential' | 'growth' | 'portfolio',
    totalMonthlyPrice: number
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { client: new Types.ObjectId(clientId) },
        {
          $set: {
            planName,
            totalMonthlyPrice,
          },
        }
      );
    } catch (error) {
      this.logger.error(
        { error, clientId, planName, totalMonthlyPrice },
        'Error updating plan and price'
      );
      this.throwErrorHandler(error);
    }
  }

  async updateAdditionalSeats(
    clientId: string | Types.ObjectId,
    additional: number,
    additionalCost: number
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { client: new Types.ObjectId(clientId) },
        {
          $set: {
            'seats.additional': additional,
            'seats.additionalCost': additionalCost,
          },
        }
      );
    } catch (error) {
      this.logger.error(
        { error, clientId, additional, additionalCost },
        'Error updating additional seats'
      );
      this.throwErrorHandler(error);
    }
  }

  async setPendingDowngrade(
    subscriptionId: string | Types.ObjectId,
    pendingDowngradeAt: Date
  ): Promise<ISubscriptionDocument | null> {
    try {
      return await this.update(
        { _id: new Types.ObjectId(subscriptionId) },
        {
          $set: { pendingDowngradeAt },
        }
      );
    } catch (error) {
      this.logger.error({ error, subscriptionId }, 'Error setting pending downgrade');
      this.throwErrorHandler(error);
    }
  }

  async findPendingDowngrades(thresholdDate: Date): Promise<ISubscriptionDocument[]> {
    try {
      const result = await this.list({
        status: ISubscriptionStatus.PENDING_PAYMENT,
        pendingDowngradeAt: { $lte: thresholdDate },
      });

      return result.items;
    } catch (error) {
      this.logger.error({ error, thresholdDate }, 'Error finding pending downgrades');
      this.throwErrorHandler(error);
    }
  }
}
