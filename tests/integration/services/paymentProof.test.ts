import dayjs from 'dayjs';
import { Types } from 'mongoose';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { ClientDAO } from '@dao/clientDAO';
import { PaymentDAO } from '@dao/paymentDAO';
import { ProfileDAO } from '@dao/profileDAO';
import { InvoiceDAO } from '@dao/invoiceDAO';
import { clearTestDatabase } from '@tests/helpers';
import { SubscriptionDAO } from '@dao/subscriptionDAO';
import { EventTypes } from '@interfaces/events.interface';
import { SubscriptionPlanConfig } from '@services/subscription';
import { MaintenanceRequestDAO } from '@dao/maintenanceRequestDAO';
import { PaymentService } from '@services/payments/payments.service';
import { PaymentCronService } from '@services/payments/paymentCron.service';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  PaymentMethod,
} from '@interfaces/payments.interface';
import {
  MaintenanceRequest,
  Subscription,
  Payment,
  Profile,
  Invoice,
  Client,
  Lease,
  User,
} from '@models/index';

/**
 * Tenant proof of an offline payment against real collections: submitting puts the charge in
 * the existing review queue without marking it paid; approving it in the review settles the same
 * charge through the real manual-record path (with the tenant's receipt, counted toward the
 * quota); rejecting leaves it owed; and the overdue job skips charges with a recent proof.
 * Only the gateway and event emitter are mocked.
 */
