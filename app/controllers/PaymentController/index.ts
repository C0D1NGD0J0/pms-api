import fs from 'fs';
import { Response } from 'express';
import { t } from '@shared/languages';
import { createLogger, Weekday } from '@utils/index';
import ROLES from '@shared/constants/roles.constants';
import { AppRequest } from '@interfaces/utils.interface';
import { CronService } from '@services/cron/cron.service';
import { MediaUploadService } from '@services/mediaUpload';
import { PaymentService, InvoiceService } from '@services/index';
import { InvoiceAIService } from '@services/ai/invoiceAI.service';
import { BadRequestError, ForbiddenError } from '@shared/customErrors';

interface IConstructor {
  mediaUploadService: MediaUploadService;
  invoiceAIService: InvoiceAIService;
  invoiceService: InvoiceService;
  paymentService: PaymentService;
  cronService: CronService;
}

export class PaymentController {
  private readonly log = createLogger('PaymentController');
  private readonly paymentService: PaymentService;
  private readonly invoiceService: InvoiceService;
  private readonly mediaUploadService: MediaUploadService;
  private readonly invoiceAIService: InvoiceAIService;
  private readonly cronService: CronService;

  constructor({
    paymentService,
    invoiceService,
    mediaUploadService,
    invoiceAIService,
    cronService,
  }: IConstructor) {
    this.paymentService = paymentService;
    this.invoiceService = invoiceService;
    this.mediaUploadService = mediaUploadService;
    this.invoiceAIService = invoiceAIService;
    this.cronService = cronService;
  }

  async listPayments(req: AppRequest, res: Response) {
    const { cuid } = req.params;

    const filters = {
      status: req.query.status as string,
      type: req.query.type as string,
      tenantUid: req.query.tenantUid as string,
      luid: req.query.luid as string,
      maintenanceRequestUid: req.query.maintenanceRequestUid as string,
      pendingReview: req.query.pendingReview === 'true',
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 10,
      sortDirection: req.query.sortDirection as 'asc' | 'desc' | undefined,
    };

    const result = await this.paymentService.listPayments(cuid, filters, req.context);

    return res.status(200).json(result);
  }

  async getPayment(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const result = await this.paymentService.getPaymentByUid(cuid, pytuid, req.context);
    return res.status(200).json(result);
  }

  /**
   * Tenant self-service: idempotently creates a maintenance charge for the
   * calling tenant when a billable invoice has been approved but no charge record
   * exists (e.g. the event was dropped on approval).
   */
  async ensureSelfMaintenanceCharge(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const tenantId = req.context?.currentuser?.sub;
    if (!tenantId) {
      return res.status(401).json({ success: false, message: 'Unauthenticated' });
    }
    // The amount is never taken from the client: the service derives it from the
    // approved invoice and verifies the request belongs to this tenant.
    const { mruid } = req.body as { mruid: string };
    const result = await this.paymentService.chargeForMaintenance(cuid, tenantId, {
      mruid,
      tenantUid: req.context.currentuser!.uid,
    });
    return res.status(200).json(result);
  }

  async createPayment(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const role = req.context?.currentuser?.client?.role;
    const paymentSource = role === 'staff' ? 'staff_initiated' : 'pm_initiated';

    const result = await this.paymentService.createRentPayment(cuid, req.body, { paymentSource });

    return res.status(201).json(result);
  }

