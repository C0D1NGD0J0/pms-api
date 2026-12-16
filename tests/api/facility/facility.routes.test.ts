import request from 'supertest';
import express, { NextFunction, Application, Response, Request } from 'express';

// Everything except the role guard passes through, so these tests cover only who may reach each route
jest.mock('@shared/middlewares', () => {
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  const passFactory = () => pass;
  return {
    requireRole: jest.requireActual('@shared/middlewares/middleware').requireRole,
    requireActiveSubscription: pass,
    subscriptionEntitlements: pass,
    requireVerifiedClient: pass,
    requireNotSuspended: pass,
    isAuthenticated: pass,
    idempotency: pass,
    scanFileNow: pass,
    requireFeatureFlag: passFactory,
    requirePermission: passFactory,
    requireFeature: passFactory,
    basicLimiter: passFactory,
    diskUpload: passFactory,
  };
});
jest.mock('@shared/validations', () => ({
  validateRequest: () => (_req: Request, _res: Response, next: NextFunction) => next(),
}));

import { router as facilityRouter } from '@routes/facility.routes';

const mockFacilityController = {
  getUnitOwner: jest.fn((_req: Request, res: Response) => {
    res.status(200).json({ success: true });
  }),
};

const buildApp = (role: string): Application => {
  const app = express();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as any).container = { resolve: () => mockFacilityController };
    (req as any).context = { currentuser: { client: { cuid: 'CUID1', role } } };
    next();
  });
  app.use('/api/v1/facility', facilityRouter);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(err.statusCode || 500).json({ success: false });
  });
  return app;
};

describe('Facility routes — role guards', () => {
  const unitOwnerUrl = '/api/v1/facility/CUID1/units/PUID1/owner';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /:cuid/units/:puid/owner', () => {
    it.each(['manager', 'staff'])('lets %s read the unit owner', async (role) => {
      await request(buildApp(role)).get(unitOwnerUrl).expect(200);

      expect(mockFacilityController.getUnitOwner).toHaveBeenCalledTimes(1);
    });

    it.each(['owner', 'tenant', 'vendor'])(
      'refuses %s before the controller runs',
      async (role) => {
        await request(buildApp(role)).get(unitOwnerUrl).expect(403);

        expect(mockFacilityController.getUnitOwner).not.toHaveBeenCalled();
      }
    );
  });
});
