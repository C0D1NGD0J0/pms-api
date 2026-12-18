import crypto from 'crypto';
import { t } from '@shared/languages';
import { envVariables } from '@shared/config';
import { PaystackCache } from '@caching/paystack.cache';
import { FeatureFlag } from '@interfaces/featureFlag.interface';
import { FeatureFlagService } from '@services/featureFlag/featureFlag.service';
import { CircuitBreakerOpenError, CircuitBreaker, createLogger } from '@utils/index';
import { paystackSubaccountDescription, readSubaccountCuid } from '@utils/paystackReference';
import {
  ServiceUnavailableError,
  InternalServerError,
  UnauthorizedError,
  BadRequestError,
  ForbiddenError,
  ConflictError,
} from '@shared/customErrors';
import {
  IPaystackChargeAuthorizationInput,
  IPaystackCreateSubaccountInput,
  IPaystackUpdateSubaccountInput,
  IPaystackInitiateTransferInput,
  IPaystackCreateRecipientInput,
  IPaystackCreateRefundInput,
  IPaystackInitializeResult,
  IPaystackInitializeInput,
  IPaystackResolvedAccount,
  IPaystackWebhookEvent,
  IPaystackTransaction,
  IPaystackSubaccount,
  IPaystackRecipient,
  IPaystackTransfer,
  IPaystackResponse,
  IPaystackBalance,
  IPaystackRefund,
  IPaystackBank,
} from '@interfaces/paystack.interface';

const REQUEST_TIMEOUT_MS = 15_000;

// 100 per page: enough to find a client's subaccount without walking an unbounded list
const MAX_SUBACCOUNT_PAGES = 20;

/**
 * Thin client for the Paystack REST API (Nigerian accounts: rent, maintenance charges,
 * payouts — never subscriptions, which stay on Stripe). Provider routing (which account uses
 * Paystack) lives in PaymentGatewayService. Amounts are kobo, the same whole-number minor units as cents.
 *
 * Errors: Paystack rejecting a request (4xx) → BadRequestError with Paystack's message;
 * Paystack being down, slow or unreachable (5xx, timeout, network) → ServiceUnavailableError,
 * which is also what trips the circuit breaker.
 */
export class PaystackService {
  private readonly log = createLogger('PaystackService');
  private readonly featureFlagService: FeatureFlagService;
  private readonly paystackCache: PaystackCache;
  private readonly breaker: CircuitBreaker;

  constructor({
    featureFlagService,
    paystackCache,
  }: {
    featureFlagService: FeatureFlagService;
    paystackCache: PaystackCache;
  }) {
    this.featureFlagService = featureFlagService;
    this.paystackCache = paystackCache;
    this.breaker = new CircuitBreaker({
      name: 'paystack',
      failureThreshold: 5,
      cooldownMs: 60_000,
      // Only Paystack's own failures count; a bad request from us shouldn't open the circuit
      isFailure: (err) => err instanceof ServiceUnavailableError,
      logger: this.log,
    });
  }

  // ── Banks and payout accounts ──────────────────────────────────────────────

  /**
   * Every Nigerian bank, cached for a day (the list rarely changes). Paystack pages the list,
   * so a cache miss follows the cursor to the end.
   */
  async listBanks(): Promise<IPaystackBank[]> {
    this.assertEnabled();
    const cached = await this.paystackCache.getBanks();
    if (cached.success && cached.data) {
      return cached.data;
    }

    const banks: IPaystackBank[] = [];
    let cursor: string | null | undefined;
    do {
      const query = new URLSearchParams({
        country: 'nigeria',
        currency: 'NGN',
        use_cursor: 'true',
        perPage: '100',
      });
      if (cursor) query.set('next', cursor);
      const page = await this.requestWithMeta<IPaystackBank[]>('GET', `/bank?${query.toString()}`);
      // Paystack still lists removed banks, flagged is_deleted
      banks.push(...page.data.filter((bank) => !bank.is_deleted));
      cursor = page.meta?.next;
    } while (cursor);

    await this.paystackCache.cacheBanks(banks);
    return banks;
  }

  /** The account holder's name for a bank account — shown to the user to confirm it. */
  async resolveAccount(accountNumber: string, bankCode: string): Promise<IPaystackResolvedAccount> {
    const query = new URLSearchParams({ account_number: accountNumber, bank_code: bankCode });
    return this.request<IPaystackResolvedAccount>('GET', `/bank/resolve?${query.toString()}`);
  }

  async createSubaccount(input: IPaystackCreateSubaccountInput): Promise<IPaystackSubaccount> {
    return this.request<IPaystackSubaccount>('POST', '/subaccount', input);
  }

