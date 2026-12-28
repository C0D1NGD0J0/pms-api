import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { UserDAO } from '@dao/userDAO';
import { ClientDAO } from '@dao/clientDAO';
import { createLogger } from '@utils/index';
import { EmailQueue } from '@queues/email.queue';
import { FinancialCalculator } from '@utils/financial';
import { SSEService } from '@services/sse/sse.service';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { BadRequestError } from '@shared/customErrors';
import { SubscriptionCache, AuthCache } from '@caching/index';
import { PaymentProcessorDAO } from '@dao/paymentProcessorDAO';
import { PaymentGatewayService } from '@services/paymentGateway';
import { StripeService } from '@services/external/stripe/stripe.service';
import {
  IPaymentGatewayProvider,
  ISubscriptionDocument,
  IPromiseReturnedData,
  ISubscriptionStatus,
  MailType,
} from '@interfaces/index';

import {
  subscriptionPlanConfig,
  SubscriptionPlanConfig,
  overageFor,
} from './subscription_plans.config';

interface IConstructor {
  subscriptionPlanConfig: SubscriptionPlanConfig;
  paymentGatewayService: PaymentGatewayService;
  paymentProcessorDAO: PaymentProcessorDAO;
  subscriptionCache: SubscriptionCache;
  subscriptionDAO: SubscriptionDAO;
  stripeService: StripeService;
  sseService: SSEService;
  emailQueue: EmailQueue;
  clientDAO: ClientDAO;
  authCache: AuthCache;
  userDAO: UserDAO;
}

export class SubscriptionWebhookService {
  private userDAO: UserDAO;
  private clientDAO: ClientDAO;
  private authCache: AuthCache;
  private subscriptionCache: SubscriptionCache;
  private sseService: SSEService;
  private emailQueue: EmailQueue;
  private log: ReturnType<typeof createLogger>;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly subscriptionPlanConfig: SubscriptionPlanConfig;
  private readonly stripeService: StripeService;

  constructor({
    userDAO,
    clientDAO,
    authCache,
    subscriptionCache,
    sseService,
    emailQueue,
    subscriptionDAO,
    paymentProcessorDAO,
    paymentGatewayService,
    subscriptionPlanConfig,
    stripeService,
  }: IConstructor) {
    this.userDAO = userDAO;
    this.clientDAO = clientDAO;
    this.authCache = authCache;
    this.subscriptionCache = subscriptionCache;
    this.sseService = sseService;
    this.emailQueue = emailQueue;
    this.subscriptionDAO = subscriptionDAO;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.paymentGatewayService = paymentGatewayService;
    this.subscriptionPlanConfig = subscriptionPlanConfig;
    this.stripeService = stripeService;
    this.log = createLogger('SubscriptionWebhookService');
  }

  /**
   * Webhook handler: customer.subscription.created
   * Links the Stripe subscriberId to our subscription record.
   * Status/period updates are handled exclusively by customer.subscription.updated.
   */
  async handleSubscriptionCreated(data: {
    stripeSubscriptionId: string;
    stripeCustomerId: string;
  }): Promise<void> {
    const subscription = await this.subscriptionDAO.findFirst({
      'billing.customerId': data.stripeCustomerId,
    });

    if (!subscription) {
      this.log.warn(
        data,
        'customer.subscription.created: no local subscription found for customer'
      );
      return;
    }

    if (!subscription.billing?.subscriberId) {
      await this.subscriptionDAO.update(
        { _id: subscription._id },
        { $set: { 'billing.subscriberId': data.stripeSubscriptionId } }
      );
      this.log.info(
        { ...data, subscriptionId: subscription._id },
        'Linked Stripe subscriberId via customer.subscription.created'
      );
    }
  }

