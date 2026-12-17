import { Types } from 'mongoose';

jest.mock('@shared/middlewares', () => ({}));
jest.mock('@di/index', () => ({ container: {} }));

import { BadRequestError } from '@shared/customErrors';
import { EventTypes } from '@interfaces/events.interface';
import { IPaymentGatewayProvider } from '@interfaces/subscription.interface';
import { PayoutAccountService } from '@services/payments/payoutAccount.service';

const CUID = 'CLIENT-NG-1';
const ACCOUNT_HOLDER_ID = new Types.ObjectId();
const VUID = 'VENDOR-1';
const bankAccount = { bankCode: '058', accountNumber: '0123456789' };

const build = () => {
  const paymentGatewayService = {
    getProviderForClient: jest.fn().mockResolvedValue(IPaymentGatewayProvider.PAYSTACK),
  };
  const paystackService = {
    listBanks: jest
      .fn()
      .mockResolvedValue([{ name: 'Guaranty Trust Bank', code: '058', active: true }]),
    resolveAccount: jest
      .fn()
      .mockResolvedValue({ account_number: '0123456789', account_name: 'CHIDI OKAFOR' }),
    createTransferRecipient: jest
      .fn()
      .mockResolvedValue({ recipient_code: 'RCP_vendor1', active: true, name: 'CHIDI OKAFOR' }),
  };
  const paymentProcessorDAO = {
    findByVuid: jest.fn().mockResolvedValue(null),
    upsertForVendor: jest.fn().mockResolvedValue({}),
  };
  const clientDAO = {
    getClientByCuid: jest.fn().mockResolvedValue({
      _id: new Types.ObjectId(),
      cuid: CUID,
      settings: { vendorPayoutMode: 'express' },
    }),
  };
  const vendorDAO = {
    findFirst: jest.fn().mockResolvedValue({
      vuid: VUID,
      connectedClients: [
        { cuid: CUID, isConnected: true, primaryAccountHolderUserId: ACCOUNT_HOLDER_ID },
      ],
    }),
    updateClientPayoutAccount: jest.fn().mockResolvedValue({}),
  };
  const emitterService = { emit: jest.fn() };
  const service = new PayoutAccountService({
    paymentGatewayService: paymentGatewayService as any,
    paystackService: paystackService as any,
    emitterService: emitterService as any,
    paymentProcessorDAO: paymentProcessorDAO as any,
    profileDAO: {} as any,
    clientDAO: clientDAO as any,
    vendorDAO: vendorDAO as any,
    authCache: { invalidateCurrentUser: jest.fn() } as any,
  });
  return {
    service,
    paymentGatewayService,
    paystackService,
    paymentProcessorDAO,
    clientDAO,
    vendorDAO,
    emitterService,
  };
};

