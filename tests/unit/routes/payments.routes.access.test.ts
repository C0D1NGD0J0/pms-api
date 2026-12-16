import request from 'supertest';
import { ROLES } from '@shared/constants/roles.constants';
import express, { NextFunction, Response, Request } from 'express';
import { PermissionService } from '@services/permission/permission.service';

jest.mock('@shared/middlewares', () => {
  const actual = jest.requireActual('@shared/middlewares');
  const next = (_req: unknown, _res: unknown, done: () => void) => done();
  return {
    ...actual,
    isAuthenticated: next,
    basicLimiter: () => next,
    idempotency: next,
    requireVerifiedClient: next,
    requireNotSuspended: next,
    requirePayoutAccess: next,
    diskUpload: () => next,
    scanFile: next,
    scanFileNow: next,
  };
});

// cuid/pytuid params are validated against the database; only access control is under test here.
jest.mock('@shared/validations', () => {
  const actual = jest.requireActual('@shared/validations');
  const { z } = jest.requireActual('zod');
  return {
    ...actual,
    UtilsValidations: {
      ...actual.UtilsValidations,
      cuid: z.object({ cuid: z.string() }),
      pytuid: z.object({ pytuid: z.string() }),
    },
  };
});

import paymentRoutes from '@routes/payments.routes';
import { blockUnverifiedInvoiceWebhookInProduction } from '@routes/webhook.routes';

const CUID = 'client-abc-123';
const PYTUID = 'PYT-123';
const MRUID = 'MR-123';

const controllerMethods = [
  'chargeForMaintenance',
  'ensureSelfMaintenanceCharge',
  'createPayment',
  'payVendor',
  'scanReceipt',
  'recordManualPayment',
  'cancelPayment',
  'refundPayment',
  'releaseDepositRefund',
  'reviewPayment',
  'createCardPaymentSession',
  'payPendingCharge',
  'listPayments',
  'getPayment',
  'downloadMyReceipt',
  'requestInstantPayout',
  'updatePayoutSchedule',
  'getPayoutAccount',
  'submitPaymentProof',
  'confirmCardCheckout',
  'listPayoutBanks',
  'resolvePayoutBankAccount',
  'createPaystackPayoutAccount',
  'updatePaystackPayoutBankAccount',
] as const;

const mockController = Object.fromEntries(
  controllerMethods.map((method) => [
    method,
    jest.fn((req: Request, res: Response) =>
      res.status(200).json({ handledBy: method, body: req.body })
    ),
  ])
) as Record<(typeof controllerMethods)[number], jest.Mock>;

const permissionService = new PermissionService();

interface ITestUser {
  department?: string;
  role: string;
}

const buildApp = () => {
  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: NextFunction) => {
    const role = (req.headers['x-test-role'] as string) || ROLES.TENANT;
    const department = req.headers['x-test-department'] as string | undefined;
    const user: ITestUser = { role, department };
    (req as any).container = {
      cradle: { permissionService, emitterService: { emit: jest.fn() } },
      resolve: () => mockController,
    };
    (req as any).context = {
      currentuser: {
        sub: `${user.role}-sub`,
        uid: `${user.role}-uid`,
        client: { cuid: CUID, role: user.role },
        clients: [{ cuid: CUID, isConnected: true }],
        employeeInfo: user.department ? { department: user.department } : undefined,
        tenantInfo: { activeLease: {} },
      },
    };
    next();
  });
  app.use('/api/v1/payments', paymentRoutes);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.statusCode || 500).json({ message: err.message });
  });
  return app;
};

const app = buildApp();
const base = `/api/v1/payments/${CUID}`;

const send = (method: 'post' | 'patch', url: string, as: ITestUser, body: object = {}) => {
  const req = request(app)[method](url).set('x-test-role', as.role);
  if (as.department) req.set('x-test-department', as.department);
  return req.send(body);
};

const managerOnlyRoutes: Array<{
  label: string;
  method: 'post' | 'patch';
  url: string;
  body?: object;
}> = [
  { label: 'review staff manual entry', method: 'patch', url: `${base}/${PYTUID}/review` },
  { label: 'release deposit refund', method: 'post', url: `${base}/${PYTUID}/release-deposit` },
];