  async handlePaymentFailed(data: {
    stripeSubscriptionId: string;
    invoiceId: string;
    attemptCount?: number;
  }): IPromiseReturnedData<ISubscriptionDocument> {
    const session = await this.subscriptionDAO.startSession();

    try {
      const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
        const { stripeSubscriptionId, invoiceId, attemptCount } = data;

        const subscription = await this.subscriptionDAO.findFirst(
          { 'billing.subscriberId': stripeSubscriptionId },
          undefined,
          undefined,
          cxtsession
        );

        if (!subscription) {
          this.log.error({ stripeSubscriptionId }, 'Subscription not found for payment failure');
          throw new BadRequestError({ message: 'Subscription not found' });
        }

        const gracePeriodEndsAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        const updatedSubscription = await this.subscriptionDAO.update(
          { _id: subscription._id },
          {
            $set: {
              status: ISubscriptionStatus.PAST_DUE,
              pendingDowngradeAt: gracePeriodEndsAt,
            },
          },
          undefined,
          cxtsession
        );

        if (!updatedSubscription) {
          throw new BadRequestError({ message: 'Failed to update subscription' });
        }

        this.log.warn(
          {
            subscriptionId: subscription._id,
            stripeSubscriptionId,
            invoiceId,
            attemptCount,
            gracePeriodEndsAt,
          },
          'Payment failed - subscription marked past_due with 7-day grace period'
        );

        return updatedSubscription;
      });

      await this.notifyAccountAdminViaSSE(result.cuid, {
        type: 'payment_failed',
        subscription: {
          plan: result.planName,
          status: result.status,
          endDate: result.endDate,
        },
        message: 'Payment failed - please update your payment method',
      });

