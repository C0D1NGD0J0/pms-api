import Logger from 'bunyan';
import { Response, Request } from 'express';
import { createLogger } from '@utils/index';
import { envVariables } from '@shared/config';
import { QueueFactory } from '@services/queue';
import { QUEUE_NAMES } from '@utils/constants';
import { IdempotencyCache } from '@caching/index';
import { PaymentQueue } from '@queues/payment.queue';
import { LeaseService } from '@services/lease/lease.service';
import { SMSService } from '@services/smsService/sms.service';
import { ClientService } from '@services/client/client.service';
import { PaymentService } from '@services/payments/payments.service';
import { TwilioService } from '@services/external/twilio/twilio.service';
import { StripeService } from '@services/external/stripe/stripe.service';
import { PaystackService } from '@services/external/paystack/paystack.service';
import { BoldSignService } from '@services/external/esignature/boldSign.service';
import { SubscriptionService } from '@services/subscription/subscription.service';
import { PaymentWebhookService } from '@services/payments/paymentWebhook.service';
import { PaystackPaymentService } from '@services/payments/paystackPayment.service';
import { IInvoiceWebhookPayload, InvoiceSource } from '@interfaces/maintenanceRequest.interface';
import { MaintenanceInvoiceService } from '@services/maintenanceRequest/maintenanceInvoice.service';

interface IConstructor {
  maintenanceInvoiceService: MaintenanceInvoiceService;
  paystackPaymentService: PaystackPaymentService;
  paymentWebhookService: PaymentWebhookService;
  subscriptionService: SubscriptionService;
  idempotencyCache: IdempotencyCache;
  paystackService: PaystackService;
  boldSignService: BoldSignService;
  paymentService: PaymentService;
  twilioService: TwilioService;
  stripeService: StripeService;
  clientService: ClientService;
  queueFactory: QueueFactory;
  leaseService: LeaseService;
  smsService: SMSService;
}

export class WebhookController {
  private leaseService: LeaseService;
  private stripeService: StripeService;
  private boldSignService: BoldSignService;
  private subscriptionService: SubscriptionService;
  private paymentService: PaymentService;
  private paymentWebhookService: PaymentWebhookService;
  private paystackPaymentService: PaystackPaymentService;
  private queueFactory: QueueFactory;
  private paystackService: PaystackService;
  private clientService: ClientService;
  private idempotencyCache: IdempotencyCache;
  private maintenanceInvoiceService: MaintenanceInvoiceService;
  private twilioService: TwilioService;
  private smsService: SMSService;
  private log: Logger;

  constructor({
    leaseService,
    boldSignService,
    subscriptionService,
    stripeService,
    paymentService,
    paymentWebhookService,
    paystackPaymentService,
    queueFactory,
    paystackService,
    twilioService,
    clientService,
    idempotencyCache,
    maintenanceInvoiceService,
    smsService,
  }: IConstructor) {
    this.leaseService = leaseService;
    this.stripeService = stripeService;
    this.boldSignService = boldSignService;
    this.subscriptionService = subscriptionService;
    this.paymentService = paymentService;
    this.paymentWebhookService = paymentWebhookService;
    this.paystackPaymentService = paystackPaymentService;
    this.queueFactory = queueFactory;
    this.paystackService = paystackService;
    this.twilioService = twilioService;
    this.clientService = clientService;
    this.idempotencyCache = idempotencyCache;
    this.maintenanceInvoiceService = maintenanceInvoiceService;
    this.smsService = smsService;
    this.log = createLogger('WebhookController');
  }

