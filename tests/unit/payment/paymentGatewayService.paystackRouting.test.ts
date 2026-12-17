import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { PaymentGatewayService } from '@services/paymentGateway/paymentGateway.service';
import {
  ServiceUnavailableError,
  InternalServerError,
  BadRequestError,
} from '@shared/customErrors';

const makeGateway = ({
  processor = null as Record<string, unknown> | null,
  defaultCurrency = 'CAD',
  paystackEnabled = false,
} = {}) => {
  const paymentProcessorDAO = { findClientProcessor: jest.fn().mockResolvedValue(processor) };
  const clientDAO = {
    getClientByCuid: jest.fn().mockResolvedValue({ settings: { defaultCurrency } }),
  };
  const featureFlagService = { isEnabled: jest.fn().mockReturnValue(paystackEnabled) };
  const paystackService = {
    listBanks: jest.fn().mockResolvedValue([{ code: '058', name: 'GTBank' }]),
  };
  const gateway = new PaymentGatewayService({
    stripeService: {} as any,
    paymentProcessorDAO: paymentProcessorDAO as any,
    clientDAO: clientDAO as any,
    featureFlagService: featureFlagService as any,
    paystackService: paystackService as any,
  });
  return { gateway, paymentProcessorDAO, clientDAO, paystackService };
};

describe('PaymentGatewayService - getProviderForClient', () => {
  it("uses the provider on the landlord's payout account", async () => {
    const { gateway, paymentProcessorDAO } = makeGateway({
      processor: { provider: 'paystack' },
      defaultCurrency: 'CAD',
    });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(
      IPaymentGatewayProvider.PAYSTACK
    );
    // Vendor payout accounts share the cuid and must not decide the landlord's provider
    expect(paymentProcessorDAO.findClientProcessor).toHaveBeenCalledWith('C1');
  });

  it('keeps an existing Stripe account on Stripe, even for a naira account', async () => {
    const { gateway } = makeGateway({
      processor: { provider: 'stripe' },
      defaultCurrency: 'NGN',
      paystackEnabled: true,
    });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(IPaymentGatewayProvider.STRIPE);
  });

  it('treats an older payout account with no provider as Stripe', async () => {
    const { gateway } = makeGateway({ processor: { accountId: 'acct_1' } });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(IPaymentGatewayProvider.STRIPE);
  });

  it('sends a naira account with no payout account yet to Paystack while the switch is on', async () => {
    const { gateway } = makeGateway({ defaultCurrency: 'NGN', paystackEnabled: true });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(
      IPaymentGatewayProvider.PAYSTACK
    );
  });

  it('keeps a naira account on Stripe while the switch is off', async () => {
    const { gateway } = makeGateway({ defaultCurrency: 'NGN', paystackEnabled: false });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(IPaymentGatewayProvider.STRIPE);
  });

  it('keeps other currencies on Stripe', async () => {
    const { gateway } = makeGateway({ defaultCurrency: 'CAD', paystackEnabled: true });

    await expect(gateway.getProviderForClient('C1')).resolves.toBe(IPaymentGatewayProvider.STRIPE);
  });
  it('uses the processor and client the caller already loaded, without looking them up', async () => {
    const { gateway, paymentProcessorDAO, clientDAO } = makeGateway({ paystackEnabled: true });

    await expect(
      gateway.getProviderForClient('C1', {
        processor: null,
        client: { settings: { defaultCurrency: 'NGN' } },
      })
    ).resolves.toBe(IPaymentGatewayProvider.PAYSTACK);
    expect(paymentProcessorDAO.findClientProcessor).not.toHaveBeenCalled();
    expect(clientDAO.getClientByCuid).not.toHaveBeenCalled();
  });
});

describe('PaymentGatewayService - providerForPayment', () => {
  const { gateway } = makeGateway();

  it('reads Paystack from the psk- reference', () => {
    expect(gateway.providerForPayment({ gatewayPaymentId: 'psk-3f9a1c' })).toBe(
      IPaymentGatewayProvider.PAYSTACK
    );
  });

  it('treats Stripe ids and payments without a reference as Stripe', () => {
    expect(gateway.providerForPayment({ gatewayPaymentId: 'pi_123' })).toBe(
      IPaymentGatewayProvider.STRIPE
    );
    expect(gateway.providerForPayment({ gatewayPaymentId: 'in_123' })).toBe(
      IPaymentGatewayProvider.STRIPE
    );
    expect(gateway.providerForPayment({})).toBe(IPaymentGatewayProvider.STRIPE);
  });
});

