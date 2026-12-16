// Break circular import: invoice.service → @services/index → DI container
jest.mock('@di/index', () => ({ container: {} }));

import { Types } from 'mongoose';
import { PaymentDAO } from '@dao/index';
import { InvoiceService } from '@services/invoice/invoice.service';
import { PaymentRecordStatus } from '@interfaces/payments.interface';
import { BadRequestError, NotFoundError } from '@shared/customErrors';

// ── Constants ──────────────────────────────────────────────────────────────────

const CUID = 'MMQHHVX09JJT';
const PYTUID = 'ACXP3MSZY59E';
const JOB_ID = 'job-abc123';

// ── Factories ──────────────────────────────────────────────────────────────────

const makePayment = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  pytuid: PYTUID,
  cuid: CUID,
  status: PaymentRecordStatus.PAID,
  isManualEntry: true,
  invoiceNumber: 'INV-2026-001',
  baseAmount: 150000,
  processingFee: 0,
  currency: 'USD',
  paymentType: 'rent',
  paymentMethod: 'cash',
  ...overrides,
});

// Builds an InvoiceService with injectable mocks.
// Returns the service plus the key mocks for assertion.
const SIGNED_URL = 'https://s3.example.com/signed?X-Amz-Signature=abc';

const makeService = (
  overrides: {
    paymentDAO?: jest.Mocked<PaymentDAO>;
    addToPdfQueue?: jest.Mock;
    pdfGeneratorService?: any;
  } = {}
) => {
  const s3Service = {
    getSignedUrl: jest.fn().mockReturnValue(Promise.resolve(SIGNED_URL)),
    uploadBuffer: jest
      .fn()
      .mockReturnValue(
        Promise.resolve({ url: 'https://s3/receipt.pdf', key: 'payment-receipt/r.pdf' })
      ),
  };
  const sseService = { sendToUser: jest.fn().mockReturnValue(Promise.resolve()) };
  const addToPdfQueue =
    overrides.addToPdfQueue ??
    (jest.fn().mockReturnValue(Promise.resolve({ id: JOB_ID })) as jest.Mock);
  const getQueue = jest.fn().mockReturnValue({ addToPdfQueue });

  const service = new InvoiceService({
    paymentDAO: (overrides.paymentDAO ?? {}) as jest.Mocked<PaymentDAO>,
    queueFactory: { getQueue } as any,
    pdfGeneratorService: (overrides.pdfGeneratorService ?? {}) as any,
    mediaUploadService: {} as any,
    invoiceTemplateRenderer: {
      render: jest.fn().mockReturnValue(Promise.resolve('<html></html>')),
    } as any,
    emitterService: { emit: jest.fn(), on: jest.fn() } as any,
    sseService: sseService as any,
    s3Service: s3Service as any,
  });

  return { service, getQueue, addToPdfQueue, s3Service, sseService };
};

// ═════════════════════════════════════════════════════════════════════════════
// InvoiceService.requestInvoice
// ═════════════════════════════════════════════════════════════════════════════

