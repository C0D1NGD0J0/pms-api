import dayjs from 'dayjs';
import Decimal from 'decimal.js';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { ClientSession } from 'mongodb';
import { ClientDAO } from '@dao/clientDAO';
import { Subscription } from '@models/index';
import { PropertyDAO } from '@dao/propertyDAO';
import { EmailQueue } from '@queues/email.queue';
import { SSEService } from '@services/sse/sse.service';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { FinancialCalculator } from '@utils/financial';
import { VERIFICATION_GRACE_DAYS } from '@utils/constants';
import { EventEmitterService } from '@services/eventEmitter';
import { SubscriptionCache, AuthCache } from '@caching/index';
import { calcDaysRemaining, createLogger } from '@utils/index';
import { PaymentProcessorDAO } from '@dao/paymentProcessorDAO';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { ROLE_GROUPS } from '@shared/constants/roles.constants';
import { PaymentGatewayService } from '@services/paymentGateway';
import { InternalServerError, BadRequestError } from '@shared/customErrors';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import {
  ISubscriptionEntitlements,
  ISubscriptionPlanResponse,
  IPaymentGatewayProvider,
  ISubscriptionPlanUsage,
  ISubscriptionDocument,
  IPromiseReturnedData,
  ISubscriptionStatus,
  IRequestContext,
  ISubscription,
  EventTypes,
  MailType,
  PlanName,
} from '@interfaces/index';

import { SubscriptionWebhookService } from './subscriptionWebhook.service';
import {
  subscriptionPlanConfig,
  isWithinLimit,
  remainingFor,
  overageFor,
} from './subscription_plans.config';

interface IConstructor {
  subscriptionWebhookService: SubscriptionWebhookService;
  paymentGatewayService: PaymentGatewayService;
  paymentProcessorDAO: PaymentProcessorDAO;
  featureFlagService?: FeatureFlagService;
  subscriptionCache: SubscriptionCache;
  emitterService: EventEmitterService;
  subscriptionDAO: SubscriptionDAO;
  propertyUnitDAO: PropertyUnitDAO;
  propertyDAO: PropertyDAO;
  sseService: SSEService;
  emailQueue: EmailQueue;
  clientDAO: ClientDAO;
  authCache: AuthCache;
  userDAO: UserDAO;
}

export class SubscriptionService {
  private userDAO: UserDAO;
  private clientDAO: ClientDAO;
  private authCache: AuthCache;
  private subscriptionCache: SubscriptionCache;
  private sseService: SSEService;
  private emailQueue: EmailQueue;
  private emitterService: EventEmitterService;
  private log: ReturnType<typeof createLogger>;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly featureFlagService?: FeatureFlagService;
  private readonly subscriptionWebhookService: SubscriptionWebhookService;

  constructor({
    userDAO,
    clientDAO,
    authCache,
    subscriptionCache,
    sseService,
    emailQueue,
    emitterService,
    subscriptionDAO,
    propertyDAO,
    propertyUnitDAO,
    paymentProcessorDAO,
    paymentGatewayService,
    featureFlagService,
    subscriptionWebhookService,
  }: IConstructor) {
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.authCache = authCache;
    this.subscriptionCache = subscriptionCache;
    this.sseService = sseService;
    this.emailQueue = emailQueue;
    this.emitterService = emitterService;
    this.subscriptionDAO = subscriptionDAO;
    this.propertyDAO = propertyDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.paymentGatewayService = paymentGatewayService;
    this.featureFlagService = featureFlagService;
    this.subscriptionWebhookService = subscriptionWebhookService;
    this.log = createLogger('SubscriptionService');
  }

