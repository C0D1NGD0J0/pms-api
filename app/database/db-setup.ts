import mongoose from 'mongoose';
import { envVariables } from '@shared/config';
import { createLogger } from '@utils/helpers';
import { retryAsync } from '@utils/retryAsync';
import { MongoMemoryServer } from 'mongodb-memory-server';

import { RedisService } from './redis-setup';
import { syncAllIndexes } from './syncIndexes';

export interface IDatabaseService {
  disconnect: (env?: Environments) => Promise<boolean>;
  connect: (env?: Environments) => Promise<boolean>;
  isConnected: () => boolean;
}

export type Environments = 'development' | 'production' | 'test';

export class DatabaseService implements IDatabaseService {
  private log;
  private connected = false;
  private closingIntentionally = false;
  private redisService: RedisService;
  private mongoMemoryServer: MongoMemoryServer | null = null;

  constructor({ redisService }: { redisService: RedisService }) {
    this.log = createLogger('DatabaseService');
    this.redisService = redisService;
  }

  private handleDisconnected = (): void => {
    this.connected = false;
    if (this.closingIntentionally) return;
    this.log.error('MongoDB disconnected unexpectedly');
  };

  isConnected(): boolean {
    return this.connected && mongoose.connection.readyState === 1;
  }

  async connect(env: Environments = envVariables.SERVER.ENV as Environments): Promise<boolean> {
    if (this.connected) {
      this.log.info('Database is already connected');
      return true;
    }

    if (env === 'test') {
      try {
        if (!this.mongoMemoryServer) {
          this.mongoMemoryServer = await MongoMemoryServer.create();
        }
        const uri = this.mongoMemoryServer.getUri();
        await mongoose.connect(uri, {
          maxPoolSize: 10,
          minPoolSize: 2,
          socketTimeoutMS: 30000,
          connectTimeoutMS: 10000,
          serverSelectionTimeoutMS: 10000,
        });
        this.connected = true;
        this.log.info('Connected to test database (in-memory)');
        return true;
      } catch (err) {
        this.log.error('Test Database Connection Error: ', err);
        return false;
      }
    }

    // Cleared before connecting so a failed attempt never leaves real drops silenced
    this.closingIntentionally = false;

    try {
      mongoose.set('strictQuery', true);

      const url = this.getDatabaseUrl(env);
      // The worker runs a few jobs at a time, so it needs fewer connections than the API
      const isWorker = process.env.PROCESS_TYPE === 'worker';
      const mongoOptions = {
        family: 4,
        minPoolSize: parseInt(process.env.MONGO_MIN_POOL_SIZE ?? (isWorker ? '2' : '5')),
        maxPoolSize: parseInt(process.env.MONGO_MAX_POOL_SIZE ?? (isWorker ? '10' : '25')),
        socketTimeoutMS: 45000,
        connectTimeoutMS: 10000,
        serverSelectionTimeoutMS: 15000,
      };

      await retryAsync(() => mongoose.connect(url, mongoOptions), {
        attempts: 5,
        backoff: 'exponential',
        delay: 1000,
        retryOn: () => true,
        onRetry: (err, attempt) => {
          this.log.warn(
            `MongoDB connection attempt ${attempt} failed — retrying... (${err.message})`
          );
        },
      });

      const redisResult = await this.redisService.connect();
      if (!redisResult.success) {
        throw new Error(redisResult.error || 'Redis connection failed');
      }

      // Reconnects call connect() again; remove first so only one listener is ever attached
      mongoose.connection.off('disconnected', this.handleDisconnected);
      mongoose.connection.on('disconnected', this.handleDisconnected);

      this.connected = true;
      this.log.info(`🔗 Connected to ${env} database`);

      // Align every model's indexes once the connection is open. Fire-and-forget so a slow
      // index build never blocks server start; failures are logged inside syncAllIndexes.
      void syncAllIndexes();

      return true;
    } catch (err) {
      this.log.error(`❌ Database Connection Error for ${env}: `, err);
      this.connected = false;
      throw err;
    }
  }

  async disconnect(env: Environments = envVariables.SERVER.ENV as Environments): Promise<boolean> {
    try {
      if (!this.isConnected()) {
        this.log.info('Database is already disconnected');
        return true;
      }

      this.closingIntentionally = true;
      await mongoose.connection.close();

      if (env === 'test' && this.mongoMemoryServer) {
        await this.mongoMemoryServer.stop();
        this.mongoMemoryServer = null;
        this.log.info('Stopped test database (in-memory)');
      }

      this.connected = false;
      this.log.info(`Disconnected from ${env} database`);
      return true;
    } catch (err) {
      this.log.error(`Database Disconnection Error for ${env}: `, err);
      return false;
    }
  }

  private getDatabaseUrl(env: Environments): string {
    switch (env) {
      case 'development':
        return envVariables.DATABASE.DEV_URL;
      case 'production':
        return envVariables.DATABASE.PROD_URL;
      default:
        return envVariables.DATABASE.DEV_URL;
      // throw new Error('Unknown environment');
    }
  }
}