  async updateSubaccount(
    subaccountCode: string,
    input: IPaystackUpdateSubaccountInput
  ): Promise<IPaystackSubaccount> {
    return this.request<IPaystackSubaccount>(
      'PUT',
      `/subaccount/${encodeURIComponent(subaccountCode)}`,
      input
    );
  }

  /** One page of subaccounts. Paystack has no filter by description or metadata. */
  async listSubaccounts(
    page: number,
    perPage = 100
  ): Promise<{ items: IPaystackSubaccount[]; hasMore: boolean }> {
    const query = new URLSearchParams({ page: String(page), perPage: String(perPage) });
    const result = await this.requestWithMeta<IPaystackSubaccount[]>(
      'GET',
      `/subaccount?${query.toString()}`
    );
    const pageCount = result.meta?.pageCount ?? page;
    return { items: result.data ?? [], hasMore: page < pageCount };
  }

  /**
   * A subaccount made for this client on an earlier attempt that was never saved here (the save
   * failed after Paystack created it). Found by the `cuid` we store in its metadata, or by the
   * description older subaccounts were given.
   */
  async findPayoutSubaccountForClient(cuid: string): Promise<IPaystackSubaccount | null> {
    const legacyDescription = paystackSubaccountDescription(cuid);
    for (let page = 1; page <= MAX_SUBACCOUNT_PAGES; page++) {
      const { items, hasMore } = await this.listSubaccounts(page);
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

  async fetchSubaccount(subaccountCode: string): Promise<IPaystackSubaccount> {
    return this.request<IPaystackSubaccount>(
      'GET',
      `/subaccount/${encodeURIComponent(subaccountCode)}`
    );
  }

  // ── Card payments ──────────────────────────────────────────────────────────

  /** Starts a hosted checkout; the tenant is sent to `authorization_url`. */
  async initializeTransaction(input: IPaystackInitializeInput): Promise<IPaystackInitializeResult> {
    return this.request<IPaystackInitializeResult>('POST', '/transaction/initialize', input);
  }

  async verifyTransaction(reference: string): Promise<IPaystackTransaction> {
    return this.request<IPaystackTransaction>(
      'GET',
      `/transaction/verify/${encodeURIComponent(reference)}`
    );
  }

  /** Charges a saved (reusable) card. The result can be 'success', 'failed' or still pending. */
  async chargeAuthorization(
    input: IPaystackChargeAuthorizationInput
  ): Promise<IPaystackTransaction> {
    return this.request<IPaystackTransaction>('POST', '/transaction/charge_authorization', input);
  }

  /** Stops a saved card's authorization code from being charged again. */
  async deactivateAuthorization(authorizationCode: string): Promise<void> {
    await this.request<unknown>('POST', '/customer/authorization/deactivate', {
      authorization_code: authorizationCode,
    });
  }

  // ── Refunds ────────────────────────────────────────────────────────────────

  /**
   * With a `reference`, a retried refund is safe: Paystack answers a reused reference with 409,
   * and the refund already made under it is returned instead of refunding the tenant twice.
   */
  async createRefund(input: IPaystackCreateRefundInput): Promise<IPaystackRefund> {
    try {
      return await this.request<IPaystackRefund>('POST', '/refund', input);
    } catch (error) {
      if (!(error instanceof ConflictError) || !input.reference) throw error;
      const query = new URLSearchParams({ reference: input.reference });
      const [existing] = await this.request<IPaystackRefund[]>('GET', `/refund?${query}`);
      if (!existing) throw error;
      this.log.info({ reference: input.reference }, 'Refund already made under this reference');
      return existing;
    }
  }

  // ── Transfers (vendor payouts) ─────────────────────────────────────────────

  async createTransferRecipient(input: IPaystackCreateRecipientInput): Promise<IPaystackRecipient> {
    return this.request<IPaystackRecipient>('POST', '/transferrecipient', input);
  }

  /** Paystack refuses a reference it has already seen, so retrying with the same one is safe. */
  async initiateTransfer(input: IPaystackInitiateTransferInput): Promise<IPaystackTransfer> {
    return this.request<IPaystackTransfer>('POST', '/transfer', input);
  }

  async verifyTransfer(reference: string): Promise<IPaystackTransfer> {
    return this.request<IPaystackTransfer>(
      'GET',
      `/transfer/verify/${encodeURIComponent(reference)}`
    );
  }

  /** The platform's available balance in kobo, per currency. */
  async fetchBalance(): Promise<IPaystackBalance[]> {
    return this.request<IPaystackBalance[]>('GET', '/balance');
  }

  /** Available NGN balance in kobo (0 when Paystack reports none). */
  async getNairaBalance(): Promise<number> {
    const balances = await this.fetchBalance();
    return balances.find((entry) => entry.currency === 'NGN')?.balance ?? 0;
  }

  // ── Webhooks ───────────────────────────────────────────────────────────────

  /**
   * Checks the `x-paystack-signature` header: HMAC-SHA512 (hex) of the raw request body, keyed
   * with the secret key. Returns the parsed event, or throws UnauthorizedError.
   */
  verifyWebhookSignature(rawBody: Buffer | string, signature?: string): IPaystackWebhookEvent {
    this.assertEnabled();
    const secretKey = envVariables.PAYSTACK.SECRET_KEY;
    if (!secretKey || !signature) {
      this.log.warn(
        { hasSignature: !!signature },
        'Paystack webhook rejected: missing signature or key'
      );
      throw new UnauthorizedError({ message: t('payment.errors.invalidWebhook') });
    }

    const expected = crypto.createHmac('sha512', secretKey).update(rawBody).digest('hex');
    const expectedBuffer = Buffer.from(expected, 'utf8');
    const receivedBuffer = Buffer.from(signature, 'utf8');
    const matches =
      expectedBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(expectedBuffer, receivedBuffer);
    if (!matches) {
      this.log.warn('Paystack webhook rejected: signature mismatch');
      throw new UnauthorizedError({ message: t('payment.errors.invalidWebhook') });
    }

    try {
      return JSON.parse(rawBody.toString()) as IPaystackWebhookEvent;
    } catch {
      this.log.warn('Paystack webhook rejected: signed body is not valid JSON');
      throw new BadRequestError({ message: t('payment.errors.invalidWebhook') });
    }
  }

  private assertEnabled(): void {
    if (!this.featureFlagService.isEnabled(FeatureFlag.PAYSTACK)) {
      throw new ForbiddenError({ message: t('payment.errors.onlinePaymentsUnavailable') });
    }
  }

  // ── HTTP ───────────────────────────────────────────────────────────────────

  private async request<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown
  ): Promise<T> {
    const payload = await this.requestWithMeta<T>(method, path, body);
    return payload.data;
  }

  /** The whole response, for list endpoints that page with `meta.next`. */
  private async requestWithMeta<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown
  ): Promise<IPaystackResponse<T>> {
    this.assertEnabled();

    try {
      return await this.sendRequest<T>(method, path, body);
    } catch (error) {
      // Too many recent outages: fail fast as an outage, not as a bad request
      if (error instanceof CircuitBreakerOpenError) {
        throw new ServiceUnavailableError({
          message: t('payment.errors.serviceUnavailable'),
          originalError: error,
        });
      }
      throw error;
    }
  }

