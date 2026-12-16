import Logger from 'bunyan';
import { t } from '@shared/languages';
import { PaymentDAO } from '@dao/index';
import { PdfQueue } from '@queues/index';
import { QueueFactory } from '@services/queue';
import { EventEmitterService } from '@services/index';
import { S3Service } from '@services/fileUpload/awsS3';
import { FinancialCalculator } from '@utils/financial';
import { SSEService } from '@services/sse/sse.service';
import { ResourceContext } from '@interfaces/utils.interface';
import { BadRequestError, NotFoundError } from '@shared/customErrors';
import { PdfGeneratorService, MediaUploadService } from '@services/index';
import { PaymentRecordStatus, IPaymentPopulated } from '@interfaces/payments.interface';
import { DOCUMENT_EVENT_ACTIONS, PDF_RESOURCE, createLogger, S3_PREFIXES } from '@utils/index';
import {
  PdfGenerationRequestedPayload,
  PaymentSucceededPayload,
  InvoiceGeneratedPayload,
  UploadCompletedPayload,
  UploadFailedPayload,
  EventTypes,
} from '@interfaces/events.interface';

import { InvoiceTemplateRenderer, InvoiceRenderData } from './invoiceTemplateRenderer';

/**
 * @deprecated Use `InvoiceRenderData` from `invoiceTemplateRenderer` instead.
 * Kept for backward compatibility — will be removed in a future release.
 */
export interface InvoiceTemplateData {
  period?: { month: number; year: number };
  propertyAddress: string;
  processingFee?: number; // cents
  invoiceNumber: string;
  paymentMethod: string;
  leaseNumber?: string;
  description?: string;
  companyName?: string;
  paymentType: string;
  tenantFee?: number; // cents
  tenantName: string;
  baseAmount: number; // cents
  currency: string;
  status: string;
  dueDate?: Date;
  paidAt?: Date;
}

interface IConstructor {
  invoiceTemplateRenderer: InvoiceTemplateRenderer;
  pdfGeneratorService: PdfGeneratorService;
  mediaUploadService: MediaUploadService;
  emitterService: EventEmitterService;
  queueFactory: QueueFactory;
  sseService: SSEService;
  paymentDAO: PaymentDAO;
  s3Service: S3Service;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const RESOURCE_NAME = PDF_RESOURCE.PAYMENT_INVOICE;
const RECEIPT_RESOURCE_NAME = PDF_RESOURCE.PAYMENT_RECEIPT;

export class InvoiceService {
  private readonly log: Logger;
  private readonly paymentDAO: PaymentDAO;
  private readonly queueFactory: QueueFactory;
  private readonly sseService: SSEService;
  private readonly s3Service: S3Service;
  private readonly emitterService: EventEmitterService;
  private readonly mediaUploadService: MediaUploadService;
  private readonly pdfGeneratorService: PdfGeneratorService;
  private readonly invoiceTemplateRenderer: InvoiceTemplateRenderer;

  constructor({
    invoiceTemplateRenderer,
    pdfGeneratorService,
    mediaUploadService,
    emitterService,
    sseService,
    queueFactory,
    paymentDAO,
    s3Service,
  }: IConstructor) {
    this.log = createLogger('InvoiceService');
    this.invoiceTemplateRenderer = invoiceTemplateRenderer;
    this.pdfGeneratorService = pdfGeneratorService;
    this.mediaUploadService = mediaUploadService;
    this.emitterService = emitterService;
    this.sseService = sseService;
    this.queueFactory = queueFactory;
    this.paymentDAO = paymentDAO;
    this.s3Service = s3Service;
  }

