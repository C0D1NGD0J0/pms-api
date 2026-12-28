import { ISubscriptionEntitlements } from '@interfaces/subscription.interface';
import { SubscriptionService } from '@services/subscription/subscription.service';

/**
 * Whether the client's plan includes a feature. Fails closed: no subscription record (or no
 * entitlements) means not entitled — these are paid features.
 *
 * For code outside the request cycle (crons, event handlers, PDF workers), where the
 * route-level `requireFeature(...)` middleware never runs.
 */
export const hasPlanFeature = async (
  subscriptionService: SubscriptionService,
  cuid: string,
  feature: keyof ISubscriptionEntitlements['entitlements']
): Promise<boolean> => {
  const result = await subscriptionService.getSubscriptionEntitlements(cuid);
  return !!(result.success && result.data?.entitlements?.[feature]);
};
