import { Types } from 'mongoose';
import { BadRequestError } from '@shared/customErrors';
import { ROLES } from '@shared/constants/roles.constants';
import { LeaseStatus } from '@interfaces/lease.interface';
import { assertOnlinePaymentsReady } from '@services/lease/leaseEntitlements';

jest.mock('@shared/middlewares', () => ({
  preventTenantConflict: jest.requireActual('@shared/middlewares/middleware').preventTenantConflict,
}));
jest.mock('@di/index', () => ({ container: {} }));
jest.mock('@utils/systemBot', () => ({
  getSystemBotUserId: jest.fn().mockResolvedValue(new Types.ObjectId()),
}));

import { LeaseService } from '@services/lease/lease.service';

const processorDAO = (processor: unknown) => ({
  findFirst: (jest.fn() as any).mockResolvedValue(processor),
});
const ready = () =>
  processorDAO({ accountId: 'acct_1', chargesEnabled: true, payoutsEnabled: true });
const notReady = () =>
  processorDAO({ accountId: 'acct_1', chargesEnabled: true, payoutsEnabled: false });

describe('assertOnlinePaymentsReady', () => {
  it('passes only when the account can charge and pay out', async () => {
    await expect(assertOnlinePaymentsReady(ready() as any, 'c1')).resolves.toBeUndefined();
    await expect(assertOnlinePaymentsReady(notReady() as any, 'c1')).rejects.toBeInstanceOf(
      BadRequestError
    );
  });

  it("checks the client's own account, not a vendor's that carries the same cuid", async () => {
    const dao = ready();

    await assertOnlinePaymentsReady(dao as any, 'c1');

    expect(dao.findFirst).toHaveBeenCalledWith({
      cuid: 'c1',
      ownerType: 'client',
      deletedAt: null,
    });
  });

  it('fails when there is no payment account', async () => {
    await expect(assertOnlinePaymentsReady(processorDAO(null) as any, 'c1')).rejects.toBeInstanceOf(
      BadRequestError
    );
  });
});

describe('LeaseService — auto-debit leases require finished payment onboarding', () => {
  const buildService = (paymentProcessorDAO: any, overrides: Record<string, any> = {}) =>
    new LeaseService({
      paymentProcessorDAO,
      subscriptionService: {} as any,
      leaseDAO: { findFirst: jest.fn() } as any,
      userDAO: {} as any,
      clientDAO: { getClientByCuid: jest.fn().mockResolvedValue({ _id: 'client-1' }) } as any,
      propertyDAO: { findFirst: jest.fn().mockRejectedValue(new Error('stop-after-check')) } as any,
      invitationDAO: {} as any,
      profileDAO: {} as any,
      mailerService: {} as any,
      invitationService: {} as any,
      leaseCache: {} as any,
      emitterService: { on: jest.fn(), emit: jest.fn() } as any,
      notificationService: {} as any,
      leaseSignatureService: {} as any,
      leaseDocumentService: {} as any,
      leaseTemplateService: {} as any,
      leaseRenewalService: {} as any,
      mediaUploadService: {} as any,
      leasePdfService: {} as any,
      boldSignService: {} as any,
      propertyUnitDAO: {} as any,
      queueFactory: {} as any,
      userService: {} as any,
      smsService: {} as any,
      paymentDAO: {} as any,
      userCache: {} as any,
      s3Service: {} as any,
      ...overrides,
    } as any);

  const createCtx = { currentuser: { sub: new Types.ObjectId().toString() } } as any;
  const leaseData = (acceptedPaymentMethod: string) =>
    ({
      fees: { acceptedPaymentMethod },
      property: { id: new Types.ObjectId().toString() },
    }) as any;

  describe('createLease', () => {
    it('rejects an auto-debit lease before onboarding is finished', async () => {
      const service = buildService(notReady());

      await expect(
        service.createLease('c1', leaseData('auto-debit'), createCtx)
      ).rejects.toBeInstanceOf(BadRequestError);
    });

    it('does not check onboarding for an offline lease', async () => {
      const dao = notReady();
      const service = buildService(dao);

      // Proceeds past the check (stops at the stubbed property lookup)
      await expect(service.createLease('c1', leaseData('cash'), createCtx)).rejects.toThrow(
        'stop-after-check'
      );
      expect(dao.findFirst).not.toHaveBeenCalled();
    });

    it('allows an auto-debit lease once onboarding is finished', async () => {
      const service = buildService(ready());

      await expect(service.createLease('c1', leaseData('auto-debit'), createCtx)).rejects.toThrow(
        'stop-after-check'
      );
    });
  });

  describe('updateLease', () => {
    const updateCtx = {
      request: { params: { cuid: 'c1' } },
      currentuser: { sub: new Types.ObjectId().toString(), client: { role: ROLES.ADMIN } },
    } as any;

    const serviceWithLease = (paymentProcessorDAO: any, acceptedPaymentMethod: string) =>
      buildService(paymentProcessorDAO, {
        leaseDAO: {
          findFirst: jest.fn().mockResolvedValue({
            luid: 'l1',
            cuid: 'c1',
            tenantId: new Types.ObjectId(),
            fees: { acceptedPaymentMethod },
            status: LeaseStatus.DRAFT,
          }),
        },
      });

    it('rejects switching a lease to auto-debit before onboarding is finished', async () => {
      const service = serviceWithLease(notReady(), 'cash');

      await expect(
        service.updateLease(updateCtx, 'l1', {
          fees: { acceptedPaymentMethod: 'auto-debit' },
        } as any)
      ).rejects.toBeInstanceOf(BadRequestError);
    });

    it('keeps an existing auto-debit lease editable', async () => {
      const dao = notReady();
      const service = serviceWithLease(dao, 'auto-debit');

      // Whatever happens further down the (stubbed) update, it isn't the onboarding check
      await service
        .updateLease(updateCtx, 'l1', { fees: { acceptedPaymentMethod: 'auto-debit' } } as any)
        .catch(() => undefined);
      expect(dao.findFirst).not.toHaveBeenCalled();
    });
  });
});
