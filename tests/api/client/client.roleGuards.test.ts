import request from 'supertest';
import express, { NextFunction, Application, Response, Request } from 'express';

// Everything except the role guard passes through, so these tests cover only who may reach each route
jest.mock('@shared/middlewares', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  const passFactory = () => pass;
  return {
    requireRole: jest.requireActual('@shared/middlewares/middleware').requireRole,
    isAuthenticated: pass,
    idempotency: pass,
    requireUserManagement: passFactory,
    requirePermission: passFactory,
    basicLimiter: passFactory,
  };
});
jest.mock('@shared/validations', () => ({
  ClientValidations: {},
  validateRequest: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import clientRouter from '@routes/client.routes';

const mockClientController = {
  verifyAccount: jest.fn((_req: Request, res: Response) => {
    res.status(200).json({ success: true });
  }),
};

const buildApp = (role: string): Application => {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).container = { resolve: () => mockClientController };
    (req as any).context = { currentuser: { client: { cuid: 'CUID1', role } } };
    next();
  });
  app.use('/api/v1/clients', clientRouter);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.statusCode || 500).json({ success: false });
  });
  return app;
};

describe('Client routes — role guards', () => {
  const verifyUrl = '/api/v1/clients/CUID1/verify-account';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('POST /:cuid/verify-account (manual verification override)', () => {
    it('lets platform support (root admin) verify an account', async () => {
      await request(buildApp('root-admin')).post(verifyUrl).expect(200);

      expect(mockClientController.verifyAccount).toHaveBeenCalledTimes(1);
    });

    it.each(['super-admin', 'admin', 'manager'])(
      'refuses a customer %s, so nobody can skip identity verification on their own account',
      async (role) => {
        await request(buildApp(role)).post(verifyUrl).expect(403);

        expect(mockClientController.verifyAccount).not.toHaveBeenCalled();
      }
    );
  });
});
