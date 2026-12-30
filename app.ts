import dotenv from 'dotenv';
dotenv.config();
if (process.env.NODE_ENV !== 'test') {
  require('@di/index');
}
import qs from 'qs';
import hpp from 'hpp';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { routes } from '@routes/index';
import cookieParser from 'cookie-parser';
import swaggerUi from 'swagger-ui-express';
import { envVariables } from '@shared/config';
import mongoSanitize from 'express-mongo-sanitize';
import { generateOpenApiDocument } from '@shared/openapi';
import { IUserRole } from '@shared/constants/roles.constants';
import { DatabaseService, RedisService } from '@database/index';
import { rateLimiterFactory } from '@shared/middlewares/rateLimiterFactory';
import express, { Application, urlencoded, Response, Request } from 'express';
import {
  isCronHeartbeatFresh,
  CRON_HEARTBEAT_KEY,
  httpStatusCodes,
  createLogger,
} from '@utils/index';
import {
  errorHandlerMiddleware,
  requestSanitizer,
  scopedMiddleware,
  setUserLanguage,
  isAuthenticated,
  contextBuilder,
  detectLanguage,
  requestLogger,
  requireRole,
} from '@shared/middlewares';

export interface IAppSetup {
  initConfig(): void;
}

export class App implements IAppSetup {
  private readonly log = createLogger('App');
  private readonly db: DatabaseService;
  private readonly redisService: RedisService;
  protected expApp: Application;
  protected readonly BASE_PATH = '/api/v1';

  constructor(expressApp: Application, dbService: DatabaseService, redisService: RedisService) {
    this.expApp = expressApp;
    this.db = dbService;
    this.redisService = redisService;
  }

  initConfig = (): void => {
    this.securityMiddleware(this.expApp);
    this.standardMiddleware(this.expApp);
    // Wire Redis into rate limiter factory (must happen before routes register their limiters)
    rateLimiterFactory.setRedisService(this.redisService);
    // Initialize Bull Board adapter before routes (for lazy-loaded queues)
    if (process.env.NODE_ENV === 'development' || process.env.ENABLE_BULL_BOARD === 'true') {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { initBullBoardAdapter } = require('@queues/index');
      initBullBoardAdapter();
    }
    this.routes(this.expApp);
    // errorHandlerMiddleware is the only Sentry reporter: it captures true 500s with requestId and
    // user tags. Sentry's Express handler ran first and treated status-less errors (validation,
    // JWT) as 500s, and marked the error as captured so our tagged capture was skipped.
    this.expApp.use(errorHandlerMiddleware);
  };

  private securityMiddleware(app: Application): void {
    app.set('trust proxy', 1); // Trust Railway's load balancer (1 hop)
    app.use(hpp());
    app.use(helmet());
    app.use(requestSanitizer);
    app.use(
      cors({
        credentials: true,
        optionsSuccessStatus: 200,
        methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
        origin: (envVariables.FRONTEND.URL || 'http://localhost:3000')
          .split(',')
          .map((u: string) => u.trim()),
      })
    );
    app.use(mongoSanitize());
  }

  private standardMiddleware(app: Application): void {
    app.use(requestLogger(this.log));
    app.use(
      express.json({
        limit: '2mb',
        verify: (req: any, res, buf) => {
          if (
            req.originalUrl === '/api/v1/webhooks/stripe' ||
            req.originalUrl === '/api/v1/webhooks/stripe/connect' ||
            req.originalUrl === '/api/v1/webhooks/boldsign' ||
            req.originalUrl === '/api/v1/webhooks/paystack' ||
            req.originalUrl.startsWith('/api/v1/webhooks/invoices/')
          ) {
            req.rawBody = buf;
          }
        },
      })
    );
    app.use(urlencoded({ extended: true, limit: '2mb' }));
    app.use(cookieParser());
    app.use(compression());
    app.use(scopedMiddleware);
    app.set('query parser', (str: string) =>
      qs.parse(str, {
        allowDots: true,
        parseArrays: true,
      })
    );
  }