  handleBoldSignWebhook = async (req: Request, res: Response): Promise<Response> => {
    try {
      const signature = req.headers['x-boldsign-signature'];
      if (!signature || typeof signature !== 'string') {
        this.log.warn('Missing BoldSign signature header');
        return res.status(400).json({ success: false, message: 'Missing signature' });
      }

      const rawBody = (req as any).rawBody ?? req.body;
      this.boldSignService.verifyWebhookSignature(rawBody, signature);

      const { event, data } = req.body;

      if (event.eventType == 'Verification') {
        return res.status(200).json({ success: true, message: 'Verification event ignored' });
      }

      const eventType = event?.eventType;
      const documentId = data?.documentId;
      if (!eventType || !documentId) {
        this.log.warn('Invalid webhook payload - missing eventType or documentId', req.body);
        return res.status(400).json({
          success: false,
          message: 'Missing required fields: event.eventType, data.documentId',
        });
      }

      // Deduplicate: BoldSign retries the same event if we don't respond in time.
      // Key = documentId + eventType so different events on the same doc are processed independently.
      const idempotencyKey = `boldsign:${documentId}:${eventType}`;
      const claimed = await this.idempotencyCache.claimWebhookEvent(idempotencyKey);
      if (!claimed) {
        this.log.info({ documentId, eventType }, 'Duplicate BoldSign webhook — skipping');
        return res.status(200).json({ success: true, received: true });
      }

      try {
        const processedData = this.boldSignService.processWebhookData(req.body);
        await this.leaseService.handleESignatureWebhook(eventType, documentId, data, processedData);

        await this.idempotencyCache.markWebhookProcessed(idempotencyKey);
        return res.status(200).json({ success: true, message: 'Webhook processed successfully' });
      } catch (processingError: any) {
        await this.idempotencyCache.releaseWebhookClaim(idempotencyKey);
        throw processingError;
      }
    } catch (error: any) {
      this.log.error('Error processing BoldSign webhook', {
        error: error.message,
        stack: error.stack,
        eventType: req.body?.event?.eventType,
        documentId: req.body?.event?.eventData?.documentId,
      });
      return res.status(500).json({
        success: false,
        message: 'Internal server error',
      });
    }
  };

  handlePaystackWebhook = async (req: Request, res: Response): Promise<Response> => {
    const signature = req.headers['x-paystack-signature'];
    const rawBody = (req as any).rawBody;
    if (!rawBody) {
      return res.status(400).json({ success: false, message: 'Invalid webhook request' });
    }

    let event;
    try {
      event = this.paystackService.verifyWebhookSignature(
        rawBody,
        typeof signature === 'string' ? signature : undefined
      );
    } catch (verificationError: any) {
      this.log.warn({ error: verificationError.message }, 'Paystack webhook rejected');
      return res
        .status(verificationError.statusCode || 401)
        .json({ success: false, message: verificationError.message });
    }

    // Paystack events carry no event id; the event name plus the object's id is unique per event.
    // An event with neither is queued without a key (handlers are safe to repeat).
    const data = event.data as Record<string, any>;
    const objectId = data?.id ?? data?.reference;
    const eventKey = objectId ? `paystack:${event.event}:${objectId}` : undefined;
    if (!eventKey) {
      this.log.warn(
        { event: event.event },
        'Paystack event has no id or reference — not deduplicated'
      );
    }

    if (eventKey && !(await this.idempotencyCache.claimWebhookEvent(eventKey))) {
      this.log.info({ eventKey }, 'Duplicate Paystack webhook — skipping');
      return res.status(200).json({ success: true, received: true });
    }

    // Handled by the payment worker (with retries), so Paystack gets its answer right away
    try {
      const paymentQueue = this.queueFactory.getQueue(QUEUE_NAMES.PAYMENT_QUEUE) as PaymentQueue;
      await paymentQueue.addPaystackWebhookJob({ event, eventKey });
      if (eventKey) await this.idempotencyCache.markWebhookProcessed(eventKey);
      return res.status(200).json({ success: true, received: true });
    } catch (error: any) {
      if (eventKey) await this.idempotencyCache.releaseWebhookClaim(eventKey);
      this.log.error({ error, eventKey }, 'Could not queue Paystack webhook');
      // Paystack retries non-200 responses
      return res.status(500).json({ success: false, message: 'Webhook processing failed' });
    }
  };