  /**
   * Notifies account admin about subscription changes via SSE
   * Only the super-admin (accountAdmin) receives billing notifications for privacy
   * Invalidates only the account admin's cache to force fresh data fetch
   */
  private async notifyAccountAdminViaSSE(
    cuid: string,
    eventData: {
      type:
        | 'subscription_activated'
        | 'subscription_renewed'
        | 'payment_failed'
        | 'subscription_canceled'
        | 'subscription_updated'
        | 'subscription_expired'
        | 'seats_purchased';
      subscription: {
        plan: string;
        status?: string;
        endDate?: Date;
        additionalSeats?: number;
        totalMonthlyCost?: number;
      };
      message?: string;
    }
  ): Promise<void> {
    try {
      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.warn({ cuid }, 'Client not found for SSE notification');
        return;
      }

      if (!client.accountAdmin) {
        this.log.warn({ cuid }, 'No account admin found for client');
        return;
      }

      const accountAdminId = client.accountAdmin.toString();
      const cacheResult = await this.authCache.invalidateCurrentUser(accountAdminId, cuid);
      if (!cacheResult.success) {
        this.log.error(
          { userId: accountAdminId, error: cacheResult.error },
          'Failed to invalidate account admin cache'
        );
      }

      const notificationPayload = {
        action: 'REFETCH_CURRENT_USER',
        eventType: eventData.type,
        subscription: {
          plan: eventData.subscription.plan,
          status: eventData.subscription.status,
          endDate: eventData.subscription.endDate?.toISOString(),
        },
        message: eventData.message,
        timestamp: new Date().toISOString(),
      };

      await this.sseService.sendToUser(
        accountAdminId,
        cuid,
        { ...notificationPayload, resource: 'subscription' },
        'resource-event'
      );

      this.log.info(
        { cuid, accountAdminId, eventType: eventData.type },
        'SSE notification published to account admin'
      );
    } catch (error) {
      this.log.error({ error, cuid }, 'Error sending SSE notification to account admin');
      // Don't throw - notification failure shouldn't break webhook processing
    }
  }

  async getSubscriptionPlans(
    currency: string = 'usd'
  ): IPromiseReturnedData<ISubscriptionPlanResponse[]> {
    const STRIPE_PLANS_CACHE_KEY = 'subscription:stripe:plans';
    const STRIPE_PLANS_CACHE_TTL = 60 * 60; // 1 hour

    let stripePriceMap: Map<
      string,
      {
        monthly: { priceId: string; amount: number; lookUpKey: string | null };
        annual: { priceId: string; amount: number; lookUpKey: string | null };
      }
    > = new Map();

    try {
      const cached = await this.authCache.client.GET(STRIPE_PLANS_CACHE_KEY);
      if (cached) {
        stripePriceMap = new Map(JSON.parse(cached));
        this.log.info('Returning cached Stripe products');
      } else {
        stripePriceMap = await this.paymentGatewayService.getProductsWithPrices(
          IPaymentGatewayProvider.STRIPE
        );
        await this.authCache.client.SETEX(
          STRIPE_PLANS_CACHE_KEY,
          STRIPE_PLANS_CACHE_TTL,
          JSON.stringify(Array.from(stripePriceMap.entries()))
        );
      }
    } catch (error) {
      this.log.error({ error }, 'Error fetching plans from payment gateway');
      this.log.warn('Falling back to config prices');
    }

    const plans = subscriptionPlanConfig.getAllPlans().map((planName) => {
      const config = subscriptionPlanConfig.getConfig(planName);
      const stripeData = stripePriceMap.get(config.name.toLowerCase());
      const completeFeatures = subscriptionPlanConfig.getCompleteFeatureList(planName);

      // Resolve currency-specific pricing (fall back to default/USD)
      const cur = currency.toLowerCase();
      const monthlyCurrencyConfig = config.pricing.monthly.currencies?.[cur];
      const annualCurrencyConfig = config.pricing.annual.currencies?.[cur];

      const monthlyPriceInCents =
        monthlyCurrencyConfig?.priceInCents ??
        stripeData?.monthly.amount ??
        config.pricing.monthly.priceInCents;
      const annualPriceInCents =
        annualCurrencyConfig?.priceInCents ??
        stripeData?.annual.amount ??
        config.pricing.annual.priceInCents;

      const monthlyPriceId =
        monthlyCurrencyConfig?.priceId ||
        stripeData?.monthly.priceId ||
        config.pricing.monthly.priceId;
      const annualPriceId =
        annualCurrencyConfig?.priceId ||
        stripeData?.annual.priceId ||
        config.pricing.annual.priceId;

      return {
        planName: config.planName,
        name: config.name,
        description: config.description,
        trialDays: config.trialDays,
        ctaText: config.ctaText,
        isFeatured: config.isFeatured,
        featuredBadge: config.featuredBadge,
        displayOrder: config.displayOrder,
        transactionFeePercent: config.transactionFeePercent,
        achPercentRate: subscriptionPlanConfig.getAchPercentRate(),
        achFeeCapCents: subscriptionPlanConfig.getAchFeeCapCents(),
        instantPayout: subscriptionPlanConfig.getInstantPayoutPricing(),
        isCustomPricing: config.isCustomPricing,
        seatPricing: config.seatPricing,
        limits: config.limits,
        featureList: completeFeatures.enabled,
        disabledFeatures: completeFeatures.disabled,
        // Which features each plan includes, so an upgrade prompt can name the plan
        // that unlocks the feature someone just hit
        entitlements: { ...config.features },
        currency: cur,
        pricing: {
          monthly: {
            priceId: monthlyPriceId,
            priceInCents: monthlyPriceInCents,
            displayPrice: this.formatPrice(monthlyPriceInCents || 0, cur),
            lookUpKey: stripeData?.monthly.lookUpKey || null,
          },
          annual: {
            priceId: annualPriceId,
            priceInCents: annualPriceInCents,
            displayPrice: this.formatPrice(annualPriceInCents || 0, cur),
            savingsPercent: config.pricing.annual.savingsPercent,
            savingsDisplay: config.pricing.annual.savingsPercent
              ? `Save ${config.pricing.annual.savingsPercent}%`
              : '',
            lookUpKey: stripeData?.annual.lookUpKey || null,
          },
        },
      };
    });

    return {
      data: plans,
      success: true,
    };
  }

  async createSubscription(
    clientId: string,
    data: Partial<
      {
        planLookUpKey?: string;
        planId?: string;
        billingInterval?: 'monthly' | 'annual';
      } & ISubscription
    >,
    session?: ClientSession
  ): IPromiseReturnedData<ISubscriptionDocument | null> {
    try {
      const { planName, planId, planLookUpKey, billingInterval = 'monthly' } = data;
      const isPaidPlan = planName !== 'essential';

      if (!planName || !planId) {
        throw new BadRequestError({ message: t('subscription.errors.missingRequiredData') });
      }

      const client = await this.clientDAO.findById(clientId, session as any);
      if (!client) {
        throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      const config = subscriptionPlanConfig.getConfig(planName as PlanName);
      let actualBilledAmount: number = config.pricing[billingInterval].priceInCents;
      if (planName !== 'essential') {
        try {
          const stripePrice = await this.paymentGatewayService.getProductPrice(
            IPaymentGatewayProvider.STRIPE,
            planId
          );
          actualBilledAmount = stripePrice.unit_amount || 0;
        } catch (error) {
          this.log.warn(
            { error, planId },
            'Failed to fetch price from payment gateway, using config fallback'
          );
        }
      }

      const monthlyEquivalent =
        billingInterval === 'annual'
          ? FinancialCalculator.annualToMonthly(actualBilledAmount)
          : actualBilledAmount;

      const status = isPaidPlan ? ISubscriptionStatus.PENDING_PAYMENT : ISubscriptionStatus.ACTIVE;
      const pendingDowngradeAt = isPaidPlan ? dayjs().add(48, 'hour').toDate() : undefined;
      const totalMonthlyPrice = monthlyEquivalent;

      const subscriptionData = {
        client: client._id,
        cuid: client.cuid,
        planName,
        status,
        startDate: new Date(),
        endDate: undefined,
        billingInterval,
        entitlements: config.features,
        billing: {
          customerId: 'none', // placeholder; will be updated when a Stripe customer is created
          provider: isPaidPlan ? IPaymentGatewayProvider.STRIPE : IPaymentGatewayProvider.NONE,
          planId: planId || 'none',
          planLookUpKey: planLookUpKey,
        },
        totalMonthlyPrice,
        resourceTracker: { propertyCount: 0, unitCount: 0, seatCount: 0 },
        seats: { additional: 0, additionalCost: 0 },
        pendingDowngradeAt,
      };

      const subscription = await this.subscriptionDAO.insert(subscriptionData, session as any);

      return { data: subscription, success: true };
    } catch (error) {
      this.log.error({ error, data }, 'Error creating subscription');
      return { success: false, message: error.message, data: null };
    }
  }

  private async createCheckoutSession(data: {
    subscriptionId: string;
    email: string;
    name?: string;
    priceId: string;
    successUrl: string;
    cancelUrl: string;
  }): IPromiseReturnedData<{ sessionId: string; checkoutUrl: string }> {
    const session = await this.subscriptionDAO.startSession();

    try {
      const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
        const { subscriptionId, email, priceId, successUrl, cancelUrl } = data;

        if (!this.paymentGatewayService) {
          this.log.error('Payment gateway service not initialized');
          throw new InternalServerError({ message: t('common.errors.tryAgainLater') });
        }

        const subscription = await this.subscriptionDAO.findById(subscriptionId, cxtsession);
        if (!subscription) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Subscription' }),
          });
        }

        const clientId = subscription.client.toString();
        const client = await this.clientDAO.findById(clientId, cxtsession);
        if (!client) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Client' }),
          });
        }

        let customerName: string | undefined;
        if (client.accountType.category === 'business' && client.companyProfile?.legalEntityName) {
          customerName = client.companyProfile.legalEntityName;
        } else if (client.displayName) {
          customerName = client.displayName;
        } else if (data.name) {
          customerName = data.name;
        }

        let customerId = subscription.billing?.customerId;
        const hasValidCustomer = customerId && customerId !== 'none' && customerId !== '';

        if (!hasValidCustomer) {
          const customerResult = await this.paymentGatewayService.createCustomer({
            provider: IPaymentGatewayProvider.STRIPE,
            email,
            name: customerName,
            metadata: {
              clientId,
              subscriptionId,
              planName: subscription.planName,
            },
          });

          if (!customerResult.success || !customerResult.data) {
            throw new BadRequestError({
              message:
                customerResult.message ||
                t('common.errors.operationFailed', { action: 'create customer account' }),
            });
          }

          customerId = customerResult.data.customerId;

          await this.subscriptionDAO.update(
            { _id: subscription._id },
            {
              $set: {
                'billing.customerId': customerId,
                'billing.subscriberId': undefined,
                'billing.planId': priceId,
              },
            },
            undefined,
            cxtsession
          );
        }

        const sessionResult = await this.paymentGatewayService.createCheckoutSession({
          provider: IPaymentGatewayProvider.STRIPE,
          customerId,
          priceId,
          successUrl,
          cancelUrl,
          metadata: {
            subscriptionId,
            clientId,
            planName: subscription.planName,
          },
        });

        if (!sessionResult.success || !sessionResult.data) {
          throw new BadRequestError({
            message:
              sessionResult.message ||
              t('common.errors.operationFailed', { action: 'create checkout session' }),
          });
        }

        const checkoutSession = sessionResult.data;
        return {
          sessionId: checkoutSession.sessionId,
          checkoutUrl: checkoutSession.redirectUrl,
        };
      });

      return { data: result, success: true };
    } catch (error) {
      this.log.error({ error, data }, 'Error creating checkout session');
      throw error;
    }
  }

  async cancelSubscription(ctx: IRequestContext): IPromiseReturnedData<ISubscriptionDocument> {
    const session = await this.subscriptionDAO.startSession();

    try {
      const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
        const { currentuser } = ctx;
        const cuid = currentuser!.client.cuid;

        const subscription = await this.subscriptionDAO.findFirst(
          { cuid },
          undefined,
          undefined,
          cxtsession
        );
        if (!subscription) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Subscription' }),
          });
        }

        if (subscription.status === ISubscriptionStatus.INACTIVE && subscription.canceledAt) {
          throw new BadRequestError({
            message: t('common.errors.alreadyInState', {
              resource: 'Subscription',
              state: 'canceled',
            }),
          });
        }

        const isPaidSubscription =
          subscription.billing?.subscriberId && subscription.planName !== 'essential';

        if (isPaidSubscription) {
          this.log.info(
            { cuid, stripeSubscriptionId: subscription.billing.subscriberId },
            'Scheduling Stripe subscription cancellation at period end'
          );

          const cancelResult = await this.paymentGatewayService.cancelSubscription(
            IPaymentGatewayProvider.STRIPE,
            subscription.billing.subscriberId!
          );

          if (!cancelResult.success) {
            throw new BadRequestError({
              message:
                cancelResult.message ||
                t('common.errors.operationFailed', { action: 'cancel subscription' }),
            });
          }

          const updatedSubscription = await this.subscriptionDAO.update(
            { _id: subscription._id },
            {
              $set: {
                canceledAt: new Date(),
              },
            },
            undefined,
            cxtsession
          );

          if (!updatedSubscription) {
            throw new BadRequestError({
              message: t('common.errors.operationFailed', { action: 'update subscription' }),
            });
          }

          return updatedSubscription;
        } else {
          this.log.info({ cuid, planName: subscription.planName }, 'Canceling free subscription');

          // For free subscriptions: Mark inactive immediately (no billing period)
          const updatedSubscription = await this.subscriptionDAO.update(
            { _id: subscription._id },
            {
              $set: {
                status: ISubscriptionStatus.INACTIVE,
                canceledAt: new Date(),
              },
            },
            undefined,
            cxtsession
          );

          if (!updatedSubscription) {
            throw new BadRequestError({
              message: t('common.errors.operationFailed', { action: 'cancel subscription' }),
            });
          }

          await this.syncPayoutSchedule(cuid, ISubscriptionStatus.INACTIVE);

          return updatedSubscription;
        }
      });

      // Notify account admin with appropriate message
      const isPaid = result.billing?.subscriberId && result.planName !== 'essential';
      const message = isPaid
        ? t('subscription.success.cancelAtPeriodEnd')
        : t('subscription.success.canceled');

      await this.notifyAccountAdminViaSSE(result.cuid, {
        type: 'subscription_canceled',
        subscription: {
          plan: result.planName,
          status: result.status,
          endDate: result.endDate,
        },
        message,
      });

      // Send cancellation confirmation email to account admin
      try {
        const adminEmail = ctx.currentuser!.email;
        const adminName = ctx.currentuser!.displayName || ctx.currentuser!.fullname || adminEmail;
        const planDisplayName = result.planName.charAt(0).toUpperCase() + result.planName.slice(1);

        this.emailQueue.addToEmailQueue('subscriptionCanceled', {
          to: adminEmail,
          requestId: ctx.requestId,
          emailType: MailType.SUBSCRIPTION_CANCELED,
          subject: '',
          data: {
            adminName,
            planName: planDisplayName,
            endDate: result.endDate
              ? new Date(result.endDate).toLocaleDateString('en-US', {
                  month: 'long',
                  day: 'numeric',
                  year: 'numeric',
                })
              : undefined,
            canceledAt: new Date().toLocaleDateString('en-US', {
              month: 'long',
              day: 'numeric',
              year: 'numeric',
            }),
            status: result.status,
          },
        });
      } catch (emailError) {
        this.log.warn({ emailError }, 'Failed to queue subscription cancellation email');
      }

      return { data: result, success: true, message: t('subscription.success.canceled') };
    } catch (error) {
      this.log.error({ error }, 'Error canceling subscription');
      throw error;
    }
  }

  async getSubscriptionEntitlements(
    cuid: string,
    userRole?: string
  ): IPromiseReturnedData<ISubscriptionEntitlements | null> {
    try {
      // Check cache first — entitlements rarely change (only on plan/payment events)
      const cached = await this.subscriptionCache.getEntitlements(cuid);
      if (cached.success && cached.data) {
        return { success: true, data: this.applyPlatformFeatureFlags(cached.data) };
      }

      const subscription = await this.subscriptionDAO.findFirst({
        cuid,
      });

      if (!subscription) {
        this.log.warn({ cuid }, 'No subscription record found for client — entitlements not set');
        return { success: true, data: null };
      }

      const config = subscriptionPlanConfig.getConfig(subscription.planName);
      const now = new Date();
      let requiresPayment = false;
      let reason: 'pending_signup' | 'expired' | 'grace_period' | 'past_due' | null = null;
      let gracePeriodEndsAt: Date | null = null;
      let daysUntilDowngrade: number | null = null;

      const isSuperAdmin = userRole === 'super-admin';

      if (isSuperAdmin && subscription.status === ISubscriptionStatus.PENDING_PAYMENT) {
        requiresPayment = true;
        reason = 'pending_signup';
        gracePeriodEndsAt = subscription.pendingDowngradeAt || null;

        if (subscription.pendingDowngradeAt) {
          // Days *remaining* round up — flooring turned 47.9h into "1 day" and
          // tipped clients into grace_period a day early.
          daysUntilDowngrade = calcDaysRemaining(subscription.pendingDowngradeAt, now);

          if (daysUntilDowngrade <= 1) {
            reason = 'grace_period';
          }
        }
      }

      if (isSuperAdmin && subscription.status === ISubscriptionStatus.PAST_DUE) {
        requiresPayment = true;
        reason = 'past_due';
        gracePeriodEndsAt = subscription.pendingDowngradeAt || null;

        if (subscription.pendingDowngradeAt) {
          // Days *remaining* round up — flooring turned 47.9h into "1 day" and
          // tipped clients into grace_period a day early.
          daysUntilDowngrade = calcDaysRemaining(subscription.pendingDowngradeAt, now);
        }
      }

      if (
        isSuperAdmin &&
        subscription.status === ISubscriptionStatus.ACTIVE &&
        subscription.endDate &&
        subscription.endDate < now &&
        subscription.planName !== 'essential'
      ) {
        requiresPayment = true;
        reason = 'expired';
      }

      const entitlements: ISubscriptionEntitlements = {
        plan: {
          name: subscription.planName,
          status: subscription.status,
          billingInterval: subscription.billingInterval,
        },
        entitlements: config.features,
        ...(requiresPayment && {
          paymentFlow: {
            requiresPayment,
            reason,
            gracePeriodEndsAt,
            daysUntilDowngrade,
          },
        }),
      };

      // Cache for subsequent requests — invalidated by webhook handlers
      await this.subscriptionCache.cacheEntitlements(cuid, entitlements);

      return { data: this.applyPlatformFeatureFlags(entitlements), success: true };
    } catch (error) {
      this.log.error({ error }, 'Error getting subscription access control');
      return { data: null, success: false, error: error.message };
    }
  }

  /**
   * A plan feature is only usable when its platform feature flag is also on, so a feature
   * switched off via env is hidden in the UI as well as blocked at the route.
   * Applied after the cache so flipping a flag takes effect without clearing caches.
   */
  private applyPlatformFeatureFlags(data: ISubscriptionEntitlements): ISubscriptionEntitlements {
    if (this.featureFlagService?.isEnabled(FeatureFlag.FACILITY_WALLET) === false) {
      return { ...data, entitlements: { ...data.entitlements, facilityWallet: false } };
    }
    return data;
  }

  private async syncUsageCounters(
    subscription: ISubscriptionDocument,
    cuid: string
  ): Promise<void> {
    // A linked account shares this subscription, so its limits are one pool: count every
    // account on it, not just the one being viewed
    const { items: sharingAccounts } = await this.clientDAO.list(
      {
        $or: [{ _id: subscription.client }, { subscription: subscription._id }],
        deletedAt: null,
      },
      // An owner has at most one linked account; the limit only overrides list()'s default of 20
      { projection: 'cuid accountAdmin', limit: 1000 }
    );
    const accounts = sharingAccounts ?? [];
    const cuids = [...new Set([cuid, ...accounts.map((account) => account.cuid)])];
    // The viewed account is normally in the list; its owner is looked up only when it isn't
    const owners = accounts.some((account) => account.cuid === cuid)
      ? accounts
      : [...accounts, await this.clientDAO.getClientByCuid(cuid)];
    const accountAdminIds = [
      ...new Set(
        owners
          .filter((account) => account?.accountAdmin)
          .map((account) => account!.accountAdmin.toString())
      ),
    ].map((adminId) => new Types.ObjectId(adminId));

    const [actualProperties, actualUnits, ...seatsPerAccount] = await Promise.all([
      this.propertyDAO.countDocuments({ cuid: { $in: cuids }, deletedAt: null }),
      this.propertyUnitDAO.countDocuments({ cuid: { $in: cuids }, deletedAt: null }),
      // A seat is taken per account a staff member joins, as inviting them counts it
      ...cuids.map((accountCuid) =>
        this.userDAO.countDocuments({
          cuids: {
            $elemMatch: {
              cuid: accountCuid,
              isConnected: true,
              roles: { $in: [...ROLE_GROUPS.EMPLOYEE_ROLES] },
            },
          },
          deletedAt: null,
          // Account owner doesn't count as a seat — they're free
          _id: { $nin: accountAdminIds },
        })
      ),
    ]);

    const actualSeats = seatsPerAccount.reduce((total, seats) => total + seats, 0);

    const drift = {
      properties: actualProperties !== subscription.resourceTracker.propertyCount,
      units: actualUnits !== subscription.resourceTracker.unitCount,
      seats: actualSeats !== subscription.resourceTracker.seatCount,
    };

    if (drift.properties || drift.units || drift.seats) {
      this.log.warn(
        {
          cuid,
          stored: {
            properties: subscription.resourceTracker.propertyCount,
            units: subscription.resourceTracker.unitCount,
            seats: subscription.resourceTracker.seatCount,
          },
          actual: { properties: actualProperties, units: actualUnits, seats: actualSeats },
        },
        'Usage counters out of sync — auto-correcting'
      );

      const $set: Record<string, number> = {};
      if (drift.properties) $set['resourceTracker.propertyCount'] = actualProperties;
      if (drift.units) $set['resourceTracker.unitCount'] = actualUnits;
      if (drift.seats) $set['resourceTracker.seatCount'] = actualSeats;

      await this.subscriptionDAO.update({ _id: subscription._id }, { $set });

      subscription.resourceTracker.propertyCount = actualProperties;
      subscription.resourceTracker.unitCount = actualUnits;
      subscription.resourceTracker.seatCount = actualSeats;

      // Silent SSE to trigger frontend refetch without displaying a notification
      await this.notifyAccountAdminViaSSE(cuid, {
        type: 'subscription_updated',
        subscription: { plan: subscription.planName, status: subscription.status },
      });
    }
  }

  async getSubscriptionPlanUsage(
    ctx: IRequestContext
  ): IPromiseReturnedData<ISubscriptionPlanUsage | null> {
    try {
      const cuid = ctx.request.params.cuid;
      const subscription = await this.subscriptionDAO.findFirst({
        cuid,
      });
      if (!subscription) {
        this.log.warn({ cuid }, 'No subscription record found for client — returning null usage');
        return { success: true, data: null };
      }

      await this.syncUsageCounters(subscription, cuid);

      // Fetch client for verification status
      const client = await this.clientDAO.findFirst({ cuid });
      if (!client) {
        throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      // Calculate verification status and grace period
      // The same deadline requireVerification enforces (client.verificationDeadline)
      const deadline = client.isVerified
        ? null
        : new Date(
            new Date(client.createdAt).getTime() + VERIFICATION_GRACE_DAYS * 24 * 60 * 60 * 1000
          );
      const msLeft = deadline ? deadline.getTime() - Date.now() : 0;
      const gracePeriodExpired = !!deadline && msLeft <= 0;
      const daysRemaining = deadline
        ? Math.max(0, Math.ceil(msLeft / (24 * 60 * 60 * 1000)))
        : null;
      // How the account gets verified: Stripe Identity, or (Paystack) adding the payout bank account
      const verificationMethod = client.isVerified
        ? null
        : (await this.paymentGatewayService.getProviderForClient(cuid, { client })) ===
            IPaymentGatewayProvider.PAYSTACK
          ? 'bank_account'
          : 'identity';

      const config = subscriptionPlanConfig.getConfig(subscription.planName);
      const maxAllowedSeats = config.seatPricing.includedSeats + subscription.seats.additional;
      const isLimitReached = {
        properties: !isWithinLimit(
          subscription.resourceTracker.propertyCount,
          config.limits.maxProperties
        ),
        units: !isWithinLimit(subscription.resourceTracker.unitCount, config.limits.maxUnits),
        seats: subscription.resourceTracker.seatCount >= maxAllowedSeats,
      };

      const planUsage: ISubscriptionPlanUsage = {
        plan: {
          name: subscription.planName,
          status: subscription.status,
          billingInterval: subscription.billingInterval,
          startDate: subscription?.startDate,
          endDate: subscription?.endDate || null,
        },
        limits: {
          properties: config.limits.maxProperties,
          units: config.limits.maxUnits,
          seats: maxAllowedSeats,
        },
        usage: {
          properties: subscription.resourceTracker.propertyCount,
          units: subscription.resourceTracker.unitCount,
          seats: subscription.resourceTracker.seatCount,
        },
        isLimitReached,
        seatInfo: {
          includedSeats: config.seatPricing.includedSeats,
          additionalSeats: subscription.seats.additional,
          totalAllowed: maxAllowedSeats,
          maxAdditionalSeats: config.seatPricing.maxAdditionalSeats,
          additionalSeatPriceCents: config.seatPricing.additionalSeatPriceCents,
          availableForPurchase:
            config.seatPricing.maxAdditionalSeats - subscription.seats.additional,
        },
        verification: {
          isVerified: client.isVerified,
          requiresVerification: !client.isVerified,
          gracePeriodExpired,
          daysRemaining,
          method: verificationMethod,
          status: client.identityVerification?.sessionStatus ?? null,
          lastError: client.identityVerification?.lastError ?? null,
          deadline,
          accountCreatedAt: client.createdAt,
        },
        manualRecords: (() => {
          // Unbilled (Essential) accounts roll over monthly on their next record
          // (paymentService.claimManualRecord), so an expired month already counts as empty
          const periodStart = subscription.manualRecords?.periodStart;
          const monthExpired =
            !subscription.billing?.customerId &&
            !!periodStart &&
            dayjs().isAfter(dayjs(periodStart).add(1, 'month'));
          const count = monthExpired ? 0 : (subscription.manualRecords?.countThisPeriod ?? 0);
          const quota = subscriptionPlanConfig.getManualRecordQuota(subscription.planName);
          const feeCents = subscriptionPlanConfig.getManualRecordOverageFeeCents();
          const overageCount = overageFor(count, quota);
          const carriedOverCents = subscription.manualRecords?.unbilledOverageCents ?? 0;
          return {
            countThisPeriod: count,
            quota,
            remaining: remainingFor(count, quota),
            overageFeeCents: feeCents,
            overageCount,
            projectedOverageCents: overageCount * feeCents + carriedOverCents,
          };
        })(),
        smsUsage: (() => {
          const count = subscription.smsUsage?.countThisPeriod ?? 0;
          const quota = config.limits.smsQuota ?? 0;
          return {
            countThisPeriod: count,
            quota,
            enabled: quota > 0,
            remaining: Math.max(0, quota - count),
            resetDate: subscription.smsUsage?.periodStart || null,
            percentUsed: quota > 0 ? Math.round((count / quota) * 100) : 0,
          };
        })(),
        reportGenerationUsage: (() => {
          const count = subscription.reportGenerationUsage?.countThisPeriod ?? 0;
          const quota = config.limits.maxReportsPerMonth ?? 0;
          return {
            countThisPeriod: count,
            quota,
            remaining: remainingFor(count, quota),
            percentUsed: quota > 0 ? Math.round((count / quota) * 100) : 0,
          };
        })(),
      };

      return { data: planUsage, success: true };
    } catch (error) {
      this.log.error({ error }, 'Error getting subscription plan usage');
      throw error;
    }
  }

  async getBillingHistory(cuid: string): Promise<any[]> {
    const cacheKey = `billing_history:${cuid}`;

    try {
      const cached = await this.authCache.client.GET(cacheKey);
      if (cached) {
        this.log.info({ cuid }, 'Returning cached billing history');
        return JSON.parse(cached);
      }

      const subscription = await this.subscriptionDAO.findFirst({ cuid });
      if (!subscription?.billing?.customerId || subscription.planName === 'essential') {
        return [];
      }

      const result = await this.paymentGatewayService.getInvoices(
        IPaymentGatewayProvider.STRIPE,
        subscription.billing.customerId,
        12
      );

      if (!result.success || !result.data) {
        return [];
      }

      const billingHistory = result.data.map((inv) => ({
        invoiceId: inv.id,
        number: inv.number,
        amountPaid: FinancialCalculator.fromCents(inv.amount_paid),
        currency: inv.currency.toUpperCase(),
        paidAt: inv.status_transitions?.paid_at
          ? new Date(inv.status_transitions.paid_at * 1000)
          : null,
        period: {
          start: new Date(inv.period_start * 1000),
          end: new Date(inv.period_end * 1000),
        },
        pdfUrl: inv.invoice_pdf,
        hostedUrl: inv.hosted_invoice_url,
      }));

      // Cache for 2 hours
      await this.authCache.client.SETEX(cacheKey, 7200, JSON.stringify(billingHistory));

      this.log.info({ cuid, count: billingHistory.length }, 'Cached billing history for 2 hours');

      return billingHistory;
    } catch (error) {
      this.log.error({ error, cuid }, 'Error getting billing history');
      return []; // Don't break response on error
    }
  }

  /**
   * Get available seats for a client's subscription
   * Returns how many more seats can be used before hitting limit
   */
  async getAvailableSeats(cuid: string): Promise<{
    availableSeats: number;
    currentSeats: number;
    totalAllowed: number;
    includedSeats: number;
    additionalSeats: number;
    canPurchaseMore: boolean;
    maxAdditionalSeats: number;
  }> {
    const subscription = await this.subscriptionDAO.findFirst({ cuid });
    if (!subscription) {
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Subscription' }),
      });
    }

    const config = subscriptionPlanConfig.getConfig(subscription.planName);
    const totalAllowed = config.seatPricing.includedSeats + subscription.seats.additional;
    const availableSeats = totalAllowed - subscription.resourceTracker.seatCount;
    const canPurchaseMore = subscription.seats.additional < config.seatPricing.maxAdditionalSeats;

    return {
      availableSeats: Math.max(0, availableSeats),
      currentSeats: subscription.resourceTracker.seatCount,
      totalAllowed,
      includedSeats: config.seatPricing.includedSeats,
      additionalSeats: subscription.seats.additional,
      canPurchaseMore,
      maxAdditionalSeats: config.seatPricing.maxAdditionalSeats,
    };
  }

  /**
   * Update additional seat count (purchase or remove)
   * Positive delta = purchase seats, negative delta = remove seats
   *
   * BILLING STRUCTURE:
   * - Purchased seats are PERSISTENT (carry over month-to-month)
   * - additionalSeatsCount is stored in subscription document
   * - additionalSeatsCost and totalMonthlyPrice are updated
   *
   * STRIPE INTEGRATION:
   * - Uses subscription items API (e.g., 'growth_seats', 'portfolio_seats')
   * - First purchase: Creates new subscription item
   * - Subsequent changes: Updates existing subscription item quantity
   * - Delta to zero: Deletes subscription item entirely
   * - Stripe handles automatic proration for current billing cycle
   * - Future renewals automatically include seat costs
   *
   * @param cuid - Client unique identifier
   * @param seatDelta - Number of seats to add (positive) or remove (negative)
   * @returns Updated subscription with new seat count and pricing
   */
  async updateAdditionalSeats(
    cuid: string,
    seatDelta: number
  ): IPromiseReturnedData<ISubscriptionDocument> {
    if (seatDelta === 0) {
      throw new BadRequestError({ message: t('subscription.errors.seatChangeCannotBeZero') });
    }

    const session = await this.subscriptionDAO.startSession();

    try {
      const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
        const subscription = await this.subscriptionDAO.findFirst(
          { cuid },
          undefined,
          undefined,
          cxtsession
        );
        if (!subscription) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Subscription' }),
          });
        }

        if (subscription.planName === 'essential') {
          throw new BadRequestError({
            message: t('subscription.errors.seatsNotAvailableOnEssential'),
          });
        }

        const config = subscriptionPlanConfig.getConfig(subscription.planName);
        const newAdditionalCount = subscription.seats.additional + seatDelta;

        // Validate new count is within allowed range
        if (newAdditionalCount < 0) {
          throw new BadRequestError({
            message: t('subscription.errors.cannotRemoveSeats'),
          });
        }

        if (newAdditionalCount > config.seatPricing.maxAdditionalSeats) {
          throw new BadRequestError({
            message: t('subscription.errors.seatLimitExceeded'),
          });
        }

        // If removing seats, check current usage won't exceed new limit
        if (seatDelta < 0) {
          const maxAllowedAfterRemoval = config.seatPricing.includedSeats + newAdditionalCount;
          if (subscription.resourceTracker.seatCount > maxAllowedAfterRemoval) {
            const _needToArchive = subscription.resourceTracker.seatCount - maxAllowedAfterRemoval;
            throw new BadRequestError({
              message: t('subscription.errors.cannotRemoveSeatsActiveUsers'),
            });
          }
        }

        // Stripe integration - Add, update, or delete subscription item
        let seatItemId: string | undefined = subscription.billing?.seatItemId;

        if (subscription.billing?.subscriberId && subscription.billing.provider === 'stripe') {
          try {
            // Choose correct lookup key based on subscription's billing interval
            const seatLookupKey =
              subscription.billingInterval === 'annual'
                ? config.seatPricing.lookUpKeys?.annual || config.seatPricing.lookUpKey
                : config.seatPricing.lookUpKeys?.monthly || config.seatPricing.lookUpKey;

            // PROACTIVE VALIDATION: Verify billing interval match BEFORE calling payment gateway
            if (newAdditionalCount > 0) {
              const stripePrice = await this.paymentGatewayService.getPriceByLookupKey(
                IPaymentGatewayProvider.STRIPE,
                seatLookupKey
              );

              if (!stripePrice) {
                const _intervalName =
                  subscription.billingInterval === 'annual' ? 'annual' : 'monthly';
                throw new BadRequestError({
                  message: t('common.errors.operationFailedContact', {
                    action: 'add seats to your subscription',
                  }),
                });
              }

              // Validate interval match
              const priceInterval = stripePrice.recurring?.interval; // 'month' or 'year'
              const subInterval = subscription.billingInterval; // 'monthly' or 'annual'

              const intervalsMatch =
                (priceInterval === 'month' && subInterval === 'monthly') ||
                (priceInterval === 'year' && subInterval === 'annual');

              if (!intervalsMatch) {
                const _priceIntervalName = priceInterval === 'month' ? 'monthly' : 'yearly';
                const _subIntervalName = subInterval === 'monthly' ? 'monthly' : 'yearly';
                throw new BadRequestError({
                  message: t('common.errors.operationFailedContact', {
                    action: 'add seats due to a billing configuration issue',
                  }),
                });
              }

              this.log.info(
                { seatLookupKey, priceInterval, subInterval },
                'Billing interval validation passed'
              );
            }

            // Get subscription with items to check if seat item exists
            const stripeSubResult = await this.paymentGatewayService.getSubscriptionWithItems(
              IPaymentGatewayProvider.STRIPE,
              subscription.billing.subscriberId
            );

            if (!stripeSubResult.success || !stripeSubResult.data) {
              throw new InternalServerError({
                message: t('common.errors.operationFailed', {
                  action: 'retrieve subscription details',
                }),
              });
            }

            const stripeSubscription = stripeSubResult.data;

            // Find existing seat item (check both new and old lookup keys for backward compatibility)
            const seatItem = stripeSubscription.items?.data?.find(
              (item: any) =>
                item.price?.lookup_key === seatLookupKey ||
                item.price?.lookup_key === config.seatPricing.lookUpKey
            );

            if (newAdditionalCount === 0) {
              // Remove all seats - delete subscription item if it exists
              if (seatItem) {
                this.log.info(
                  { itemId: seatItem.id },
                  'Deleting seat item from Stripe (removing all additional seats)'
                );

                const deleteResult = await this.paymentGatewayService.deleteSubscriptionItem(
                  IPaymentGatewayProvider.STRIPE,
                  seatItem.id
                );

                if (!deleteResult.success) {
                  throw new BadRequestError({
                    message:
                      deleteResult.message ||
                      t('common.errors.operationFailed', { action: 'remove seats' }),
                  });
                }

                this.log.info('Seat item deleted from Stripe successfully');
              }
              seatItemId = undefined;
            } else if (!seatItem) {
              this.log.info(
                { cuid, lookupKey: seatLookupKey, quantity: newAdditionalCount },
                'Adding seat subscription item'
              );

              const addResult = await this.paymentGatewayService.addSubscriptionItem(
                IPaymentGatewayProvider.STRIPE,
                subscription.billing.subscriberId,
                seatLookupKey,
                newAdditionalCount
              );

              if (!addResult.success || !addResult.data) {
                throw new BadRequestError({
                  message:
                    addResult.message ||
                    t('common.errors.operationFailed', { action: 'add seats' }),
                });
              }

              seatItemId = addResult.data.id;
              this.log.info(
                { seatItemId, quantity: newAdditionalCount },
                'Seat item created in Stripe'
              );
            } else {
              this.log.info(
                {
                  itemId: seatItem.id,
                  oldQuantity: seatItem.quantity,
                  newQuantity: newAdditionalCount,
                },
                'Updating seat item quantity in Stripe'
              );

              const updateResult = await this.paymentGatewayService.updateSubscriptionItemQuantity(
                IPaymentGatewayProvider.STRIPE,
                seatItem.id,
                newAdditionalCount
              );

              if (!updateResult.success) {
                throw new BadRequestError({
                  message:
                    updateResult.message ||
                    t('common.errors.operationFailed', { action: 'update seat quantity' }),
                });
              }

              seatItemId = seatItem.id;
              this.log.info(
                { seatItemId, newQuantity: newAdditionalCount },
                'Seat item quantity updated'
              );
            }
          } catch (stripeError) {
            this.log.error(
              { error: stripeError, cuid },
              'Stripe integration failed for seat update'
            );
            // If it's already a BadRequestError with a user-friendly message, rethrow it
            if (stripeError instanceof BadRequestError) {
              throw stripeError;
            }

            // Otherwise, wrap in user-friendly error
            const _errorMessage =
              stripeError instanceof Error ? stripeError.message : 'Unknown error';
            throw new BadRequestError({
              message: t('common.errors.operationFailedContact', { action: 'update seats' }),
            });
          }
        }

        // Calculate new pricing — all values in cents to stay consistent with totalMonthlyPrice
        const newAdditionalCost = FinancialCalculator.seatCost(
          newAdditionalCount,
          config.seatPricing.additionalSeatPriceCents
        );
        const monthlyCostChange = FinancialCalculator.seatCost(
          seatDelta,
          config.seatPricing.additionalSeatPriceCents
        );
        const currentMonthlyPrice = subscription.totalMonthlyPrice ?? 0;

        const updateFields: any = {
          $inc: { 'seats.additional': seatDelta },
          $set: {
            'seats.additionalCost': newAdditionalCost,
            totalMonthlyPrice: new Decimal(currentMonthlyPrice).plus(monthlyCostChange).toNumber(),
          },
        };

        // Store or clear seat item ID
        if (seatItemId) {
          updateFields.$set['billing.seatItemId'] = seatItemId;
        } else if (newAdditionalCount === 0) {
          updateFields.$unset = { 'billing.seatItemId': '' };
        }

        const updatedSubscription = await this.subscriptionDAO.update(
          { _id: subscription._id },
          updateFields,
          { new: true },
          cxtsession
        );

        if (!updatedSubscription) {
          throw new BadRequestError({
            message: t('common.errors.operationFailed', { action: 'update subscription' }),
          });
        }

        this.log.info(
          {
            cuid,
            seatDelta,
            newTotal: newAdditionalCount,
            costPerSeat: FinancialCalculator.fromCents(config.seatPricing.additionalSeatPriceCents),
            monthlyCostChange,
            seatItemId,
          },
          `Seats ${seatDelta > 0 ? 'purchased' : 'removed'} successfully`
        );

        return updatedSubscription;
      });

      // Send SSE notification
      const _action = seatDelta > 0 ? 'purchased' : 'removed';
      await this.notifyAccountAdminViaSSE(result.cuid, {
        type: 'seats_purchased',
        subscription: {
          plan: result.planName,
          additionalSeats: result.seats.additional,
          totalMonthlyCost: result.totalMonthlyPrice,
        },
        message: t('common.success.updated', { resource: 'Seats' }),
      });

      return { data: result, success: true };
    } catch (error) {
      this.log.error({ error, cuid, seatDelta }, 'Error updating seat count');
      throw error;
    }
  }

  async initSubscriptionPayment(
    ctx: IRequestContext,
    checkoutData: {
      successUrl?: string;
      cancelUrl?: string;
      billingInterval?: 'monthly' | 'annual';
      lookUpKey?: string;
      planName?: string;
      priceId: string;
    }
  ): IPromiseReturnedData<{
    checkoutUrl?: string;
    sessionId?: string;
    message?: string;
    activated?: boolean;
  }> {
    try {
      const { currentuser } = ctx;
      const cuid = currentuser!.client.cuid;

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
      }

      let subscription = await this.subscriptionDAO.findFirst({ cuid });
      if (!subscription) {
        // Subscription record missing (e.g. DB was reset). Auto-create it from checkout data.
        if (!checkoutData.planName || !checkoutData.billingInterval) {
          throw new BadRequestError({
            message: t('common.errors.notFound', { resource: 'Subscription' }),
          });
        }

        const createResult = await this.createSubscription(client._id.toString(), {
          planName: checkoutData.planName as PlanName,
          planId: checkoutData.priceId,
          planLookUpKey: checkoutData.lookUpKey,
          billingInterval: checkoutData.billingInterval,
        });
        if (!createResult.success || !createResult.data) {
          throw new BadRequestError({
            message:
              createResult.message ||
              t('common.errors.operationFailed', { action: 'initialize subscription' }),
          });
        }
        subscription = createResult.data;
      }

      // Free plan: activate directly without Stripe checkout
      if (checkoutData.planName === 'essential') {
        // Linked accounts run on a shared paid plan, so it can't drop to free
        if (client.subscription || (await this.clientDAO.hasLinkedAccount(client))) {
          throw new BadRequestError({ message: t('auth.errors.linkedAccount.keepPaidPlan') });
        }
        await this.subscriptionDAO.activateEssentialPlan(subscription._id.toString());
        await this.notifyAccountAdminViaSSE(cuid, {
          type: 'subscription_activated',
          subscription: { plan: 'essential', status: 'active' },
          message: t('subscription.success.essentialActivated'),
        });
        return { data: { activated: true }, success: true };
      }

      const hasActiveStripeSubscription = !!subscription.billing?.subscriberId;
      // INACTIVE subscriptions need a new checkout session (reactivation flow).
      // Treat them the same as PENDING_PAYMENT — redirect through Stripe checkout.
      const isInitialPayment =
        subscription.status === ISubscriptionStatus.PENDING_PAYMENT ||
        subscription.status === ISubscriptionStatus.INACTIVE ||
        !hasActiveStripeSubscription;
      const isUpdate =
        subscription.status === ISubscriptionStatus.ACTIVE && hasActiveStripeSubscription;

      const priceId = checkoutData.priceId || subscription.billing.planId;
      if (!priceId) {
        throw new InternalServerError({
          message: t('common.errors.operationFailedContact', { action: 'process plan pricing' }),
        });
      }

      if (isInitialPayment) {
        const checkoutResult = await this.createCheckoutSession({
          subscriptionId: subscription._id.toString(),
          email: currentuser!.email,
          name: currentuser!.displayName || currentuser!.fullname || undefined,
          priceId,
          successUrl: checkoutData.successUrl!,
          cancelUrl: checkoutData.cancelUrl!,
        });

        if (!checkoutResult.success || !checkoutResult.data) {
          throw new BadRequestError({
            message:
              checkoutResult.message ||
              t('common.errors.operationFailed', { action: 'create checkout session' }),
          });
        }

        return {
          data: checkoutResult.data,
          success: true,
          message: t('common.success.created', { resource: 'Checkout session' }),
        };
      }

      if (isUpdate) {
        const stripeSubscriptionId = subscription.billing?.subscriberId;
        if (!stripeSubscriptionId) {
          throw new BadRequestError({ message: t('subscription.errors.noActiveSubscription') });
        }

        // Block downgrades when current usage exceeds target plan limits
        const targetPlanName = (checkoutData.planName as PlanName) || subscription.planName;
        if (subscriptionPlanConfig.isDowngrade(subscription.planName, targetPlanName)) {
          const violations = subscriptionPlanConfig.validateDowngradeLimits(targetPlanName, {
            seats: subscription.resourceTracker.seatCount,
            properties: subscription.resourceTracker.propertyCount,
            units: subscription.resourceTracker.unitCount,
          });

          if (violations.length > 0) {
            const targetName = subscriptionPlanConfig.getDisplayName(targetPlanName);
            throw new BadRequestError({
              message: `Cannot downgrade to ${targetName}: your account has ${violations.join(', ')}. Please reduce usage before downgrading.`,
            });
          }
        }

        const session = await this.subscriptionDAO.startSession();
        try {
          const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
            const updateResult = await this.paymentGatewayService.updateSubscription(
              IPaymentGatewayProvider.STRIPE,
              stripeSubscriptionId,
              priceId
            );

            if (!updateResult.success) {
              throw new BadRequestError({
                message:
                  updateResult.message ||
                  t('common.errors.operationFailed', { action: 'update subscription' }),
              });
            }

            const newPlanName = (checkoutData.planName as PlanName) || subscription.planName;
            const planConfig = subscriptionPlanConfig.getConfig(newPlanName);
            const interval =
              checkoutData.billingInterval || subscription.billingInterval || 'monthly';

            // Recalculate seat costs with the new plan's pricing
            const newSeatCost = FinancialCalculator.seatCost(
              subscription.seats.additional ?? 0,
              planConfig.seatPricing.additionalSeatPriceCents
            );

            // Update local DB (endDate will be updated by Stripe webhook)
            const updatedSubscription = await this.subscriptionDAO.update(
              { _id: subscription._id },
              {
                $set: {
                  planName: newPlanName,
                  billingInterval: interval,
                  entitlements: planConfig.features,
                  'seats.additionalCost': newSeatCost,
                  totalMonthlyPrice: planConfig.pricing[interval].priceInCents + newSeatCost,
                  'billing.planId': priceId,
                  'billing.planLookUpKey': checkoutData.lookUpKey,
                },
              },
              undefined,
              cxtsession
            );

            if (!updatedSubscription) {
              throw new BadRequestError({
                message: t('common.errors.operationFailed', { action: 'update subscription' }),
              });
            }

            return updatedSubscription;
          });

          // Deactivate feature-specific resources on downgrade
          if (subscriptionPlanConfig.isDowngrade(subscription.planName, targetPlanName)) {
            const targetConfig = subscriptionPlanConfig.getConfig(targetPlanName);
            if (!targetConfig.features.reportingAnalytics) {
              this.emitterService.emit(EventTypes.PLAN_DOWNGRADED, {
                cuid,
                fromPlan: subscription.planName,
                toPlan: targetPlanName,
                disabledFeatures: ['reportingAnalytics'],
              });
            }
          }

          // Invalidate cache
          try {
            const cacheKey = `billing_history:${result.cuid}`;
            await this.authCache.client.DEL(cacheKey);
          } catch (error) {
            this.log.warn({ error }, 'Failed to invalidate billing history cache');
          }

          // Notify
          await this.notifyAccountAdminViaSSE(result.cuid, {
            type: 'subscription_updated',
            subscription: {
              plan: result.planName,
              status: result.status,
              endDate: result.endDate,
            },
            message: t('common.success.updated', { resource: 'Subscription' }),
          });

          return {
            data: { message: t('common.success.updated', { resource: 'Subscription' }) }, // NO checkoutUrl
            success: true,
            message: t('common.success.updated', { resource: 'Subscription' }),
          };
        } catch (error) {
          this.log.error({ error }, 'Error updating subscription');
          throw error;
        }
      }

      throw new InternalServerError({ message: t('subscription.errors.unexpectedStatus') });
    } catch (error) {
      this.log.error({ error }, 'Error initiating subscription payment');
      throw error;
    }
  }

  private formatPrice(priceInCents: number, currency: string = 'usd'): string {
    if (priceInCents === 0) return FinancialCalculator.formatCurrency(0, currency.toUpperCase());
    return FinancialCalculator.formatCurrency(priceInCents, currency.toUpperCase());
  }

  // WEBHOOKS — delegated to SubscriptionWebhookService
  async handleSubscriptionCreated(data: {
    stripeSubscriptionId: string;
    stripeCustomerId: string;
  }): Promise<void> {
    return this.subscriptionWebhookService.handleSubscriptionCreated(data);
  }

  async handlePaymentFailed(data: {
    stripeSubscriptionId: string;
    invoiceId: string;
    attemptCount?: number;
  }): IPromiseReturnedData<ISubscriptionDocument> {
    return this.subscriptionWebhookService.handlePaymentFailed(data);
  }

  async handleInvoicePaid(rawInvoice: any): Promise<void> {
    return this.subscriptionWebhookService.handleInvoicePaid(rawInvoice);
  }

  async handleInvoicePaymentFailed(rawInvoice: any): Promise<void> {
    return this.subscriptionWebhookService.handleInvoicePaymentFailed(rawInvoice);
  }

  async handleSubscriptionUpdated(data: {
    stripeSubscriptionId: string;
    stripeCustomerId?: string;
    status: string;
    currentPeriodStart?: number;
    currentPeriodEnd?: number;
    currency?: string;
    items?: any[];
  }): IPromiseReturnedData<ISubscriptionDocument> {
    return this.subscriptionWebhookService.handleSubscriptionUpdated(data);
  }

  async handleSubscriptionCanceled(data: {
    stripeSubscriptionId: string;
    canceledAt: number;
  }): IPromiseReturnedData<ISubscriptionDocument | null> {
    return this.subscriptionWebhookService.handleSubscriptionCanceled(data);
  }

  async processExpiredSubscriptions(): Promise<void> {
    try {
      const now = new Date();

      const expiredSubscriptions = await Subscription.find({
        status: ISubscriptionStatus.ACTIVE,
        endDate: { $lt: now },
        planName: { $ne: 'essential' },
      });

      const gracePeriodExpired = await Subscription.find({
        status: ISubscriptionStatus.PAST_DUE,
        pendingDowngradeAt: { $lt: now },
        planName: { $ne: 'essential' },
      });

      const toDeactivate = [...expiredSubscriptions, ...gracePeriodExpired];

      if (toDeactivate.length === 0) {
        this.log.info('No expired or past-due subscriptions found');
        return;
      }

      this.log.info(
        {
          expiredCount: expiredSubscriptions.length,
          gracePeriodExpiredCount: gracePeriodExpired.length,
        },
        'Processing subscriptions to deactivate'
      );

      for (const subscription of toDeactivate) {
        try {
          const isPastDue = subscription.status === ISubscriptionStatus.PAST_DUE;

          await this.subscriptionDAO.update(
            { _id: subscription._id },
            { $set: { status: ISubscriptionStatus.INACTIVE } }
          );

          await this.syncPayoutSchedule(subscription.cuid, ISubscriptionStatus.INACTIVE);

          await this.notifyAccountAdminViaSSE(subscription.cuid, {
            type: isPastDue ? 'subscription_expired' : 'subscription_updated',
            subscription: {
              plan: subscription.planName,
              status: ISubscriptionStatus.INACTIVE,
              endDate: subscription.endDate,
            },
            message: isPastDue
              ? t('subscription.errors.gracePeriodEnded')
              : t('subscription.errors.subscriptionExpired'),
          });

          this.log.info(
            { subscriptionId: subscription._id, cuid: subscription.cuid, wasPastDue: isPastDue },
            'Marked subscription as inactive'
          );
        } catch (error) {
          this.log.error(
            { error, subscriptionId: subscription._id },
            'Failed to process expired subscription'
          );
        }
      }
    } catch (error) {
      this.log.error({ error }, 'Error in processExpiredSubscriptions cron job');
      throw error;
    }
  }

  private async syncPayoutSchedule(cuid: string, newStatus: ISubscriptionStatus): Promise<void> {
    try {
      // The client's own processor — vendor processors also carry the inviting client's cuid
      const paymentProcessor = await this.paymentProcessorDAO.findClientProcessor(cuid);
      if (!paymentProcessor?.accountId) return;

      if (
        newStatus === ISubscriptionStatus.INACTIVE ||
        newStatus === ISubscriptionStatus.PAST_DUE
      ) {
        if (paymentProcessor.payoutsPaused) return; // already paused

        await this.paymentGatewayService.updatePayoutSchedule(
          IPaymentGatewayProvider.STRIPE,
          paymentProcessor.accountId,
          'manual'
        );
        await this.paymentProcessorDAO.update(
          { _id: paymentProcessor._id },
          {
            $set: {
              payoutsPaused: true,
              payoutsPausedReason: `Subscription ${newStatus}`,
              payoutsPausedAt: new Date(),
            },
          }
        );
        this.log.info({ cuid, newStatus }, 'Payouts paused — subscription not active');
      } else if (newStatus === ISubscriptionStatus.ACTIVE && paymentProcessor.payoutsPaused) {
        await this.paymentGatewayService.updatePayoutSchedule(
          IPaymentGatewayProvider.STRIPE,
          paymentProcessor.accountId,
          'weekly',
          paymentProcessor.payoutWeeklyAnchor || 'monday'
        );
        await this.paymentProcessorDAO.update(
          { _id: paymentProcessor._id },
          {
            $set: { payoutsPaused: false },
            $unset: { payoutsPausedReason: '', payoutsPausedAt: '' },
          }
        );
        this.log.info({ cuid }, 'Payouts resumed — subscription reactivated');
      }
    } catch (error) {
      this.log.error({ error, cuid, newStatus }, 'Failed to sync payout schedule — non-blocking');
    }
  }

  /**
   * Admin utility: pull live subscription data from Stripe and overwrite endDate
   * (and status) in the DB. Useful when a webhook was missed and the billing date
   * is stale. Returns the updated subscription document.
   */
  async syncFromStripe(cuid: string): IPromiseReturnedData<ISubscriptionDocument> {
    try {
      const subscription = await this.subscriptionDAO.findFirst({ cuid });
      if (!subscription) {
        throw new BadRequestError({
          message: t('common.errors.notFound', { resource: 'Subscription' }),
        });
      }

      const customerId = subscription.billing?.customerId;
      const subscriberId = subscription.billing?.subscriberId;
      if (!customerId && !subscriberId) {
        throw new BadRequestError({ message: t('subscription.errors.noLinkedSubscription') });
      }

      // Fetch stored subscription first; if it's canceled, find the customer's current active one
      let stripeSub: any = null;

      if (subscriberId) {
        const result = await this.paymentGatewayService.getSubscriptionWithItems(
          IPaymentGatewayProvider.STRIPE,
          subscriberId
        );
        if (result.success && result.data) {
          stripeSub = result.data;
        }
      }

      // If stored subscription is canceled/inactive, look up the customer's active subscription
      if ((!stripeSub || stripeSub.status !== 'active') && customerId) {
        const activeSubscriptions = await this.paymentGatewayService.listCustomerSubscriptions(
          IPaymentGatewayProvider.STRIPE,
          customerId,
          { status: 'active', limit: 1 }
        );
        if (activeSubscriptions?.data?.[0]) {
          stripeSub = activeSubscriptions.data[0];
        }
      }

      if (!stripeSub) {
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'retrieve subscription details' }),
        });
      }
      const updateData: Record<string, unknown> = {
        endDate: new Date(stripeSub.current_period_end * 1000),
        startDate: new Date(stripeSub.current_period_start * 1000),
      };

      // Link the new subscriber ID if it changed (e.g. upgrade created a new subscription)
      if (stripeSub.id && stripeSub.id !== subscriberId) {
        updateData['billing.subscriberId'] = stripeSub.id;
      }

      if (stripeSub.status === 'active') {
        updateData.status = ISubscriptionStatus.ACTIVE;
      }

      // Card on file is otherwise only captured by the invoice.paid webhook — if that
      // was missed (or raced the subscription link), the UI shows no payment method.
      Object.assign(updateData, await this.getCardDetailsUpdate(stripeSub));

      // Sync planName from Stripe price lookup_key
      let activePlanName = subscription.planName;
      for (const item of stripeSub.items?.data ?? []) {
        const lookupKey = item.price?.lookup_key;
        if (!lookupKey) continue;
        const resolvedPlan = subscriptionPlanConfig.resolvePlanByLookupKey(lookupKey);
        if (resolvedPlan) {
          if (resolvedPlan !== subscription.planName) {
            updateData.planName = resolvedPlan;
            updateData.entitlements = subscriptionPlanConfig.getConfig(resolvedPlan).features;
            if (item.price?.id) updateData['billing.planId'] = item.price.id;
            this.log.info(
              { cuid, oldPlan: subscription.planName, newPlan: resolvedPlan },
              'Plan name synced from Stripe (was out of date)'
            );
          }
          activePlanName = resolvedPlan;
          break;
        }
      }

      // Sync seats from Stripe items and recalculate costs with the active plan's pricing
      const activeConfig = subscriptionPlanConfig.getConfig(activePlanName);
      const billingInterval = subscription.billingInterval || 'monthly';
      const stripeItemsList = stripeSub.items?.data ?? [];

      // Collect seat lookup keys from all plans (seat item may have old plan's key)
      const allSeatKeys = new Set<string>();
      for (const pn of [subscription.planName, activePlanName]) {
        const c = subscriptionPlanConfig.getConfig(pn);
        if (c.seatPricing.lookUpKeys?.monthly) allSeatKeys.add(c.seatPricing.lookUpKeys.monthly);
        if (c.seatPricing.lookUpKeys?.annual) allSeatKeys.add(c.seatPricing.lookUpKeys.annual);
        if (c.seatPricing.lookUpKey) allSeatKeys.add(c.seatPricing.lookUpKey);
      }

      const seatItem = stripeItemsList.find((item: any) => allSeatKeys.has(item.price?.lookup_key));

      let seatCost = 0;
      if (seatItem) {
        const qty = seatItem.quantity || 0;
        seatCost = FinancialCalculator.seatCost(
          qty,
          activeConfig.seatPricing.additionalSeatPriceCents
        );
        updateData['seats.additional'] = qty;
        updateData['seats.additionalCost'] = seatCost;
        if (seatItem.id) updateData['billing.seatItemId'] = seatItem.id;
      } else if (subscription.seats.additional > 0) {
        updateData['seats.additional'] = 0;
        updateData['seats.additionalCost'] = 0;
      }

      updateData.totalMonthlyPrice = activeConfig.pricing[billingInterval].priceInCents + seatCost;

      const updated = await this.subscriptionDAO.update(
        { _id: subscription._id },
        { $set: updateData }
      );

      if (!updated) {
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'sync subscription' }),
        });
      }

      // Invalidate all caches so the UI reflects the updated plan
      try {
        await Promise.all([
          this.authCache.client.DEL(`billing_history:${cuid}`),
          this.subscriptionCache.invalidate(cuid),
        ]);
      } catch (err) {
        this.log.warn({ err, cuid }, 'Cache invalidation after sync failed');
      }

      this.log.info(
        { cuid, stripeSubId: stripeSub.id, planName: updateData.planName },
        'Subscription synced from Stripe'
      );

      return { success: true, data: updated };
    } catch (error) {
      this.log.error({ error, cuid }, 'syncFromStripe failed');
      throw error;
    }
  }

  /** billing.cardLast4/cardBrand from the Stripe subscription's default payment method. */
  private async getCardDetailsUpdate(stripeSub: any): Promise<Record<string, string>> {
    const defaultPm = stripeSub?.default_payment_method;
    const paymentMethodId = typeof defaultPm === 'string' ? defaultPm : defaultPm?.id;
    if (!paymentMethodId) return {};

    const result = await this.paymentGatewayService.retrievePaymentMethod(
      IPaymentGatewayProvider.STRIPE,
      paymentMethodId
    );
    const pm = result.success ? result.data : null;
    if (!pm?.last4) return {};

    // For cards, retrievePaymentMethod puts the card brand (visa, mastercard…) in bankName
    return {
      'billing.cardLast4': pm.last4,
      'billing.cardBrand': pm.bankName || pm.type,
    };
  }

  getCronJobs() {
    return [
      {
        name: 'mark-expired-subscriptions',
        schedule: '15 1 * * *', // Daily at 1:15 AM UTC
        handler: this.processExpiredSubscriptions.bind(this),
        enabled: true,
        service: 'SubscriptionService',
        description: 'Mark subscriptions as inactive when past end date',
        timeout: 300000, // 5 minutes
      },
    ];
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.UNIT_BATCH_CREATED, (p) => this.handleUnitBatchCreated(p));
    this.emitterService.on(EventTypes.INVITATION_SENT, (p) => this.handleInvitationSent(p));
    this.emitterService.on(EventTypes.INVITATION_ACCEPTED, (p) => this.handleInvitationAccepted(p));
    this.emitterService.on(EventTypes.INVITATION_EXPIRED, (p) => this.handleInvitationExpired(p));
    this.emitterService.on(EventTypes.INVITATION_REVOKED, (p) => this.handleInvitationRevoked(p));
    this.emitterService.on(EventTypes.USER_ARCHIVED, (p) => this.handleUserArchived(p));

    this.log.debug('Subscription service event listeners setup complete');
  }

  /**
   * Handle batch unit creation - increment cumulative unit counter
   * Note: Archived units still count toward limits to prevent gaming
   */
  private async handleUnitBatchCreated(payload: any): Promise<void> {
    try {
      const { cuid, unitsCreated } = payload;
      if (!cuid || unitsCreated === undefined) {
        this.log.warn('Unit batch created event missing required fields', { payload });
        return;
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.warn({ cuid }, 'Client not found for unit batch creation event');
        return;
      }

      if (unitsCreated > 0) {
        await this.subscriptionDAO.updateResourceCount('propertyUnit', client._id, unitsCreated);
        this.log.info({ cuid, clientId: client._id, unitsCreated }, 'Unit counter incremented');
      }
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling unit batch created event');
    }
  }

  private isEmployeeRole(role: string): boolean {
    const EMPLOYEE_ROLES = ['super-admin', 'admin', 'manager', 'staff'];
    return EMPLOYEE_ROLES.includes(role);
  }

  /**
   * Handle invitation sent - increment seat counter for employee roles only
   * Validates against total allowed seats (includedSeats + additionalSeatsCount)
   */
  private async handleInvitationSent(payload: any): Promise<void> {
    try {
      const { cuid, role } = payload;
      if (!cuid || !role) return;

      if (!this.isEmployeeRole(role)) {
        this.log.debug({ cuid, role }, 'Skipping seat increment - not an employee role');
        return;
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) return;

      const subscription = await this.subscriptionDAO.findFirst({ client: client._id });
      if (!subscription) {
        this.log.warn({ cuid }, 'Subscription not found for seat increment');
        return;
      }

      const config = subscriptionPlanConfig.getConfig(subscription.planName);
      const maxAllowedSeats = config.seatPricing.includedSeats + subscription.seats.additional;

      const result = await this.subscriptionDAO.updateResourceCount(
        'seat',
        client._id,
        1,
        maxAllowedSeats
      );

      if (!result) {
        this.log.error(
          { cuid, currentSeats: subscription.resourceTracker.seatCount, maxAllowedSeats },
          'Seat limit reached - invitation should have been blocked'
        );
        throw new BadRequestError({
          message: t('subscription.errors.seatLimitReached'),
        });
      }

      this.log.info({ cuid, role }, 'Seat counter incremented for invitation sent');
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling invitation sent event');
      throw error;
    }
  }

  /**
   * Handle invitation accepted - seat already counted when sent, no action needed
   */
  private async handleInvitationAccepted(payload: any): Promise<void> {
    try {
      const { cuid, role } = payload;
      this.log.debug({ cuid, role }, 'Invitation accepted - seat already counted');
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling invitation accepted event');
    }
  }

  /**
   * Handle invitation expired - decrement seat counter for employee roles
   */
  private async handleInvitationExpired(payload: any): Promise<void> {
    try {
      const { cuid, role } = payload;
      if (!cuid || !role) return;

      if (!this.isEmployeeRole(role)) {
        this.log.debug({ cuid, role }, 'Skipping seat decrement - not an employee role');
        return;
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) return;

      const result = await this.subscriptionDAO.updateResourceCount('seat', client._id, -1);
      if (!result) {
        this.log.warn(
          { cuid, role },
          'Failed to decrement seat counter - counter may already be at zero'
        );
        return;
      }
      this.log.info({ cuid, role }, 'Seat counter decremented for expired invitation');
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling invitation expired event');
    }
  }

  /**
   * Handle invitation revoked - decrement seat counter for employee roles
   */
  private async handleInvitationRevoked(payload: any): Promise<void> {
    try {
      const { cuid, role } = payload;
      if (!cuid || !role) return;

      if (!this.isEmployeeRole(role)) {
        this.log.debug({ cuid, role }, 'Skipping seat decrement - not an employee role');
        return;
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) return;

      const result = await this.subscriptionDAO.updateResourceCount('seat', client._id, -1);
      if (!result) {
        this.log.warn(
          { cuid, role },
          'Failed to decrement seat counter - counter may already be at zero'
        );
        return;
      }
      this.log.info({ cuid, role }, 'Seat counter decremented for revoked invitation');
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling invitation revoked event');
    }
  }

  /**
   * Handle user archival - decrement seat counter for employee roles only
   * Frees up seat capacity when employees are removed from the organization
   */
  private async handleUserArchived(payload: any): Promise<void> {
    try {
      const { cuid, roles } = payload;
      if (!cuid || !roles) {
        this.log.warn('User archived event missing required fields', { payload });
        return;
      }

      // Check if user has any employee role
      const hasEmployeeRole = roles.some((role: string) => this.isEmployeeRole(role));
      if (!hasEmployeeRole) {
        this.log.debug({ cuid, roles }, 'Skipping seat decrement - not an employee role');
        return;
      }

      const client = await this.clientDAO.getClientByCuid(cuid);
      if (!client) {
        this.log.warn({ cuid }, 'Client not found for user archived event');
        return;
      }

      const result = await this.subscriptionDAO.updateResourceCount('seat', client._id, -1);
      if (!result) {
        this.log.warn(
          { cuid, roles },
          'Failed to decrement seat counter - counter may already be at zero'
        );
        return;
      }
      this.log.info({ cuid, roles }, 'Seat counter decremented for archived employee');
    } catch (error) {
      this.log.error({ error, payload }, 'Error handling user archived event');
    }
  }

  cleanupEventListeners(): void {
    this.emitterService.removeAllListeners(EventTypes.UNIT_BATCH_CREATED);
    this.emitterService.removeAllListeners(EventTypes.INVITATION_SENT);
    this.emitterService.removeAllListeners(EventTypes.INVITATION_ACCEPTED);
    this.emitterService.removeAllListeners(EventTypes.INVITATION_EXPIRED);
    this.emitterService.removeAllListeners(EventTypes.INVITATION_REVOKED);
    this.emitterService.removeAllListeners(EventTypes.USER_ARCHIVED);
    this.log.info('Subscription service event listeners removed');
  }
}