const internalOnlyRoutes: Array<{
  label: string;
  method: 'post' | 'patch';
  url: string;
  body?: object;
}> = [
  {
    label: 'PM maintenance charge',
    method: 'post',
    url: `${base}/maintenance-charge`,
    body: { mruid: MRUID, tenantUid: 'TENANTUID001', amount: 1 },
  },
  {
    label: 'manual entry',
    method: 'post',
    url: `${base}/manual_entry`,
    body: {
      paymentType: 'rent',
      paymentMethod: 'cash',
      baseAmount: 100,
      paidAt: '2026-01-01',
      tenantUid: 'tenant-uid',
      leaseId: 'lease-1',
    },
  },
  { label: 'vendor payout', method: 'post', url: `${base}/vendor-payout/${MRUID}` },
  {
    label: 'create rent charge',
    method: 'post',
    url: base,
    body: {
      paymentType: 'rent',
      leaseId: 'lease-1',
      tenantUid: 'tenant-uid',
      dueDate: '2026-01-01',
    },
  },
  { label: 'scan receipt', method: 'post', url: `${base}/scan-receipt` },
  { label: 'cancel payment', method: 'patch', url: `${base}/${PYTUID}/cancel` },
  { label: 'refund payment', method: 'post', url: `${base}/${PYTUID}/refund` },
  ...managerOnlyRoutes,
];

describe('payments routes — access control', () => {
  beforeEach(() => jest.clearAllMocks());

  describe.each([ROLES.TENANT, ROLES.VENDOR])('%s', (role) => {
    it.each(internalOnlyRoutes)('is forbidden from $label', async ({ method, url, body }) => {
      const res = await send(method, url, { role }, body);

      expect(res.status).toBe(403);
      Object.values(mockController).forEach((handler) => expect(handler).not.toHaveBeenCalled());
    });
  });

  describe('review and release-deposit (manager and above)', () => {
    it.each([ROLES.MANAGER, ROLES.ADMIN, ROLES.SUPER_ADMIN, ROLES.ROOT_ADMIN])(
      'allows %s',
      async (role) => {
        for (const { method, url } of managerOnlyRoutes) {
          const res = await send(method, url, { role });
          expect(res.status).toBe(200);
        }
        expect(mockController.reviewPayment).toHaveBeenCalledTimes(1);
        expect(mockController.releaseDepositRefund).toHaveBeenCalledTimes(1);
      }
    );

    it.each(['accounting', 'management', 'operations'])(
      'denies staff in the %s department',
      async (department) => {
        for (const { method, url } of managerOnlyRoutes) {
          const res = await send(method, url, { role: ROLES.STAFF, department });
          expect(res.status).toBe(403);
        }
      }
    );
  });

  describe('PM write routes for internal roles', () => {
    it('lets a manager create a maintenance charge and record a manual entry', async () => {
      const [charge, manual] = internalOnlyRoutes;

      expect(
        (await send(charge.method, charge.url, { role: ROLES.MANAGER }, charge.body)).status
      ).toBe(200);
      expect(
        (await send(manual.method, manual.url, { role: ROLES.MANAGER }, manual.body)).status
      ).toBe(200);
    });

    it('lets an admin refund and cancel (admin now holds payment:update)', async () => {
      expect((await send('post', `${base}/${PYTUID}/refund`, { role: ROLES.ADMIN })).status).toBe(
        200
      );
      expect((await send('patch', `${base}/${PYTUID}/cancel`, { role: ROLES.ADMIN })).status).toBe(
        200
      );
    });

    it('lets a manager refund and cancel (managers and above hold payment:update)', async () => {
      expect((await send('post', `${base}/${PYTUID}/refund`, { role: ROLES.MANAGER })).status).toBe(
        200
      );
      expect(
        (await send('patch', `${base}/${PYTUID}/cancel`, { role: ROLES.MANAGER })).status
      ).toBe(200);
    });

    it('still lets accounting staff record a manual entry', async () => {
      const manual = internalOnlyRoutes[1];
      const res = await send(
        manual.method,
        manual.url,
        { role: ROLES.STAFF, department: 'accounting' },
        manual.body
      );
      expect(res.status).toBe(200);
    });

    it('still denies operations staff a manual entry (department has no payment:create)', async () => {
      const manual = internalOnlyRoutes[1];
      const res = await send(
        manual.method,
        manual.url,
        { role: ROLES.STAFF, department: 'operations' },
        manual.body
      );
      expect(res.status).toBe(403);
    });
  });

  describe('tenant self-serve routes keep working', () => {
    const tenant = { role: ROLES.TENANT };

    it('pays an own pending charge', async () => {
      expect((await send('post', `${base}/${PYTUID}/pay`, tenant)).status).toBe(200);
      expect(mockController.payPendingCharge).toHaveBeenCalled();
    });

    it('starts a card checkout', async () => {
      expect((await send('post', `${base}/${PYTUID}/card-checkout`, tenant)).status).toBe(200);
      expect(mockController.createCardPaymentSession).toHaveBeenCalled();
    });

    it('lists and reads own payments', async () => {
      expect((await request(app).get(base).set('x-test-role', ROLES.TENANT)).status).toBe(200);
      expect(
        (await request(app).get(`${base}/${PYTUID}`).set('x-test-role', ROLES.TENANT)).status
      ).toBe(200);
    });

    it('downloads the PDF receipt for an own charge', async () => {
      expect(
        (await request(app).get(`${base}/${PYTUID}/receipt`).set('x-test-role', ROLES.TENANT))
          .status
      ).toBe(200);
      expect(mockController.downloadMyReceipt).toHaveBeenCalled();
    });

    it('ensures an own maintenance charge, stripping any client-supplied amount', async () => {
      const res = await send('post', `${base}/maintenance-charge/ensure`, tenant, {
        mruid: MRUID,
        amountInCents: 1,
        amount: 1,
      });

      expect(res.status).toBe(200);
      expect(res.body.body).toEqual({ mruid: MRUID });
    });

    it('rejects an ensure request without an mruid', async () => {
      const res = await send('post', `${base}/maintenance-charge/ensure`, tenant, {});
      expect(res.status).toBe(422);
      expect(mockController.ensureSelfMaintenanceCharge).not.toHaveBeenCalled();
    });
  });
});