  async recordManualPayment(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const userId = req.context?.currentuser?.sub;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated',
      });
    }

    const role = req.context?.currentuser?.client?.role;
    const paymentSource = role === 'staff' ? 'staff_initiated' : 'pm_initiated';

    // Upload the receipt first so the payment is saved with it in one write
    const result = await this.withUploadedReceipt(req, cuid, userId, (receipt) =>
      this.paymentService.recordManualPayment(
        cuid,
        userId,
        userId,
        receipt ? { ...req.body, receipt } : req.body,
        paymentSource
      )
    );

    // Fire-and-forget: queue receipt PDF generation in the background
    const pytuid = (result.data as any).pytuid;
    if (pytuid) {
      this.invoiceService.requestInvoice(pytuid, cuid).catch((err) => {
        this.log.warn({ err, pytuid, cuid }, 'Background receipt generation failed to queue');
      });
    }

    return res.status(201).json(result);
  }

  async createConnectAccount(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { email, country } = req.body;

    const result = await this.paymentService.createConnectAccount(cuid, {
      email,
      country,
    });

    return res.status(201).json(result);
  }

  async getPayoutAccount(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const result = await this.paymentService.getPayoutAccountDetails(cuid);
    return res.status(200).json(result);
  }

  async listPayoutBanks(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const result = await this.paymentService.listPayoutBanks(cuid);
    return res.status(200).json(result);
  }

  async resolvePayoutBankAccount(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.paymentService.resolvePayoutBankAccount(cuid, {
      bankCode,
      accountNumber,
    });
    return res.status(200).json(result);
  }

  async createPaystackPayoutAccount(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.paymentService.createPaystackPayoutAccount(cuid, {
      bankCode,
      accountNumber,
    });
    return res.status(201).json(result);
  }

  async updatePaystackPayoutBankAccount(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { bankCode, accountNumber } = req.body;
    const result = await this.paymentService.updatePaystackPayoutBankAccount(
      cuid,
      req.context.currentuser!.sub,
      { bankCode, accountNumber }
    );
    return res.status(200).json(result);
  }

  async getOnboardingLink(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { returnUrl, refreshUrl } = req.query as { returnUrl?: string; refreshUrl?: string };

    const result = await this.paymentService.getKycOnboardingLink(cuid, { returnUrl, refreshUrl });

    return res.status(200).json(result);
  }

  async getAccountUpdateLink(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { returnUrl, refreshUrl } = req.query as { returnUrl?: string; refreshUrl?: string };

    const result = await this.paymentService.getAccountUpdateLink(cuid, { returnUrl, refreshUrl });

    return res.status(200).json(result);
  }

  async getLoginLink(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const result = await this.paymentService.getExternalDashboardLoginLink(cuid);
    return res.status(200).json(result);
  }

  async getPayoutBalance(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const result = await this.paymentService.getPayoutBalance(cuid);
    return res.status(200).json(result);
  }

  async getPayoutHistory(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { limit, cursor } = req.query as { limit?: string; cursor?: string };
    const result = await this.paymentService.getPayoutHistory(cuid, {
      limit: limit ? Number(limit) : undefined,
      cursor,
    });
    return res.status(200).json(result);
  }

  async getPayoutSchedule(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const result = await this.paymentService.getPayoutSchedule(cuid);
    return res.status(200).json(result);
  }

  async updatePayoutSchedule(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { interval, weeklyAnchor } = req.body as { interval: 'weekly'; weeklyAnchor: Weekday };
    const result = await this.paymentService.updatePayoutSchedule(cuid, interval, weeklyAnchor);
    return res.status(200).json(result);
  }

  async requestInstantPayout(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    // Required by the idempotency middleware; reused as Stripe's key so a retry can't pay twice
    const requestKey = req.headers['idempotency-key'] as string;
    const result = await this.paymentService.requestInstantPayout(
      cuid,
      req.context.currentuser!.sub,
      requestKey
    );
    return res.status(200).json(result);
  }

  async unblockPayouts(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const userId = req.context?.currentuser?.sub ?? '';
    const result = await this.paymentService.unblockPayouts(cuid, userId);
    return res.status(200).json(result);
  }

  async getPaymentStats(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { tenantUid } = req.query as { tenantUid?: string };
    const result = await this.paymentService.getPaymentStats(cuid, req.context, tenantUid);
    return res.status(200).json(result);
  }

  async chargeForMaintenance(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    // sub = User._id as hex string (valid ObjectId) — used for recordedBy
    const currentUserId = req.context?.currentuser?.sub;

    if (!currentUserId) {
      return res.status(401).json({ success: false, message: 'Not authenticated' });
    }

    const result = await this.paymentService.chargeForMaintenance(cuid, currentUserId, req.body);

    return res.status(201).json(result);
  }

  async payVendor(req: AppRequest, res: Response) {
    const { cuid, mruid } = req.params;
    const result = await this.paymentService.payVendor(cuid, mruid);
    return res.status(200).json(result);
  }

  async cancelPayment(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const { reason } = req.body;
    // Voiding a PAID manual entry is limited to managers and above — the service checks the role
    const actor = {
      role: req.context?.currentuser?.client?.role,
      userId: req.context?.currentuser?.sub,
    };

    const result = await this.paymentService.cancelPayment(cuid, pytuid, reason, actor);

    return res.status(200).json(result);
  }

  async requestInvoice(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const result = await this.invoiceService.requestInvoice(pytuid, cuid);
    return res.status(200).json({ success: true, data: result });
  }

  async refundPayment(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const { amount, reason, reverseVendorTransfer } = req.body;
    const userSub = req.context?.currentuser?.sub ?? '';

    const result = await this.paymentService.refundPayment(cuid, pytuid, userSub, {
      amount,
      reason,
      reverseVendorTransfer,
    });

    return res.status(201).json(result);
  }

  async createCardPaymentSession(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const tenantUserId = req.context?.currentuser?.sub;
    const { successUrl, cancelUrl } = req.body as { successUrl?: string; cancelUrl?: string };

    if (!tenantUserId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const result = await this.paymentService.createCardPaymentSession(cuid, pytuid, tenantUserId, {
      successUrl,
      cancelUrl,
    });
    return res.status(200).json(result);
  }

  async confirmCardCheckout(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const tenantUserId = req.context?.currentuser?.sub;
    const { reference } = req.query as { reference: string };

    if (!tenantUserId) {
      return res.status(401).json({ success: false, message: t('common.errors.unauthorized') });
    }

    const result = await this.paymentService.confirmCardCheckout(
      cuid,
      pytuid,
      tenantUserId,
      reference
    );
    return res.status(200).json(result);
  }

  async payPendingCharge(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const tenantUserId = req.context?.currentuser?.sub;

    if (!tenantUserId) {
      return res.status(401).json({ success: false, message: 'User not authenticated' });
    }

    const result = await this.paymentService.payPendingCharge(cuid, pytuid, tenantUserId);

    if (result.routeToCard) {
      return res.status(200).json({
        success: false,
        routeToCard: true,
        message: result.message,
      });
    }

    return res.status(200).json(result);
  }

  async getMyPayments(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const { status, from, to, page, limit } = req.query as any;
    const result = await this.paymentService.getTenantPaymentHistory(
      cuid,
      req.context.currentuser!.sub,
      { status, from, to, page: Number(page) || 1, limit: Number(limit) || 20 }
    );
    return res.status(200).json(result);
  }

  async getMyPaymentById(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const result = await this.paymentService.getTenantPaymentById(
      pytuid,
      cuid,
      req.context.currentuser!.sub
    );
    return res.status(200).json(result);
  }

  async triggerCronJob(req: AppRequest, res: Response) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(404).json({ message: 'Not found' });
    }

    const { jobName } = req.params;

    // Maps alias → [service DI name, method name] — resolves directly from container
    // so it works in both API and worker processes without relying on CronService registration
    const jobMap: Record<string, [string, string]> = {
      // Payment
      'weekly-invoices': ['paymentCronService', 'queueWeeklyRentInvoices'],
      'daily-safety-net': ['paymentCronService', 'queueDailySafetyNetInvoices'],
      'reconcile-processing': ['paymentCronService', 'reconcileStaleProcessingPayments'],
      'auto-payout-vendors': ['paymentCronService', 'autoPayoutVendors'],
      // Lease
      'mark-expired-leases': ['leaseService', 'markExpiredLeases'],
      'process-expiring-leases': ['leaseService', 'processExpiringLeases'],
      // Inspection
      'inspection-reminders': ['inspectionService', 'sendInspectionReminders'],
      'inspection-auto-close': ['inspectionService', 'autoCloseUnresponsiveInspections'],
      'inspection-auto-cancel': ['inspectionService', 'autoCancelExpiredScheduledInspections'],
      'inspection-auto-schedule': ['inspectionService', 'checkUpcomingLeaseExpirations'],
      // Subscription
      'mark-expired-subscriptions': ['subscriptionService', 'processExpiredSubscriptions'],
      // User
      'deactivate-stale-tenants': ['userService', 'autoDeactivateStaleTenants'],
      // Other
      'expire-guest-passes': ['guestPassService', 'expireStaleGuestPasses'],
      'metrics-snapshot': ['metricsService', 'captureAllSnapshots'],
      // Report
      'scheduled-reports': ['reportService', 'processScheduledReports'],
    };

    const entry = jobMap[jobName];
    if (!entry) {
      return res.status(400).json({
        message: `Unknown job. Allowed: ${Object.keys(jobMap).join(', ')}`,
      });
    }

    const [serviceName, methodName] = entry;

    try {
      const service = req.container.resolve<any>(serviceName);
      if (typeof service[methodName] !== 'function') {
        return res
          .status(500)
          .json({ message: `Method ${methodName} not found on ${serviceName}` });
      }

      this.log.info({ jobName, serviceName, methodName }, 'Dev: manually triggering cron job');
      await service[methodName]();
      return res.status(200).json({ success: true, jobName, serviceName, methodName });
    } catch (error: any) {
      this.log.error({ error: error.message, jobName }, 'Dev: cron job trigger failed');
      return res.status(500).json({ success: false, message: error.message });
    }
  }

  async downloadMyReceipt(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const { buffer, filename } = await this.paymentService.generateTenantReceipt(
      pytuid,
      cuid,
      req.context.currentuser!.sub
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.status(200).end(buffer);
  }

  async getVendorEarnings(req: AppRequest, res: Response) {
    const { cuid } = req.params;
    const currentUser = req.context.currentuser!;
    const role = currentUser.client.role;

    // Vendors can only view their own earnings — ignore any vendorUid query param.
    // PMs, admins, and super-admins may specify a vendorUid to view any vendor's earnings.
    const vendorUid =
      role === ROLES.VENDOR ? currentUser.uid : (req.query.vendorUid as string) || currentUser.uid;

    const result = await this.paymentService.getVendorEarnings(cuid, vendorUid, {
      page: req.query.page ? Number(req.query.page) : 1,
      limit: req.query.limit ? Number(req.query.limit) : 50,
    });
    return res.status(200).json(result);
  }

  /**
   * PM/admin releases a staged deposit refund (PENDING_REFUND → REFUNDED via Stripe).
   * Only applicable when requireDepositRefundApproval is enabled on the client.
   */
  async releaseDepositRefund(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const releasedBy = req.context?.currentuser?.sub;
    if (!releasedBy) {
      throw new ForbiddenError({ message: 'Authenticated user identity is required' });
    }
    const { reason, isManualRelease } = req.body as { reason?: string; isManualRelease?: boolean };

    const result = await this.paymentService.releaseDepositRefund(cuid, pytuid, releasedBy, {
      reason,
      isManualRelease,
    });
    return res.status(200).json(result);
  }

  /** Tenant: proof of an offline payment — receipt file + payment details. */
  async submitPaymentProof(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const tenantUserId = req.context?.currentuser?.sub;
    if (!tenantUserId) {
      return res.status(401).json({ success: false, message: t('common.errors.unauthorized') });
    }
    const { amount, paidAt, bankName, senderName, reference } = req.body;

    const result = await this.withUploadedReceipt(req, cuid, tenantUserId, (receipt) =>
      this.paymentService.submitPaymentProof(
        cuid,
        pytuid,
        tenantUserId,
        { amount, paidAt, bankName, senderName, reference },
        receipt
      )
    );
    return res.status(201).json(result);
  }

  /**
   * PM/admin reviews a payment waiting in the review queue: confirms a staff-initiated manual
   * entry, or approves / rejects a tenant's proof of an offline payment.
   */
  async reviewPayment(req: AppRequest, res: Response) {
    const { cuid, pytuid } = req.params;
    const reviewerId = req.context?.currentuser?.sub;
    if (!reviewerId) {
      throw new ForbiddenError({ message: t('common.errors.unauthorized') });
    }
    const { notes, decision } = req.body as { notes?: string; decision?: 'approve' | 'reject' };

    const result = await this.paymentService.reviewManualPayment(cuid, pytuid, reviewerId, {
      notes,
      decision,
    });

    // An approved tenant proof was just recorded as a manual payment: build its receipt PDF
    if (decision === 'approve' && result.data?.tenantProof) {
      this.invoiceService.requestInvoice(pytuid, cuid).catch((err) => {
        this.log.warn({ err, pytuid, cuid }, 'Background receipt generation failed to queue');
      });
    }
    return res.status(200).json(result);
  }

  /**
   * Uploads the request's receipt, runs `action` with it, and removes the upload again if the
   * action fails, so a refused payment leaves no orphan file.
   */
  private async withUploadedReceipt<T>(
    req: AppRequest,
    cuid: string,
    actorId: string,
    action: (receipt?: { url: string; key: string; filename: string }) => Promise<T>
  ): Promise<T> {
    const [uploaded] = await this.mediaUploadService.uploadRequestFiles(req, {
      resourceName: 'payment',
      resourceId: cuid,
      fieldName: 'receipt',
      actorId,
    });
    const receipt = uploaded
      ? { url: uploaded.url, key: uploaded.key ?? '', filename: uploaded.filename }
      : undefined;

    try {
      return await action(receipt);
    } catch (error) {
      if (uploaded) {
        await this.mediaUploadService.removeUploadedFiles([uploaded]).catch((err) => {
          this.log.warn({ err, cuid }, 'Could not remove the receipt of a refused payment');
        });
      }
      throw error;
    }
  }

  async scanReceipt(req: AppRequest, res: Response) {
    const file = req.scannedFiles?.[0];
    if (!file) {
      throw new BadRequestError({ message: 'No receipt file uploaded' });
    }

    let buffer: Buffer;
    try {
      buffer = await fs.promises.readFile(file.path);
    } finally {
      fs.promises.unlink(file.path).catch(() => {});
    }

    const scanResult = await this.invoiceAIService.extractInvoiceData(
      buffer,
      file.mimeType,
      req.params.cuid
    );

    if (!scanResult.success || !scanResult.data) {
      throw new BadRequestError({
        message: scanResult.message ?? 'Failed to extract receipt data.',
      });
    }

    return res.status(200).json({
      success: true,
      data: { extracted: scanResult.data },
    });
  }
}
