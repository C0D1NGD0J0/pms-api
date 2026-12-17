import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { t } from '@shared/languages';
import { InvoiceDAO } from '@dao/invoiceDAO';
import { FinancialCalculator } from '@utils/financial';
import { iterateInPages, createLogger } from '@utils/index';
import { EventEmitterService } from '@services/eventEmitter';
import { PlanName } from '@interfaces/subscription.interface';
import { SMSService } from '@services/smsService/sms.service';
import { SubscriptionPlanConfig } from '@services/subscription';
import { IPromiseReturnedData } from '@interfaces/utils.interface';
import { IPaystackTransfer } from '@interfaces/paystack.interface';
import { PaystackService } from '@services/external/paystack/paystack.service';
import { IInvoiceDocument, InvoiceStatus } from '@interfaces/invoice.interface';
import { IMaintenanceRequestDocument } from '@interfaces/maintenanceRequest.interface';
import { PaymentGatewayService } from '@services/paymentGateway/paymentGateway.service';
import {
  ServiceUnavailableError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  MaintenanceInvoiceApprovedPayload,
  MaintenanceChargeSkippedPayload,
  EventTypes,
} from '@interfaces/events.interface';
import {
  IPaymentGatewayProvider,
  PaymentRecordStatus,
  ISubscriptionStatus,
  PaymentRecordType,
  IPaymentDocument,
  SMSMessageType,
  PaymentMethod,
} from '@interfaces/index';
import {
  MaintenanceRequestDAO,
  PaymentProcessorDAO,
  PropertyUnitDAO,
  SubscriptionDAO,
  PaymentDAO,
  ProfileDAO,
  ClientDAO,
  VendorDAO,
  LeaseDAO,
  UserDAO,
} from '@dao/index';

const LIVE_MAINTENANCE_CHARGE_STATUSES = [
  PaymentRecordStatus.PENDING,
  PaymentRecordStatus.OVERDUE,
  PaymentRecordStatus.PROCESSING,
  PaymentRecordStatus.PAID,
];

// A payout claim older than this is assumed to belong to a crashed attempt and may be
// re-claimed; the Stripe idempotency key makes the retried transfer safe.
const STALE_VENDOR_PAYOUT_CLAIM_MS = 15 * 60 * 1000;

// A Paystack transfer still unconfirmed after this long is checked with Paystack by the
// payout cron, in case its webhook never arrived
const PAYSTACK_TRANSFER_RECHECK_MS = 60 * 60 * 1000;

const PAYSTACK_TRANSFER_IN_FLIGHT = ['pending', 'received', 'processing', 'queued'];

export type VendorPayoutStatus = 'paid' | 'processing';

interface IConstructor {
  subscriptionPlanConfig: SubscriptionPlanConfig;
  maintenanceRequestDAO: MaintenanceRequestDAO;
  paymentGatewayService: PaymentGatewayService;
  paymentProcessorDAO: PaymentProcessorDAO;
  emitterService: EventEmitterService;
  // Lets the unit's owner be billed for repairs to their unit; optional for tests
  propertyUnitDAO?: PropertyUnitDAO;
  paystackService: PaystackService;
  subscriptionDAO: SubscriptionDAO;
  smsService: SMSService;
  invoiceDAO: InvoiceDAO;
  profileDAO: ProfileDAO;
  paymentDAO: PaymentDAO;
  clientDAO: ClientDAO;
  vendorDAO: VendorDAO;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

export class MaintenancePaymentService {
  private readonly log: Logger;
  private readonly paymentGatewayService: PaymentGatewayService;
  private readonly paystackService: PaystackService;
  private readonly paymentProcessorDAO: PaymentProcessorDAO;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly subscriptionPlanConfig: SubscriptionPlanConfig;
  private readonly emitterService: EventEmitterService;
  private readonly subscriptionDAO: SubscriptionDAO;
  private readonly invoiceDAO: InvoiceDAO;
  private readonly profileDAO: ProfileDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly clientDAO: ClientDAO;
  private readonly smsService: SMSService;
  private readonly vendorDAO: VendorDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly propertyUnitDAO?: PropertyUnitDAO;
  private readonly userDAO: UserDAO;

  constructor({
    maintenanceRequestDAO,
    paymentGatewayService,
    paystackService,
    paymentProcessorDAO,
    subscriptionPlanConfig,
    emitterService,
    subscriptionDAO,
    smsService,
    invoiceDAO,
    profileDAO,
    paymentDAO,
    clientDAO,
    vendorDAO,
    leaseDAO,
    propertyUnitDAO,
    userDAO,
  }: IConstructor) {
    this.log = createLogger('MaintenancePaymentService');
    this.paymentGatewayService = paymentGatewayService;
    this.paystackService = paystackService;
    this.paymentProcessorDAO = paymentProcessorDAO;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.subscriptionPlanConfig = subscriptionPlanConfig;
    this.emitterService = emitterService;
    this.subscriptionDAO = subscriptionDAO;
    this.invoiceDAO = invoiceDAO;
    this.profileDAO = profileDAO;
    this.paymentDAO = paymentDAO;
    this.smsService = smsService;
    this.clientDAO = clientDAO;
    this.vendorDAO = vendorDAO;
    this.leaseDAO = leaseDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.userDAO = userDAO;
  }

