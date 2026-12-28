import { t } from '@shared/languages';
import { PaymentProcessorDAO } from '@dao/index';
import { hasPlanFeature } from '@services/subscription/planFeatures';
import { BadRequestError, ForbiddenError } from '@shared/customErrors';
import { SubscriptionService } from '@services/subscription/subscription.service';

/** Whether the client's plan includes e-signature (see hasPlanFeature). */
export const hasESignatureEntitlement = (
  subscriptionService: SubscriptionService,
  cuid: string
): Promise<boolean> => hasPlanFeature(subscriptionService, cuid, 'eSignature');

/** Throws a 403 when the client's plan doesn't include e-signature. */
export const assertESignatureEntitlement = async (
  subscriptionService: SubscriptionService,
  cuid: string
): Promise<void> => {
  if (!(await hasESignatureEntitlement(subscriptionService, cuid))) {
    throw new ForbiddenError({ message: t('auth.errors.featureNotEntitled') });
  }
};

/**
 * Auto-debit leases bill through the client's payment account, so it must be able to charge and
 * pay out before one is created. Offline leases (cash, cheque, e-transfer) don't need it.
 */
export const assertOnlinePaymentsReady = async (
  paymentProcessorDAO: PaymentProcessorDAO,
  cuid: string
): Promise<void> => {
  // Vendor payout accounts carry their inviting client's cuid too; only the client's own counts
  const processor = await paymentProcessorDAO.findClientProcessor(cuid);
  if (!processor?.accountId || !processor.chargesEnabled || !processor.payoutsEnabled) {
    throw new BadRequestError({ message: t('lease.errors.paymentOnboardingIncomplete') });
  }
};