  /**
   * Converts legacy `InvoiceTemplateData` into the generic `InvoiceRenderData`
   * and renders it via the shared EJS template.
   *
   * Other services should call `invoiceTemplateRenderer.render()` directly
   * with their own `InvoiceRenderData`.
   */
  async buildInvoiceHtml(data: InvoiceTemplateData): Promise<string> {
    const fmt = (cents: number) => `${data.currency} ${FinancialCalculator.centsToDisplay(cents)}`;
    const fmtDate = (d: Date) =>
      d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    const tenantFee = FinancialCalculator.tenantProcessingFee(data);
    const total = FinancialCalculator.paymentTotal(data);

    const referenceEntries: { key: string; value: string }[] = [];
    if (data.leaseNumber) referenceEntries.push({ key: 'Lease', value: data.leaseNumber });
    if (data.period)
      referenceEntries.push({
        key: 'Period',
        value: `${MONTHS[data.period.month - 1]} ${data.period.year}`,
      });
    if (data.dueDate) referenceEntries.push({ key: 'Due', value: fmtDate(data.dueDate) });
    if (data.paidAt) referenceEntries.push({ key: 'Paid', value: fmtDate(data.paidAt) });

    const details: { key: string; value: string }[] = [
      { key: 'Payment Type', value: titleCase(data.paymentType) },
      { key: 'Payment Method', value: titleCase(data.paymentMethod) },
      { key: 'Status', value: data.status.toUpperCase() },
    ];
    if (data.description) details.push({ key: 'Notes', value: data.description });

    const lineItems = [{ description: titleCase(data.paymentType), amount: fmt(data.baseAmount) }];
    if (tenantFee > 0) {
      lineItems.push({ description: 'Processing Fee', amount: fmt(tenantFee) });
    }

    const subtotals = tenantFee > 0 ? [{ label: 'Subtotal', amount: fmt(data.baseAmount) }] : [];

    const renderData: InvoiceRenderData = {
      companyName: data.companyName ?? 'Property Management',
      documentTitle: 'Payment Invoice',
      invoiceNumber: data.invoiceNumber,
      statusLabel: data.status.toUpperCase(),
      statusKey: data.status.toLowerCase(),
      billTo: {
        label: 'Bill To',
        name: data.tenantName,
        address: data.propertyAddress,
      },
      reference: {
        label: 'Payment Reference',
        entries: referenceEntries,
      },
      details,
      detailsTitle: 'Payment Details',
      lineItems,
      lineItemsTitle: 'Amount Breakdown',
      subtotals,
      totalAmount: fmt(total),
      footerNote: `Generated on ${new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })}.`,
    };

    return this.invoiceTemplateRenderer.render(renderData);
  }

  // ── Public: enqueue invoice generation ───────────────────────────────────────

  /**
   * Queue invoice PDF generation for a manual payment.
   * If the invoice was already generated, returns the cached URL immediately.
   */
  async requestInvoice(
    pytuid: string,
    cuid: string
  ): Promise<{ status: 'ready'; url: string } | { status: 'queued'; jobId: string | number }> {
    const payment = await this.paymentDAO.findFirst({ pytuid, cuid, deletedAt: null });
    if (!payment) throw new NotFoundError({ message: 'Payment not found' });
    if (!payment.isManualEntry) {
      throw new BadRequestError({
        message: 'Invoice only available for manually recorded payments',
      });
    }

    // Return a signed link if already generated (the bucket is private)
    if (payment.invoiceDocument?.key) {
      return {
        status: 'ready',
        url: await this.s3Service.getSignedUrl(payment.invoiceDocument.key),
      };
    }

    const pdfQueue = this.queueFactory.getQueue('pdfGeneratorQueue') as PdfQueue;
    const job = await pdfQueue.addToPdfQueue({
      resource: {
        resourceId: pytuid,
        resourceName: RESOURCE_NAME,
        actorId: 'system',
        resourceType: 'document',
        fieldName: 'invoiceDocument',
      },
      cuid,
    });

    this.log.info('Invoice generation queued', { pytuid, cuid, jobId: job?.id });
    return { status: 'queued', jobId: job?.id ?? 'unknown' };
  }

  /**
   * A tenant's receipt for one of their paid charges. Receipts are normally made by the worker
   * as soon as the payment succeeds; older payments are queued on first request and the tenant
   * is sent a refetch signal when it's ready.
   */
  async requestTenantReceipt(
    pytuid: string,
    cuid: string,
    tenantUserId: string
  ): Promise<{ status: 'ready'; url: string } | { status: 'queued' }> {
    const payment = await this.paymentDAO.findFirst(
      { pytuid, cuid, deletedAt: null },
      { populate: { path: 'tenant', select: 'user' } }
    );
    const tenant = (payment as unknown as IPaymentPopulated | null)?.tenant;
    if (!payment || tenant?.user?.toString() !== tenantUserId) {
      throw new NotFoundError({ message: t('payment.errors.notFound') });
    }
    if ((payment.status as string) !== PaymentRecordStatus.PAID) {
      throw new BadRequestError({ message: t('payment.errors.receiptNotPaid') });
    }

    if (payment.invoiceDocument?.key) {
      const url = await this.s3Service.getSignedUrl(payment.invoiceDocument.key, {
        disposition: 'attachment',
        filename: `receipt-${payment.invoiceNumber}.pdf`,
      });
      return { status: 'ready', url };
    }

    await this.queueReceipt(pytuid, cuid);
    return { status: 'queued' };
  }