describe('payout routes', () => {
  const instantPayoutUrl = `${base}/payout-account/instant-payout`;
  const scheduleUrl = `${base}/payout-account/schedule`;

  it('lets a billing manager request an instant payout', async () => {
    const res = await send('post', instantPayoutUrl, { role: ROLES.SUPER_ADMIN });
    expect(res.status).toBe(200);
    expect(res.body.handledBy).toBe('requestInstantPayout');
  });

  it.each([ROLES.TENANT, ROLES.VENDOR])(
    'forbids a %s from requesting an instant payout',
    async (role) => {
      const res = await send('post', instantPayoutUrl, { role });
      expect(res.status).toBe(403);
      expect(mockController.requestInstantPayout).not.toHaveBeenCalled();
    }
  );

  it('accepts a weekly schedule with a weekday', async () => {
    const res = await send(
      'patch',
      scheduleUrl,
      { role: ROLES.SUPER_ADMIN },
      { interval: 'weekly', weeklyAnchor: 'friday' }
    );
    expect(res.status).toBe(200);
  });

  it.each([{ interval: 'daily' }, { interval: 'monthly' }, { interval: 'weekly' }])(
    'rejects schedule body %o (weekly with a weekday only)',
    async (body) => {
      const res = await send('patch', scheduleUrl, { role: ROLES.SUPER_ADMIN }, body);
      expect(res.status).toBe(422);
      expect(mockController.updatePayoutSchedule).not.toHaveBeenCalled();
    }
  );
});