describe('PaymentGatewayService - Paystack calls', () => {
  it('sends a refund for a Paystack payment to Paystack and returns the usual shape', async () => {
    const createRefund = jest
      .fn()
      .mockResolvedValue({ id: 3018284, status: 'pending', amount: 50000, currency: 'NGN' });
    const gateway = new PaymentGatewayService({
      stripeService: {} as any,
      paystackService: { createRefund } as any,
    });

    const result = await gateway.createRefund(IPaymentGatewayProvider.PAYSTACK, {
      chargeId: '4099260516',
      amountInCents: 50000,
      note: 'Tenant moved out early',
    } as any);

    expect(createRefund).toHaveBeenCalledWith({
      transaction: '4099260516',
      amount: 50000,
      merchant_note: 'Tenant moved out early',
    });
    expect(result).toEqual({
      success: true,
      data: { refundId: '3018284', status: 'pending', amount: 50000, currency: 'NGN' },
    });
  });

  it('sends the idempotency key as a Paystack refund reference', async () => {
    const createRefund = jest
      .fn()
      .mockResolvedValue({ id: 1, status: 'pending', amount: 50000, currency: 'NGN' });
    const gateway = new PaymentGatewayService({
      stripeService: {} as any,
      paystackService: { createRefund } as any,
    });

    await gateway.createRefund(IPaymentGatewayProvider.PAYSTACK, {
      chargeId: '4099260516',
      amountInCents: 50000,
      idempotencyKey: 'refund:PYT1:50000',
    });

    expect(createRefund).toHaveBeenCalledWith(
      expect.objectContaining({ reference: 'refund-PYT1-50000' })
    );
  });

  it('returns a refused Paystack refund as a failure, but throws an outage', async () => {
    const createRefund = jest
      .fn()
      .mockRejectedValueOnce(new BadRequestError({ message: 'rejected' }))
      .mockRejectedValueOnce(new ServiceUnavailableError({ message: 'down' }));
    const gateway = new PaymentGatewayService({
      stripeService: {} as any,
      paystackService: { createRefund } as any,
    });
    const params = { chargeId: '4099260516', amountInCents: 50000 } as any;

    await expect(gateway.createRefund(IPaymentGatewayProvider.PAYSTACK, params)).resolves.toEqual({
      success: false,
      data: null,
      message: 'rejected',
    });
    await expect(
      gateway.createRefund(IPaymentGatewayProvider.PAYSTACK, params)
    ).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it('throws a typed error when Paystack is not registered', () => {
    const gateway = new PaymentGatewayService({ stripeService: {} as any });

    expect(() => gateway.verifyPaystackTransaction('psk-1')).toThrow(InternalServerError);
  });

  it('passes Paystack-only calls through to the Paystack service', async () => {
    const { gateway, paystackService } = makeGateway();

    await expect(gateway.listBanks()).resolves.toEqual([{ code: '058', name: 'GTBank' }]);
    expect(paystackService.listBanks).toHaveBeenCalled();
  });

  it('refuses a Stripe-shaped call made with the Paystack provider', async () => {
    const { gateway } = makeGateway();

    const result = await gateway.getInvoiceIdForPaymentIntent(
      IPaymentGatewayProvider.PAYSTACK,
      'psk-1a2b3c'
    );

    expect(result.success).toBe(false);
  });
});

describe('PaymentGatewayService - findPayoutSubaccountForClient', () => {
  const makeWithPages = (pages: { items: Record<string, unknown>[]; hasMore: boolean }[]) => {
    const listSubaccounts = jest.fn((page: number) => Promise.resolve(pages[page - 1]));
    const gateway = new PaymentGatewayService({
      stripeService: {} as any,
      paystackService: { listSubaccounts } as any,
    });
    return { gateway, listSubaccounts };
  };

  it("finds the client's subaccount by the cuid in its metadata, on a later page", async () => {
    const { gateway, listSubaccounts } = makeWithPages([
      { items: [{ subaccount_code: 'ACCT_other', metadata: '{"cuid":"OTHER"}' }], hasMore: true },
      { items: [{ subaccount_code: 'ACCT_mine', metadata: '{"cuid":"CUID1"}' }], hasMore: false },
    ]);

    await expect(gateway.findPayoutSubaccountForClient('CUID1')).resolves.toMatchObject({
      subaccount_code: 'ACCT_mine',
    });
    expect(listSubaccounts).toHaveBeenCalledTimes(2);
  });

  it('also finds older subaccounts by their description', async () => {
    const { gateway } = makeWithPages([
      {
        items: [{ subaccount_code: 'ACCT_old', description: 'PropertyDesk client CUID1' }],
        hasMore: false,
      },
    ]);

    await expect(gateway.findPayoutSubaccountForClient('CUID1')).resolves.toMatchObject({
      subaccount_code: 'ACCT_old',
    });
  });

  it('returns null once the last page has no match', async () => {
    const { gateway, listSubaccounts } = makeWithPages([
      { items: [{ subaccount_code: 'ACCT_other', metadata: '{"cuid":"OTHER"}' }], hasMore: false },
    ]);

    await expect(gateway.findPayoutSubaccountForClient('CUID1')).resolves.toBeNull();
    expect(listSubaccounts).toHaveBeenCalledTimes(1);
  });
});
