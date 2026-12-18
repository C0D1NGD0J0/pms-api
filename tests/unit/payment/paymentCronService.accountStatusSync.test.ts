/**
 * PaymentCronService — payout account status sync
 *
 * Stripe Connect accounts are refreshed from Stripe; Paystack client subaccounts from their
 * `active` flag, which can change after setup. Vendor Paystack recipients have no status.
 */
import { Types } from 'mongoose';

jest.mock('@shared/middlewares', () => ({
  preventTenantConflict: jest.requireActual('@shared/middlewares/middleware').preventTenantConflict,
}));
jest.mock('@di/index', () => ({ container: {} }));

import { PaymentCronService } from '@services/payments/paymentCron.service';

const makeProcessor = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  cuid: 'CUID_NG',
  provider: 'paystack',
  ownerType: 'client',
  accountId: 'ACCT_landlord1',
  chargesEnabled: true,
  payoutsEnabled: true,
  ...overrides,
});

const makeCron = (processors: Record<string, any>[]) => {
  const paymentProcessorDAO = {
    list: jest.fn().mockResolvedValue({ items: processors }),
    update: jest.fn().mockResolvedValue({}),
  } as any;
  const paystackService = {
    fetchSubaccount: jest.fn().mockResolvedValue({ active: true }),
  } as any;
  const paymentGatewayService = {
    getConnectAccount: jest.fn().mockResolvedValue({
      success: true,
      data: { charges_enabled: true, payouts_enabled: true, details_submitted: true },
    }),
  } as any;
  const noop = {} as any;

  const service = new PaymentCronService({
    paystackPaymentService: noop,
    maintenancePaymentService: noop,
    paymentGatewayService,
    paymentProcessorDAO,
    paystackService,
    subscriptionPlanConfig: noop,
    emitterService: { emit: jest.fn(), on: jest.fn() } as any,
    subscriptionDAO: noop,
    stripeService: noop,
    smsService: { sendToUser: jest.fn() } as any,
    invoiceDAO: noop,
    queueFactory: { getQueue: jest.fn() } as any,
    profileDAO: noop,
    paymentDAO: noop,
    clientDAO: noop,
    leaseDAO: noop,
  });

  return { service, paymentProcessorDAO, paymentGatewayService, paystackService };
};

const runSync = async (service: PaymentCronService) => {
  const jobs = await service.getCronJobs();
  const job = jobs.find((j: any) => j.name === 'payment.sync-connect-account-statuses');
  if (!job) throw new Error('sync-connect-account-statuses cron job not found');
  await job.handler();
};

describe('PaymentCronService — payout account status sync', () => {
  it('leaves vendor Paystack recipients out of the sync', async () => {
    const { service, paymentProcessorDAO } = makeCron([]);

    await runSync(service);

    expect(paymentProcessorDAO.list.mock.calls[0][0]).toMatchObject({
      $or: [{ provider: { $ne: 'paystack' } }, { ownerType: { $ne: 'vendor' } }],
    });
  });

  it('turns charges and payouts off when Paystack deactivates the subaccount', async () => {
    const processor = makeProcessor();
    const { service, paymentProcessorDAO, paymentGatewayService, paystackService } = makeCron([
      processor,
    ]);
    paystackService.fetchSubaccount.mockResolvedValue({ active: false });

    await runSync(service);

    expect(paystackService.fetchSubaccount).toHaveBeenCalledWith('ACCT_landlord1');
    expect(paymentGatewayService.getConnectAccount).not.toHaveBeenCalled();
    expect(paymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      { $set: { chargesEnabled: false, payoutsEnabled: false } }
    );
  });

  it('turns them back on when the subaccount is active again', async () => {
    const processor = makeProcessor({ chargesEnabled: false, payoutsEnabled: false });
    const { service, paymentProcessorDAO } = makeCron([processor]);

    await runSync(service);

    expect(paymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: processor._id },
      { $set: { chargesEnabled: true, payoutsEnabled: true } }
    );
  });

  it('writes nothing when the Paystack status is unchanged', async () => {
    const { service, paymentProcessorDAO } = makeCron([makeProcessor()]);

    await runSync(service);

    expect(paymentProcessorDAO.update).not.toHaveBeenCalled();
  });

  it('keeps going when one Paystack lookup fails', async () => {
    const failing = makeProcessor({ accountId: 'ACCT_broken' });
    const changed = makeProcessor({ accountId: 'ACCT_landlord2', payoutsEnabled: false });
    const { service, paymentProcessorDAO, paystackService } = makeCron([failing, changed]);
    paystackService.fetchSubaccount
      .mockRejectedValueOnce(new Error('Paystack down'))
      .mockResolvedValueOnce({ active: true });

    await runSync(service);

    expect(paymentProcessorDAO.update).toHaveBeenCalledTimes(1);
    expect(paymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: changed._id },
      { $set: { chargesEnabled: true, payoutsEnabled: true } }
    );
  });

  it('still syncs Stripe Connect accounts from Stripe', async () => {
    const stripe = makeProcessor({
      provider: 'stripe',
      accountId: 'acct_1',
      payoutsEnabled: false,
    });
    const { service, paymentProcessorDAO, paystackService } = makeCron([stripe]);

    await runSync(service);

    expect(paystackService.fetchSubaccount).not.toHaveBeenCalled();
    expect(paymentProcessorDAO.update).toHaveBeenCalledWith(
      { _id: stripe._id },
      { $set: expect.objectContaining({ payoutsEnabled: true }) }
    );
  });
});
