import { Types } from 'mongoose';

// Break the circular import chain: payments.service → @shared/middlewares → @di/index
jest.mock('@shared/middlewares', () => ({
  preventTenantConflict: jest.requireActual('@shared/middlewares/middleware').preventTenantConflict,
}));
jest.mock('@di/index', () => ({ container: {} }));

import { PaymentService } from '@services/payments/payments.service';
import { PaymentRecordStatus, PaymentRecordType } from '@interfaces/payments.interface';

const CUID = 'CLIENT_1';

const makePayment = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  pytuid: 'PYT-1',
  cuid: CUID,
  paymentType: PaymentRecordType.FACILITY_TOPUP,
  status: PaymentRecordStatus.PAID,
  managerReviewRequired: false,
  baseAmount: 450000,
  ...overrides,
});

const makeService = (deps: { facilityService?: any; paymentDAO?: any } = {}) =>
  new PaymentService({
    maintenancePaymentService: {} as any,
    subscriptionPlanConfig: {} as any,
    paystackPaymentService: {} as any,
    paymentGatewayService: {} as any,
    paymentWebhookService: {} as any,
    maintenanceRequestDAO: {} as any,
    payoutAccountService: {} as any,
    paymentProcessorDAO: {} as any,
    paymentCronService: {} as any,
    rentPaymentService: {} as any,
    emitterService: { emit: jest.fn(), on: jest.fn() } as any,
    subscriptionDAO: {} as any,
    propertyUnitDAO: {} as any,
    stripeService: {} as any,
    propertyDAO: {} as any,
    invoiceDAO: {} as any,
    paymentDAO: (deps.paymentDAO ?? {}) as any,
    profileDAO: {} as any,
    vendorDAO: {} as any,
    clientDAO: {} as any,
    leaseDAO: {} as any,
    userDAO: {} as any,
    facilityService: deps.facilityService,
  });

describe('PaymentService — facility wallet credit for manual top-ups', () => {
  it('credits the wallet for a verified manual facility top-up', async () => {
    const facilityService = { creditTopUp: jest.fn().mockResolvedValue(undefined) };
    const service = makeService({ facilityService }) as any;
    const payment = makePayment();

    await service.creditFacilityWallet(payment);

    expect(facilityService.creditTopUp).toHaveBeenCalledWith(payment);
  });

  it('leaves the top-up check to creditTopUp, which skips other payments', async () => {
    const facilityService = { creditTopUp: jest.fn().mockResolvedValue(undefined) };
    const service = makeService({ facilityService }) as any;
    const rent = makePayment({ paymentType: PaymentRecordType.RENT });

    await service.creditFacilityWallet(rent);

    expect(facilityService.creditTopUp).toHaveBeenCalledWith(rent);
  });

  it('does not fail the payment when crediting the wallet fails', async () => {
    const facilityService = { creditTopUp: jest.fn().mockRejectedValue(new Error('db down')) };
    const service = makeService({ facilityService }) as any;

    await expect(service.creditFacilityWallet(makePayment())).resolves.toBeUndefined();
  });

  it('is a no-op when the facility service is not wired (e.g. older tests)', async () => {
    const service = makeService() as any;
    await expect(service.creditFacilityWallet(makePayment())).resolves.toBeUndefined();
  });

  it('credits the wallet once a manager confirms an unreviewed staff top-up', async () => {
    const pending = makePayment({ managerReviewRequired: true, isManualEntry: true });
    const confirmed = { ...pending, managerReviewRequired: false };
    const paymentDAO = {
      findFirst: jest.fn().mockResolvedValue(pending),
      updateById: jest.fn().mockResolvedValue(confirmed),
    };
    const facilityService = { creditTopUp: jest.fn().mockResolvedValue(undefined) };
    const service = makeService({ facilityService, paymentDAO });

    const result = await service.reviewManualPayment(
      CUID,
      pending.pytuid,
      new Types.ObjectId().toString()
    );

    expect(result.success).toBe(true);
    expect(facilityService.creditTopUp).toHaveBeenCalledWith(confirmed);
  });
});
