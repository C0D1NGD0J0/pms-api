import { Response, Request } from 'express';
import { UnauthorizedError } from '@shared/customErrors';
import { WebhookController } from '@controllers/WebhookController';

const makeResponse = () => {
  const res: Partial<Response> = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res as Response;
};

const chargeSuccess = {
  event: 'charge.success',
  data: { id: 4099260516, reference: 'psk-0a1b2c3d4e5f6a7b8c9d' },
};

const makeController = () => {
  const idempotencyCache = {
    claimWebhookEvent: jest.fn().mockResolvedValue(true),
    markWebhookProcessed: jest.fn().mockResolvedValue(undefined),
    releaseWebhookClaim: jest.fn().mockResolvedValue(undefined),
  };
  const paymentGatewayService = {
    verifyPaystackWebhook: jest.fn().mockReturnValue(chargeSuccess),
  };
  const paymentQueue = { addPaystackWebhookJob: jest.fn().mockResolvedValue(undefined) };
  const queueFactory = { getQueue: jest.fn().mockReturnValue(paymentQueue) };

  const controller = new WebhookController({
    paymentGatewayService: paymentGatewayService as any,
    paystackPaymentService: {} as any,
    queueFactory: queueFactory as any,
    idempotencyCache: idempotencyCache as any,
    paymentWebhookService: {} as any,
    subscriptionService: {} as any,
    maintenanceInvoiceService: {} as any,
    boldSignService: {} as any,
    paymentService: {} as any,
    stripeService: {} as any,
    twilioService: {} as any,
    clientService: {} as any,
    leaseService: {} as any,
    smsService: {} as any,
  });
  return { controller, idempotencyCache, paymentGatewayService, paymentQueue, queueFactory };
};

const makeRequest = (signature = 'abc123') =>
  ({
    headers: { 'x-paystack-signature': signature },
    rawBody: Buffer.from('{"event":"charge.success"}'),
  }) as unknown as Request;

describe('WebhookController - Paystack webhooks', () => {
  it('checks the signature, queues the event once and answers 200 straight away', async () => {
    const { controller, idempotencyCache, paymentGatewayService, paymentQueue, queueFactory } =
      makeController();
    const res = makeResponse();

    await controller.handlePaystackWebhook(makeRequest(), res);

    expect(paymentGatewayService.verifyPaystackWebhook).toHaveBeenCalledWith(
      expect.any(Buffer),
      'abc123'
    );
    expect(idempotencyCache.claimWebhookEvent).toHaveBeenCalledWith(
      'paystack:charge.success:4099260516'
    );
    expect(queueFactory.getQueue).toHaveBeenCalledWith('paymentQueue');
    expect(paymentQueue.addPaystackWebhookJob).toHaveBeenCalledWith({
      event: chargeSuccess,
      eventKey: 'paystack:charge.success:4099260516',
    });
    expect(idempotencyCache.markWebhookProcessed).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('rejects a bad signature without queueing anything', async () => {
    const { controller, paymentGatewayService, paymentQueue } = makeController();
    paymentGatewayService.verifyPaystackWebhook.mockImplementation(() => {
      throw new UnauthorizedError({ message: 'Invalid webhook request.' });
    });
    const res = makeResponse();

    await controller.handlePaystackWebhook(makeRequest('forged'), res);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(paymentQueue.addPaystackWebhookJob).not.toHaveBeenCalled();
  });

  it('queues an event with no id or reference without a shared idempotency key', async () => {
    const { controller, idempotencyCache, paymentGatewayService, paymentQueue } = makeController();
    const event = { event: 'customeridentification.success', data: {} };
    paymentGatewayService.verifyPaystackWebhook.mockReturnValue(event);
    const res = makeResponse();

    await controller.handlePaystackWebhook(makeRequest(), res);

    expect(idempotencyCache.claimWebhookEvent).not.toHaveBeenCalled();
    expect(paymentQueue.addPaystackWebhookJob).toHaveBeenCalledWith({ event, eventKey: undefined });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('skips an event it has already received', async () => {
    const { controller, idempotencyCache, paymentQueue } = makeController();
    idempotencyCache.claimWebhookEvent.mockResolvedValue(false);
    const res = makeResponse();

    await controller.handlePaystackWebhook(makeRequest(), res);

    expect(paymentQueue.addPaystackWebhookJob).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('releases the claim and answers 500 so Paystack resends when the event cannot be queued', async () => {
    const { controller, idempotencyCache, paymentQueue } = makeController();
    paymentQueue.addPaystackWebhookJob.mockRejectedValue(new Error('redis down'));
    const res = makeResponse();

    await controller.handlePaystackWebhook(makeRequest(), res);

    expect(idempotencyCache.releaseWebhookClaim).toHaveBeenCalledWith(
      'paystack:charge.success:4099260516'
    );
    expect(idempotencyCache.markWebhookProcessed).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