describe('InvoiceService - requestInvoice', () => {
  let mockPaymentDAO: jest.Mocked<PaymentDAO>;

  beforeEach(() => {
    mockPaymentDAO = {
      findFirst: jest.fn(),
    } as unknown as jest.Mocked<PaymentDAO>;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns a signed link immediately when the invoice was already generated', async () => {
    const cachedUrl = 'https://s3.example.com/invoices/inv-001.pdf';
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(
      Promise.resolve(
        makePayment({
          invoiceDocument: { url: cachedUrl, key: 'invoices/inv-001.pdf', generatedAt: new Date() },
        })
      )
    );

    const { service, s3Service } = makeService({ paymentDAO: mockPaymentDAO });
    const result = await service.requestInvoice(PYTUID, CUID);

    // The bucket is private, so the stored URL is never handed out as-is
    expect(s3Service.getSignedUrl).toHaveBeenCalledWith('invoices/inv-001.pdf');
    expect(result).toEqual({ status: 'ready', url: SIGNED_URL });
  });

  it('does not enqueue a PDF job when URL is already cached', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(
      Promise.resolve(
        makePayment({
          invoiceDocument: {
            url: 'https://s3.example.com/cached.pdf',
            key: 'cached.pdf',
            generatedAt: new Date(),
          },
        })
      )
    );

    const addToPdfQueue = jest.fn() as jest.Mock;
    const { service } = makeService({ paymentDAO: mockPaymentDAO, addToPdfQueue });

    await service.requestInvoice(PYTUID, CUID);

    expect(addToPdfQueue).not.toHaveBeenCalled();
  });

  it('enqueues a PDF job and returns { status: "queued", jobId } when no URL is cached', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(Promise.resolve(makePayment()));

    const { service, getQueue, addToPdfQueue } = makeService({ paymentDAO: mockPaymentDAO });
    const result = await service.requestInvoice(PYTUID, CUID);

    expect(result.status).toBe('queued');
    expect(getQueue).toHaveBeenCalledWith('pdfGeneratorQueue');
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        resource: expect.objectContaining({
          resourceId: PYTUID,
          resourceName: 'payment-invoice',
          resourceType: 'document',
        }),
      })
    );
  });

  it('returns the job id from the queue in the queued response', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(Promise.resolve(makePayment()));
    const addToPdfQueue = jest
      .fn()
      .mockReturnValue(Promise.resolve({ id: 'specific-job-id' })) as jest.Mock;

    const { service } = makeService({ paymentDAO: mockPaymentDAO, addToPdfQueue });
    const result = await service.requestInvoice(PYTUID, CUID);

    expect(result).toEqual({ status: 'queued', jobId: 'specific-job-id' });
  });

  it('throws NotFoundError when payment does not exist', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(Promise.resolve(null));

    const { service } = makeService({ paymentDAO: mockPaymentDAO });

    await expect(service.requestInvoice(PYTUID, CUID)).rejects.toThrow(NotFoundError);
  });

  it('throws BadRequestError when payment is not a manual entry', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(
      Promise.resolve(makePayment({ isManualEntry: false }))
    );

    const { service } = makeService({ paymentDAO: mockPaymentDAO });

    await expect(service.requestInvoice(PYTUID, CUID)).rejects.toThrow(BadRequestError);
  });

  it('queries payment with cuid and pytuid filter and excludes deleted records', async () => {
    (mockPaymentDAO.findFirst as jest.Mock).mockReturnValue(Promise.resolve(null));

    const { service } = makeService({ paymentDAO: mockPaymentDAO });

    await service.requestInvoice(PYTUID, CUID).catch(() => {});

    expect(mockPaymentDAO.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ pytuid: PYTUID, cuid: CUID, deletedAt: null })
    );
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// Tenant receipts
// ═════════════════════════════════════════════════════════════════════════════