  private async queueReceipt(pytuid: string, cuid: string): Promise<void> {
    const pdfQueue = this.queueFactory.getQueue('pdfGeneratorQueue') as PdfQueue;
    await pdfQueue.addToPdfQueue({
      resource: {
        resourceId: pytuid,
        resourceName: RECEIPT_RESOURCE_NAME,
        actorId: 'system',
        resourceType: 'document',
        fieldName: 'invoiceDocument',
      },
      cuid,
    });
  }

  // ── Private: event listener setup ────────────────────────────────────────────

  /**
   * Registered in both processes (see SERVICE_EVENT_LISTENERS): a payment can succeed in either,
   * and the handler only queues a job — rendering happens in the worker. Upload events are only
   * emitted in the worker.
   */
  registerEventListeners(): void {
    this.emitterService.on(EventTypes.PAYMENT_SUCCEEDED, this.handlePaymentSucceeded.bind(this));
    this.emitterService.on(EventTypes.UPLOAD_COMPLETED, this.handleUploadCompleted.bind(this));
    this.emitterService.on(EventTypes.UPLOAD_FAILED, this.handleUploadFailed.bind(this));
  }

  /** Make the receipt now, so the tenant's first download is instant. */
  private handlePaymentSucceeded = async (payload: PaymentSucceededPayload): Promise<void> => {
    if (!payload?.pytuid || !payload?.cuid) return;
    try {
      await this.queueReceipt(payload.pytuid, payload.cuid);
    } catch (error) {
      // Not fatal: the receipt is queued again when the tenant asks for it
      this.log.warn({ error, pytuid: payload.pytuid }, 'Could not queue receipt pre-generation');
    }
  };

  /** Render the PDF for a pdf queue job (called by PdfWorker). Throws on failure. */
  generatePdfForJob = async (payload: PdfGenerationRequestedPayload): Promise<void> => {
    if (payload.resource.resourceName === RECEIPT_RESOURCE_NAME) {
      return this.generateReceiptForJob(payload);
    }
    return this.generateInvoiceForJob(payload);
  };

  // ── Private: generate PDF in worker ──────────────────────────────────────────
  private generateInvoiceForJob = async (payload: PdfGenerationRequestedPayload): Promise<void> => {
    const { resource, cuid, jobId } = payload;

    this.log.info('Handling invoice PDF generation request', {
      jobId,
      pytuid: resource.resourceId,
      cuid,
    });

    try {
      const payment = await this.paymentDAO.findFirst(
        { pytuid: resource.resourceId, cuid, deletedAt: null },
        {
          populate: [
            { path: 'lease', select: 'leaseNumber property' },
            { path: 'tenant', select: 'personalInfo' },
          ],
        }
      );
      if (!payment) {
        this.log.warn('Invoice generation: payment not found', { pytuid: resource.resourceId });
        return;
      }
      // Already has a document (e.g. a receipt made meanwhile): don't render a second one
      if (payment.invoiceDocument?.key) return;

      const populated = payment as unknown as IPaymentPopulated;
      const lease = populated.lease;
      const tenant = populated.tenant;
      const tenantName =
        `${tenant?.personalInfo?.firstName || ''} ${tenant?.personalInfo?.lastName || ''}`.trim() ||
        'Tenant';
      const propertyAddress =
        typeof lease?.property?.address === 'string'
          ? lease.property.address
          : (lease?.property?.address as any)?.fullAddress || '—';

      const html = await this.buildInvoiceHtml({
        invoiceNumber: payment.invoiceNumber,
        status: payment.status as string,
        tenantName,
        propertyAddress,
        leaseNumber: lease?.leaseNumber,
        paymentType: payment.paymentType as string,
        paymentMethod: payment.paymentMethod as string,
        period: payment.period,
        dueDate: payment.dueDate,
        paidAt: payment.paidAt,
        baseAmount: payment.baseAmount,
        processingFee: payment.processingFee,
        tenantFee: payment.tenantFee,
        currency: payment.currency,
        description: payment.description,
      });

      const result = await this.pdfGeneratorService.generatePdf(html, {
        format: 'A4',
        printBackground: true,
        margin: { top: '10mm', right: '10mm', bottom: '10mm', left: '10mm' },
        displayHeaderFooter: false,
      });

      if (!result.success || !result.buffer) {
        throw new Error(result.error || 'PDF generation failed');
      }

      // Uploads now; UPLOAD_COMPLETED then saves the link on the payment record
      await this.mediaUploadService.handleBuffer(
        result.buffer,
        `invoice-${payment.invoiceNumber}.pdf`,
        {
          primaryResourceId: resource.resourceId,
          uploadedBy: resource.actorId,
          resourceContext: ResourceContext.PAYMENT,
          fieldName: 'invoiceDocument',
        }
      );

      this.log.info('Invoice PDF generated, upload queued', {
        pytuid: resource.resourceId,
        fileSize: result.metadata?.fileSize,
      });
    } catch (error) {
      this.log.error('Error handling invoice generation request', {
        error: error instanceof Error ? error.message : String(error),
        pytuid: resource.resourceId,
      });
      this.emitterService.emit(EventTypes.PDF_GENERATION_FAILED, {
        jobId,
        resourceId: resource.resourceId,
        error: error instanceof Error ? error.message : 'PDF generation failed',
      });
      throw error;
    }
  };