  handleStripeWebhook = async (req: Request, res: Response): Promise<Response> => {
    try {
      const signature = req.headers['stripe-signature'];
      if (!signature || typeof signature !== 'string') {
        this.log.warn('Missing Stripe signature header');
        return res.status(400).json({ success: false, message: 'Missing signature' });
      }

      const rawBody = (req as any).rawBody ?? req.body;
      let event: any;
      try {
        event = await this.stripeService.verifyWebhookSignature(rawBody, signature);
      } catch (verificationError: any) {
        this.log.error(
          { error: verificationError.message },
          'Stripe webhook signature verification failed'
        );
        return res.status(400).json({ success: false, message: verificationError.message });
      }
      this.log.info({ type: event.type, id: event.id }, 'Processing Stripe webhook event');

      const claimed = await this.idempotencyCache.claimWebhookEvent(event.id);
      if (!claimed) {
        this.log.info({ eventId: event.id }, 'Duplicate webhook — skipping');
        return res.status(200).json({ success: true, received: true });
      }

      try {
        switch (event.type) {
          case 'identity.verification_session.requires_input': {
            const session = event.data.object as any;
            await this.clientService.handleIdentityWebhookEvent(
              'requires_input',
              session.id,
              session.last_error?.code
            );
            break;
          }

          case 'identity.verification_session.processing': {
            const session = event.data.object as any;
            await this.clientService.handleIdentityWebhookEvent('processing', session.id);
            break;
          }

          case 'identity.verification_session.canceled': {
            const session = event.data.object as any;
            await this.clientService.handleIdentityWebhookEvent('canceled', session.id);
            break;
          }

          case 'identity.verification_session.verified': {
            const session = event.data.object as any;
            await this.clientService.handleIdentityWebhookEvent('verified', session.id);
            break;
          }

          case 'customer.subscription.created': {
            const subscription = event.data.object as any;
            await this.subscriptionService.handleSubscriptionCreated({
              stripeSubscriptionId: subscription.id,
              stripeCustomerId: subscription.customer,
            });
            break;
          }

          case 'customer.subscription.updated': {
            const subscription = event.data.object as any;
            await this.subscriptionService.handleSubscriptionUpdated({
              stripeSubscriptionId: subscription.id,
              stripeCustomerId: subscription.customer,
              status: subscription.status,
              // Newer Stripe API versions moved the period onto the subscription items
              currentPeriodStart:
                subscription.current_period_start ??
                subscription.items?.data?.[0]?.current_period_start,
              currentPeriodEnd:
                subscription.current_period_end ??
                subscription.items?.data?.[0]?.current_period_end,
              currency: subscription.currency,
              items: subscription.items?.data,
            });
            break;
          }

          case 'customer.subscription.deleted': {
            const subscription = event.data.object as any;
            await this.subscriptionService.handleSubscriptionCanceled({
              stripeSubscriptionId: subscription.id,
              canceledAt: subscription.canceled_at,
            });
            break;
          }

          // Tenant charges are PaymentIntents tagged with our cuid. Card-checkout
          // PaymentIntents (tagged with pytuid) settle via checkout.session.completed,
          // and subscription PaymentIntents via invoice.* — both are skipped here.
          case 'payment_intent.payment_failed':
          case 'payment_intent.succeeded': {
            const paymentIntent = event.data.object as any;
            const isTenantCharge =
              !!paymentIntent.metadata?.cuid && !paymentIntent.metadata?.pytuid;
            if (!isTenantCharge) break;
            if (event.type === 'payment_intent.succeeded') {
              await this.paymentService.handlePaymentIntentSucceeded(paymentIntent);
            } else {
              await this.paymentService.handlePaymentIntentFailed(paymentIntent);
            }
            break;
          }

          case 'checkout.session.completed': {
            const session = event.data.object as any;
            if (session.mode === 'setup') {
              await this.paymentService.handleSetupSessionCompleted(session, 'platform');
            } else if (session.mode === 'payment' && session.metadata?.pytuid) {
              await this.paymentService.handleCardPaymentSessionCompleted(session);
            }
            break;
          }

          case 'setup_intent.succeeded': {
            const setupIntent = event.data.object as any;
            await this.paymentService.handleSetupIntentSucceeded(setupIntent);
            break;
          }

          case 'charge.dispute.created': {
            const dispute = event.data.object as any;
            await this.paymentService.handleDisputeCreated(dispute.id, dispute);
            break;
          }

          case 'invoice.payment_failed': {
            const invoice = event.data.object as any;
            await this.subscriptionService.handleInvoicePaymentFailed(invoice);
            await this.paymentService.handleInvoicePaymentFailed(invoice.id, invoice);
            break;
          }

          case 'charge.dispute.updated': {
            const dispute = event.data.object as any;
            await this.paymentWebhookService.handleDisputeUpdated(dispute.id, dispute);
            break;
          }

          case 'charge.dispute.closed': {
            const dispute = event.data.object as any;
            if (dispute.status === 'won') {
              await this.paymentService.handleDisputeWon(dispute.id, dispute);
            } else if (dispute.status === 'lost') {
              await this.paymentService.handleDisputeLost(dispute.id, dispute);
            } else if (dispute.status === 'warning_closed') {
              await this.paymentWebhookService.handleDisputeWarningClosed(dispute.id, dispute);
            }
            break;
          }

          case 'invoice.upcoming': {
            const invoice = event.data.object as any;
            await this.paymentService.handleInvoiceUpcoming(invoice);
            break;
          }

          case 'invoice.overdue': {
            const invoice = event.data.object as any;
            await this.paymentService.handleInvoiceOverdue(invoice.id, invoice);
            break;
          }

          case 'charge.refunded': {
            const charge = event.data.object as any;
            const previousAttributes = (event.data as any).previous_attributes;
            await this.paymentService.handleChargeRefunded(charge.id, {
              ...charge,
              ...(previousAttributes && { previous_attributes: previousAttributes }),
            });
            break;
          }

          case 'charge.pending': {
            const charge = event.data.object as any;
            await this.paymentService.handleChargePending(charge.id, charge);
            break;
          }

          case 'invoice.paid': {
            const invoice = event.data.object as any;
            await this.subscriptionService.handleInvoicePaid(invoice);
            await this.paymentService.handleInvoicePaymentSucceeded(invoice.id, invoice);
            break;
          }

          default:
            this.log.info({ type: event.type }, 'Unhandled Stripe webhook event type');
        }

        await this.idempotencyCache.markWebhookProcessed(event.id);
        return res.status(200).json({ success: true, received: true });
      } catch (processingError: any) {
        await this.idempotencyCache.releaseWebhookClaim(event.id);
        throw processingError;
      }
    } catch (error: any) {
      this.log.error('Error processing Stripe webhook', {
        error: error.message,
        stack: error.stack,
      });
      // Only processing failures reach here (bad signatures return 400 above). A 5xx marks the
      // failure as ours in the Stripe Dashboard; Stripe retries either way.
      return res.status(500).json({
        success: false,
        message: error.message || 'Webhook processing failed',
      });
    }
  };

