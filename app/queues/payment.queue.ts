import { PaymentWorker } from '@workers/payment.worker';
import { QUEUE_NAMES, JOB_NAME } from '@utils/constants';
import { IPaystackWebhookEvent } from '@interfaces/paystack.interface';
import { PaymentRecordType, IPaymentPeriod } from '@interfaces/payments.interface';

import { BaseQueue } from './base.queue';

export interface ICreateRentInvoiceJobData {
  metadata?: Record<string, string>;
  paymentType: PaymentRecordType;
  period: IPaymentPeriod;
  description?: string;
  requestId?: string;
  daysLate?: number; // LATE_FEE only — days late in the client's timezone, as the cron counted them
  tenantId: string; // User._id
  leaseId: string;
  dueDate: Date;
  cuid: string;
}

export interface IPaystackWebhookJobData {
  event: IPaystackWebhookEvent;
  eventKey?: string; // the duplicate-check key, for logs
}

export interface ICancelPaymentJobData {
  requestId?: string;
  reason?: string;
  pytuid: string;
  cuid: string;
}

interface IConstructor {
  paymentWorker: PaymentWorker;
}

export class PaymentQueue extends BaseQueue {
  private readonly paymentWorker: PaymentWorker;

  constructor({ paymentWorker }: IConstructor) {
    super({ queueName: QUEUE_NAMES.PAYMENT_QUEUE });
    this.paymentWorker = paymentWorker;

    // Use wildcard processor to avoid Bull's unreliable multi-named-processor routing
    // (multiple queue.process() calls on one queue share a single bclient and can stall).
    this.processAllQueueJobs(3, async (job) => {
      switch (job.name) {
        case JOB_NAME.RETRY_FAILED_INVOICE_JOB:
        case JOB_NAME.CREATE_RENT_INVOICE_JOB:
          return this.paymentWorker.handleCreateRentInvoice(job);
        case JOB_NAME.PAYSTACK_WEBHOOK_JOB:
          return this.paymentWorker.handlePaystackWebhook(job);
        case JOB_NAME.CANCEL_PAYMENT_JOB:
          return this.paymentWorker.handleCancelPayment(job);
        default:
          throw new Error(`Unknown payment job: ${job.name}`);
      }
    });
  }

  /**
   * Queue a rent invoice creation job (with exponential backoff retries)
   */
  async addCreateRentInvoiceJob(data: ICreateRentInvoiceJobData): Promise<void> {
    await this.addJobToQueue(JOB_NAME.CREATE_RENT_INVOICE_JOB, data, {
      attempts: 5,
      backoff: { type: 'exponential', delay: 10000 },
    });
  }

  /**
   * Queue a retry for a previously failed invoice
   */
  async addRetryFailedInvoiceJob(data: ICreateRentInvoiceJobData): Promise<void> {
    await this.addJobToQueue(JOB_NAME.RETRY_FAILED_INVOICE_JOB, data, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 60000 }, // longer delay for retries
    });
  }

  /**
   * Queue a verified Paystack webhook event. The webhook route answers Paystack straight away;
   * a failure here is retried by the queue (Paystack won't resend once it got a 200).
   * The event key is the job id, so the same event can't be queued twice.
   */
  async addPaystackWebhookJob(data: IPaystackWebhookJobData): Promise<void> {
    await this.addJobToQueue(JOB_NAME.PAYSTACK_WEBHOOK_JOB, data, {
      attempts: 6,
      backoff: { type: 'exponential', delay: 30000 },
      ...(data.eventKey && { jobId: data.eventKey }),
      removeOnComplete: true,
      removeOnFail: 200, // kept for debugging, but bounded
    });
  }

  /**
   * Queue a payment cancellation job
   */
  async addCancelPaymentJob(data: ICancelPaymentJobData): Promise<void> {
    await this.addJobToQueue(JOB_NAME.CANCEL_PAYMENT_JOB, data);
  }
}
