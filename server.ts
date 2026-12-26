/* eslint-disable @typescript-eslint/no-namespace */
import './instrument'; // initializes Sentry before any other module loads
process.env.PROCESS_TYPE = 'api';
import http from 'http';
import { asValue } from 'awilix';
import { createClient } from 'redis';
import * as Sentry from '@sentry/node';
import { IAppSetup, App } from '@root/app';
import { envVariables } from '@shared/config';
import express, { Application } from 'express';
import { closeSharedDLQ } from '@queues/index';
import { PidManager } from '@utils/pid-manager';
import { Server as SocketIOServer } from 'socket.io';
import { runSchemaSync } from '@database/schema-sync';
import { createAdapter } from '@socket.io/redis-adapter';
import { EventListenerSetup, container } from '@di/index';
import { s3ErrorLogUploader } from '@utils/errorLogArchive';
import { getErrorLogArchive, createLogger } from '@utils/index';
import { isPerfTestModeOn } from '@shared/middlewares/rateLimiterFactory';
import { DatabaseService, RedisService, Environments } from '@database/index';
import { SERVICE_RESOURCE_NAMES, QUEUE_RESOURCE_NAMES } from '@di/registerResources';

(global as any).rootDir = __dirname;

interface IConstructor {
  dbService: DatabaseService;
  redisService: RedisService;
}

class Server {
  private app: IAppSetup;
  private expApp: Application;
  private initialized = false;
  private shuttingDown = false;
  private pidManager: PidManager;
  private static instance: Server;
  private dbService: DatabaseService;
  private PORT = envVariables.SERVER.PORT;
  private httpServer: http.Server | null = null;
  private static processHandlersRegistered = false;
  private readonly log = createLogger('MainServer');
  private redisClients: { pub: any; sub: any } | null = null;
  private readonly SERVER_ENV = envVariables.SERVER.ENV as Environments;

  constructor({ dbService, redisService }: IConstructor) {
    this.expApp = express();
    this.dbService = dbService;
    this.app = new App(this.expApp, this.dbService, redisService);
    this.pidManager = new PidManager('api', this.log);
    this.setupProcessErrorHandlers();
  }

  start = async (): Promise<void> => {
    if (this.initialized) {
      this.log.info('Server already initialized, skipping startup');
      return;
    }

    // check for existing PID file to prevent duplicate processes
    await this.pidManager.check();

    await this.dbService.connect();

    // Backfill missing fields on existing documents (idempotent, no-op when in sync)
    await runSchemaSync();

    // Subscribe every in-process event listener before the first request can emit an event.
    EventListenerSetup.registerAll(container, 'api');
    getErrorLogArchive()?.attachUploader(
      s3ErrorLogUploader(container.cradle.s3Service),
      createLogger('ErrorLogArchive')
    );

    // Queues/workers run in separate worker_process.ts
    // Only load Bull Board UI (readonly) for monitoring via /admin/queues
    const isWorkerProcess = process.env.PROCESS_TYPE === 'worker';
    if (isWorkerProcess) {
      this.log.warn('⚠️  PROCESS_TYPE=worker detected in server.ts - this should not happen!');
      this.log.warn('⚠️  Worker initialization should only happen in worker_process.ts');
    }

    this.app.initConfig();

    // Eagerly initialize all queues so Bull Board shows them immediately after startup.
    // Queues are otherwise lazy-loaded (only initialized when first used), which causes
    // Bull Board to appear empty after a server restart until the first job is enqueued.
    if (process.env.NODE_ENV === 'development' || process.env.ENABLE_BULL_BOARD === 'true') {
      for (const name of QUEUE_RESOURCE_NAMES) {
        try {
          if (container.hasRegistration(name)) container.resolve(name);
        } catch (err: any) {
          this.log.warn(`Queue pre-init failed for ${name} (non-fatal): ${err?.message}`);
        }
      }
      this.log.info('Queues pre-initialized for Bull Board');
    }

    await this.startServers(this.expApp);
    this.initialized = true;
  };

  public static getInstance(): Server {
    if (!Server.instance) {
      const { dbService, redisService } = container.cradle;
      Server.instance = new Server({ dbService, redisService });
      Server.instance.initialized = true;
    }
    return Server.instance;
  }

  getInstances = () => {
    return {
      expApp: this.expApp,
    };
  };