  handleStripeConnectWebhook = async (req: Request, res: Response): Promise<Response> => {
    try {
      const signature = req.headers['stripe-signature'];
      if (!signature || typeof signature !== 'string') {
        this.log.warn('Missing Stripe signature header on Connect webhook');
        return res.status(400).json({ success: false, message: 'Missing signature' });
      }

      const rawBody = (req as any).rawBody ?? req.body;
      let event: any;
      try {
        event = await this.stripeService.verifyWebhookSignature(
          rawBody,
          signature,
          envVariables.STRIPE.CONNECT_WEBHOOK_SECRET
        );
      } catch (verificationError: any) {
        this.log.error(
          { error: verificationError.message },
          'Stripe Connect webhook signature verification failed'
        );
        return res.status(400).json({ success: false, message: verificationError.message });
      }
      this.log.info(
        { type: event.type, id: event.id, account: event.account },
        'Processing Stripe Connect webhook event'
      );

      const claimed = await this.idempotencyCache.claimWebhookEvent(event.id);
      if (!claimed) {
        this.log.info({ eventId: event.id }, 'Duplicate Connect webhook — skipping');
        return res.status(200).json({ success: true, received: true });
      }

      try {
        switch (event.type) {
          case 'account.updated': {
            const account = event.data.object as any;
            await this.paymentService.handleAccountUpdated(account.id, account);
            break;
          }
          case 'person.updated': {
            const person = event.data.object as any;
            this.log.info(
              {
                account: event.account,
                person: person.id,
                verification: person.verification?.status,
              },
              'Stripe person verification updated'
            );
            break;
          }

          case 'payout.failed': {
            const payout = event.data.object as any;
            await this.paymentService.handlePayoutFailed(payout.id, payout, event.account);
            break;
          }

          case 'payout.paid': {
            const payout = event.data.object as any;
            await this.paymentService.handlePayoutPaid(payout.id, payout, event.account);
            break;
          }

          default:
            this.log.info({ type: event.type }, 'Unhandled Stripe Connect webhook event type');
        }

        await this.idempotencyCache.markWebhookProcessed(event.id);
        return res.status(200).json({ success: true, received: true });
      } catch (processingError: any) {
        await this.idempotencyCache.releaseWebhookClaim(event.id);
        throw processingError;
      }
    } catch (error: any) {
      this.log.error('Error processing Stripe Connect webhook', {
        error: error.message,
        stack: error.stack,
      });
      return res.status(500).json({
        success: false,
        message: error.message || 'Webhook processing failed',
      });
    }
  };