describe('PayoutAccountService - vendor payout bank account (Paystack clients)', () => {
  it('checks the account with the bank, then saves it at Paystack as a transfer recipient', async () => {
    const { service, paystackService, paymentProcessorDAO, vendorDAO } = build();

    const result = await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add');

    expect(paystackService.createTransferRecipient).toHaveBeenCalledWith({
      type: 'nuban',
      name: 'CHIDI OKAFOR',
      account_number: '0123456789',
      bank_code: '058',
      currency: 'NGN',
    });
    expect(paymentProcessorDAO.upsertForVendor).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'paystack',
        accountType: 'recipient',
        accountId: 'RCP_vendor1',
        payoutsEnabled: true,
        ownerType: 'vendor',
        vuid: VUID,
        bankDetails: {
          bankCode: '058',
          bankName: 'Guaranty Trust Bank',
          accountName: 'CHIDI OKAFOR',
          accountNumberLast4: '6789',
        },
      })
    );
    const saved = paymentProcessorDAO.upsertForVendor.mock.calls[0][0];
    expect(JSON.stringify(saved)).not.toContain('0123456789');
    expect(vendorDAO.updateClientPayoutAccount).toHaveBeenCalledWith(VUID, CUID, {
      isSetup: true,
      payoutsEnabled: true,
      chargesEnabled: false,
    });
    expect(result.data).toEqual({
      bankName: 'Guaranty Trust Bank',
      accountName: 'CHIDI OKAFOR',
      accountNumberLast4: '6789',
    });
  });

  it('only accepts a vendor currently connected to this client', async () => {
    const { service, vendorDAO } = build();

    await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add');

    expect(vendorDAO.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        vuid: VUID,
        connectedClients: { $elemMatch: { cuid: CUID, isConnected: true } },
      })
    );
  });

  it('keeps the first set-up date when the vendor changes bank', async () => {
    const { service, paymentProcessorDAO } = build();
    const firstSetUp = new Date('2026-10-01');
    paymentProcessorDAO.findByVuid.mockResolvedValue({
      accountId: 'RCP_old',
      onboardedAt: firstSetUp,
      bankDetails: { accountNumberLast4: '1111' },
    });

    await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'change');

    expect(paymentProcessorDAO.findByVuid).toHaveBeenCalledWith(VUID, 'paystack');
    expect(paymentProcessorDAO.upsertForVendor).toHaveBeenCalledWith(
      expect.objectContaining({ onboardedAt: firstSetUp })
    );
  });

  it("alerts the vendor's account holder when the bank account changes", async () => {
    const { service, paymentProcessorDAO, emitterService } = build();
    paymentProcessorDAO.findByVuid.mockResolvedValue({
      accountId: 'RCP_old',
      bankDetails: { accountNumberLast4: '1111' },
    });

    await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'change');

    expect(emitterService.emit).toHaveBeenCalledWith(
      EventTypes.VENDOR_PAYOUT_BANK_ACCOUNT_CHANGED,
      {
        cuid: CUID,
        vuid: VUID,
        recipientUserId: ACCOUNT_HOLDER_ID.toString(),
        bankName: 'Guaranty Trust Bank',
        accountNumberLast4: '6789',
      }
    );
  });

  it('sends no alert when the vendor adds their first bank account', async () => {
    const { service, emitterService } = build();

    await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add');

    expect(emitterService.emit).not.toHaveBeenCalled();
  });

  it('refuses to add a second bank account; changing is a separate action', async () => {
    const { service, paymentProcessorDAO, paystackService } = build();
    paymentProcessorDAO.findByVuid.mockResolvedValue({ accountId: 'RCP_old' });

    await expect(
      service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add')
    ).rejects.toThrow(BadRequestError);
    expect(paystackService.createTransferRecipient).not.toHaveBeenCalled();
  });

  it('refuses to change a bank account that was never added', async () => {
    const { service, paystackService } = build();

    await expect(
      service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'change')
    ).rejects.toThrow(BadRequestError);
    expect(paystackService.createTransferRecipient).not.toHaveBeenCalled();
  });

  it('saves the bank account whatever the Stripe express/hold setting says', async () => {
    const { service, clientDAO, paystackService } = build();
    clientDAO.getClientByCuid.mockResolvedValue({
      _id: new Types.ObjectId(),
      settings: { vendorPayoutMode: 'platform_hold' },
    });

    await service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add');

    expect(paystackService.createTransferRecipient).toHaveBeenCalled();
  });

  it('refuses for clients that use Stripe', async () => {
    const { service, paymentGatewayService, paystackService } = build();
    paymentGatewayService.getProviderForClient.mockResolvedValue(IPaymentGatewayProvider.STRIPE);

    await expect(
      service.saveVendorPaystackBankAccount(CUID, VUID, bankAccount, 'add')
    ).rejects.toThrow(BadRequestError);
    expect(paystackService.createTransferRecipient).not.toHaveBeenCalled();
  });

  it("shows the vendor's bank account for a Paystack client, masked", async () => {
    const { service, paymentProcessorDAO } = build();
    paymentProcessorDAO.findByVuid.mockResolvedValue({
      accountId: 'RCP_vendor1',
      provider: 'paystack',
      chargesEnabled: false,
      payoutsEnabled: true,
      bankDetails: {
        bankName: 'Guaranty Trust Bank',
        accountName: 'CHIDI',
        accountNumberLast4: '6789',
      },
    });

    const result = await service.getVendorPayoutAccount(CUID, VUID);

    expect(result.data).toEqual({
      provider: 'paystack',
      account: expect.objectContaining({
        accountIdLast4: 'dor1',
        bank: { bankName: 'Guaranty Trust Bank', accountName: 'CHIDI', accountNumberLast4: '6789' },
      }),
    });
  });
});