  private async startServers(app: Application): Promise<void> {
    try {
      this.httpServer = new http.Server(app);
      this.initHTTPServer(this.httpServer);
      const io = await this.setupSocketIO(this.httpServer);
      io && this.socketConnections(io);
    } catch (error: any) {
      this.log.error(
        { err: error.message, stack: error.stack },
        `Server startup failed: ${error.message}`
      );
    }
  }

  private initHTTPServer(httpServer: http.Server): void {
    if (this.SERVER_ENV === 'test') {
      return undefined;
    }

    // Prevent hanging requests from exhausting connections.
    // requestTimeout: max time for the entire request (headers + body + response).
    // headersTimeout: must be > keepAliveTimeout per Node.js docs.
    // keepAliveTimeout: how long idle keep-alive connections stay open.
    //   Set slightly above common reverse-proxy timeouts (Railway uses 60s).
    httpServer.requestTimeout = 30_000;
    httpServer.headersTimeout = 70_000;
    httpServer.keepAliveTimeout = 65_000;

    httpServer.listen(this.PORT, '0.0.0.0', () => {
      this.log.info('Server initialized...', { port: this.PORT });
      if (process.env.NODE_ENV === 'production' && isPerfTestModeOn()) {
        this.log.warn(
          '⚠️  PERF_TEST_MODE=true: rate limits are OFF. Unset it after the load test.'
        );
      }
    });

    httpServer.on('error', (error: any) => {
      this.log.error('HTTP Server Error:', error);
    });
  }

  private async setupSocketIO(httpServer: http.Server): Promise<SocketIOServer | undefined> {
    if (this.SERVER_ENV === 'test') {
      return undefined;
    }

    const socketsEnabled =
      process.env.ENABLE_SOCKET_IO === 'true' || this.SERVER_ENV === 'development';
    if (!socketsEnabled) {
      this.log.info(
        'Socket.IO disabled (ENABLE_SOCKET_IO not set). Set ENABLE_SOCKET_IO=true to enable real-time features.'
      );
      return undefined;
    }

    const io: SocketIOServer = new SocketIOServer(httpServer, {
      cors: {
        origin: [
          'localhost',
          envVariables.FRONTEND.URL,
          `http://localhost:${envVariables.SERVER.PORT}`,
        ],
        methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      },
    });
    const pubClient = createClient({ url: envVariables.REDIS.URL });
    const subClient = pubClient.duplicate();

    await Promise.all([
      pubClient.connect().catch((err) => {
        this.log.error('Failed to connect Redis pub client:', err);
        throw err;
      }),
      subClient.connect().catch((err) => {
        this.log.error('Failed to connect Redis sub client:', err);
        throw err;
      }),
    ]);
    // save redis-clients for cleanup process ltr
    this.redisClients = { pub: pubClient, sub: subClient };
    io.adapter(createAdapter(pubClient, subClient));
    // register ioServer in the container
    container.register({ ioServer: asValue(io) });
    return io;
  }

  private async socketConnections(_io: SocketIOServer): Promise<void> {
    const scope = container.createScope();
    try {
      scope.resolve('baseIO');
    } catch (error) {
      this.log.error('Error resolving baseIO:', error);
    }
  }

  async shutdown(exitCode = 0): Promise<void> {
    if (this.shuttingDown) {
      this.log.info('Shutdown already in progress, skipping...');
      return;
    }

    this.shuttingDown = true;
    this.log.info('Server shutting down...');
    this.pidManager.cleanup();

    // Set a timeout to force exit if graceful shutdown takes too long
    const shutdownTimeout = setTimeout(() => {
      this.log.warn('Shutdown timeout reached, forcing exit...');
      process.exit(exitCode);
    }, 10000); // 10 seconds timeout

    try {
      // Stop accepting connections and let in-flight requests finish before
      // closing the Redis/DB connections they depend on.
      await Promise.all([
        new Promise<void>((resolve) => {
          if (!this.httpServer) return resolve();
          this.httpServer.close(() => {
            this.log.info('HTTP server closed');
            resolve();
          });
        }),
        new Promise<void>((resolve) => {
          if (!container.hasRegistration('ioServer')) return resolve();
          const io = container.resolve<SocketIOServer>('ioServer');
          io.close(() => {
            this.log.info('Socket.IO server closed');
            resolve();
          });
        }),
      ]);

      // close Redis clients if they exist
      if (this.redisClients) {
        const { pub, sub } = this.redisClients;
        await Promise.all([
          pub
            .quit()
            .catch((err: unknown) => this.log.error('Error closing Redis pub client:', err)),
          sub
            .quit()
            .catch((err: unknown) => this.log.error('Error closing Redis sub client:', err)),
        ]);
        this.log.info('Redis clients closed');
      }

      // cleanup queues and services first
      await this.cleanupDIContainer();

      // close database connection last
      await this.dbService.disconnect();

      clearTimeout(shutdownTimeout);
      this.log.info('Graceful shutdown completed');
      await getErrorLogArchive()?.flush();
      await Sentry.flush(2000);
      process.exit(exitCode);
    } catch (error) {
      clearTimeout(shutdownTimeout);
      this.log.error('Error during shutdown:', error);
      await getErrorLogArchive()?.flush();
      await Sentry.flush(2000);
      process.exit(1);
    }
  }