  private generateReceiptForJob = async (payload: PdfGenerationRequestedPayload): Promise<void> => {
    const { resource, cuid } = payload;
    const pytuid = resource.resourceId;

    const payment = await this.paymentDAO.findFirst(
      { pytuid, cuid, deletedAt: null },
      {
        populate: [
          { path: 'lease', select: 'leaseNumber property' },
          { path: 'tenant', select: 'personalInfo user' },
        ],
      }
    );
    // Nothing to do: gone, not paid (yet), or already made by an earlier job
    if (!payment || (payment.status as string) !== PaymentRecordStatus.PAID) return;
    if (payment.invoiceDocument?.key) return;

    const tenantUserId = (payment as unknown as IPaymentPopulated).tenant?.user?.toString();
    try {
      const html = await this.buildReceiptHtml(payment as unknown as IPaymentPopulated);
      const result = await this.pdfGeneratorService.generatePdf(html, {
        format: 'A4',
        printBackground: true,
        margin: { top: '15mm', right: '15mm', bottom: '15mm', left: '15mm' },
        displayHeaderFooter: false,
      });
      if (!result.success || !result.buffer) {
        throw new Error(result.error || 'Failed to generate receipt PDF');
      }

      const { url, key } = await this.s3Service.uploadBuffer(
        result.buffer,
        `${S3_PREFIXES.PAYMENT_RECEIPT}/receipt|||${pytuid}|||_${Date.now()}.pdf`,
        'application/pdf',
        pytuid
      );
      await this.paymentDAO.update(
        { pytuid, cuid },
        { $set: { invoiceDocument: { url, key, generatedAt: new Date() } } }
      );

      await this.notifyTenantOfReceipt(
        tenantUserId,
        cuid,
        pytuid,
        DOCUMENT_EVENT_ACTIONS.INVOICE_ATTACHED
      );
      this.log.info('Receipt PDF generated', { pytuid, fileSize: result.metadata?.fileSize });
    } catch (error) {
      this.log.error({ error, pytuid }, 'Receipt PDF generation failed');
      await this.notifyTenantOfReceipt(
        tenantUserId,
        cuid,
        pytuid,
        DOCUMENT_EVENT_ACTIONS.INVOICE_FAILED
      );
      throw error;
    }
  };

  /**
   * Silent refetch signal to the tenant who owns the payment only — the receipt is theirs,
   * so nobody else in the client needs to hear about it.
   */
  private async notifyTenantOfReceipt(
    tenantUserId: string | undefined,
    cuid: string,
    pytuid: string,
    action: (typeof DOCUMENT_EVENT_ACTIONS)['INVOICE_ATTACHED' | 'INVOICE_FAILED']
  ): Promise<void> {
    if (!tenantUserId) return;
    try {
      await this.sseService.sendToUser(
        tenantUserId,
        cuid,
        { resource: 'invoice', action, resourceUId: pytuid },
        'resource-event'
      );
    } catch (sseErr) {
      this.log.warn({ sseErr, pytuid }, '[InvoiceService] SSE notify failed (non-fatal)');
    }
  }