describe('PaymentService — tenant proof of an offline payment (integration)', () => {
  const CUID = 'PROOF_CUID';
  const LUID = 'LEASE-PROOF-1';
  const MANAGER_ID = new Types.ObjectId().toString();
  const RECEIPT = {
    url: 'https://bucket.s3/proof.pdf',
    key: 'payment/PROOF_CUID/proof.pdf',
    filename: 'proof.pdf',
  };

  let tenantUserId: Types.ObjectId;
  let tenantProfileId: Types.ObjectId;
  let leaseId: Types.ObjectId;
  let paymentDAO: PaymentDAO;
  let paymentService: PaymentService;
  const mockEmitter = { emit: jest.fn(), on: jest.fn(), off: jest.fn() };

  const proof = (overrides: Record<string, unknown> = {}) => ({
    amount: 150000,
    paidAt: new Date('2026-11-27'),
    bankName: 'RBC',
    senderName: 'Ada Obi',
    reference: 'TRF-88213',
    ...overrides,
  });

  const createCharge = (overrides: Record<string, unknown> = {}) =>
    Payment.create({
      cuid: CUID,
      paymentType: PaymentRecordType.RENT,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      status: PaymentRecordStatus.PENDING,
      baseAmount: 150000,
      currency: 'CAD',
      lease: leaseId,
      tenant: tenantProfileId,
      dueDate: dayjs().add(2, 'day').toDate(),
      period: { month: 12, year: 2026 },
      isManualEntry: false,
      paymentSource: 'cron',
      ...overrides,
    });

  const flushBackgroundWork = () => new Promise((resolve) => setTimeout(resolve, 100));

  beforeEach(async () => {
    await clearTestDatabase();
    jest.clearAllMocks();

    await Client.create({
      cuid: CUID,
      displayName: 'Proof Client',
      accountAdmin: new Types.ObjectId(),
      accountType: { category: 'individual' },
      settings: { defaultCurrency: 'CAD' },
    });

    tenantUserId = new Types.ObjectId();
    await User.collection.insertOne({
      _id: tenantUserId,
      email: 'tenant-proof@example.com',
      uid: 'TENANT-PROOF-UID',
      activecuid: CUID,
      isActive: true,
      deletedAt: null,
      cuids: [{ cuid: CUID, roles: ['tenant'], clientDisplayName: 'Proof', isConnected: true }],
    });
    tenantProfileId = (
      await Profile.create({
        puid: 'PUID-PROOF',
        user: tenantUserId,
        personalInfo: {
          firstName: 'Ada',
          lastName: 'Obi',
          displayName: 'Ada Obi',
          location: 'Toronto',
        },
        settings: { lang: 'en' },
      })
    )._id as Types.ObjectId;

    const { insertedId } = await Lease.collection.insertOne({
      luid: LUID,
      cuid: CUID,
      tenantId: tenantUserId,
      useInvitationIdAsTenantId: false,
      fees: { currency: 'CAD', acceptedPaymentMethod: 'bank-transfer' },
      deletedAt: null,
    });
    leaseId = insertedId;

    await Subscription.collection.insertOne({
      cuid: CUID,
      planName: 'growth',
      billing: { customerId: 'cus_test' },
      manualRecords: { countThisPeriod: 0, periodStart: new Date('2026-11-01') },
    });

    paymentDAO = new PaymentDAO({ paymentModel: Payment });
    const profileDAO = new ProfileDAO({ profileModel: Profile });
    const leaseDAO = new LeaseDAO({ leaseModel: Lease });
    paymentService = new PaymentService({
      paymentDAO,
      clientDAO: new ClientDAO({ clientModel: Client, userModel: User }),
      profileDAO,
      leaseDAO,
      userDAO: new UserDAO({ userModel: User }),
      subscriptionDAO: new SubscriptionDAO(),
      invoiceDAO: new InvoiceDAO({ invoiceModel: Invoice }),
      maintenanceRequestDAO: new MaintenanceRequestDAO({
        maintenanceRequestModel: MaintenanceRequest,
      }),
      paymentGatewayService: { cancelCharge: jest.fn().mockResolvedValue({ success: true }) },
      emitterService: mockEmitter,
      propertyDAO: {},
      propertyUnitDAO: {},
      vendorDAO: {},
      paymentProcessorDAO: {},
      stripeService: {},
      pdfGeneratorService: {},
      invoiceTemplateRenderer: {},
      subscriptionPlanConfig: SubscriptionPlanConfig.getInstance(),
      payoutAccountService: {},
      paymentWebhookService: {},
      paymentCronService: {},
      maintenancePaymentService: {},
      rentPaymentService: {},
      paystackPaymentService: {},
    } as any);
  });

  const manualRecordCount = async () =>
    ((await Subscription.collection.findOne({ cuid: CUID })) as any).manualRecords.countThisPeriod;

  it('keeps the charge owed in the review queue, then approving settles that same charge', async () => {
    const charge = await createCharge();

    await paymentService.submitPaymentProof(
      CUID,
      charge.pytuid,
      tenantUserId.toString(),
      proof(),
      RECEIPT
    );
    const waiting = await Payment.findById(charge._id).lean();
    expect(waiting).toMatchObject({
      status: PaymentRecordStatus.PENDING,
      managerReviewRequired: true,
      receipt: { key: RECEIPT.key, uploadedBy: tenantUserId },
      tenantProof: { reference: 'TRF-88213', bankName: 'RBC' },
    });
    expect(await manualRecordCount()).toBe(0);

    // It shows in the existing "needs review" list
    const { items: queue } = await paymentDAO.list({ cuid: CUID, managerReviewRequired: true });
    expect(queue.map((p) => p.pytuid)).toEqual([charge.pytuid]);

    await paymentService.reviewManualPayment(CUID, charge.pytuid, MANAGER_ID, {
      decision: 'approve',
    });
    await flushBackgroundWork();

    const settled = await Payment.findById(charge._id).lean();
    expect(settled).toMatchObject({
      status: PaymentRecordStatus.PAID,
      isManualEntry: true,
      paymentMethod: PaymentMethod.BANK_TRANSFER,
      managerReviewRequired: false,
      receipt: { key: RECEIPT.key },
      managerReview: { reviewedBy: new Types.ObjectId(MANAGER_ID) },
    });
    expect(await Payment.countDocuments({ cuid: CUID })).toBe(1);
    expect(await manualRecordCount()).toBe(1);
    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.PAYMENT_SUCCEEDED,
      expect.objectContaining({ pytuid: charge.pytuid })
    );
  });

  it('leaves the charge owed after a rejection, and the tenant can send proof again', async () => {
    const charge = await createCharge();
    await paymentService.submitPaymentProof(
      CUID,
      charge.pytuid,
      tenantUserId.toString(),
      proof(),
      RECEIPT
    );

    await paymentService.reviewManualPayment(CUID, charge.pytuid, MANAGER_ID, {
      decision: 'reject',
      notes: 'Reference not found',
    });

    const rejected = await Payment.findById(charge._id).lean();
    expect(rejected).toMatchObject({
      status: PaymentRecordStatus.PENDING,
      managerReviewRequired: false,
      managerReview: { notes: 'Reference not found' },
    });
    expect(mockEmitter.emit).toHaveBeenCalledWith(
      EventTypes.PAYMENT_PROOF_REJECTED,
      expect.objectContaining({ pytuid: charge.pytuid, reason: 'Reference not found' })
    );

    await paymentService.submitPaymentProof(
      CUID,
      charge.pytuid,
      tenantUserId.toString(),
      proof({ reference: 'TRF-99001' }),
      RECEIPT
    );
    const resubmitted = await Payment.findById(charge._id).lean();
    expect(resubmitted).toMatchObject({
      managerReviewRequired: true,
      tenantProof: { reference: 'TRF-99001' },
    });
  });

  it('skips overdue marking while proof is recent, and resumes after 72 hours', async () => {
    const pastDue = { dueDate: dayjs().subtract(3, 'day').toDate() };
    const recentProof = await createCharge({
      ...pastDue,
      managerReviewRequired: true,
      tenantProof: {
        paidAt: new Date(),
        bankName: 'RBC',
        senderName: 'Ada Obi',
        reference: 'TRF-1',
        submittedAt: dayjs().subtract(10, 'hour').toDate(),
      },
    });
    const staleProof = await createCharge({
      ...pastDue,
      period: { month: 11, year: 2026 },
      managerReviewRequired: true,
      tenantProof: {
        paidAt: new Date(),
        bankName: 'RBC',
        senderName: 'Ada Obi',
        reference: 'TRF-2',
        submittedAt: dayjs().subtract(80, 'hour').toDate(),
      },
    });
    const noProof = await createCharge({ ...pastDue, period: { month: 10, year: 2026 } });

    // The same filter the overdue job adds
    const proofFilter = (PaymentCronService.prototype as any).notAwaitingProofReview.call({});
    const { items } = await paymentDAO.findOverduePayments(
      { cuid: CUID, isManualEntry: { $ne: true }, ...proofFilter },
      { limit: 50 }
    );

    const ids = items.map((p) => p._id.toString()).sort();
    expect(ids).toEqual([staleProof._id.toString(), noProof._id.toString()].sort());
    expect(ids).not.toContain(recentProof._id.toString());
  });
});