  registerEventListeners(): void {
    this.emitterService.on(
      EventTypes.MAINTENANCE_INVOICE_APPROVED,
      this.handleMaintenanceInvoiceApproved
    );
  }

  /**
   * Event handler for MAINTENANCE_INVOICE_APPROVED.
   * Creates a tenant charge when the request is billable.
   * Vendor payout tracking lives on the Invoice document — no separate payment record needed.
   */
  handleMaintenanceInvoiceApproved = async (
    payload: MaintenanceInvoiceApprovedPayload
  ): Promise<void> => {
    if (!payload.isBillable) return;

    if (!payload.tenantId) {
      this.reportSkippedCharge(payload, 'no_tenant');
      return;
    }

    try {
      await this.createMaintenanceCharge(payload);
    } catch (err: unknown) {
      this.log.error(
        { err, mruid: payload.mruid, cuid: payload.cuid },
        '[MaintenancePaymentService] Failed to create tenant maintenance charge'
      );
    }
  };

  private reportSkippedCharge(
    payload: MaintenanceInvoiceApprovedPayload,
    reason: MaintenanceChargeSkippedPayload['reason']
  ): void {
    this.log.warn(
      { mruid: payload.mruid, cuid: payload.cuid, reason },
      '[MaintenancePaymentService] Billable invoice approved but no tenant charge was created — PM must bill manually'
    );
    this.emitterService.emit(EventTypes.MAINTENANCE_CHARGE_SKIPPED, {
      reason,
      notifyUserId: payload.approvedBy,
      amountInCents: payload.amount,
      currency: payload.currency,
      title: payload.title,
      mruid: payload.mruid,
      cuid: payload.cuid,
    });
  }

