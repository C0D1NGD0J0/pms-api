import { Job } from 'bull';
import { PaymentWorker } from '@workers/payment.worker';
import { PaymentRecordType } from '@interfaces/payments.interface';
import { PaymentService } from '@services/payments/payments.service';
import { ICreateRentInvoiceJobData, ICancelPaymentJobData } from '@queues/payment.queue';

const makeJob = <T>(data: T, overrides: Partial<Job> = {}): Job<T> =>
  ({
    id: 'job-001',
    data,
    attemptsMade: 0,
    opts: { attempts: 5 },
    progress: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  }) as unknown as Job<T>;

const makeRentJobData = (
  overrides: Partial<ICreateRentInvoiceJobData> = {}
): ICreateRentInvoiceJobData => ({
  cuid: 'MMQHHVX09JJT',
  leaseId: 'lease-object-id-123',
  tenantId: 'tenant-profile-id-456',
  paymentType: PaymentRecordType.RENT,
  period: { month: 3, year: 2026 },
  dueDate: new Date('2026-03-01'),
  description: 'Rent for 3/2026',
  ...overrides,
});

const makeCancelJobData = (
  overrides: Partial<ICancelPaymentJobData> = {}
): ICancelPaymentJobData => ({
  cuid: 'MMQHHVX09JJT',
  pytuid: 'PYT001',
  reason: 'Tenant requested cancellation',
  ...overrides,
});

// ── PaymentWorker tests ───────────────────────────────────────────────────────