  private async sendRequest<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown
  ): Promise<IPaystackResponse<T>> {
    return this.breaker.exec(async () => {
      let response: Response;
      try {
        response = await fetch(`${envVariables.PAYSTACK.BASE_URL}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${envVariables.PAYSTACK.SECRET_KEY}`,
            'Content-Type': 'application/json',
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        this.log.error({ error, method, path }, 'Paystack request failed to reach the API');
        throw new ServiceUnavailableError({
          message: t('payment.errors.serviceUnavailable'),
          originalError: error as Error,
        });
      }

      const payload = (await response.json().catch(() => null)) as IPaystackResponse<T> | null;

      // A 429 is Paystack asking us to back off: an outage for the caller, and it trips the breaker
      if (response.status >= 500 || response.status === 429) {
        this.log.error({ status: response.status, method, path }, 'Paystack server error');
        throw new ServiceUnavailableError({
          message: t('payment.errors.serviceUnavailable'),
        });
      }
      // Something with this reference already exists (e.g. a retried refund); the caller decides
      if (response.status === 409) {
        throw new ConflictError({ message: t('payment.errors.requestRejected') });
      }
      // Our secret key was refused: a configuration problem, never the user's fault
      if (response.status === 401 || response.status === 403) {
        this.log.error(
          { status: response.status, method, path, message: payload?.message },
          'Paystack refused the API key — check PAYSTACK_SECRET_KEY'
        );
        throw new InternalServerError({ message: t('payment.errors.serviceUnavailable') });
      }
      if (!response.ok || !payload?.status) {
        this.log.warn(
          { status: response.status, method, path, message: payload?.message },
          'Paystack rejected the request'
        );
        // Paystack's own message stays in the logs; users get a neutral one
        throw new BadRequestError({ message: t('payment.errors.requestRejected') });
      }

      return payload;
    });
  }
}
