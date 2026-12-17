import { t } from '@shared/languages';
import { ClientDAO } from '@dao/clientDAO';
import { createLogger } from '@utils/index';
import { IPromiseReturnedData } from '@interfaces/index';
import { PaymentProcessorDAO } from '@dao/paymentProcessorDAO';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { StripeService } from '@services/external/stripe/stripe.service';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import { PaystackService } from '@services/external/paystack/paystack.service';
import {
  ServiceUnavailableError,
  InternalServerError,
  BadRequestError,
  CustomError,
} from '@shared/customErrors';
import {
  paystackSubaccountDescription,
  toPaystackRefundReference,
  PAYSTACK_REFERENCE_PREFIX,
  readSubaccountCuid,
} from '@utils/paystackReference';
import {
  IPaystackChargeAuthorizationInput,
  IPaystackInitiateTransferInput,
  IPaystackUpdateSubaccountInput,
  IPaystackCreateSubaccountInput,
  IPaystackCreateRecipientInput,
  IPaystackInitializeResult,
  IPaystackInitializeInput,
  IPaystackResolvedAccount,
  IPaystackWebhookEvent,
  IPaystackTransaction,
  IPaystackSubaccount,
  IPaystackRecipient,
  IPaystackTransfer,
  IPaystackBank,
} from '@interfaces/paystack.interface';
import {
  IIdentityVerificationReport,
  ICreateIdentitySessionInput,
  ICreateTenantChargeResponse,
  ICreateConnectAccountInput,
  ICreateInstantPayoutInput,
  IIdentitySessionResponse,
  ICreateTenantChargeInput,
  IConnectAccountResponse,
  IOnboardingLinkResponse,
  StripePaymentMethodType,
  IInstantPayoutResponse,
  ICreateCustomerInput,
  ICreateCheckoutInput,
  ITenantChargeDetails,
  IPaymentProvider,
  IPaymentCustomer,
  ICheckoutSession,
  IPayoutSchedule,
  IRefundParams,
} from '@interfaces/paymentGateway.interface';

interface IConstructor {
  paymentProcessorDAO?: PaymentProcessorDAO;
  // Paystack routing (Nigerian accounts). Optional so Stripe-only tests can build the gateway.
  featureFlagService?: FeatureFlagService;
  paystackService?: PaystackService;
  stripeService: StripeService;
  clientDAO?: ClientDAO;
}

// Re-exported so payment code keeps importing the prefix from the gateway
export { PAYSTACK_REFERENCE_PREFIX };

/** `error` on a failure result when the provider was down rather than the request being wrong. */
export const PROVIDER_UNAVAILABLE = 'provider_unavailable';

// 100 per page: enough to find a client's subaccount without walking an unbounded list
const MAX_SUBACCOUNT_PAGES = 20;

export class PaymentGatewayService {
  private log = createLogger('PaymentGatewayService');
  private providers: Map<IPaymentGatewayProvider, IPaymentProvider>;
  private readonly paystackService?: PaystackService;
  private readonly paymentProcessorDAO?: PaymentProcessorDAO;
  private readonly clientDAO?: ClientDAO;
  private readonly featureFlagService?: FeatureFlagService;

  constructor({
    stripeService,
    paystackService,
    paymentProcessorDAO,
    clientDAO,
    featureFlagService,
  }: IConstructor) {
    this.providers = new Map();
    this.registerProviders({ stripeService });
    this.paystackService = paystackService;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.clientDAO = clientDAO;
    this.featureFlagService = featureFlagService;
  }

  private registerProviders({ stripeService }: Pick<IConstructor, 'stripeService'>): void {
    try {
      const stripe = stripeService;
      this.providers.set(IPaymentGatewayProvider.STRIPE, stripe);
    } catch (error) {
      this.log.error({ error }, 'Error registering payment providers');
      throw error;
    }
  }

  private getProvider(provider: IPaymentGatewayProvider): IPaymentProvider {
    // Paystack has its own methods below; the Stripe-shaped ones don't apply to it
    if (provider === IPaymentGatewayProvider.PAYSTACK) {
      throw new BadRequestError({ message: t('payment.payout.errors.notAvailableForAccount') });
    }
    const providerInstance = this.providers.get(provider);

    if (!providerInstance) {
      throw new Error(`Payment provider '${provider}' not registered`);
    }

    return providerInstance;
  }