describe('tenant proof of payment routes', () => {
  const proofUrl = `${base}/${PYTUID}/proof`;
  const validProof = {
    amount: 150000,
    paidAt: '2026-11-27',
    bankName: 'RBC',
    senderName: 'Ada Obi',
    reference: 'TRF-88213',
  };

  it('lets a tenant send proof (ownership is checked in the service)', async () => {
    const res = await send('post', proofUrl, { role: ROLES.TENANT }, validProof);
    expect(res.status).toBe(200);
    expect(res.body.handledBy).toBe('submitPaymentProof');
  });

  it.each([
    { ...validProof, amount: 0 },
    { ...validProof, bankName: '' },
    { ...validProof, senderName: undefined },
    { ...validProof, reference: undefined },
    { ...validProof, paidAt: '2099-01-01' },
  ])('rejects proof body %o (every field is required)', async (body) => {
    const res = await send('post', proofUrl, { role: ROLES.TENANT }, body);
    expect(res.status).toBe(422);
    expect(mockController.submitPaymentProof).not.toHaveBeenCalled();
  });

  it('lets a manager approve or reject proof through the review route, a reason required to reject', async () => {
    const reviewUrl = `${base}/${PYTUID}/review`;
    const approved = await send(
      'patch',
      reviewUrl,
      { role: ROLES.SUPER_ADMIN },
      { decision: 'approve' }
    );
    expect(approved.body.handledBy).toBe('reviewPayment');

    const rejected = await send(
      'patch',
      reviewUrl,
      { role: ROLES.SUPER_ADMIN },
      { decision: 'reject', notes: 'Not on our statement' }
    );
    expect(rejected.body.handledBy).toBe('reviewPayment');

    const noReason = await send(
      'patch',
      reviewUrl,
      { role: ROLES.SUPER_ADMIN },
      { decision: 'reject' }
    );
    expect(noReason.status).toBe(422);
  });

  it.each([ROLES.TENANT, ROLES.VENDOR, ROLES.STAFF])(
    'forbids a %s from reviewing a proof',
    async (role) => {
      const res = await send(
        'patch',
        `${base}/${PYTUID}/review`,
        { role },
        { decision: 'approve' }
      );
      expect(res.status).toBe(403);
      expect(mockController.reviewPayment).not.toHaveBeenCalled();
    }
  );
});

describe('card checkout confirm route', () => {
  const url = `${base}/${PYTUID}/card-checkout/confirm`;

  it('lets the tenant confirm their checkout with a valid reference', async () => {
    const res = await request(app)
      .get(`${url}?reference=psk-0a1b2c3d4e5f6a7b8c9d`)
      .set('x-test-role', ROLES.TENANT);
    expect(res.body.handledBy).toBe('confirmCardCheckout');
  });

  it.each(['psk_0a1b2c3d4e5f6a7b8c9d', 'pi_123', 'psk-short'])(
    'rejects reference %s',
    async (reference) => {
      const res = await request(app)
        .get(`${url}?reference=${reference}`)
        .set('x-test-role', ROLES.TENANT);
      expect(res.status).toBe(422);
      expect(mockController.confirmCardCheckout).not.toHaveBeenCalled();
    }
  );
});