describe('PaymentWorker', () => {
  let worker: PaymentWorker;
  let mockPaymentService: jest.Mocked<PaymentService>;

  beforeEach(() => {
    mockPaymentService = {
      createRentPayment: jest.fn(),
      cancelPayment: jest.fn(),
    } as unknown as jest.Mocked<PaymentService>;

    worker = new PaymentWorker({
      paymentService: mockPaymentService,
      paystackPaymentService: {} as any,
      maintenancePaymentService: {} as any,
    });
  });

  afterEach(() => jest.clearAllMocks());

  // ── handleCreateRentInvoice ──────────────────────────────────────────────

  describe('handleCreateRentInvoice', () => {
    it('should call createRentPayment with correct args and return result', async () => {
      const mockPayment = { pytuid: 'PYT-NEW-001' };
      mockPaymentService.createRentPayment.mockReturnValue(
        Promise.resolve({
          success: true,
          data: mockPayment as any,
        })
      );

      const data = makeRentJobData();
      const job = makeJob(data);

      const result = await worker.handleCreateRentInvoice(job);

      expect(mockPaymentService.createRentPayment).toHaveBeenCalledWith(
        data.cuid,
        expect.objectContaining({
          paymentType: PaymentRecordType.RENT,
          leaseId: data.leaseId,
          tenantId: data.tenantId,
          period: data.period,
          description: data.description,
        }),
        {
          createStripeInvoice: true,
          paymentSource: 'cron',
          // Stable across retries of the same job, so Stripe replays rather than re-creates
          idempotencyKey: 'rent-invoice-job:job-001',
        }
      );
      expect(job.progress).toHaveBeenCalledWith(10);
      expect(job.progress).toHaveBeenCalledWith(100);
      expect(result).toEqual(expect.objectContaining({ success: true, pytuid: 'PYT-NEW-001' }));
    });

    it('passes the cron-counted daysLate through for a late-fee job', async () => {
      mockPaymentService.createRentPayment.mockReturnValue(
        Promise.resolve({ success: true, data: { pytuid: 'PYT-LATE-001' } as any })
      );

      const data = makeRentJobData({ paymentType: PaymentRecordType.LATE_FEE, daysLate: 6 });
      await worker.handleCreateRentInvoice(makeJob(data));

      expect(mockPaymentService.createRentPayment).toHaveBeenCalledWith(
        data.cuid,
        expect.objectContaining({ paymentType: PaymentRecordType.LATE_FEE, daysLate: 6 }),
        expect.any(Object)
      );
    });

    it('should throw when createRentPayment throws', async () => {
      const err = new Error('Stripe API unavailable');
      mockPaymentService.createRentPayment.mockReturnValue(Promise.reject(err));

      await expect(worker.handleCreateRentInvoice(makeJob(makeRentJobData()))).rejects.toThrow(err);
    });

    it('should throw on final retry attempt', async () => {
      const err = new Error('Stripe timeout');
      mockPaymentService.createRentPayment.mockReturnValue(Promise.reject(err));

      // Simulate job on last attempt (attemptsMade = 4, attempts = 5)
      const job = makeJob(makeRentJobData(), { attemptsMade: 4, opts: { attempts: 5 } } as any);

      await expect(worker.handleCreateRentInvoice(job)).rejects.toThrow(err);
    });

    it('should report progress at 10% before calling service and 100% after', async () => {
      const progressOrder: number[] = [];
      const job = makeJob(makeRentJobData(), {
        progress: jest.fn().mockImplementation((v: number) => {
          progressOrder.push(v);
          return Promise.resolve();
        }),
      } as any);

      mockPaymentService.createRentPayment.mockResolvedValue({
        success: true,
        data: { pytuid: 'X' } as any,
      });

      await worker.handleCreateRentInvoice(job);

      expect(progressOrder).toEqual([10, 100]);
    });
  });

  // ── handleCancelPayment ──────────────────────────────────────────────────

  describe('handleCancelPayment', () => {
    it('should call cancelPayment with correct args and return result', async () => {
      mockPaymentService.cancelPayment.mockReturnValue(
        Promise.resolve({ success: true, data: {} as any })
      );

      const data = makeCancelJobData();
      const job = makeJob(data);

      const result = await worker.handleCancelPayment(job);

      expect(mockPaymentService.cancelPayment).toHaveBeenCalledWith(
        data.cuid,
        data.pytuid,
        data.reason
      );
      expect(result).toEqual(expect.objectContaining({ success: true, pytuid: data.pytuid }));
    });

    it('should throw when cancelPayment throws', async () => {
      const err = new Error('Payment not found');
      mockPaymentService.cancelPayment.mockReturnValue(Promise.reject(err));

      await expect(worker.handleCancelPayment(makeJob(makeCancelJobData()))).rejects.toThrow(err);
    });

    it('should work without optional reason field', async () => {
      mockPaymentService.cancelPayment.mockReturnValue(
        Promise.resolve({ success: true, data: {} as any })
      );

      const data = makeCancelJobData({ reason: undefined });

      const result = await worker.handleCancelPayment(makeJob(data));

      expect(mockPaymentService.cancelPayment).toHaveBeenCalledWith(
        data.cuid,
        data.pytuid,
        undefined
      );
      expect(result).toEqual(expect.objectContaining({ success: true }));
    });
  });

  // ── handlePaystackWebhook ────────────────────────────────────────────────
  describe('handlePaystackWebhook', () => {
    const paystackPaymentService = { handleWebhookEvent: jest.fn() };
    const maintenancePaymentService = { handlePaystackTransferEvent: jest.fn() };
    const makeJob = (event: { event: string; data: Record<string, unknown> }) =>
      ({ id: 'job-1', attemptsMade: 0, data: { event, eventKey: 'paystack:x:1' } }) as any;

    beforeEach(() => {
      paystackPaymentService.handleWebhookEvent.mockReset().mockResolvedValue(undefined);
      maintenancePaymentService.handlePaystackTransferEvent
        .mockReset()
        .mockResolvedValue(undefined);
      worker = new PaymentWorker({
        paymentService: mockPaymentService,
        paystackPaymentService: paystackPaymentService as any,
        maintenancePaymentService: maintenancePaymentService as any,
      });
    });

    it('sends card payment events to Paystack payments', async () => {
      const event = { event: 'charge.success', data: { reference: 'psk-1' } };

      await worker.handlePaystackWebhook(makeJob(event));

      expect(paystackPaymentService.handleWebhookEvent).toHaveBeenCalledWith(event);
      expect(maintenancePaymentService.handlePaystackTransferEvent).not.toHaveBeenCalled();
    });

    it('sends vendor transfer events to maintenance payouts', async () => {
      await worker.handlePaystackWebhook(
        makeJob({ event: 'transfer.failed', data: { reference: 'vpo_inv1_1', reason: 'Closed' } })
      );

      expect(maintenancePaymentService.handlePaystackTransferEvent).toHaveBeenCalledWith(
        'transfer.failed',
        { reference: 'vpo_inv1_1', reason: 'Closed' }
      );
      expect(paystackPaymentService.handleWebhookEvent).not.toHaveBeenCalled();
    });

    it('rethrows so the queue retries the event', async () => {
      paystackPaymentService.handleWebhookEvent.mockRejectedValue(new Error('db down'));

      await expect(
        worker.handlePaystackWebhook(makeJob({ event: 'charge.success', data: {} }))
      ).rejects.toThrow('db down');
    });
  });
});