  private routes(app: Application) {
    app.use(contextBuilder);
    app.use(detectLanguage);
    app.use(setUserLanguage);
    app.use(`${this.BASE_PATH}/webhooks`, routes.webhookRoutes);
    // For an external uptime monitor: 503 when no cron job has finished in the last hour, which
    // means the worker is down, cron is switched off, or a job is stuck. Must come before the
    // /healthcheck handler below, which matches every path under it.
    app.get(`${this.BASE_PATH}/healthcheck/worker`, async (req, res) => {
      try {
        const redisService = req.container.resolve<RedisService>('redisService');
        const storedAt = await redisService.client.GET(CRON_HEARTBEAT_KEY);
        const lastSuccessAt = storedAt !== null ? Number(storedAt) : null;
        const isHealthy = isCronHeartbeatFresh(lastSuccessAt);
        // Public endpoint: the status code is all a monitor needs, so the timing stays in the logs
        if (!isHealthy)
          this.log.warn({ lastSuccessAt }, 'Worker health check: cron heartbeat is stale');
        res.status(isHealthy ? 200 : 503).json({
          message: isHealthy ? 'OK' : 'No cron job has finished in the last hour',
        });
      } catch (error) {
        this.log.error({ error }, 'Worker health check error');
        res.status(503).json({ message: 'Worker health check failed' });
      }
    });
    app.use(`${this.BASE_PATH}/healthcheck`, async (req, res) => {
      try {
        const redisService = req.container.resolve<RedisService>('redisService');
        const redisStats = await redisService.getConnectionStats();
        const isDbConnected = this.db.isConnected();
        // Railway only routes traffic to a new deploy once this returns 2xx.
        const isHealthy = isDbConnected && redisStats.success && !redisStats.total?.exceeded;
        const healthCheck = {
          uptime: process.uptime(),
          message: isHealthy ? 'OK' : 'Unhealthy',
          timestamp: Date.now(),
          environment: process.env.NODE_ENV,
          processType: process.env.PROCESS_TYPE,
          database: isDbConnected ? 'Connected' : 'Disconnected',
          redis: redisStats.success
            ? {
                thisProcess: redisStats.thisProcess,
                total: redisStats.total,
                message: redisStats.message,
              }
            : {
                error: 'Failed to fetch Redis statistics',
                details: redisStats.error,
              },
        };
        res.status(isHealthy ? 200 : 503).json(healthCheck);
      } catch (error) {
        this.log.error({ error }, 'Health check error');
        res.status(500).json({
          uptime: process.uptime(),
          message: 'Health check failed',
          timestamp: Date.now(),
        });
      }
    });
    // Swagger UI — non-production only
    if (envVariables.SERVER.ENV !== 'production') {
      const openApiDoc = generateOpenApiDocument();
      app.use(`${this.BASE_PATH}/docs`, swaggerUi.serve, swaggerUi.setup(openApiDoc));
    }
    if (process.env.NODE_ENV === 'development' || process.env.ENABLE_BULL_BOARD === 'true') {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { serverAdapter } = require('@queues/index');
      if (process.env.NODE_ENV === 'development') {
        app.use(`${this.BASE_PATH}/queues`, serverAdapter.getRouter());
      } else {
        app.use(
          `${this.BASE_PATH}/queues`,
          isAuthenticated,
          requireRole([IUserRole.ROOT_ADMIN]),
          serverAdapter.getRouter()
        );
      }
    }
    app.use(`${this.BASE_PATH}/admin`, routes.adminRoutes);
    app.use(`${this.BASE_PATH}/auth`, routes.authRoutes);
    app.use(`${this.BASE_PATH}/branding`, routes.brandingRoutes);
    app.use(`${this.BASE_PATH}/users`, routes.userRoutes);
    app.use(`${this.BASE_PATH}/leases`, routes.leaseRoutes);
    app.use(`${this.BASE_PATH}/reports`, routes.reportRoutes);
    app.use(`${this.BASE_PATH}/search`, routes.searchRoutes);
    app.use(`${this.BASE_PATH}/clients`, routes.clientRoutes);
    app.use(`${this.BASE_PATH}/vendors`, routes.vendorRoutes);
    app.use(`${this.BASE_PATH}/metrics`, routes.metricsRoutes);
    app.use(`${this.BASE_PATH}/expenses`, routes.expenseRoutes);
    app.use(`${this.BASE_PATH}/facility`, routes.facilityRoutes);
    app.use(`${this.BASE_PATH}/payments`, routes.paymentRoutes);
    app.use(`${this.BASE_PATH}/invites`, routes.invitationRoutes);
    app.use(`${this.BASE_PATH}/properties`, routes.propertyRoutes);
    app.use(`${this.BASE_PATH}/guest-passes`, routes.guestPassRoutes);
    app.use(`${this.BASE_PATH}/inspections`, routes.inspectionRoutes);
    app.use(`${this.BASE_PATH}/notifications`, routes.notificationRoutes);
    app.use(`${this.BASE_PATH}/subscriptions`, routes.subscriptionRoutes);
    app.use(`${this.BASE_PATH}/email-templates`, routes.emailTemplateRoutes);
    app.use(`${this.BASE_PATH}/maintenance_requests`, routes.maintenanceRequestRoutes);
    app.all('*', (req: Request, res: Response) => {
      res.status(httpStatusCodes.NOT_FOUND).json({ message: 'Invalid endpoint.' });
    });
  }
}