describe('InvoiceService - requestTenantReceipt', () => {
  const TENANT_USER_ID = new Types.ObjectId();
  const onlinePayment = (overrides: Record<string, any> = {}) =>
    makePayment({ isManualEntry: false, tenant: { user: TENANT_USER_ID }, ...overrides });

  it('returns a signed download link when the receipt already exists', async () => {
    const paymentDAO = {
      findFirst: jest
        .fn()
        .mockReturnValue(
          Promise.resolve(onlinePayment({ invoiceDocument: { key: 'payment-receipt/r.pdf' } }))
        ),
    } as any;
    const { service, s3Service, addToPdfQueue } = makeService({ paymentDAO });

    const result = await service.requestTenantReceipt(PYTUID, CUID, TENANT_USER_ID.toString());

    expect(result).toEqual({ status: 'ready', url: SIGNED_URL });
    expect(s3Service.getSignedUrl).toHaveBeenCalledWith('payment-receipt/r.pdf', {
      disposition: 'attachment',
      filename: 'receipt-INV-2026-001.pdf',
    });
    expect(addToPdfQueue).not.toHaveBeenCalled();
  });

  it('queues the receipt when it has not been made yet', async () => {
    const paymentDAO = {
      findFirst: jest.fn().mockReturnValue(Promise.resolve(onlinePayment())),
    } as any;
    const { service, addToPdfQueue } = makeService({ paymentDAO });

    const result = await service.requestTenantReceipt(PYTUID, CUID, TENANT_USER_ID.toString());

    expect(result).toEqual({ status: 'queued' });
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: expect.objectContaining({ resourceId: PYTUID, resourceName: 'payment-receipt' }),
      })
    );
  });

  it("hides another tenant's payment", async () => {
    const paymentDAO = {
      findFirst: jest.fn().mockReturnValue(Promise.resolve(onlinePayment())),
    } as any;
    const { service } = makeService({ paymentDAO });

    await expect(
      service.requestTenantReceipt(PYTUID, CUID, new Types.ObjectId().toString())
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('rejects unpaid payments', async () => {
    const paymentDAO = {
      findFirst: jest
        .fn()
        .mockReturnValue(Promise.resolve(onlinePayment({ status: PaymentRecordStatus.PENDING }))),
    } as any;
    const { service } = makeService({ paymentDAO });

    await expect(
      service.requestTenantReceipt(PYTUID, CUID, TENANT_USER_ID.toString())
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe('InvoiceService - receipt PDF job', () => {
  const TENANT_USER_ID = new Types.ObjectId();
  const receiptJob = {
    jobId: 'job-1',
    cuid: CUID,
    resource: { resourceId: PYTUID, resourceName: 'payment-receipt' },
  } as any;
  const paidPayment = (overrides: Record<string, any> = {}) =>
    makePayment({
      isManualEntry: false,
      dueDate: new Date('2026-09-01'),
      paidAt: new Date('2026-09-01'),
      tenant: { user: TENANT_USER_ID, personalInfo: { firstName: 'Ada', lastName: 'Obi' } },
      ...overrides,
    });

  it('stores the receipt and signals only the owning tenant', async () => {
    const paymentDAO = {
      findFirst: jest.fn().mockReturnValue(Promise.resolve(paidPayment())),
      update: jest.fn().mockReturnValue(Promise.resolve({})),
    } as any;
    const pdfGeneratorService = {
      generatePdf: jest
        .fn()
        .mockReturnValue(Promise.resolve({ success: true, buffer: Buffer.from('%PDF') })),
    };
    const { service, s3Service, sseService } = makeService({ paymentDAO, pdfGeneratorService });

    await service.generatePdfForJob(receiptJob);

    expect(s3Service.uploadBuffer).toHaveBeenCalled();
    expect(paymentDAO.update).toHaveBeenCalledWith(
      { pytuid: PYTUID, cuid: CUID },
      {
        $set: {
          invoiceDocument: expect.objectContaining({ key: 'payment-receipt/r.pdf' }),
        },
      }
    );
    expect(sseService.sendToUser).toHaveBeenCalledWith(
      TENANT_USER_ID.toString(),
      CUID,
      { resource: 'invoice', action: 'document-attached', resourceUId: PYTUID },
      'resource-event'
    );
  });

  it('skips payments that already have a receipt', async () => {
    const paymentDAO = {
      findFirst: jest
        .fn()
        .mockReturnValue(Promise.resolve(paidPayment({ invoiceDocument: { key: 'existing' } }))),
    } as any;
    const pdfGeneratorService = { generatePdf: jest.fn() };
    const { service } = makeService({ paymentDAO, pdfGeneratorService });

    await service.generatePdfForJob(receiptJob);

    expect(pdfGeneratorService.generatePdf).not.toHaveBeenCalled();
  });

  it('skips an invoice job when the payment already has a document', async () => {
    const paymentDAO = {
      findFirst: jest
        .fn()
        .mockReturnValue(
          Promise.resolve(makePayment({ invoiceDocument: { key: 'payment-receipt/r.pdf' } }))
        ),
    } as any;
    const pdfGeneratorService = { generatePdf: jest.fn() };
    const { service } = makeService({ paymentDAO, pdfGeneratorService });

    await service.generatePdfForJob({
      ...receiptJob,
      resource: { resourceId: PYTUID, resourceName: 'payment-invoice' },
    } as any);

    expect(pdfGeneratorService.generatePdf).not.toHaveBeenCalled();
  });

  it('tells the tenant and fails the job when rendering fails', async () => {
    const paymentDAO = {
      findFirst: jest.fn().mockReturnValue(Promise.resolve(paidPayment())),
    } as any;
    const pdfGeneratorService = {
      generatePdf: jest.fn().mockReturnValue(Promise.resolve({ success: false, error: 'boom' })),
    };
    const { service, sseService } = makeService({ paymentDAO, pdfGeneratorService });

    await expect(service.generatePdfForJob(receiptJob)).rejects.toThrow('boom');
    expect(sseService.sendToUser).toHaveBeenCalledWith(
      TENANT_USER_ID.toString(),
      CUID,
      { resource: 'invoice', action: 'document-failed', resourceUId: PYTUID },
      'resource-event'
    );
  });
});