  async createCustomer(input: ICreateCustomerInput): IPromiseReturnedData<IPaymentCustomer | null> {
    try {
      const { provider, email, metadata, name, connectedAccountId } = input;

      this.log.info({ provider, email }, 'Creating customer via payment gateway');

      const providerInstance = this.getProvider(provider);
      const customer = await providerInstance.createCustomer({
        email,
        metadata,
        name,
        provider,
        connectedAccountId,
      });

      this.log.info({ provider, customerId: customer.customerId }, 'Customer created successfully');

      return { data: customer, success: true };
    } catch (error) {
      this.log.error({ error, input }, 'Error creating customer via payment gateway');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create customer',
      };
    }
  }

  async createCheckoutSession(
    input: ICreateCheckoutInput
  ): IPromiseReturnedData<ICheckoutSession | null> {
    try {
      const { provider, customerId, priceId, successUrl, cancelUrl, metadata } = input;

      const providerInstance = this.getProvider(provider);
      const session = await providerInstance.createCheckoutSession({
        customerId,
        priceId,
        successUrl,
        cancelUrl,
        metadata,
      });

      return { data: session, success: true };
    } catch (error) {
      this.log.error({ error, input }, 'Error creating checkout session via payment gateway');
      return {
        data: null,
        success: false,
        message: error instanceof Error ? error.message : 'Failed to create checkout session',
      };
    }
  }

  /**
   * Verify webhook signature
   */
  async verifyWebhook(
    provider: IPaymentGatewayProvider,
    payload: string | Buffer,
    signature: string
  ): Promise<any> {
    try {
      this.log.info({ provider }, 'Verifying webhook signature');

      const providerInstance = this.getProvider(provider);
      const event = await providerInstance.verifyWebhookSignature(payload, signature);

      this.log.info({ provider }, 'Webhook verified successfully');

      return event;
    } catch (error) {
      this.log.error({ error, provider }, 'Error verifying webhook');
      throw error;
    }
  }

  async cancelSubscription(
    provider: IPaymentGatewayProvider,
    subscriptionId: string
  ): IPromiseReturnedData<any> {
    try {
      this.log.info({ provider, subscriptionId }, 'Canceling subscription');

      const providerInstance = this.getProvider(provider);

      if (!('cancelSubscription' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement cancelSubscription`);
      }

      const result = await providerInstance.cancelSubscription(subscriptionId);

      this.log.info({ provider, subscriptionId }, 'Subscription canceled successfully');

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, subscriptionId }, 'Error canceling subscription');
      return {
        data: null,
        success: false,
        message: error instanceof Error ? error.message : 'Failed to cancel subscription',
      };
    }
  }

  async getInvoices(
    provider: IPaymentGatewayProvider,
    customerId: string,
    limit: number = 12
  ): IPromiseReturnedData<any[]> {
    try {
      this.log.info({ provider, customerId, limit }, 'Fetching customer invoices');

      const providerInstance = this.getProvider(provider);

      if (!('getCustomerInvoices' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getCustomerInvoices`);
      }

      const invoices = await (providerInstance as any).getCustomerInvoices(customerId, limit);

      this.log.info(
        { provider, customerId, count: invoices.length },
        'Fetched invoices successfully'
      );

      return { success: true, data: invoices };
    } catch (error) {
      this.log.error({ error, provider, customerId }, 'Error fetching invoices');
      return {
        data: [],
        success: false,
        message: error instanceof Error ? error.message : 'Failed to fetch invoices',
      };
    }
  }

  async getProductsWithPrices(provider: IPaymentGatewayProvider): Promise<
    Map<
      string,
      {
        monthly: { priceId: string; amount: number; lookUpKey: string | null };
        annual: { priceId: string; amount: number; lookUpKey: string | null };
      }
    >
  > {
    try {
      this.log.info({ provider }, 'Fetching products with prices');

      const providerInstance = this.getProvider(provider);

      if (!('getProductsWithPrices' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getProductsWithPrices`);
      }

      const products = await (providerInstance as any).getProductsWithPrices();

      this.log.info({ provider }, 'Fetched products with prices successfully');

      return products;
    } catch (error) {
      this.log.error({ error, provider }, 'Error fetching products with prices');
      throw error;
    }
  }

  async getProductPrice(provider: IPaymentGatewayProvider, priceId: string): Promise<any> {
    try {
      this.log.info({ provider, priceId }, 'Fetching product price');

      const providerInstance = this.getProvider(provider);

      if (!('getProductPrice' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getProductPrice`);
      }

      const price = await (providerInstance as any).getProductPrice(priceId);

      this.log.info({ provider, priceId }, 'Fetched product price successfully');

      return price;
    } catch (error) {
      this.log.error({ error, provider, priceId }, 'Error fetching product price');
      throw error;
    }
  }

  async getPriceByLookupKey(provider: IPaymentGatewayProvider, lookupKey: string): Promise<any> {
    try {
      this.log.info({ provider, lookupKey }, 'Fetching price by lookup key');

      const providerInstance = this.getProvider(provider);

      if (!('getPriceByLookupKey' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getPriceByLookupKey`);
      }

      const price = await (providerInstance as any).getPriceByLookupKey(lookupKey);

      this.log.info({ provider, lookupKey }, 'Fetched price by lookup key successfully');

      return price;
    } catch (error) {
      this.log.error({ error, provider, lookupKey }, 'Error fetching price by lookup key');
      throw error;
    }
  }

  async updateSubscription(
    provider: IPaymentGatewayProvider,
    subscriptionId: string,
    newPriceId: string
  ): IPromiseReturnedData<any> {
    try {
      this.log.info({ provider, subscriptionId, newPriceId }, 'Updating subscription');

      const providerInstance = this.getProvider(provider);

      if (!('updateSubscription' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement updateSubscription`);
      }

      const result = await (providerInstance as any).updateSubscription(subscriptionId, newPriceId);

      this.log.info({ provider, subscriptionId }, 'Subscription updated successfully');

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, subscriptionId }, 'Error updating subscription');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to update subscription',
      };
    }
  }

  async getSubscriptionWithItems(
    provider: IPaymentGatewayProvider,
    subscriptionId: string
  ): IPromiseReturnedData<any> {
    try {
      this.log.info({ provider, subscriptionId }, 'Fetching subscription with items');

      const providerInstance = this.getProvider(provider);

      if (!('getSubscriptionWithItems' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getSubscriptionWithItems`);
      }

      const result = await (providerInstance as any).getSubscriptionWithItems(subscriptionId);

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, subscriptionId }, 'Error fetching subscription with items');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to fetch subscription',
      };
    }
  }

  async listCustomerSubscriptions(
    provider: IPaymentGatewayProvider,
    customerId: string,
    options?: { status?: string; limit?: number }
  ): Promise<any> {
    const providerInstance = this.getProvider(provider);
    return (providerInstance as any).listCustomerSubscriptions(customerId, options);
  }

  async addSubscriptionItem(
    provider: IPaymentGatewayProvider,
    subscriptionId: string,
    priceLookupKey: string,
    quantity: number
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);

      if (!('addSubscriptionItem' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement addSubscriptionItem`);
      }

      const result = await (providerInstance as any).addSubscriptionItem(
        subscriptionId,
        priceLookupKey,
        quantity,
        true // prorate = true
      );

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, subscriptionId }, 'Error adding subscription item');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to add subscription item',
      };
    }
  }

  async updateSubscriptionItemQuantity(
    provider: IPaymentGatewayProvider,
    itemId: string,
    quantity: number
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);

      if (!('updateSubscriptionItemQuantity' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement updateSubscriptionItemQuantity`);
      }

      const result = await (providerInstance as any).updateSubscriptionItemQuantity(
        itemId,
        quantity,
        true // prorate = true
      );

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, itemId }, 'Error updating subscription item quantity');
      return {
        success: false,
        data: null,
        message:
          error instanceof CustomError
            ? error.message
            : 'Failed to update subscription item quantity',
      };
    }
  }

  async deleteSubscriptionItem(
    provider: IPaymentGatewayProvider,
    itemId: string
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);

      if (!('deleteSubscriptionItem' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement deleteSubscriptionItem`);
      }

      const result = await (providerInstance as any).deleteSubscriptionItem(itemId, true);

      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, itemId }, 'Error deleting subscription item');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to delete subscription item',
      };
    }
  }

  async createConnectAccount(
    provider: IPaymentGatewayProvider,
    input: ICreateConnectAccountInput
  ): IPromiseReturnedData<IConnectAccountResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createConnectAccount' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support Connect accounts`);
      }

      const account = await providerInstance.createConnectAccount(input);
      return { success: true, data: account };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating Connect account');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to create Connect account',
      };
    }
  }

  async createKycOnboardingLink(
    provider: IPaymentGatewayProvider,
    params: { accountId: string; refreshUrl: string; returnUrl: string }
  ): IPromiseReturnedData<IOnboardingLinkResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createKycOnboardingLink' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support onboarding links`);
      }

      const link = await providerInstance.createKycOnboardingLink(params);
      return { success: true, data: link };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating onboarding link');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to create onboarding link',
      };
    }
  }

  async createAccountUpdateLink(
    provider: IPaymentGatewayProvider,
    params: { accountId: string; refreshUrl: string; returnUrl: string }
  ): IPromiseReturnedData<IOnboardingLinkResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createAccountUpdateLink' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support account update links`);
      }

      const link = await providerInstance.createAccountUpdateLink(params);
      return { success: true, data: link };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating account update link');
      return {
        success: false,
        data: null,
        message:
          error instanceof CustomError
            ? error.message
            : (error as any)?.message || 'Failed to create account update link',
      };
    }
  }

  async createDashboardLoginLink(
    provider: IPaymentGatewayProvider,
    accountId: string
  ): IPromiseReturnedData<IOnboardingLinkResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createDashboardLoginLink' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support login links`);
      }

      const link = await providerInstance.createDashboardLoginLink(accountId);
      return { success: true, data: link };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating login link');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message:
          error instanceof CustomError
            ? error.message
            : (error as any)?.message || 'Failed to create login link',
      };
    }
  }

  async getConnectAccount(
    provider: IPaymentGatewayProvider,
    accountId: string
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('getConnectAccount' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support Connect accounts`);
      }

      const account = await providerInstance.getConnectAccount(accountId);
      return { success: true, data: account };
    } catch (error) {
      this.log.error({ error, provider }, 'Error fetching Connect account');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to fetch Connect account',
      };
    }
  }

  async getConnectBalance(
    provider: IPaymentGatewayProvider,
    accountId: string
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('getConnectBalance' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support balance retrieval`);
      }
      const balance = await (providerInstance as any).getConnectBalance(accountId);
      return { success: true, data: balance };
    } catch (error) {
      this.log.error({ error, provider }, 'Error fetching Connect balance');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to fetch Connect balance',
      };
    }
  }

  async listConnectPayouts(
    provider: IPaymentGatewayProvider,
    accountId: string,
    options: { limit?: number; starting_after?: string } = {}
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('listConnectPayouts' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support payout listing`);
      }
      const result = await (providerInstance as any).listConnectPayouts(accountId, options);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider }, 'Error listing Connect payouts');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to list Connect payouts',
      };
    }
  }

  async createInstantPayout(
    provider: IPaymentGatewayProvider,
    accountId: string,
    input: ICreateInstantPayoutInput
  ): IPromiseReturnedData<IInstantPayoutResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      const payout = await providerInstance.createInstantPayout(accountId, input);
      return { success: true, data: payout };
    } catch (error) {
      this.log.error({ error, provider, accountId }, 'Error creating instant payout');
      // Provider errors (e.g. card not eligible, daily limit reached) are shown to the landlord
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message:
          error instanceof CustomError
            ? error.message
            : (error as Error)?.message || 'Failed to create instant payout',
      };
    }
  }

  async refundApplicationFee(
    provider: IPaymentGatewayProvider,
    applicationFeeId: string,
    idempotencyKey: string
  ): IPromiseReturnedData<null> {
    try {
      const providerInstance = this.getProvider(provider);
      await providerInstance.refundApplicationFee(applicationFeeId, idempotencyKey);
      return { success: true, data: null };
    } catch (error) {
      this.log.error({ error, provider, applicationFeeId }, 'Error refunding application fee');
      return {
        success: false,
        data: null,
        message:
          error instanceof CustomError
            ? error.message
            : (error as Error)?.message || 'Failed to refund application fee',
      };
    }
  }

  async createInvoiceItem(
    provider: IPaymentGatewayProvider,
    params: { customerId: string; amountInCents: number; currency: string; description: string }
  ): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createInvoiceItem' in providerInstance)) {
        throw new Error(`Provider ${provider} does not support invoice items`);
      }

      const result = await (providerInstance as any).createInvoiceItem(params);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating invoice item');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create invoice item',
      };
    }
  }

  async updateCustomerDefaultPaymentMethod(
    provider: IPaymentGatewayProvider,
    customerId: string,
    paymentMethodId: string
  ): IPromiseReturnedData<null> {
    try {
      const providerInstance = this.getProvider(provider);
      await providerInstance.updateCustomerDefaultPaymentMethod(customerId, paymentMethodId);
      return { success: true, data: null };
    } catch (error) {
      this.log.error({ error, provider }, 'Error updating customer default payment method');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to update customer',
      };
    }
  }

  async updatePayoutSchedule(
    provider: IPaymentGatewayProvider,
    accountId: string,
    interval: 'manual' | 'weekly',
    weeklyAnchor?: string
  ): IPromiseReturnedData<null> {
    try {
      const providerInstance = this.getProvider(provider);
      await providerInstance.updatePayoutSchedule(accountId, interval, weeklyAnchor);
      return { success: true, data: null };
    } catch (error) {
      this.log.error({ error, provider, accountId }, 'Error updating payout schedule');
      return {
        success: false,
        data: null,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to update payout schedule',
      };
    }
  }

  async getPayoutSchedule(
    provider: IPaymentGatewayProvider,
    accountId: string
  ): IPromiseReturnedData<IPayoutSchedule> {
    try {
      const providerInstance = this.getProvider(provider);
      const schedule = await providerInstance.getPayoutSchedule(accountId);
      return { success: true, data: schedule };
    } catch (error) {
      this.log.error({ error, provider, accountId }, 'Error fetching payout schedule');
      return {
        success: false,
        data: null as unknown as IPayoutSchedule,
        ...this.outageFlag(error),
        message: error instanceof Error ? error.message : 'Failed to fetch payout schedule',
      };
    }
  }

  async getInvoicePaymentDetails(
    provider: IPaymentGatewayProvider,
    invoiceId: string
  ): IPromiseReturnedData<
    | {
        chargeId?: string;
        receiptUrl?: string;
        paymentIntentId?: string;
        lastPaymentError?: { message?: string; code?: string };
        paymentMethodType?: string;
      }
    | undefined
  > {
    try {
      const providerInstance = this.getProvider(provider);
      const details = await providerInstance.getInvoicePaymentDetails(invoiceId);
      return { success: true, data: details };
    } catch (error) {
      this.log.error({ error, provider, invoiceId }, 'Error fetching invoice payment details');
      return {
        success: false,
        data: undefined,
        message: error instanceof Error ? error.message : 'Failed to fetch invoice payment details',
      };
    }
  }

  async getInvoiceIdForPaymentIntent(
    provider: IPaymentGatewayProvider,
    paymentIntentId: string
  ): IPromiseReturnedData<string | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('getInvoiceIdForPaymentIntent' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement getInvoiceIdForPaymentIntent`);
      }
      const invoiceId = await (providerInstance as any).getInvoiceIdForPaymentIntent(
        paymentIntentId
      );
      return { success: true, data: invoiceId ?? null };
    } catch (error) {
      this.log.error({ error, provider, paymentIntentId }, 'Error resolving invoice for payment');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to resolve invoice for payment',
      };
    }
  }

  // ── Tenant charges ──────────────────────────────────────────────────────
  // New tenant charges are PaymentIntents (`pi_…`). Records created before the
  // switch still hold Stripe invoice ids (`in_…`), so pay/cancel/status dispatch
  // on the id prefix and those settle through the invoice path as before.

  private static isLegacyInvoiceId(chargeId: string): boolean {
    return chargeId.startsWith('in_');
  }

  async createCharge(
    provider: IPaymentGatewayProvider,
    input: ICreateTenantChargeInput
  ): IPromiseReturnedData<ICreateTenantChargeResponse | null> {
    try {
      const providerInstance = this.getProvider(provider);
      const result = await providerInstance.createPaymentIntent(input);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating tenant charge');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create charge',
      };
    }
  }

  async payCharge(
    provider: IPaymentGatewayProvider,
    chargeId: string,
    opts?: { paymentMethod?: string; mandate?: string }
  ): IPromiseReturnedData<null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (PaymentGatewayService.isLegacyInvoiceId(chargeId)) {
        await providerInstance.payInvoice(chargeId, opts);
      } else {
        await providerInstance.confirmPaymentIntent(chargeId, opts);
      }
      return { success: true, data: null };
    } catch (error) {
      this.log.error({ error, provider, chargeId }, 'Error paying tenant charge');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to pay charge',
      };
    }
  }

  async cancelCharge(
    provider: IPaymentGatewayProvider,
    chargeId: string
  ): IPromiseReturnedData<null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (PaymentGatewayService.isLegacyInvoiceId(chargeId)) {
        await providerInstance.voidInvoice(chargeId);
      } else {
        await providerInstance.cancelPaymentIntent(chargeId);
      }
      return { success: true, data: null };
    } catch (error) {
      this.log.error({ error, provider, chargeId }, 'Error canceling tenant charge');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to cancel charge',
      };
    }
  }

  async getChargeDetails(
    provider: IPaymentGatewayProvider,
    chargeId: string
  ): IPromiseReturnedData<ITenantChargeDetails | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!PaymentGatewayService.isLegacyInvoiceId(chargeId)) {
        return { success: true, data: await providerInstance.getPaymentIntentDetails(chargeId) };
      }

      const [invoice, paymentDetails] = await Promise.all([
        providerInstance.getInvoice(chargeId),
        providerInstance.getInvoicePaymentDetails(chargeId),
      ]);
      const paidAtSeconds = invoice?.status_transitions?.paid_at;
      return {
        success: true,
        data: {
          ...paymentDetails,
          status: invoice?.status ?? null,
          // Legacy invoices keep their hosted page as the receipt link.
          receiptUrl: invoice?.hosted_invoice_url ?? paymentDetails.receiptUrl,
          paidAt: paidAtSeconds ? new Date(paidAtSeconds * 1000) : undefined,
        },
      };
    } catch (error) {
      this.log.error({ error, provider, chargeId }, 'Error fetching tenant charge');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to fetch charge',
      };
    }
  }

  /**
   * Expires a still-open checkout session so it can no longer be paid. Returns the session's
   * status: 'expired' when it was open (or already expired), 'complete' when it was paid.
   */
  async expireCheckoutSession(
    provider: IPaymentGatewayProvider,
    sessionId: string
  ): IPromiseReturnedData<{ status: string | null } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('expireCheckoutSession' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement expireCheckoutSession`);
      }
      const result = await (providerInstance as any).expireCheckoutSession(sessionId);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, sessionId }, 'Error expiring checkout session');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to expire checkout session',
      };
    }
  }

  async getCharge(provider: IPaymentGatewayProvider, chargeId: string): IPromiseReturnedData<any> {
    try {
      const providerInstance = this.getProvider(provider);
      const charge = await providerInstance.getCharge(chargeId);
      return { success: true, data: charge };
    } catch (error) {
      this.log.error({ error, provider, chargeId }, 'Error fetching charge');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to fetch charge',
      };
    }
  }

  async createTransferReversal(
    provider: IPaymentGatewayProvider,
    transferId: string,
    amountInCents?: number,
    opts?: { metadata?: Record<string, string>; idempotencyKey?: string }
  ): IPromiseReturnedData<{ reversalId: string; amount: number } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      const result = await providerInstance.createTransferReversal(transferId, amountInCents, opts);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, transferId }, 'Error creating transfer reversal');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create transfer reversal',
      };
    }
  }

  async createTransfer(
    provider: IPaymentGatewayProvider,
    params: {
      amountInCents: number;
      currency: string;
      destination: string;
      sourceTransaction?: string;
      metadata?: Record<string, string>;
      idempotencyKey?: string;
    }
  ): IPromiseReturnedData<{ transferId: string; amount: number } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      const result = await providerInstance.createTransfer(params);
      return { success: true, data: result };
    } catch (error) {
      this.log.error(
        { error, provider, destination: params.destination },
        'Error creating transfer'
      );
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create transfer',
      };
    }
  }

  async getDisputeReversedAmount(
    provider: IPaymentGatewayProvider,
    transferId: string,
    disputeId: string
  ): IPromiseReturnedData<number | null> {
    try {
      const providerInstance = this.getProvider(provider);
      const amount = await providerInstance.getDisputeReversedAmount(transferId, disputeId);
      return { success: true, data: amount };
    } catch (error) {
      this.log.error({ error, provider, transferId, disputeId }, 'Error reading dispute reversals');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to read transfer reversals',
      };
    }
  }

  async retrievePaymentMethod(
    provider: IPaymentGatewayProvider,
    paymentMethodId: string
  ): IPromiseReturnedData<{
    type: StripePaymentMethodType;
    bankName?: string;
    last4?: string;
    accountType?: string;
  } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('retrievePaymentMethod' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement retrievePaymentMethod`);
      }
      const result = await (providerInstance as any).retrievePaymentMethod(paymentMethodId);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, paymentMethodId }, 'Error retrieving payment method');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to retrieve payment method',
      };
    }
  }

  async retrieveSetupIntent(
    provider: IPaymentGatewayProvider,
    setupIntentId: string
  ): IPromiseReturnedData<{ paymentMethodId: string; mandateId: string | null } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('retrieveSetupIntent' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement retrieveSetupIntent`);
      }
      const result = await (providerInstance as any).retrieveSetupIntent(setupIntentId);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, setupIntentId }, 'Error retrieving setup intent');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to retrieve setup intent',
      };
    }
  }

  async createRefund(
    provider: IPaymentGatewayProvider,
    params: IRefundParams
  ): IPromiseReturnedData<{
    refundId: string;
    status: string;
    amount: number;
    currency: string;
  } | null> {
    if (provider === IPaymentGatewayProvider.PAYSTACK) {
      return this.createPaystackRefund(params);
    }

    try {
      const providerInstance = this.getProvider(provider);
      const result = await providerInstance.createRefund(params);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error, provider, chargeId: params.chargeId }, 'Error creating refund');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create refund',
      };
    }
  }

  async createIdentityVerificationSession(
    provider: IPaymentGatewayProvider,
    input: ICreateIdentitySessionInput
  ): IPromiseReturnedData<IIdentitySessionResponse | null> {
    try {
      const result = await this.getProvider(provider).createIdentityVerificationSession(input);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error }, 'Error creating identity verification session');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create identity session',
      };
    }
  }

  async retrieveIdentityVerificationSession(
    provider: IPaymentGatewayProvider,
    sessionId: string
  ): IPromiseReturnedData<IIdentityVerificationReport | null> {
    try {
      const result =
        await this.getProvider(provider).retrieveIdentityVerificationSession(sessionId);
      return { success: true, data: result };
    } catch (error) {
      this.log.error({ error }, 'Error retrieving identity verification session');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to retrieve identity session',
      };
    }
  }

  /**
   * Create a SetupIntent for saving a payment method without charging.
   * Used during tenant onboarding for electronic-payment leases.
   */
  async createSetupCheckoutSession(
    provider: IPaymentGatewayProvider,
    opts: {
      customerId: string;
      successUrl: string;
      cancelUrl: string;
      currency: string;
      paymentMethodTypes?: string[];
      metadata?: Record<string, string>;
    }
  ): IPromiseReturnedData<{ url: string } | null> {
    try {
      const providerInstance = this.getProvider(provider);
      if (!('createSetupCheckoutSession' in providerInstance)) {
        throw new Error(`Provider ${provider} does not implement createSetupCheckoutSession`);
      }
      const result = await (providerInstance as any).createSetupCheckoutSession(
        opts.customerId,
        opts.successUrl,
        opts.cancelUrl,
        opts.currency,
        opts.paymentMethodTypes,
        opts.metadata
      );
      return { success: true, data: { url: result.url } };
    } catch (error) {
      this.log.error({ error, provider }, 'Error creating setup checkout session');
      return {
        success: false,
        data: null,
        message: error instanceof Error ? error.message : 'Failed to create setup checkout session',
      };
    }
  }

  // ── Paystack (Nigerian accounts) ─────────────────────────────────────────────
  // Rent, maintenance charges and payouts only. The app subscription is always Stripe and
  // never goes through this routing.

  /**
   * Which provider collects an account's rent and maintenance charges and pays it out:
   * 1. the landlord's payout account says which provider holds it;
   * 2. otherwise a naira (NGN) account uses Paystack while the Paystack switch is on;
   * 3. otherwise Stripe.
   *
   * This is per account, not per property: a landlord has one payout account, so all their
   * rent settles through one provider. Market rules (yearly rent) go by the property's
   * country instead. The app only charges NGN through Paystack, so a Paystack account's
   * non-naira leases (e.g. a USD Lagos lease) are paid by bank transfer outside the app; that is
   * enforced when charging (P3/P4).
   */
  /**
   * The client's payment provider: its processor's, or before it has one, Paystack for a naira
   * account. A caller that already loaded the processor or the client passes it (null = none).
   */
  async getProviderForClient(
    cuid: string,
    known: {
      processor?: { provider?: string } | null;
      client?: { settings?: { defaultCurrency?: string } } | null;
    } = {}
  ): Promise<IPaymentGatewayProvider> {
    const processor =
      known.processor !== undefined
        ? known.processor
        : await this.paymentProcessorDAO?.findClientProcessor(cuid);
    if (processor) {
      return processor.provider === 'paystack'
        ? IPaymentGatewayProvider.PAYSTACK
        : IPaymentGatewayProvider.STRIPE;
    }

    const client =
      known.client !== undefined ? known.client : await this.clientDAO?.getClientByCuid(cuid);
    const isNairaAccount = client?.settings?.defaultCurrency === 'NGN';
    return isNairaAccount && this.featureFlagService?.isEnabled(FeatureFlag.PAYSTACK)
      ? IPaymentGatewayProvider.PAYSTACK
      : IPaymentGatewayProvider.STRIPE;
  }

  /** The provider an existing payment was made with, from its reference. */
  providerForPayment(payment: { gatewayPaymentId?: string | null }): IPaymentGatewayProvider {
    return payment.gatewayPaymentId?.startsWith(PAYSTACK_REFERENCE_PREFIX)
      ? IPaymentGatewayProvider.PAYSTACK
      : IPaymentGatewayProvider.STRIPE;
  }

  listBanks(): Promise<IPaystackBank[]> {
    return this.paystack().listBanks();
  }

  resolveBankAccount(accountNumber: string, bankCode: string): Promise<IPaystackResolvedAccount> {
    return this.paystack().resolveAccount(accountNumber, bankCode);
  }

  createPayoutSubaccount(input: IPaystackCreateSubaccountInput): Promise<IPaystackSubaccount> {
    return this.paystack().createSubaccount(input);
  }

  updatePayoutSubaccount(
    subaccountCode: string,
    input: IPaystackUpdateSubaccountInput
  ): Promise<IPaystackSubaccount> {
    return this.paystack().updateSubaccount(subaccountCode, input);
  }

  deactivateSavedCard(authorizationCode: string): Promise<void> {
    return this.paystack().deactivateAuthorization(authorizationCode);
  }

  fetchPayoutSubaccount(subaccountCode: string): Promise<IPaystackSubaccount> {
    return this.paystack().fetchSubaccount(subaccountCode);
  }

  /**
   * A subaccount made for this client on an earlier attempt that was never saved here (the save
   * failed after Paystack created it). Found by the `cuid` we store in its metadata, or by the
   * description older subaccounts were given.
   */
  async findPayoutSubaccountForClient(cuid: string): Promise<IPaystackSubaccount | null> {
    const legacyDescription = paystackSubaccountDescription(cuid);
    for (let page = 1; page <= MAX_SUBACCOUNT_PAGES; page++) {
      const { items, hasMore } = await this.paystack().listSubaccounts(page);
      const match = items.find(
        (item) =>
          readSubaccountCuid(item.metadata) === cuid || item.description === legacyDescription
      );
      if (match) return match;
      if (!hasMore) return null;
    }
    this.log.warn({ cuid }, 'Stopped searching Paystack subaccounts after the page limit');
    return null;
  }

  createTransferRecipient(input: IPaystackCreateRecipientInput): Promise<IPaystackRecipient> {
    return this.paystack().createTransferRecipient(input);
  }

  initiatePaystackTransfer(input: IPaystackInitiateTransferInput): Promise<IPaystackTransfer> {
    return this.paystack().initiateTransfer(input);
  }

  verifyPaystackTransfer(reference: string): Promise<IPaystackTransfer> {
    return this.paystack().verifyTransfer(reference);
  }

  /** Available NGN balance in kobo (0 when Paystack reports none). */
  async getPaystackNairaBalance(): Promise<number> {
    const balances = await this.paystack().fetchBalance();
    return balances.find((entry) => entry.currency === 'NGN')?.balance ?? 0;
  }

  initializeCardCheckout(input: IPaystackInitializeInput): Promise<IPaystackInitializeResult> {
    return this.paystack().initializeTransaction(input);
  }

  verifyPaystackTransaction(reference: string): Promise<IPaystackTransaction> {
    return this.paystack().verifyTransaction(reference);
  }

  chargeSavedCard(input: IPaystackChargeAuthorizationInput): Promise<IPaystackTransaction> {
    return this.paystack().chargeAuthorization(input);
  }

  verifyPaystackWebhook(rawBody: Buffer | string, signature?: string): IPaystackWebhookEvent {
    return this.paystack().verifyWebhookSignature(rawBody, signature);
  }

  /**
   * A refused refund comes back as `success: false` like other providers; an outage is thrown
   * as ServiceUnavailableError so the caller reports "try again later", not "refund failed".
   */
  private async createPaystackRefund(params: IRefundParams): IPromiseReturnedData<{
    refundId: string;
    status: string;
    amount: number;
    currency: string;
  } | null> {
    try {
      // chargeId is the Paystack transaction id (or reference). The idempotency key becomes the
      // refund reference, so a retry after a timeout returns the first refund instead of a second
      const refund = await this.paystack().createRefund({
        transaction: params.chargeId,
        amount: params.amountInCents,
        merchant_note: params.note,
        reference: toPaystackRefundReference(params.idempotencyKey),
      });
      return {
        success: true,
        data: {
          refundId: String(refund.id),
          status: refund.status,
          amount: refund.amount,
          currency: refund.currency,
        },
      };
    } catch (error) {
      this.log.error({ error, chargeId: params.chargeId }, 'Error creating Paystack refund');
      if (!(error instanceof BadRequestError)) throw error;
      return { success: false, data: null, message: error.message };
    }
  }

  /**
   * Marks a failure result as an outage (the provider was unreachable, rate-limited or failed on
   * its side), so callers can answer "try again later" instead of "your request was wrong".
   */
  private outageFlag(error: unknown): { error?: string } {
    const stripeOutageTypes = ['StripeConnectionError', 'StripeAPIError', 'StripeRateLimitError'];
    const isOutage =
      error instanceof ServiceUnavailableError ||
      stripeOutageTypes.includes((error as { type?: string })?.type ?? '');
    return isOutage ? { error: PROVIDER_UNAVAILABLE } : {};
  }

  private paystack(): PaystackService {
    if (!this.paystackService) {
      this.log.error('Paystack is not registered in the container');
      throw new InternalServerError({ message: t('payment.errors.serviceUnavailable') });
    }
    return this.paystackService;
  }
}