  private async buildReceiptHtml(payment: IPaymentPopulated): Promise<string> {
    const personalInfo = payment.tenant?.personalInfo;
    const tenantName =
      `${personalInfo?.firstName || ''} ${personalInfo?.lastName || ''}`.trim() || 'Tenant';
    const lease = payment.lease;
    const propertyAddress =
      typeof lease?.property?.address === 'string'
        ? lease.property.address
        : (lease?.property?.address as any)?.fullAddress || '';

    const fmt = (cents: number) =>
      `${payment.currency} ${FinancialCalculator.centsToDisplay(cents)}`;
    const fmtDate = (d: Date) =>
      d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
    const titleCase = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

    const tenantFee = FinancialCalculator.tenantProcessingFee(payment);
    const total = FinancialCalculator.paymentTotal(payment);

    const referenceEntries: { key: string; value: string }[] = [];
    if (lease?.leaseNumber) referenceEntries.push({ key: 'Lease', value: lease.leaseNumber });
    if (payment.period) {
      referenceEntries.push({
        key: 'Period',
        value: `${payment.period.month}/${payment.period.year}`,
      });
    }
    referenceEntries.push({ key: 'Due Date', value: fmtDate(payment.dueDate) });
    if (payment.paidAt) referenceEntries.push({ key: 'Paid On', value: fmtDate(payment.paidAt) });

    const lineItems = [
      { description: titleCase(payment.paymentType as string), amount: fmt(payment.baseAmount) },
    ];
    if (tenantFee > 0) {
      lineItems.push({ description: 'Processing Fee', amount: fmt(tenantFee) });
    }

    return this.invoiceTemplateRenderer.render({
      companyName: 'Property Management',
      documentTitle: 'Payment Receipt',
      invoiceNumber: payment.invoiceNumber,
      statusLabel: 'PAID',
      statusKey: 'paid',
      billTo: { label: 'Tenant', name: tenantName, address: propertyAddress },
      reference: { label: 'Payment Reference', entries: referenceEntries },
      details: [{ key: 'Payment Type', value: titleCase(payment.paymentType as string) }],
      detailsTitle: 'Payment Details',
      lineItems,
      lineItemsTitle: 'Amount Breakdown',
      subtotals: tenantFee > 0 ? [{ label: 'Subtotal', amount: fmt(payment.baseAmount) }] : [],
      totalAmount: fmt(total),
      footerNote: 'This is an official payment receipt.',
      accentColor: '#16a34a',
      accentColorLight: '#4ade80',
    });
  }

  // ── Private: handle S3 upload completion ─────────────────────────────────────
  private handleUploadCompleted = async (payload: UploadCompletedPayload): Promise<void> => {
    if (payload.resourceName !== RESOURCE_NAME) return;

    const { results, resourceId: pytuid } = payload;
    const pdfResult = results.find((r) => r.url && r.key);
    if (!pdfResult) {
      this.log.warn('Invoice upload completed but no PDF result found', { pytuid });
      return;
    }

    try {
      const updatedPayment = await this.paymentDAO.update(
        { pytuid },
        {
          $set: {
            invoiceDocument: {
              url: pdfResult.url,
              key: pdfResult.key,
              generatedAt: new Date(),
            },
          },
        }
      );

      // Payments have no read cache. The job's actor is 'system', so the event goes to the
      // whole client rather than to a user.
      if (updatedPayment?.cuid) {
        try {
          await this.sseService.broadcastToClient(
            updatedPayment.cuid,
            {
              resource: 'invoice',
              action: DOCUMENT_EVENT_ACTIONS.INVOICE_ATTACHED,
              resourceUId: pytuid,
            },
            'resource-event'
          );
        } catch (sseErr) {
          this.log.warn({ sseErr }, '[InvoiceService] SSE notify failed (non-fatal)');
        }
      }

      this.emitterService.emit(EventTypes.INVOICE_GENERATED, {
        jobId: 'upload-completed',
        pytuid,
        cuid: updatedPayment?.cuid ?? '',
        invoiceUrl: pdfResult.url,
        s3Key: pdfResult.key ?? '',
        fileSize: pdfResult.size,
      } as InvoiceGeneratedPayload);

      this.log.info('Invoice document URL saved to payment record', { pytuid, url: pdfResult.url });
    } catch (error) {
      this.log.error('Error saving invoice document URL', {
        error: error instanceof Error ? error.message : String(error),
        pytuid,
      });
    }
  };

  private handleUploadFailed = (payload: UploadFailedPayload): void => {
    if (payload.resourceName !== RESOURCE_NAME) return;
    this.log.error('Invoice PDF upload failed', { resourceId: payload.resourceId });
  };
}