  private async cleanupDIContainer(): Promise<void> {
    this.log.info('Cleaning up DI container and services...');

    try {
      // Dynamically clean up all registered services — checks destroy/cleanupEventListeners/cleanup
      for (const serviceName of SERVICE_RESOURCE_NAMES) {
        try {
          if (container.hasRegistration(serviceName)) {
            const service = container.resolve(serviceName) as any;
            if (service && typeof service.destroy === 'function') {
              await service.destroy();
              this.log.info(`Cleaned up ${serviceName}`);
            } else if (service && typeof service.cleanupEventListeners === 'function') {
              service.cleanupEventListeners();
              this.log.info(`Cleaned up event listeners for ${serviceName}`);
            } else if (service && typeof service.cleanup === 'function') {
              await service.cleanup();
              this.log.info(`Cleaned up ${serviceName}`);
            }
          }
        } catch (error) {
          this.log.warn(`Failed to cleanup ${serviceName}:`, error);
        }
      }

      try {
        if (container.hasRegistration('baseIO')) {
          const baseIO = container.resolve('baseIO') as any;
          if (baseIO && typeof baseIO.disconnectAll === 'function') {
            baseIO.disconnectAll();
            this.log.info('Disconnected all Socket.IO clients');
          }
        }
      } catch (error) {
        this.log.warn('Failed to disconnect Socket.IO clients:', error);
      }

      let queueCount = 0;
      for (const queueName of QUEUE_RESOURCE_NAMES) {
        try {
          if (container.hasRegistration(queueName)) {
            const queue = container.resolve(queueName);
            if (queue && typeof queue.shutdown === 'function') {
              await queue.shutdown();
              queueCount += 1;
            }
          }
        } catch (error) {
          this.log.warn(`Failed to shutdown ${queueName}:`, error);
        }
      }

      await closeSharedDLQ();
      container.dispose();
      this.log.info(`Shutdown ${queueCount} queues`);
      this.log.info('DI container disposed');
    } catch (error) {
      this.log.error('Error during DI container cleanup:', error);
    }
  }

  private setupProcessErrorHandlers(): void {
    if (Server.processHandlersRegistered) {
      return;
    }

    Server.processHandlersRegistered = true;

    process.on('unhandledRejection', (reason, promise) => {
      this.log.error('Unhandled Rejection at:', promise, 'reason:', reason);
      // don't shut down for unhandled rejections in production
      if (this.SERVER_ENV === 'development') {
        this.shutdown(1);
      }
    });

    process.on('uncaughtException', (err: Error) => {
      this.log.error(`Uncaught Exception: ${err.message}`);
      this.shutdown(1);
    });

    process.on('warning', (warning) => {
      if (warning.name === 'HeapSizeLimit' || warning.name === 'MemoryLimitError') {
        console.warn('----WARNING----', warning);
      }
    });

    // handle termination signals
    process.on('SIGTERM', () => {
      this.log.info('SIGTERM received');
      this.shutdown(0);
    });

    process.on('SIGINT', () => {
      this.log.info('SIGINT received');
      this.shutdown(0);
    });
  }
}

export const getServerInstance = () => {
  const server = Server.getInstance();
  return {
    appInstance: server.getInstances().expApp,
  };
};

// Only start the server if this file is run directly (not imported in tests)
if (require.main === module) {
  const start = function () {
    if (envVariables.SERVER.ENV === 'test') {
      console.log('Skipping server startup in test environment');
      return;
    }

    const { dbService, redisService } = container.cradle;
    const server = new Server({ dbService, redisService });
    server.start().catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
  };
  start();
}
