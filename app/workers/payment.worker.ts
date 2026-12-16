import { Job } from 'bull';
import Logger from 'bunyan';
import { createLogger } from '@utils/index';
import { PaymentService } from '@services/payments/payments.service';
import { PaystackPaymentService } from '@services/payments/paystackPayment.service';
import { MaintenancePaymentService } from '@services/payments/maintenancePayment.service';
import {
  ICreateRentInvoiceJobData,
  IPaystackWebhookJobData,
  ICancelPaymentJobData,
} from '@queues/payment.queue';

interface IConstructor {
  maintenancePaymentService: MaintenancePaymentService;
  paystackPaymentService: PaystackPaymentService;
  paymentService: PaymentService;
}

export class PaymentWorker {
  private log: Logger;
  private paymentService: PaymentService;
  private paystackPaymentService: PaystackPaymentService;
  private maintenancePaymentService: MaintenancePaymentService;

  constructor({ paymentService, paystackPaymentService, maintenancePaymentService }: IConstructor) {
    this.log = createLogger('PaymentWorker');
    this.paymentService = paymentService;
    this.paystackPaymentService = paystackPaymentService;
    this.maintenancePaymentService = maintenancePaymentService;
  }

  /**
   * A verified Paystack webhook event. Vendor bank transfers belong to maintenance payouts,
   * everything else to card payments. Both handlers are safe to repeat, so a retry is fine.
   */
  handlePaystackWebhook = async (job: Job<IPaystackWebhookJobData>) => {
    const { event, eventKey } = job.data;
    const reference = (event.data as { reference?: string })?.reference;
    const log = this.log.child({ jobId: job.id, eventKey, event: event.event, reference });
    log.info({ attempt: job.attemptsMade + 1 }, 'PaymentWorker: processing Paystack webhook');

    try {
      if (event.event.startsWith('transfer.')) {
        await this.maintenancePaymentService.handlePaystackTransferEvent(
          event.event,
          event.data as { reference?: string; transfer_code?: string; reason?: string | null }
        );
      } else {
        await this.paystackPaymentService.handleWebhookEvent(event);
      }
      return { success: true };
    } catch (error) {
      log.error({ error, attempt: job.attemptsMade + 1 }, 'PaymentWorker: Paystack webhook failed');
      throw error; // the queue retries with backoff
    }
  };

  /**
   * Handle rent invoice creation
   * Arrow function to preserve `this` binding when passed as callback to processQueueJobs
   */
  handleCreateRentInvoice = async (job: Job<ICreateRentInvoiceJobData>) => {
    const {
      cuid,
      leaseId,
      tenantId,
      period,
      dueDate,
      paymentType,
      description,
      requestId,
      daysLate,
    } = job.data;
    const log = requestId ? this.log.child({ requestId }) : this.log;
    const startTime = Date.now();

    log.info(
      { jobId: job.id, cuid, leaseId, period, attempt: job.attemptsMade + 1 },
      'PaymentWorker: processing rent invoice job'
    );

    try {
      await job.progress(10);

      const result = await this.paymentService.createRentPayment(
        cuid,
        {
          paymentType,
          leaseId,
          tenantId,
          dueDate: new Date(dueDate),
          period,
          description,
          daysLate,
          notifyByEmail: true,
        },
        {
          createStripeInvoice: true,
          paymentSource: 'cron',
          // Same key on every retry of this job, so Stripe replays instead of re-creating.
          idempotencyKey: `rent-invoice-job:${job.id}`,
        }
      );

      await job.progress(100);

      const duration = Date.now() - startTime;
      log.info(
        { jobId: job.id, pytuid: result.data?.pytuid, duration },
        'PaymentWorker: rent invoice created successfully'
      );

      return { success: true, pytuid: result.data?.pytuid, duration };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      log.error(
        {
          jobId: job.id,
          cuid,
          leaseId,
          period,
          attempt: job.attemptsMade + 1,
          duration,
          error: error.message,
        },
        'PaymentWorker: rent invoice job failed'
      );

      // On final attempt, log a hard alert for ops visibility
      const maxAttempts = job.opts?.attempts ?? 1;
      if (job.attemptsMade + 1 >= maxAttempts) {
        log.error(
          { jobId: job.id, jobData: job.data },
          'PaymentWorker: ⚠️ ALERT — invoice creation exhausted all retries'
        );
      }

      throw error;
    }
  };

  /**
   * Handle payment cancellation
   * Arrow function to preserve `this` binding
   */
  handleCancelPayment = async (job: Job<ICancelPaymentJobData>) => {
    const { cuid, pytuid, reason, requestId } = job.data;
    const log = requestId ? this.log.child({ requestId }) : this.log;
    const startTime = Date.now();

    log.info({ jobId: job.id, cuid, pytuid }, 'PaymentWorker: processing payment cancellation job');

    try {
      await job.progress(10);

      await this.paymentService.cancelPayment(cuid, pytuid, reason);

      await job.progress(100);

      const duration = Date.now() - startTime;
      log.info(
        { jobId: job.id, pytuid, duration },
        'PaymentWorker: payment cancelled successfully'
      );

      return { success: true, pytuid, duration };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      log.error(
        { jobId: job.id, cuid, pytuid, duration, error: error.message },
        'PaymentWorker: payment cancellation job failed'
      );

      throw error;
    }
  };
}