describe('Paystack payout bank account routes', () => {
  const validBody = { bankCode: '058', accountNumber: '0123456789' };

  it('shows payout account details to a billing manager only', async () => {
    const allowed = await request(app)
      .get(`${base}/payout-account`)
      .set('x-test-role', ROLES.SUPER_ADMIN);
    expect(allowed.body.handledBy).toBe('getPayoutAccount');

    const tenant = await request(app)
      .get(`${base}/payout-account`)
      .set('x-test-role', ROLES.TENANT);
    expect(tenant.status).toBe(403);
  });

  it('lets a billing manager list banks, check an account and save it', async () => {
    const banks = await request(app)
      .get(`${base}/payout-account/banks`)
      .set('x-test-role', ROLES.SUPER_ADMIN);
    expect(banks.body.handledBy).toBe('listPayoutBanks');

    const resolved = await send(
      'post',
      `${base}/payout-account/banks/resolve`,
      { role: ROLES.SUPER_ADMIN },
      validBody
    );
    expect(resolved.body.handledBy).toBe('resolvePayoutBankAccount');

    const saved = await send(
      'post',
      `${base}/payout-account/bank`,
      { role: ROLES.SUPER_ADMIN },
      validBody
    );
    expect(saved.status).toBe(200);
    expect(saved.body.handledBy).toBe('createPaystackPayoutAccount');
  });

  it.each([ROLES.TENANT, ROLES.VENDOR, ROLES.STAFF])(
    'forbids a %s from checking or saving a payout bank account',
    async (role) => {
      const resolved = await send(
        'post',
        `${base}/payout-account/banks/resolve`,
        { role },
        validBody
      );
      const saved = await send('post', `${base}/payout-account/bank`, { role }, validBody);
      expect(resolved.status).toBe(403);
      expect(saved.status).toBe(403);
      expect(mockController.resolvePayoutBankAccount).not.toHaveBeenCalled();
      expect(mockController.createPaystackPayoutAccount).not.toHaveBeenCalled();
    }
  );

  it('lets only a billing manager change the payout bank account', async () => {
    const allowed = await send(
      'patch',
      `${base}/payout-account/bank`,
      { role: ROLES.SUPER_ADMIN },
      validBody
    );
    expect(allowed.body.handledBy).toBe('updatePaystackPayoutBankAccount');

    for (const role of [ROLES.TENANT, ROLES.VENDOR, ROLES.STAFF]) {
      const res = await send('patch', `${base}/payout-account/bank`, { role }, validBody);
      expect(res.status).toBe(403);
    }
    expect(mockController.updatePaystackPayoutBankAccount).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid account number when changing the bank', async () => {
    const res = await send(
      'patch',
      `${base}/payout-account/bank`,
      { role: ROLES.SUPER_ADMIN },
      { bankCode: '058', accountNumber: '123' }
    );
    expect(res.status).toBe(422);
    expect(mockController.updatePaystackPayoutBankAccount).not.toHaveBeenCalled();
  });

  it.each(['058', '035A', 'MFB51116M', '00zap', '09'])(
    'accepts real Paystack bank code %s',
    async (bankCode) => {
      const res = await send(
        'post',
        `${base}/payout-account/bank`,
        { role: ROLES.SUPER_ADMIN },
        { bankCode, accountNumber: '0123456789' }
      );
      expect(res.status).toBe(200);
    }
  );

  it.each([
    { bankCode: '058-1', accountNumber: '0123456789' },
    { bankCode: '0', accountNumber: '0123456789' },
    { bankCode: '1234567890123', accountNumber: '0123456789' },
    { bankCode: '058', accountNumber: '12345' },
    { bankCode: '058', accountNumber: '01234567ab' },
    { accountNumber: '0123456789' },
  ])('rejects bank account body %o', async (body) => {
    const res = await send(
      'post',
      `${base}/payout-account/bank`,
      { role: ROLES.SUPER_ADMIN },
      body
    );
    expect(res.status).toBe(422);
    expect(mockController.createPaystackPayoutAccount).not.toHaveBeenCalled();
  });
});

describe('invoice webhook production guard', () => {
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  const webhookApp = () => {
    const app = express();
    app.post('/invoices/:source', blockUnverifiedInvoiceWebhookInProduction, (_req, res) => {
      res.status(200).json({ received: true });
    });
    return app;
  };

  it('refuses invoice webhooks in production while signatures are unverified', async () => {
    process.env.NODE_ENV = 'production';
    const res = await request(webhookApp()).post('/invoices/quickbooks').send({});
    expect(res.status).toBe(501);
  });

  it('keeps accepting invoice webhooks outside production', async () => {
    process.env.NODE_ENV = 'development';
    const res = await request(webhookApp()).post('/invoices/quickbooks').send({});
    expect(res.status).toBe(200);
  });

  it('is wired into the invoice webhook route', () => {
    const webhookRoutes = jest.requireActual('@routes/webhook.routes').default;
    const invoiceLayer = webhookRoutes.stack.find(
      (layer: any) => layer.route?.path === '/invoices/:source'
    );
    const handlers = invoiceLayer.route.stack.map((routeLayer: any) => routeLayer.handle);
    expect(handlers[0]).toBe(blockUnverifiedInvoiceWebhookInProduction);
  });
});