  /**
   * Creates a PENDING tenant charge for an approved, billable maintenance invoice.
   * Used by the PM endpoint, the tenant "ensure" endpoint and lease-expiry offboarding.
   * The amount is always derived from the approved invoice (+ service fee) — any
   * caller-supplied amount is ignored.
   */
  async chargeForMaintenance(
    cuid: string,
    currentUserId: string,
    body: { mruid: string; tenantId: string; amount?: number; description?: string }
  ): IPromiseReturnedData<IPaymentDocument> {
    const { mruid, tenantId, description } = body;

    const client = await this.clientDAO.findFirst({ cuid });
    if (!client) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const { maintenanceRequest, invoice } = await this.getBillableRequestWithApprovedInvoice(
      cuid,
      mruid
    );
    await this.assertTenantCanBeBilledForRequest(cuid, tenantId, maintenanceRequest);

    const amount = invoice.amountInCents;
    if (body.amount !== undefined && body.amount !== amount) {
      this.log.warn(
        { mruid, cuid, requestedAmount: body.amount, invoiceAmount: amount },
        '[MaintenancePaymentService] Ignoring caller-supplied amount — charging the approved invoice amount'
      );
    }

    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    if (!subscription) {
      throw new BadRequestError({
        message: t('common.errors.notFound', { resource: 'Subscription' }),
      });
    }
    if (subscription.status !== ISubscriptionStatus.ACTIVE) {
      this.log.warn(
        'Subscription not active — maintenance charge will be collected but payouts are paused',
        { cuid, subscriptionStatus: subscription.status }
      );
    }

    const paymentProcessor = await this.paymentProcessorDAO.findClientProcessor(cuid);
    if (!paymentProcessor?.accountId || !paymentProcessor.chargesEnabled) {
      throw new BadRequestError({
        message:
          'Payment account not configured or charges not enabled. Complete KYC setup before creating charges.',
      });
    }
    if (paymentProcessor.payoutsBlocked || paymentProcessor.payoutsPaused) {
      throw new ForbiddenError({
        message:
          paymentProcessor.payoutsBlockedReason ||
          'Payouts are currently blocked or paused for this account.',
      });
    }

    const tenantProfile = await this.profileDAO.getProfileByUserId(tenantId);
    if (!tenantProfile) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Tenant profile' }),
      });
    }

    const existingCharge = await this.findLiveTenantCharge(cuid, mruid);
    if (existingCharge) {
      this.log.warn(
        { mruid, cuid },
        '[MaintenancePaymentService] Tenant maintenance charge already exists — returning existing record'
      );
      return { success: true, data: existingCharge, message: 'Charge already created' };
    }

    const { totalAmount, serviceFeeCents, lineItems, currency, dueDate } =
      await this.buildMaintenanceChargeSetup({
        cuid,
        tenantId,
        amount,
        planName: subscription.planName,
        vendorLineItems: this.toVendorLineItems(invoice.lineItems, amount),
        invoiceCurrency: invoice.currency,
      });

    const payment = await this.paymentDAO.insert({
      cuid,
      paymentType: PaymentRecordType.MAINTENANCE,
      paymentMethod: PaymentMethod.OTHER,
      status: PaymentRecordStatus.PENDING,
      tenant: tenantProfile._id,
      maintenanceRequestUid: mruid,
      baseAmount: totalAmount,
      applicationFee: serviceFeeCents,
      currency,
      processingFee: 0,
      lineItems,
      description: description || `Maintenance charge for request ${mruid}`,
      isManualEntry: false,
      recordedBy: new Types.ObjectId(currentUserId),
      dueDate,
    });

    this.log.info(
      { mruid, amount, cuid, dueDate },
      '[MaintenancePaymentService] Maintenance charge created from approved invoice'
    );

    // Tell the tenant before any auto-charge can run (the overdue auto-charge cron
    // only acts after dueDate).
    this.emitterService.emit(EventTypes.MAINTENANCE_CHARGE_CREATED, {
      pytuid: payment.pytuid,
      tenantId,
      amountInCents: totalAmount,
      serviceFeeInCents: serviceFeeCents,
      currency,
      mruid,
      title: maintenanceRequest.title,
      cuid,
      dueDate,
    });

    return { success: true, data: payment };
  }

  /**
   * Returns the service fee and tenant total for a maintenance invoice amount so the
   * tenant can be quoted exactly what they will be charged.
   */
  async quoteTenantMaintenanceCharge(
    cuid: string,
    invoiceAmountInCents: number
  ): Promise<{ serviceFeeCents: number; totalAmount: number }> {
    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    return this.calculateServiceFee(invoiceAmountInCents, subscription?.planName ?? 'essential');
  }

  private calculateServiceFee(
    amount: number,
    planName: PlanName
  ): { serviceFeeCents: number; totalAmount: number } {
    const serviceFeeCents = FinancialCalculator.percentOf(
      amount,
      this.subscriptionPlanConfig.getTransactionFeePercent(planName)
    );
    return { serviceFeeCents, totalAmount: amount + serviceFeeCents };
  }

  /**
   * A charge "exists" only when it is still live — cancelled, refunded or failed
   * charges must not block a fresh charge for the same request.
   */
  private async findLiveTenantCharge(
    cuid: string,
    mruid: string
  ): Promise<IPaymentDocument | null> {
    return this.paymentDAO.findFirst({
      cuid,
      maintenanceRequestUid: mruid,
      paymentType: PaymentRecordType.MAINTENANCE,
      vendorId: { $exists: false },
      status: { $in: LIVE_MAINTENANCE_CHARGE_STATUSES },
      deletedAt: null,
    });
  }

  private async getBillableRequestWithApprovedInvoice(
    cuid: string,
    mruid: string
  ): Promise<{ maintenanceRequest: IMaintenanceRequestDocument; invoice: IInvoiceDocument }> {
    const maintenanceRequest = await this.maintenanceRequestDAO.getByMruid(mruid, cuid);
    if (!maintenanceRequest) {
      throw new NotFoundError({
        message: t('common.errors.notFound', { resource: 'Maintenance request' }),
      });
    }
    if (!maintenanceRequest.isBillable) {
      throw new BadRequestError({
        message: 'This maintenance request is not billable to the tenant.',
      });
    }

    const invoice = await this.invoiceDAO.findByMaintenanceRequest(mruid, cuid);
    if (!invoice || invoice.status !== InvoiceStatus.APPROVED) {
      throw new BadRequestError({
        message: 'An approved invoice is required before the tenant can be charged.',
      });
    }
    if (!invoice.amountInCents || invoice.amountInCents <= 0) {
      throw new BadRequestError({ message: 'The approved invoice has no chargeable amount.' });
    }

    return { maintenanceRequest, invoice };
  }

  /**
   * The billed tenant must be the request's tenant, a tenant leased on the request's
   * property/unit (PM may bill another occupant), or the unit's owner, and must belong to
   * this client.
   */
  private async assertTenantCanBeBilledForRequest(
    cuid: string,
    tenantId: string,
    maintenanceRequest: IMaintenanceRequestDocument
  ): Promise<void> {
    if (!Types.ObjectId.isValid(tenantId)) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
    }

    const tenantUser = await this.userDAO.findFirst({
      _id: new Types.ObjectId(tenantId),
      'cuids.cuid': cuid,
      deletedAt: null,
    });
    if (!tenantUser) {
      throw new NotFoundError({ message: t('common.errors.notFound', { resource: 'Tenant' }) });
    }

    const isRequestTenant = maintenanceRequest.tenantId?.toString() === tenantId;
    if (isRequestTenant) return;

    const leaseOnRequestProperty = await this.leaseDAO.findFirst({
      cuid,
      tenantId: new Types.ObjectId(tenantId),
      'property.id': maintenanceRequest.propertyId,
      ...(maintenanceRequest.propertyUnitId && {
        'property.unitId': maintenanceRequest.propertyUnitId,
      }),
      deletedAt: null,
    });
    if (leaseOnRequestProperty) return;

    // An external owner pays for repairs to their own unit, even when staff filed the request
    const ownedUnit =
      maintenanceRequest.propertyUnitId &&
      (await this.propertyUnitDAO?.findFirst({
        _id: maintenanceRequest.propertyUnitId,
        cuid,
        'unitOwner.user': new Types.ObjectId(tenantId),
      }));
    if (!ownedUnit) {
      throw new ForbiddenError({
        message: 'This tenant is not associated with the maintenance request.',
      });
    }
  }

  private toVendorLineItems(
    invoiceLineItems: { description: string; amountInCents: number }[] | undefined,
    amount: number
  ): { description: string; amountInCents: number }[] {
    return invoiceLineItems?.length
      ? invoiceLineItems.map((item) => ({
          description: item.description,
          amountInCents: item.amountInCents,
        }))
      : [{ description: 'Maintenance Service', amountInCents: amount }];
  }

  /**
   * Transfer funds from the PM's Stripe Connect account to the vendor's Stripe Connect account.
   * Uses the approved Invoice as the single source of truth — no separate vendor expense
   * payment record is needed. Payout state (status, paidAt, transferId) is persisted on
   * the Invoice document directly.
   */
  async payVendor(
    cuid: string,
    mruid: string
  ): IPromiseReturnedData<{ status: VendorPayoutStatus }> {
    try {
      const invoice = await this.invoiceDAO.findByMaintenanceRequest(mruid, cuid);
      if (!invoice) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Invoice' }),
        });
      }
      if (invoice.status !== InvoiceStatus.APPROVED) {
        throw new BadRequestError({
          message: 'Invoice must be approved before paying the vendor.',
        });
      }
      if (invoice.vendorPayoutStatus === 'paid') {
        throw new BadRequestError({
          message: t('common.errors.alreadyInState', { resource: 'Vendor payout', state: 'paid' }),
        });
      }
      if (invoice.vendorPayoutStatus === 'processing' && !this.isStalePayoutClaim(invoice)) {
        throw new BadRequestError({ message: 'A vendor payout for this invoice is in progress.' });
      }

      // Vendor payout accounts carry their inviting client's cuid too; only the client's own counts
      const pmProcessor = await this.paymentProcessorDAO.findClientProcessor(cuid);
      if (!pmProcessor?.accountId || !pmProcessor.chargesEnabled) {
        throw new BadRequestError({
          message: 'Payment account not configured or charges not enabled.',
        });
      }
      if (pmProcessor.payoutsBlocked || pmProcessor.payoutsPaused) {
        throw new ForbiddenError({
          message: 'PM payouts are currently blocked or paused.',
        });
      }

      // Resolve vendor ORG from the invoice submitter (a team member of the vendor org)
      const vendorUser = await this.userDAO.findFirst({
        _id: invoice.submittedBy,
        deletedAt: null,
      });
      if (!vendorUser?.uid) {
        throw new NotFoundError({
          message: t('common.errors.notFound', { resource: 'Vendor user record' }),
        });
      }

      // Resolve vendor org vuid: team members have linkedVendorUid,
      // primary account holders (linkedVendorUid is null) are looked up by userId
      const clientEntry = vendorUser.cuids?.find((c: any) => c.cuid === cuid);
      let vendorVuid = clientEntry?.linkedVendorUid;
      if (!vendorVuid) {
        const vendorOrg = await this.vendorDAO.findFirst({
          'connectedClients.primaryAccountHolderUserId': vendorUser._id,
          deletedAt: null,
        });
        vendorVuid = vendorOrg?.vuid;
      }
      if (!vendorVuid) {
        throw new BadRequestError({
          message: 'Could not resolve vendor organization for this user.',
        });
      }

      // Nigerian (Paystack) clients pay vendors by bank transfer from the platform balance
      const isPaystack = pmProcessor.provider === 'paystack';

      // Global check — account frozen/closed affects all clients
      const vendorProcessor = await this.paymentProcessorDAO.findByVuid(
        vendorVuid,
        isPaystack ? 'paystack' : 'stripe'
      );
      if (!vendorProcessor?.accountId) {
        throw new BadRequestError({
          message: isPaystack
            ? t('payment.payout.errors.vendorBankAccountMissing')
            : 'Vendor has not set up their payout account. Ask them to complete Stripe Connect onboarding.',
        });
      }
      if (vendorProcessor.payoutsBlocked || vendorProcessor.payoutsPaused) {
        throw new ForbiddenError({
          message:
            vendorProcessor.payoutsBlockedReason ||
            'Vendor payout account is globally blocked or paused.',
        });
      }

      // Per-client check — isSetup, enabled flags, and admin block from connectedClients
      const vendorRecord = await this.vendorDAO.findFirst({
        vuid: vendorVuid,
        deletedAt: null,
      });
      const clientConn = vendorRecord?.connectedClients?.find((c: any) => c.cuid === cuid);
      // A vendor's bank account serves every Paystack client they work for, so for Paystack only
      // the account itself must be ready; a per-client block still applies below
      const isVendorReady = isPaystack
        ? !!clientConn && vendorProcessor.payoutsEnabled
        : clientConn?.payoutAccount?.isSetup && clientConn?.payoutAccount?.payoutsEnabled;
      if (!isVendorReady) {
        throw new BadRequestError({
          message: isPaystack
            ? t('payment.payout.errors.vendorBankAccountMissing')
            : 'Vendor payout account is not yet verified. Ask them to complete their Stripe Connect setup.',
        });
      }
      if (clientConn?.payoutAccount?.payoutsBlocked) {
        throw new ForbiddenError({
          message:
            clientConn.payoutAccount.payoutsBlockedReason ||
            'Vendor payouts are blocked for this account.',
        });
      }

      const currency = (invoice.currency ?? 'usd').toLowerCase();

      // Maintenance charges use separate charges (no transfer_data) so funds stay
      // on the platform. We need the tenant's charge ID to link via source_transaction.
      const paymentRecord = await this.paymentDAO.findFirst({
        cuid,
        maintenanceRequestUid: mruid,
        paymentType: PaymentRecordType.MAINTENANCE,
        vendorId: { $exists: false },
        status: PaymentRecordStatus.PAID,
        deletedAt: null,
      });
      if (!paymentRecord?.gatewayChargeId) {
        throw new BadRequestError({
          message: 'Tenant payment charge not found. The tenant may not have paid yet.',
        });
      }

      // Partial refunds keep the charge PAID — pay out only while the funds still held
      // on the charge cover the vendor invoice.
      const refundedAmount = paymentRecord.refund?.amount ?? 0;
      const retainedAmount = (paymentRecord.baseAmount ?? 0) - refundedAmount;
      if (refundedAmount > 0 && retainedAmount < invoice.amountInCents) {
        throw new BadRequestError({
          message:
            'The tenant charge has been refunded below the vendor invoice amount. Resolve the refund before paying the vendor.',
        });
      }

      const invoiceId = (invoice as any)._id.toString();
      const claimedInvoice = await this.claimInvoiceForPayout(invoiceId);
      if (!claimedInvoice) {
        throw new BadRequestError({
          message: 'A vendor payout for this invoice is in progress or already completed.',
        });
      }

      const payoutContext = { cuid, mruid, vendorUserId: vendorUser._id.toString() };
      if (isPaystack) {
        const status = await this.sendPaystackVendorTransfer(
          invoice,
          claimedInvoice.vendorPayoutReference,
          vendorProcessor.accountId,
          payoutContext
        );
        return {
          success: true,
          data: { status },
          message: t(
            status === 'paid'
              ? 'payment.payout.success.vendorPaid'
              : 'payment.payout.success.vendorTransferSent'
          ),
        };
      }

      // Transfer vendor amount from platform to vendor's Connect account.
      // source_transaction links to the tenant's charge so Stripe earmarks the funds
      // and queues the transfer if the charge hasn't fully settled yet.
      let transferResult: Awaited<ReturnType<PaymentGatewayService['createTransfer']>>;
      try {
        transferResult = await this.paymentGatewayService.createTransfer(
          IPaymentGatewayProvider.STRIPE,
          {
            amountInCents: invoice.amountInCents,
            currency,
            destination: vendorProcessor.accountId,
            sourceTransaction: paymentRecord.gatewayChargeId,
            metadata: { cuid, mruid, invuid: invoice.invuid },
            idempotencyKey: `vendor-payout:${invoice.invuid}`,
          }
        );
      } catch (transferError) {
        await this.releasePayoutClaim(invoiceId);
        throw transferError;
      }
      if (!transferResult.success || !transferResult.data) {
        await this.releasePayoutClaim(invoiceId);
        throw new Error(transferResult.message || 'Failed to transfer funds to vendor.');
      }

      await this.completeVendorPayout(invoice, transferResult.data.transferId, payoutContext);

      return { success: true, data: { status: 'paid' }, message: 'Vendor paid successfully.' };
    } catch (error: any) {
      this.log.error({ error: error.message, cuid, mruid }, 'Error paying vendor');
      throw error;
    }
  }

  /**
   * Atomically moves the invoice payout from pending → processing so two concurrent
   * payout attempts (PM click + auto-payout cron) cannot both transfer. A stale
   * processing claim (crashed attempt) may be re-claimed.
   */
  private async claimInvoiceForPayout(invoiceId: string): Promise<IInvoiceDocument | null> {
    const staleClaimCutoff = new Date(Date.now() - STALE_VENDOR_PAYOUT_CLAIM_MS);
    return this.invoiceDAO.update(
      {
        _id: new Types.ObjectId(invoiceId),
        status: InvoiceStatus.APPROVED,
        $or: [
          { vendorPayoutStatus: 'pending' },
          { vendorPayoutStatus: { $exists: false } },
          { vendorPayoutStatus: null },
          // An in-flight Paystack transfer has a transfer id and waits for its webhook instead
          {
            vendorPayoutStatus: 'processing',
            vendorPayoutClaimedAt: { $lt: staleClaimCutoff },
            vendorPayoutTransferId: { $exists: false },
          },
          {
            vendorPayoutStatus: 'processing',
            vendorPayoutClaimedAt: null,
            vendorPayoutTransferId: { $exists: false },
          },
        ],
      },
      { $set: { vendorPayoutStatus: 'processing', vendorPayoutClaimedAt: new Date() } }
    );
  }

  private async releasePayoutClaim(invoiceId: string): Promise<void> {
    try {
      await this.invoiceDAO.update(
        { _id: new Types.ObjectId(invoiceId), vendorPayoutStatus: 'processing' },
        { $set: { vendorPayoutStatus: 'pending' }, $unset: { vendorPayoutClaimedAt: 1 } }
      );
    } catch (err) {
      this.log.error(
        { err, invoiceId },
        '[MaintenancePaymentService] Failed to release vendor payout claim'
      );
    }
  }

  private isStalePayoutClaim(invoice: IInvoiceDocument): boolean {
    if (invoice.vendorPayoutTransferId) return false; // a Paystack transfer awaiting its webhook
    if (!invoice.vendorPayoutClaimedAt) return true;
    return (
      Date.now() - new Date(invoice.vendorPayoutClaimedAt).getTime() > STALE_VENDOR_PAYOUT_CLAIM_MS
    );
  }

  /**
   * Marks the vendor paid once — the invoice is the single source of truth for payout state —
   * then tells the vendor. Safe to call twice (e.g. Paystack's webhook and our own check).
   */
  private async completeVendorPayout(
    invoice: IInvoiceDocument,
    transferId: string,
    context: { cuid: string; mruid: string; vendorUserId: string } = {
      cuid: invoice.cuid as string,
      mruid: invoice.mruid as string,
      vendorUserId: invoice.submittedBy?.toString(),
    }
  ): Promise<void> {
    const updated = await this.invoiceDAO.update(
      { _id: (invoice as any)._id, vendorPayoutStatus: { $ne: 'paid' } },
      {
        $set: {
          vendorPayoutStatus: 'paid',
          vendorPaidAt: new Date(),
          vendorPayoutTransferId: transferId,
        },
        $unset: { vendorPayoutClaimedAt: 1 },
      }
    );
    if (!updated) return;

    const { cuid, mruid, vendorUserId } = context;
    this.emitterService.emit(EventTypes.MAINTENANCE_VENDOR_PAID, {
      transferId,
      amountInCents: invoice.amountInCents,
      currency: invoice.currency,
      vendorId: vendorUserId,
      invuid: invoice.invuid,
      mruid,
      cuid,
    });

    this.smsService
      .sendToUser(
        cuid,
        vendorUserId,
        `A payout has been initiated for service request #${mruid}.`,
        SMSMessageType.SYSTEM
      )
      .catch((err: any) => {
        this.log.warn({ err }, 'SMS send failed (fire-and-forget)');
      });

    this.log.info(
      { mruid, invuid: invoice.invuid, transferId, cuid },
      '[MaintenancePaymentService] Vendor paid'
    );
  }

  /**
   * Paystack: sends the vendor's share from the platform balance by bank transfer. Paystack
   * confirms by webhook, so the invoice usually stays 'processing' until then.
   *
   * The transfer reference is saved before sending and reused if the outcome is unknown (e.g. a
   * timeout), so a retry can never pay twice: Paystack refuses a reference it has already seen,
   * and an earlier attempt is checked first.
   */
  private async sendPaystackVendorTransfer(
    invoice: IInvoiceDocument,
    savedReference: string | undefined,
    recipientCode: string,
    context: { cuid: string; mruid: string; vendorUserId: string }
  ): Promise<VendorPayoutStatus> {
    const invoiceId = (invoice as any)._id.toString();
    let reference = savedReference;

    if (reference) {
      const earlier = await this.findEarlierPaystackTransfer(reference);
      if (earlier?.status === 'success') {
        await this.completeVendorPayout(invoice, earlier.transfer_code, context);
        return 'paid';
      }
      if (earlier && PAYSTACK_TRANSFER_IN_FLIGHT.includes(earlier.status)) {
        await this.invoiceDAO.updateById(invoiceId, {
          $set: { vendorPayoutTransferId: earlier.transfer_code },
        });
        return 'processing';
      }
      // Failed or never created: a failed one needs a fresh reference, an unknown one can reuse it
      if (earlier) reference = undefined;
    }

    try {
      // Funds from the tenant's card settle into the balance a business day later
      const balance = await this.paystackService.getNairaBalance();
      if (balance < invoice.amountInCents) {
        throw new BadRequestError({ message: t('payment.payout.errors.fundsSettling') });
      }

      if (!reference) {
        reference = `vpo_${invoice.invuid.toLowerCase()}_${Date.now()}`;
        await this.invoiceDAO.updateById(invoiceId, { $set: { vendorPayoutReference: reference } });
      }

      const transfer = await this.paystackService.initiateTransfer({
        source: 'balance',
        amount: invoice.amountInCents,
        currency: 'NGN',
        recipient: recipientCode,
        reference,
        reason: `Service request ${context.mruid}`,
      });

      if (transfer.status === 'success') {
        await this.completeVendorPayout(invoice, transfer.transfer_code, context);
        return 'paid';
      }
      if (PAYSTACK_TRANSFER_IN_FLIGHT.includes(transfer.status)) {
        await this.invoiceDAO.updateById(invoiceId, {
          $set: { vendorPayoutTransferId: transfer.transfer_code },
        });
        this.log.info(
          { invuid: invoice.invuid, reference, transferCode: transfer.transfer_code },
          '[MaintenancePaymentService] Vendor transfer sent, awaiting Paystack confirmation'
        );
        return 'processing';
      }
      if (transfer.status === 'otp') {
        // Transfers need OTP switched off in the Paystack dashboard to run from the API
        this.log.error(
          { invuid: invoice.invuid, reference },
          '[MaintenancePaymentService] Paystack transfer needs an OTP — turn off transfer OTP in Paystack'
        );
        throw new BadRequestError({ message: t('payment.payout.errors.transferNotSent') });
      }
      throw new BadRequestError({ message: t('payment.payout.errors.transferNotSent') });
    } catch (error) {
      // An outage leaves the outcome unknown: keep the reference so the retry checks it first
      const keepReference = error instanceof ServiceUnavailableError;
      await this.invoiceDAO.update(
        { _id: (invoice as any)._id, vendorPayoutStatus: 'processing' },
        {
          $set: { vendorPayoutStatus: 'pending' },
          $unset: {
            vendorPayoutClaimedAt: 1,
            vendorPayoutTransferId: 1,
            ...(keepReference ? {} : { vendorPayoutReference: 1 }),
          },
        }
      );
      throw error;
    }
  }

  /** The earlier transfer with this reference, or null if Paystack never created one. */
  private async findEarlierPaystackTransfer(reference: string): Promise<IPaystackTransfer | null> {
    try {
      return await this.paystackService.verifyTransfer(reference);
    } catch (error) {
      if (error instanceof BadRequestError) return null; // not found
      throw error;
    }
  }

  /**
   * Paystack transfer webhooks (transfer.success / transfer.failed / transfer.reversed), matched
   * to the invoice by our reference. Failed or reversed transfers put the payout back to
   * pending so it can be retried, and the managers are told.
   */
  async handlePaystackTransferEvent(
    event: string,
    data: { reference?: string; transfer_code?: string; reason?: string | null }
  ): Promise<void> {
    if (!data?.reference) return;
    const invoice = await this.invoiceDAO.findFirst({ vendorPayoutReference: data.reference });
    if (!invoice) {
      this.log.info(
        { event, reference: data.reference },
        'Paystack transfer is not a vendor payout'
      );
      return;
    }

    if (event === 'transfer.success') {
      const transferCode = data.transfer_code ?? invoice.vendorPayoutTransferId;
      if (!transferCode) {
        // The daily vendor payout cron (12:00) verifies the transfer with Paystack and completes it
        this.log.error(
          { reference: data.reference },
          'transfer.success has no transfer code — left for the daily payout reconcile'
        );
        return;
      }
      await this.completeVendorPayout(invoice, transferCode);
      return;
    }

    // A late 'failed' must not undo a payout that succeeded; 'reversed' comes after a success
    // (the bank returned the money), so it reopens even a paid payout
    if (event === 'transfer.failed') {
      await this.reopenFailedVendorPayout(invoice, data.reason ?? undefined);
    }
    if (event === 'transfer.reversed') {
      await this.reopenFailedVendorPayout(invoice, data.reason ?? undefined, {
        includePaid: true,
      });
    }
  }

  private async reopenFailedVendorPayout(
    invoice: IInvoiceDocument,
    reason?: string,
    { includePaid = false }: { includePaid?: boolean } = {}
  ): Promise<void> {
    // Matched on the reference so a late event for an older attempt changes nothing, and only
    // a reversal may reopen a payout already marked paid
    const reopened = await this.invoiceDAO.update(
      {
        _id: (invoice as any)._id,
        vendorPayoutReference: invoice.vendorPayoutReference,
        ...(includePaid ? {} : { vendorPayoutStatus: { $ne: 'paid' } }),
      },
      {
        $set: { vendorPayoutStatus: 'pending' },
        $unset: {
          vendorPayoutClaimedAt: 1,
          vendorPayoutTransferId: 1,
          vendorPayoutReference: 1,
          vendorPaidAt: 1,
        },
      }
    );
    if (!reopened) return;

    this.log.warn(
      { invuid: invoice.invuid, reason },
      '[MaintenancePaymentService] Vendor transfer failed — payout reopened'
    );
    this.emitterService.emit(EventTypes.MAINTENANCE_VENDOR_PAYOUT_FAILED, {
      cuid: invoice.cuid as string,
      mruid: invoice.mruid as string,
      invuid: invoice.invuid,
      amountInCents: invoice.amountInCents,
      reason,
    });
  }

  /**
   * Backup for lost webhooks: checks Paystack transfers still unconfirmed after an hour and
   * applies the result. Run by the vendor payout cron.
   */
  async reconcilePaystackVendorPayouts(): Promise<void> {
    const cutoff = new Date(Date.now() - PAYSTACK_TRANSFER_RECHECK_MS);
    // Every stale transfer: in-flight ones stay in the filter, so a fixed page could block the rest
    const invoices = iterateInPages<IInvoiceDocument>(this.invoiceDAO, {
      vendorPayoutStatus: 'processing',
      vendorPayoutReference: { $exists: true },
      vendorPayoutClaimedAt: { $lt: cutoff },
    });

    for await (const invoice of invoices) {
      try {
        const transfer = await this.findEarlierPaystackTransfer(invoice.vendorPayoutReference!);
        if (transfer?.status === 'success') {
          await this.completeVendorPayout(invoice, transfer.transfer_code);
        } else if (!transfer || !PAYSTACK_TRANSFER_IN_FLIGHT.includes(transfer.status)) {
          await this.reopenFailedVendorPayout(invoice, transfer?.reason ?? undefined);
        }
      } catch (error) {
        this.log.error(
          { error, invuid: invoice.invuid },
          '[MaintenancePaymentService] Could not check a Paystack vendor transfer'
        );
      }
    }
  }

  private async createMaintenanceCharge(payload: MaintenanceInvoiceApprovedPayload): Promise<void> {
    const { cuid, mruid, tenantId, amount, approvedBy, title } = payload;

    const existing = await this.findLiveTenantCharge(cuid, mruid);
    if (existing) {
      this.log.warn(
        { mruid, cuid },
        '[MaintenancePaymentService] Tenant maintenance charge already exists — skipping duplicate'
      );
      return;
    }

    const tenantProfile = await this.profileDAO.getProfileByUserId(tenantId!);
    if (!tenantProfile) {
      this.reportSkippedCharge(payload, 'tenant_profile_not_found');
      return;
    }

    const subscription = await this.subscriptionDAO.findFirst({ cuid, deletedAt: null });
    const planName = subscription?.planName ?? 'essential';

    const { totalAmount, serviceFeeCents, lineItems, currency, dueDate } =
      await this.buildMaintenanceChargeSetup({
        cuid,
        tenantId: tenantId!,
        amount,
        planName,
        vendorLineItems: this.toVendorLineItems(payload.invoiceLineItems, amount),
        invoiceCurrency: payload.currency,
      });

    const record = await this.paymentDAO.insert({
      cuid,
      paymentType: PaymentRecordType.MAINTENANCE,
      paymentMethod: PaymentMethod.OTHER,
      status: PaymentRecordStatus.PENDING,
      tenant: tenantProfile._id,
      maintenanceRequestUid: mruid,
      baseAmount: totalAmount,
      applicationFee: serviceFeeCents,
      currency,
      processingFee: 0,
      description: `Maintenance charge for request ${mruid}`,
      lineItems,
      isManualEntry: false,
      recordedBy: approvedBy ? new Types.ObjectId(approvedBy) : undefined,
      dueDate,
    });

    this.log.info(
      { mruid, amount, serviceFeeCents, cuid, dueDate },
      '[MaintenancePaymentService] Maintenance charge created for tenant'
    );

    this.emitterService.emit(EventTypes.MAINTENANCE_CHARGE_CREATED, {
      pytuid: record.pytuid,
      tenantId: tenantId!,
      amountInCents: totalAmount,
      serviceFeeInCents: serviceFeeCents,
      currency,
      mruid,
      title,
      cuid,
      dueDate,
    });
  }

  /**
   * Shared setup logic for maintenance charges: subscription fee calculation,
   * currency resolution, line item assembly, and due date computation.
   */
  private async buildMaintenanceChargeSetup(params: {
    cuid: string;
    tenantId: string;
    amount: number;
    planName: PlanName;
    vendorLineItems: { description: string; amountInCents: number }[];
    invoiceCurrency?: string;
  }): Promise<{
    totalAmount: number;
    serviceFeeCents: number;
    lineItems: { description: string; amountInCents: number }[];
    currency: string;
    dueDate: Date;
  }> {
    const { cuid, tenantId, amount, planName, vendorLineItems, invoiceCurrency } = params;

    const activeLease = await this.leaseDAO.getActiveLeaseByTenant(cuid, tenantId);
    // Invoice currency takes priority — it's the currency the vendor invoiced in
    const currency = invoiceCurrency || activeLease?.fees?.currency || 'USD';

    const { serviceFeeCents, totalAmount } = this.calculateServiceFee(amount, planName);

    const lineItems = [
      ...vendorLineItems,
      ...(serviceFeeCents > 0
        ? [{ description: 'Service Fee', amountInCents: serviceFeeCents }]
        : []),
    ];

    const GRACE_PERIOD_DAYS = 5;
    const dueDate = dayjs().add(GRACE_PERIOD_DAYS, 'day').toDate();

    return { totalAmount, serviceFeeCents, lineItems, currency, dueDate };
  }
}