      return { data: result, success: true };
    } catch (error) {
      this.log.error({ error, data }, 'Error handling payment failure');
      throw error;
    }
  }

  /**
   * Webhook handler: invoice.paid
   * Saves card details to the subscription on first payment.
   * Status and period updates are handled exclusively by customer.subscription.updated.
   * Non-subscription invoices (rent) are silently ignored.
   */
  async handleInvoicePaid(rawInvoice: any): Promise<void> {
    const stripeSubscriptionId = this.extractSubscriptionId(rawInvoice);

    // Non-subscription invoice (e.g. rent) — handled elsewhere
    if (!stripeSubscriptionId) return;

    const billingReason: string = rawInvoice.billing_reason ?? '';
    if (billingReason !== 'subscription_cycle' && billingReason !== 'subscription_create') return;

    let subscription = await this.subscriptionDAO.findFirst({
      'billing.subscriberId': stripeSubscriptionId,
    });
    // On a new signup this can arrive before customer.subscription.created has linked the
    // subscriberId; skipping it then meant the card was never saved
    const stripeCustomerId =
      typeof rawInvoice.customer === 'string' ? rawInvoice.customer : rawInvoice.customer?.id;
    if (!subscription && stripeCustomerId) {
      subscription = await this.subscriptionDAO.findFirst({
        'billing.customerId': stripeCustomerId,
      });
    }

    if (!subscription) {
      this.log.warn({ stripeSubscriptionId }, 'invoice.paid: subscription not found');
      return;
    }

    const updateData: Record<string, any> = {};
    if (!subscription.billing?.subscriberId) {
      updateData['billing.subscriberId'] = stripeSubscriptionId;
    }

    // The end of the period this invoice paid for. Not invoice.period_end: on a renewal invoice
    // that's the end of the *previous* period (about when the invoice was created), so saving it
    // left the subscription "ending" right away and the expiry cron switched it off again.
    const paidPeriodEnd = this.getPaidPeriodEnd(rawInvoice);
    // Only overwrite if newer than what we have, to avoid racing customer.subscription.updated
    if (paidPeriodEnd && (!subscription.endDate || subscription.endDate < paidPeriodEnd)) {
      updateData.endDate = paidPeriodEnd;
    }
    const effectiveEndDate: Date | undefined = updateData.endDate ?? subscription.endDate;

    // Resilience: a successful payment is proof Stripe considers the subscription active.
    // Activate locally if customer.subscription.updated was missed (e.g. Railway sandbox sleep).
    // Only while that paid period is still running — a replayed old invoice proves nothing about
    // the current period (and would be expired again by the next cron run).
    const paidPeriodIsCurrent = !effectiveEndDate || effectiveEndDate > new Date();
    if (subscription.status !== ISubscriptionStatus.ACTIVE) {
      if (paidPeriodIsCurrent) {
        updateData.status = ISubscriptionStatus.ACTIVE;
      } else {
        this.log.warn(
          { stripeSubscriptionId, invoiceId: rawInvoice.id, endDate: effectiveEndDate },
          'invoice.paid: paid period already over — not reactivating'
        );
      }
    }

    // Save / refresh card details from the charge on every paid invoice.
    // Since Stripe API v2025-03-31, `charge` and `latest_charge` were removed
    // from the Invoice top-level — retrieve via payments sub-object expansion.
    try {
      const invoicePaymentDetails = await this.paymentGatewayService.getInvoicePaymentDetails(
        IPaymentGatewayProvider.STRIPE,
        rawInvoice.id
      );
      const rawChargeId = invoicePaymentDetails.data?.chargeId;
      if (rawChargeId) {
        const chargeResult = await this.paymentGatewayService.getCharge(
          IPaymentGatewayProvider.STRIPE,
          rawChargeId
        );
        if (chargeResult.data?.payment_method_details?.card) {
          const { last4, brand } = chargeResult.data.payment_method_details.card;
          if (last4) updateData['billing.cardLast4'] = last4;
          if (brand) updateData['billing.cardBrand'] = brand;
        }
      }

      // Fallback: if charge extraction didn't yield card details AND the DB doesn't already have
      // them, use the default card. Checkout puts it on the subscription, not the customer.
      if (!updateData['billing.cardLast4'] && !subscription.billing?.cardLast4) {
        try {
          const stripeSub = await this.stripeService.getSubscription(stripeSubscriptionId);
          let defaultPm: any = stripeSub?.default_payment_method;
          if (!defaultPm && subscription.billing?.customerId) {
            const customer = await this.stripeService.getCustomer(subscription.billing.customerId);
            defaultPm = customer?.invoice_settings?.default_payment_method;
          }
          const defaultPmId = typeof defaultPm === 'string' ? defaultPm : defaultPm?.id;
          if (defaultPmId) {
            const pm = await this.stripeService.retrievePaymentMethod(defaultPmId);
            if (pm?.last4) {
              updateData['billing.cardLast4'] = pm.last4;
              updateData['billing.cardBrand'] = pm.bankName || pm.type || 'card';
            }
          }
        } catch (pmErr) {
          this.log.warn({ pmErr }, 'invoice.paid: default payment method fetch failed');
        }
      }
    } catch (err) {
      this.log.warn({ err }, 'invoice.paid: failed to fetch card details from charge');
    }

    if (Object.keys(updateData).length > 0) {
      await this.subscriptionDAO.update({ _id: subscription._id }, { $set: updateData });
      this.log.info(
        { stripeSubscriptionId, billingReason, updateData },
        'invoice.paid: subscription synced'
      );
    }

    // Always bust cache and notify on successful renewal — even when
    // customer.subscription.updated already advanced the DB fields, the
    // cached currentUser may still hold stale subscription data.
    await this.notifyAccountAdminViaSSE(subscription.cuid, {
      type: 'subscription_renewed',
      subscription: {
        plan: subscription.planName,
        status: updateData.status ?? subscription.status,
        endDate: updateData.endDate ?? subscription.endDate,
      },
      message: 'Your subscription has been renewed',
    });

    if (Object.keys(updateData).length > 0) {
      // Queue subscription renewal receipt email to account admin
      if (billingReason === 'subscription_cycle') {
        try {
          const accountAdminId = await this.getAccountAdminId(subscription.cuid);

          if (accountAdminId) {
            const adminUser = await this.userDAO.findFirst({
              _id: new Types.ObjectId(accountAdminId),
              deletedAt: null,
            });
            if (adminUser?.email) {
              const adminName =
                adminUser.profile?.personalInfo?.firstName || adminUser.fullname || adminUser.email;
              const amount = rawInvoice.amount_paid
                ? FinancialCalculator.formatCurrency(
                    rawInvoice.amount_paid,
                    rawInvoice.currency || 'usd'
                  )
                : undefined;
              const nextBillingDate = updateData.endDate
                ? new Date(updateData.endDate).toLocaleDateString('en-US', {
                    month: 'long',
                    day: 'numeric',
                    year: 'numeric',
                  })
                : undefined;

              this.emailQueue.addToEmailQueue('subscriptionRenewalReceipt', {
                to: adminUser.email,
                emailType: MailType.SUBSCRIPTION_RENEWAL_RECEIPT,
                subject: '',
                data: {
                  adminName,
                  planName:
                    subscription.planName.charAt(0).toUpperCase() + subscription.planName.slice(1),
                  amount: amount || 'your plan rate',
                  nextBillingDate: nextBillingDate || 'N/A',
                },
              });
            }
          }
        } catch (err) {
          this.log.error({ err }, 'Failed to queue subscription renewal receipt email');
        }
      }
    }
  }

  /**
   * Webhook handler: invoice.payment_failed
   * Handles subscription payment failures only; silently ignores rent invoices.
   */
  async handleInvoicePaymentFailed(rawInvoice: any): Promise<void> {
    const stripeSubscriptionId = this.extractSubscriptionId(rawInvoice);

    if (!stripeSubscriptionId) {
      return;
    }

    await this.handlePaymentFailed({
      stripeSubscriptionId,
      invoiceId: rawInvoice.id,
      attemptCount: rawInvoice.attempt_count,
    });
  }

  /**
   * Bills manual payment records over the plan quota for the period that just ended, then
   * starts counting the new period. Runs only when Stripe's billing period actually advanced:
   * customer.subscription.updated also fires for plan, seat and status changes, and those must
   * not reset the counter. The reset is an atomic claim on the stored periodStart, so a
   * retried or concurrent webhook can't bill or reset the same period twice.
   * Overage that couldn't be invoiced is kept in unbilledOverageCents and billed with the next
   * period, so a Stripe failure never loses it. It's billed in the subscription's own currency,
   * because Stripe rejects an invoice item whose currency differs from the customer's.
   */
  private async closeManualRecordPeriod(
    subscription: ISubscriptionDocument,
    newPeriodStart: Date,
    currency = 'usd'
  ): Promise<void> {
    const previousPeriod = await this.subscriptionDAO.update(
      {
        _id: subscription._id,
        $or: [
          { 'manualRecords.periodStart': null },
          { 'manualRecords.periodStart': { $lt: newPeriodStart } },
        ],
      },
      {
        $set: {
          'manualRecords.countThisPeriod': 0,
          'manualRecords.periodStart': newPeriodStart,
          'manualRecords.unbilledOverageCents': 0,
        },
      },
      { returnDocument: 'before' }
    );
    if (!previousPeriod) return; // same period — nothing to close

    const quota = subscriptionPlanConfig.getManualRecordQuota(previousPeriod.planName);
    const previousCount = previousPeriod.manualRecords?.countThisPeriod ?? 0;
    const overageCount = overageFor(previousCount, quota);
    const feeCents = subscriptionPlanConfig.getManualRecordOverageFeeCents();
    const carriedOverCents = previousPeriod.manualRecords?.unbilledOverageCents ?? 0;
    const totalCents = overageCount * feeCents + carriedOverCents;
    if (totalCents === 0 || !previousPeriod.billing?.customerId) return;

    const displayCurrency = currency.toUpperCase();
    const carriedOverText = `${FinancialCalculator.formatCurrency(carriedOverCents, displayCurrency)} not billed last period`;
    let description =
      overageCount > 0
        ? `Manual payment record overage: ${overageCount} record(s) over ${quota} free @ ${FinancialCalculator.formatCurrency(feeCents, displayCurrency)} each`
        : `Manual payment record overage: ${carriedOverText}`;
    if (overageCount > 0 && carriedOverCents > 0) {
      description += ` (includes ${carriedOverText})`;
    }

    const result = await this.paymentGatewayService.createInvoiceItem(
      IPaymentGatewayProvider.STRIPE,
      {
        customerId: previousPeriod.billing.customerId,
        amountInCents: totalCents,
        currency: currency.toLowerCase(),
        description,
      }
    );
    if (!result.success) {
      this.log.error(
        { cuid: previousPeriod.cuid, overageCount, totalCents, message: result.message },
        'Failed to create manual record overage invoice item; carrying it to the next period'
      );
      await this.subscriptionDAO.update(
        { _id: previousPeriod._id },
        { $inc: { 'manualRecords.unbilledOverageCents': totalCents } }
      );
      return;
    }
    this.log.info(
      { cuid: previousPeriod.cuid, overageCount, totalCents },
      'Manual record overage invoice item created'
    );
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
    try {
      const {
        stripeSubscriptionId,
        stripeCustomerId,
        status,
        currentPeriodStart,
        currentPeriodEnd,
        currency,
        items,
      } = data;

      let subscription = await this.subscriptionDAO.findFirst({
        'billing.subscriberId': stripeSubscriptionId,
      });

      // Fallback: subscription may not have subscriberId linked yet (e.g. first activation)
      if (!subscription && stripeCustomerId) {
        subscription = await this.subscriptionDAO.findFirst({
          'billing.customerId': stripeCustomerId,
        });
      }

      if (!subscription) {
        this.log.error({ stripeSubscriptionId }, 'Subscription not found for update');
        throw new BadRequestError({ message: 'Subscription not found' });
      }

      const wasFirstActivation = subscription.status === ISubscriptionStatus.PENDING_PAYMENT;
      const updateData: any = {};
      if (status === 'active') {
        updateData.status = ISubscriptionStatus.ACTIVE;
        updateData.pendingDowngradeAt = null;
        // Ensure subscriberId is linked (in case customer.subscription.created was missed)
        if (!subscription.billing?.subscriberId) {
          updateData['billing.subscriberId'] = stripeSubscriptionId;
        }

        // Guard: if Stripe omits currentPeriodEnd on this event and the stored endDate is
        // already in the past, set it to 30 days from now so the frontend never sees
        // status=active + expired endDate simultaneously (which causes a redirect loop).
        if (!currentPeriodEnd && (!subscription.endDate || subscription.endDate < new Date())) {
          updateData.endDate = dayjs().add(30, 'day').toDate();
        }
      } else if (status === 'past_due') {
        updateData.status = ISubscriptionStatus.PAST_DUE;
        if (!subscription.pendingDowngradeAt) {
          updateData.pendingDowngradeAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
        }
      } else if (status === 'canceled' || status === 'unpaid') {
        updateData.status = ISubscriptionStatus.INACTIVE;
      }

      if (currentPeriodStart) {
        updateData.startDate = new Date(currentPeriodStart * 1000);

        await this.closeManualRecordPeriod(
          subscription,
          new Date(currentPeriodStart * 1000),
          currency
        );
      }

      // Only advance endDate — never allow a stale webhook retry to roll it back
      if (currentPeriodEnd) {
        const newEndDate = new Date(currentPeriodEnd * 1000);
        if (!subscription.endDate || subscription.endDate < newEndDate) {
          updateData.endDate = newEndDate;
        }
      }

      // ── Detect plan change from webhook items ────────────────────────
      const webhookItems: any[] = items ?? [];
      let currentPlanName = subscription.planName;

      if (webhookItems.length > 0) {
        // Detect plan change from Stripe price lookup_key
        for (const item of webhookItems) {
          const lookupKey = item.price?.lookup_key;
          if (!lookupKey) continue;
          const resolvedPlan = subscriptionPlanConfig.resolvePlanByLookupKey(lookupKey);
          if (resolvedPlan && resolvedPlan !== currentPlanName) {
            this.log.info(
              { stripeSubscriptionId, oldPlan: currentPlanName, newPlan: resolvedPlan },
              'Plan change detected in webhook, syncing planName and entitlements'
            );
            const newConfig = subscriptionPlanConfig.getConfig(resolvedPlan);
            updateData.planName = resolvedPlan;
            updateData.entitlements = newConfig.features;
            if (item.price?.id) updateData['billing.planId'] = item.price.id;
            updateData.totalMonthlyPrice =
              newConfig.pricing[subscription.billingInterval || 'monthly'].priceInCents +
              (subscription.seats?.additionalCost ?? 0);
            currentPlanName = resolvedPlan;
            break;
          }
        }
      }

      // Sync seat count directly from webhook items — no extra Stripe API call needed
      if (webhookItems.length > 0) {
        const activeConfig = subscriptionPlanConfig.getConfig(currentPlanName);

        // Collect seat lookup keys from both old and new plans (seat item may still
        // have the old plan's key if Stripe hasn't migrated it yet)
        const allSeatKeys = new Set<string>();
        for (const pn of [subscription.planName, currentPlanName]) {
          const c = subscriptionPlanConfig.getConfig(pn);
          if (c.seatPricing.lookUpKeys?.monthly) allSeatKeys.add(c.seatPricing.lookUpKeys.monthly);
          if (c.seatPricing.lookUpKeys?.annual) allSeatKeys.add(c.seatPricing.lookUpKeys.annual);
          if (c.seatPricing.lookUpKey) allSeatKeys.add(c.seatPricing.lookUpKey);
        }

        const seatItem = webhookItems.find((item: any) => allSeatKeys.has(item.price?.lookup_key));

        if (seatItem) {
          const newSeatQuantity = seatItem.quantity || 0;
          // Always recalculate with the ACTIVE plan's per-seat price
          const newAdditionalCost = FinancialCalculator.seatCost(
            newSeatQuantity,
            activeConfig.seatPricing.additionalSeatPriceCents
          );

          updateData['seats.additional'] = newSeatQuantity;
          updateData['seats.additionalCost'] = newAdditionalCost;
          if (seatItem.id) updateData['billing.seatItemId'] = seatItem.id;
        } else if (subscription.seats?.additional > 0) {
          updateData['seats.additional'] = 0;
          updateData['seats.additionalCost'] = 0;
        }

        // Recalculate totalMonthlyPrice from scratch (avoids drift from incremental diffs)
        const basePriceCents =
          activeConfig.pricing[subscription.billingInterval || 'monthly'].priceInCents;
        updateData.totalMonthlyPrice =
          basePriceCents +
          ((updateData['seats.additionalCost'] as number) ??
            subscription.seats?.additionalCost ??
            0);
      }

      const updatedSubscription = await this.subscriptionDAO.update(
        { _id: subscription._id },
        { $set: updateData }
      );

      if (!updatedSubscription) {
        throw new BadRequestError({ message: 'Failed to update subscription' });
      }

      // Toggle payouts based on new subscription status
      if (updateData.status) {
        await this.syncPayoutSchedule(updatedSubscription.cuid, updateData.status);
      }

      this.log.info(
        {
          subscriptionId: subscription._id,
          stripeSubscriptionId,
          newStatus: status,
          seatsUpdated: updateData['seats.additional'] !== undefined,
        },
        'Subscription updated from Stripe'
      );

      // Invalidate billing history cache
      try {
        const billingCacheKey = `billing_history:${updatedSubscription.cuid}`;
        await this.authCache.client.DEL(billingCacheKey);
      } catch (error) {
        this.log.warn({ error }, 'Failed to invalidate billing history cache');
      }

      // Notify user with appropriate message
      const notificationMessage =
        updateData['seats.additional'] !== undefined
          ? `Your subscription has been updated. Seats: ${updateData['seats.additional']}`
          : `Your subscription status has been updated to ${status}`;

      await this.notifyAccountAdminViaSSE(updatedSubscription.cuid, {
        type:
          wasFirstActivation && status === 'active'
            ? 'subscription_activated'
            : 'subscription_updated',
        subscription: {
          plan: updatedSubscription.planName,
          status: updatedSubscription.status,
          endDate: updatedSubscription.endDate,
          additionalSeats: updatedSubscription.seats?.additional,
          totalMonthlyCost: updatedSubscription.totalMonthlyPrice,
        },
        message: notificationMessage,
      });

      // Send subscription update email (skip for first activation — that has its own flow)
      if (!wasFirstActivation) {
        try {
          const accountAdminId = await this.getAccountAdminId(updatedSubscription.cuid);
          if (accountAdminId) {
            const adminUser = await this.userDAO.findFirst({
              _id: new Types.ObjectId(accountAdminId),
              deletedAt: null,
            });
            if (adminUser?.email) {
              const adminName =
                adminUser.profile?.personalInfo?.firstName || adminUser.fullname || adminUser.email;
              this.emailQueue.addToEmailQueue('subscriptionUpdated', {
                to: adminUser.email,
                emailType: MailType.SUBSCRIPTION_UPDATED,
                subject: '',
                data: {
                  adminName,
                  planName:
                    updatedSubscription.planName.charAt(0).toUpperCase() +
                    updatedSubscription.planName.slice(1),
                  status: updatedSubscription.status,
                  additionalSeats: updatedSubscription.seats?.additional,
                  endDate: updatedSubscription.endDate
                    ? new Date(updatedSubscription.endDate).toLocaleDateString('en-US', {
                        month: 'long',
                        day: 'numeric',
                        year: 'numeric',
                      })
                    : undefined,
                },
              });
            }
          }
        } catch (emailError) {
          this.log.warn({ emailError }, 'Failed to queue subscription update email');
        }
      }

      return { data: updatedSubscription, success: true };
    } catch (error) {
      this.log.error({ error, data }, 'Error handling subscription update');
      throw error;
    }
  }

  async handleSubscriptionCanceled(data: {
    stripeSubscriptionId: string;
    canceledAt: number;
  }): IPromiseReturnedData<ISubscriptionDocument | null> {
    const session = await this.subscriptionDAO.startSession();

    try {
      const result = await this.subscriptionDAO.withTransaction(session, async (cxtsession) => {
        const { stripeSubscriptionId, canceledAt } = data;

        const subscription = await this.subscriptionDAO.findFirst(
          { 'billing.subscriberId': stripeSubscriptionId },
          undefined,
          undefined,
          cxtsession
        );

        // No local record (client removed, or the record now tracks a different Stripe
        // subscription): there is nothing to cancel, and a retry can never succeed.
        if (!subscription) return null;

        const updatedSubscription = await this.subscriptionDAO.update(
          { _id: subscription._id },
          {
            $set: {
              status: ISubscriptionStatus.INACTIVE,
              canceledAt: new Date(canceledAt * 1000),
            },
          },
          undefined,
          cxtsession
        );

        if (!updatedSubscription) {
          throw new BadRequestError({ message: 'Failed to update subscription' });
        }

        this.log.info(
          {
            subscriptionId: subscription._id,
            stripeSubscriptionId,
            canceledAt: new Date(canceledAt * 1000),
          },
          'Subscription canceled'
        );

        return updatedSubscription;
      });

      if (!result) {
        this.log.warn(
          { stripeSubscriptionId: data.stripeSubscriptionId },
          'No local subscription for canceled Stripe subscription — acknowledging without changes'
        );
        return { data: null, success: true, message: 'No local subscription to cancel' };
      }

      await this.notifyAccountAdminViaSSE(result.cuid, {
        type: 'subscription_canceled',
        subscription: {
          plan: result.planName,
          status: result.status,
          endDate: result.endDate,
        },
        message: 'Your subscription has been canceled',
      });

      // Pause payouts immediately — don't wait for the daily cron
      await this.syncPayoutSchedule(result.cuid, ISubscriptionStatus.INACTIVE);

      // Send cancellation confirmation email to account admin
      try {
        const accountAdminId = await this.getAccountAdminId(result.cuid);
        if (accountAdminId) {
          const adminUser = await this.userDAO.findFirst({
            _id: new Types.ObjectId(accountAdminId),
            deletedAt: null,
          });
          if (adminUser?.email) {
            const adminName =
              adminUser.profile?.personalInfo?.firstName || adminUser.fullname || adminUser.email;
            this.emailQueue.addToEmailQueue('subscriptionCanceled', {
              to: adminUser.email,
              emailType: MailType.SUBSCRIPTION_CANCELED,
              subject: '',
              data: {
                adminName,
                planName: result.planName.charAt(0).toUpperCase() + result.planName.slice(1),
                endDate: result.endDate
                  ? new Date(result.endDate).toLocaleDateString('en-US', {
                      month: 'long',
                      day: 'numeric',
                      year: 'numeric',
                    })
                  : undefined,
                canceledAt: new Date(data.canceledAt * 1000).toLocaleDateString('en-US', {
                  month: 'long',
                  day: 'numeric',
                  year: 'numeric',
                }),
                status: result.status,
              },
            });
          }
        }
      } catch (emailError) {
        this.log.warn({ emailError }, 'Failed to queue subscription cancellation email');
      }

      return { data: result, success: true };
    } catch (error) {
      this.log.error({ error, data }, 'Error handling subscription cancellation');
      throw error;
    }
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
      message: string;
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

      // Invalidate entitlements cache so next request gets fresh plan/feature data
      await this.subscriptionCache.invalidate(cuid);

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

  /**
   * Sync payout schedule based on subscription status changes
   */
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
   * Resolves the account admin user ID for a given cuid
   */
  private async getAccountAdminId(cuid: string): Promise<string | null> {
    const client = await this.clientDAO.getClientByCuid(cuid);
    if (!client?.accountAdmin) return null;

    return client.accountAdmin._id
      ? client.accountAdmin._id.toString()
      : client.accountAdmin.toString();
  }

  /**
   * Extracts the Stripe subscription ID from an invoice event payload.
   * Handles both older API versions (string) and newer versions (expanded object).
   */
  private extractSubscriptionId(rawInvoice: any): string | undefined {
    const rawSub = rawInvoice.subscription ?? rawInvoice.parent?.subscription_details?.subscription;
    if (!rawSub) return undefined;
    return typeof rawSub === 'string' ? rawSub : rawSub?.id;
  }

  /**
   * End of the service period an invoice paid for: the latest `period.end` on its line items
   * (e.g. Nov 23 → Dec 23 for a monthly renewal). Falls back to `period_end` only when the
   * payload carries no lines.
   */
  private getPaidPeriodEnd(rawInvoice: any): Date | undefined {
    const lineEnds: number[] = (rawInvoice.lines?.data ?? [])
      .map((line: any) => line?.period?.end)
      .filter((end: unknown): end is number => typeof end === 'number');
    const end = lineEnds.length ? Math.max(...lineEnds) : rawInvoice.period_end;
    return end ? new Date(end * 1000) : undefined;
  }
}