  handleInvoiceWebhook = async (req: Request, res: Response): Promise<void> => {
    const source = req.params.source as InvoiceSource;
    const rawBody = (req as any).rawBody as Buffer;
    const headers = req.headers as Record<string, string>;

    if (!rawBody) {
      res.status(400).json({ success: false, error: 'Raw body unavailable' });
      return;
    }

    const parsed = req.body;
    const payload: IInvoiceWebhookPayload = { ...parsed, source, rawPayload: parsed };

    res.status(200).json({ received: true });

    this.maintenanceInvoiceService
      .handleInvoiceWebhook(source, rawBody, headers, payload)
      .catch((err: unknown) => {
        this.log.error('[WebhookController] invoice webhook processing error', err);
      });
  };

  /**
   * Twilio SMS status callback + Verify webhook
   * Handles: SMS delivery status updates (sent → delivered/failed)
   * and Verify events (factor.verified)
   */
  handleTwilioWebhook = async (req: Request, res: Response): Promise<void> => {
    const twilioSignature = req.headers['x-twilio-signature'] as string | undefined;
    const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

    if (
      !twilioSignature ||
      !this.twilioService.isValidWebhookSignature(twilioSignature, url, req.body)
    ) {
      this.log.warn('Invalid or missing Twilio webhook signature');
      res.status(403).send();
      return;
    }

    const body = req.body;

    // SMS delivery status callback (from Twilio Messaging)
    if (body.MessageSid && body.MessageStatus) {
      this.log.info(
        { sid: body.MessageSid, status: body.MessageStatus },
        'Twilio SMS status callback received'
      );

      this.smsService
        .handleStatusCallback({
          MessageSid: body.MessageSid,
          MessageStatus: body.MessageStatus,
          To: body.To,
          ErrorCode: body.ErrorCode,
        })
        .catch((err: unknown) => {
          this.log.error({ err, sid: body.MessageSid }, 'Error processing Twilio status callback');
        });

      res.status(204).send();
      return;
    }

    // Twilio Verify webhook (factor.verified etc.)
    if (body.type && body.type === 'factor.verified') {
      this.log.info({ type: body.type }, 'Twilio Verify webhook received');
      // Verification is already handled synchronously via confirmOTP
      // This webhook is a backup confirmation — no action needed
      res.status(204).send();
      return;
    }

    this.log.warn({ body }, 'Unknown Twilio webhook event');
    res.status(200).send();
  };
}
