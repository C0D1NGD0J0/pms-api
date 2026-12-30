import Logger from 'bunyan';
import Redis from 'ioredis';
import * as Sentry from '@sentry/node';
import { envVariables } from '@shared/config';
import { createLogger } from '@utils/helpers';
import { createBullBoard } from '@bull-board/api';
import { ExpressAdapter } from '@bull-board/express';
import { BullAdapter } from '@bull-board/api/bullAdapter';
import Queue, { QueueOptions as BullQueueOptions, JobOptions as BullJobOptions } from 'bull';

export const DEFAULT_JOB_OPTIONS: BullJobOptions = {
  attempts: 3,
  timeout: 60000,
  backoff: { type: 'fixed', delay: 10000 },
  removeOnComplete: { age: 3600, count: 50 },
  removeOnFail: { age: 86400, count: 100 },
  delay: 5000,
};

// Create a single shared ioredis connection for all Bull queues
// This reduces Redis connections from ~60 to ~6-8 across API and Worker processes
let sharedIORedisClient: Redis | null = null;

const createSharedRedisConnection = (): Redis => {
  if (!sharedIORedisClient) {
    // Use same URL-based connection as node-redis for consistency
    const redisUrl = envVariables.REDIS.URL;

    const redisConfig = {
      connectTimeout: envVariables.SERVER.ENV === 'production' ? 30000 : 10000,
      lazyConnect: false,
      keepAlive: envVariables.SERVER.ENV === 'production' ? 60000 : 120000,
      // Bull requires maxRetriesPerRequest to be null for bclient/subscriber
      // See: https://github.com/OptimalBits/bull/issues/1873
      maxRetriesPerRequest: null,
      commandTimeout: envVariables.SERVER.ENV === 'production' ? 30000 : 30000, // 30s — prevents bclient brpoplpush timeouts when concurrency > 1
      // Enable offline queue to buffer commands until Redis connects
      enableOfflineQueue: true,
      // Bull requires enableReadyCheck to be false
      enableReadyCheck: false,
      retryStrategy: (times: number) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
    };

    // Create ioredis client using URL (supports redis:// or redis://user:pass@host:port format)
    sharedIORedisClient = new Redis(redisUrl, redisConfig);

    // Increase max listeners to prevent warning
    // Each queue adds ~3 listeners (error/ready/close) on the shared client connection
    // 13 queues + 1 shared DLQ + explicit listeners = ~45
    sharedIORedisClient.setMaxListeners(50);

    sharedIORedisClient.on('error', (err) => {
      const logger = createLogger('IORedis');
      logger.error({ error: err }, 'IORedis connection error');
    });

    sharedIORedisClient.on('connect', () => {
      const logger = createLogger('IORedis');
      logger.debug('IORedis client connected for Bull queues');
    });
  }
  return sharedIORedisClient;
};

// Production-optimized queue options for reduced network traffic
// Attach an error handler to a duplicated ioredis connection.
// Without this, any error event on the duplicate bubbles up as an unhandled
// Node.js error and crashes the worker process.
const createDuplicate = (type: string): Redis => {
  const dup = createSharedRedisConnection().duplicate();
  dup.on('error', (err) => {
    const logger = createLogger(`Bull-${type}`);
    logger.error({ error: err }, `Bull ${type} connection error`);
  });
  return dup;
};

const PRODUCTION_QUEUE_OPTIONS: BullQueueOptions = {
  settings: {
    maxStalledCount: 6,
    lockDuration: 3600000, // 1hr
    stalledInterval: 300000, // 5 minutes - reduces Redis polling frequency
  },
  createClient: (type) => {
    switch (type) {
      case 'subscriber':
        return createDuplicate('subscriber');
      case 'bclient':
        return createDuplicate('bclient');
      case 'client':
        return createSharedRedisConnection();
      default:
        return createSharedRedisConnection();
    }
  },
};

// Development queue options for faster feedback
const DEVELOPMENT_QUEUE_OPTIONS: BullQueueOptions = {
  settings: {
    maxStalledCount: 3,
    lockDuration: 60000, // 1 minute (down from 5m — stale jobs detected faster on dev restart)
    stalledInterval: 15000, // 15s — quickly un-jam jobs left active by a crashed worker
  },
  createClient: (type) => {
    switch (type) {
      case 'subscriber':
        return createDuplicate('subscriber');
      case 'bclient':
        return createDuplicate('bclient');
      case 'client':
        return createSharedRedisConnection();
      default:
        return createSharedRedisConnection();
    }
  },
};

export const DEFAULT_QUEUE_OPTIONS: BullQueueOptions =
  envVariables.SERVER.ENV === 'production' ? PRODUCTION_QUEUE_OPTIONS : DEVELOPMENT_QUEUE_OPTIONS;

export type JobData = any;

export let serverAdapter: ExpressAdapter;
const bullMQAdapters: BullAdapter[] = [];

// Each distinct failure (fingerprint) is reported at most once per throttle window per process:
// Sentry is on the free plan, and alert emails (cron failures) must not flood the inbox. Every
// occurrence still reaches the logs, DLQ and S3 error archive. Use a distinct fingerprint prefix
// per kind of report (e.g. 'queue-job-failed|…', 'cron-alert|…') so they don't throttle each other.
const MAX_THROTTLE_ENTRIES = 500;
const jobFailureLastReportedAt = new Map<string, number>();

/** True the first time a fingerprint is seen in the current throttle window. */
export const shouldReportNow = (fingerprint: string): boolean => {
  const now = Date.now();
  const windowMs = envVariables.SERVER.SENTRY_JOB_FAILURE_THROTTLE_MS;
  const lastReportedAt = jobFailureLastReportedAt.get(fingerprint);
  if (lastReportedAt !== undefined && now - lastReportedAt < windowMs) return false;

  if (jobFailureLastReportedAt.size >= MAX_THROTTLE_ENTRIES) {
    for (const [key, reportedAt] of jobFailureLastReportedAt) {
      if (now - reportedAt >= windowMs) jobFailureLastReportedAt.delete(key);
    }
    // Still full: forget only the oldest reports (a Map keeps insertion order), so the rest
    // stay throttled instead of all reporting to Sentry again at once
    for (const key of jobFailureLastReportedAt.keys()) {
      if (jobFailureLastReportedAt.size < MAX_THROTTLE_ENTRIES) break;
      jobFailureLastReportedAt.delete(key);
    }
  }
  // Re-insert so the order follows the latest report
  jobFailureLastReportedAt.delete(fingerprint);
  jobFailureLastReportedAt.set(fingerprint, now);
  return true;
};

const reportPermanentJobFailure = (queueName: string, job: Queue.Job, err: Error): void => {
  const fingerprint = ['queue-job-failed', queueName, job.name, err.message];
  if (!shouldReportNow(fingerprint.join('|'))) return;

  Sentry.withScope((scope) => {
    scope.setFingerprint(fingerprint);
    scope.setTags({
      queue: queueName,
      jobName: job.name,
      jobId: String(job.id),
      attemptsMade: String(job.attemptsMade),
    });
    scope.setContext('job', { data: job.data });
    Sentry.captureException(err);
  });
};

let sharedDLQ: Queue.Queue | null = null;

const getSharedDLQ = (): Queue.Queue => {
  if (!sharedDLQ) {
    sharedDLQ = new Queue('dead-letter-queue', DEFAULT_QUEUE_OPTIONS);
  }
  return sharedDLQ;
};

/**
 * Removes dead-letter entries older than `olderThanMs`. Nothing processes the DLQ, so entries
 * sit in `wait` until removed; full failure history lives in Sentry and the S3 error archive.
 */
export const cleanSharedDLQ = async (olderThanMs: number): Promise<number> => {
  const dlq = getSharedDLQ();
  const removedWaiting = await dlq.clean(olderThanMs, 'wait');
  const removedFailed = await dlq.clean(olderThanMs, 'failed');
  return removedWaiting.length + removedFailed.length;
};

export const closeSharedDLQ = async (): Promise<void> => {
  if (sharedDLQ) {
    sharedDLQ.removeAllListeners();
    await sharedDLQ.close();
    sharedDLQ = null;
  }
};

/**
 * Initialize Bull Board server adapter for lazy-loaded queues
 * Must be called before app.routes() to ensure adapter exists
 */
export const initBullBoardAdapter = (): void => {
  if (!serverAdapter) {
    serverAdapter = new ExpressAdapter();
    serverAdapter.setBasePath(envVariables.BULL_BOARD.BASE_PATH);
    createBullBoard({
      serverAdapter,
      queues: bullMQAdapters,
    });
  }
};

export class BaseQueue<T extends JobData = JobData> {
  protected log: Logger;
  protected dlq: Queue.Queue;
  protected queue: Queue.Queue;

  constructor({
    queueName,
    limiter,
  }: {
    queueName: string;
    limiter?: BullQueueOptions['limiter'];
  }) {
    this.log = createLogger(queueName);
    const queueOptions: BullQueueOptions = { ...DEFAULT_QUEUE_OPTIONS, limiter };

    this.queue = new Queue(queueName, queueOptions);
    this.dlq = getSharedDLQ();

    // Only register with Bull Board in API process (not worker)
    // Worker queues don't need UI - they just process jobs
    // This prevents stale connection errors when worker restarts
    const shouldAddToBullBoard =
      (envVariables.SERVER.ENV === 'development' || process.env.ENABLE_BULL_BOARD === 'true') &&
      process.env.PROCESS_TYPE !== 'worker';

    if (shouldAddToBullBoard) {
      this.addQueueToBullBoard(this.queue, this.dlq);
    }

    this.initializeQueueEvents();
  }

  protected initializeQueueEvents(): void {
    // Wait for Redis connection before attempting auto-resume
    this.queue.once('ready', () => {
      this.autoResumeQueue();
    });

    this.queue.on('active', (job) => {
      this.log.info(
        { jobId: job.id, jobName: job.name, processType: process.env.PROCESS_TYPE },
        `Job ${job.id} (${job.name}) is now active in ${this.queue.name} [${process.env.PROCESS_TYPE}]`
      );
    });

    this.queue.on('completed', (job, result) => {
      const processingTime = job.finishedOn ? job.finishedOn - job.processedOn! : 'N/A';
      this.log.info(
        { jobId: job.id, jobName: job.name, processingTimeMs: processingTime, result: result },
        `Job ${job.id} (${job.name}) completed successfully.`
      );
    });

    this.queue.on('failed', async (job, err) => {
      this.log.error(
        { jobId: job.id, jobName: job.name, attemptsMade: job.attemptsMade, error: err },
        `Job ${job.id} (${job.name}) failed after ${job.attemptsMade} attempts: ${err.message}`
      );

      if (job.attemptsMade >= (job.opts.attempts ?? DEFAULT_JOB_OPTIONS.attempts ?? 3)) {
        this.log.warn(
          { jobId: job.id, jobName: job.name },
          `Job ${job.id} reached max attempts. Moving to DLQ: ${this.dlq.name}`
        );
        reportPermanentJobFailure(this.queue.name, job, err);
        try {
          await this.onJobFailedPermanently(job, err);
        } catch (hookError: any) {
          this.log.error(
            { jobId: job.id, error: hookError },
            `Permanent-failure hook for job ${job.id} failed: ${hookError.message}`
          );
        }
        try {
          await this.dlq.add(
            job.name,
            {
              originalJobId: job.id,
              originalQueue: this.queue.name,
              // Job data holds no file bytes (CSV jobs carry only an S3 key), so it's kept as-is
              data: job.data,
              failedReason: err.message,
              failedStack: err.stack,
              failedTimestamp: new Date().toISOString(),
              attemptsMade: job.attemptsMade,
            },
            { removeOnComplete: true, removeOnFail: true }
          );
        } catch (dlqError: any) {
          this.log.error(
            { jobId: job.id, dlqName: this.dlq.name, error: dlqError },
            `Failed to move job ${job.id} to DLQ: ${dlqError.message}`
          );
        }
      }
    });

    this.queue.on('error', async (error) => {
      // Command timeouts are common in dev (idle queues, Redis polling intervals)
      // Only log at debug unless the connection is actually broken
      if (error.message?.includes('Command timed out')) {
        try {
          const client = await this.queue.client;
          if (client.status !== 'ready') {
            this.log.warn(`${this.queue.name} connection lost after timeout, reconnecting...`);
            await client.connect();
            this.log.info(`Reconnected ${this.queue.name} successfully`);
          } else {
            this.log.debug(`${this.queue.name} transient timeout (connection healthy)`);
          }
        } catch (reconnectError) {
          this.log.error({ error: reconnectError }, `Failed to reconnect ${this.queue.name}`);
        }
        return;
      }

      this.log.error({ error }, `Queue ${this.queue.name} encountered an error: ${error.message}`);
    });

    this.queue.on('stalled', (job) => {
      // Bull handles stalled jobs internally (re-queues up to maxStalledCount).
      // Do NOT call moveToFailed() here — it bypasses Bull's retry mechanism.
      this.log.warn(
        { jobId: job.id, jobName: job.name },
        `Job ${job.id} (${job.name}) stalled in ${this.queue.name}. Bull will retry automatically.`
      );
    });

    // Check if queue is paused and resume immediately
    // This handles race condition where 'ready' event fired before listener attached
    this.autoResumeQueue();
  }

  addQueueToBullBoard(queue: Queue.Queue, dlq?: Queue.Queue): void {
    if (!serverAdapter) {
      serverAdapter = new ExpressAdapter();
      serverAdapter.setBasePath(envVariables.BULL_BOARD.BASE_PATH);
    }

    let adaptersToAdd: Queue.Queue[] = [queue];
    if (dlq && dlq !== queue) {
      adaptersToAdd.push(dlq);
    }

    const existingQueueNames = bullMQAdapters.map((adapter) => (adapter as any).queue?.name);

    adaptersToAdd = adaptersToAdd.filter((q) => !existingQueueNames.includes(q.name));
    adaptersToAdd.forEach((q) => {
      bullMQAdapters.push(new BullAdapter(q));
    });

    createBullBoard({
      serverAdapter,
      queues: bullMQAdapters,
    });
  }

  /**
   * Add a job to the queue with type safety
   */
  /**
   * Runs once a job has failed for good (no retries left), whatever the cause: a thrown error,
   * a timeout, or a stalled/crashed worker. Queues override it to tell the user.
   */
  protected async onJobFailedPermanently(_job: Queue.Job<T>, _error: Error): Promise<void> {}

  async addJobToQueue(name: string, data: T, options?: BullJobOptions): Promise<Queue.Job<T>> {
    try {
      // Callers' own options still get the default retention, otherwise Bull keeps every
      // finished job in Redis forever. Delay and attempts stay exactly as the caller set them.
      const jobOptions = options
        ? {
            removeOnComplete: DEFAULT_JOB_OPTIONS.removeOnComplete,
            removeOnFail: DEFAULT_JOB_OPTIONS.removeOnFail,
            ...options,
          }
        : DEFAULT_JOB_OPTIONS;
      return await this.queue.add(name, data, jobOptions);
    } catch (error) {
      this.log.error(
        { jobName: name, queueName: this.queue.name, error: error },
        `Failed to add job '${name}' to queue: ${error.message}`
      );
      throw error;
    }
  }

  /**
   * Process named jobs in the queue
   */
  processQueueJobs(
    name: string,
    concurrency = 5,
    callback: (job: Queue.Job<T>) => Promise<any>
  ): void {
    if (process.env.PROCESS_TYPE !== 'worker') {
      this.log.debug(
        `Queue processing for ${this.queue.name} is disabled (PROCESS_TYPE='${process.env.PROCESS_TYPE}').`
      );
      return;
    }
    this.log.debug(`Registering processor for job '${name}' on queue '${this.queue.name}'`);
    this.queue.process(name, concurrency, callback);
  }

  /**
   * Register a wildcard ('*') processor that handles ALL named jobs in the queue.
   *
   * Bull's job dispatch (queue.js line 1203):
   *   const handler = this.handlers[job.name] || this.handlers['*'];
   *
   * Registering with name '*' means every named job that has no specific handler
   * falls back to this one. Using queue.process(concurrency, cb) WITHOUT a name
   * registers as handlers['__default__'] — which is NOT the wildcard fallback —
   * so named jobs would fail with "Missing process handler".
   *
   * Use this instead of multiple processQueueJobs() calls on the same queue —
   * Bull's named-processor routing can be unreliable when multiple named
   * processors share one bclient.
   */
  processAllQueueJobs(concurrency = 5, callback: (job: Queue.Job<T>) => Promise<any>): void {
    if (process.env.PROCESS_TYPE !== 'worker') {
      this.log.debug(
        `Queue processing for ${this.queue.name} is disabled (PROCESS_TYPE='${process.env.PROCESS_TYPE}').`
      );
      return;
    }
    this.log.debug(
      `Registering wildcard processor (concurrency=${concurrency}) on queue '${this.queue.name}'`
    );
    this.queue.process('*', concurrency, callback);
  }

  /**
   * Gracefully shut down the queue
   */
  async shutdown(): Promise<void> {
    try {
      this.log.info(`Shutting down queue ${this.queue.name}...`);

      // Pause queue to prevent new jobs
      await this.queue.pause();

      // Wait for active jobs to complete (with timeout)
      const maxWaitTime = 10000; // 10 seconds
      const startTime = Date.now();

      while (Date.now() - startTime < maxWaitTime) {
        const activeJobs = await this.queue.getActive();
        if (activeJobs.length === 0) {
          break;
        }
        this.log.info(`Waiting for ${activeJobs.length} active jobs to complete...`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }

      // Resume before closing so the paused flag is cleared in Redis.
      // Without this, the flag persists after the process exits and causes
      // queues to appear paused on the next deployment.
      await this.queue.resume();

      this.queue.removeAllListeners();
      await this.queue.close();
      // Shared DLQ is closed separately via closeSharedDLQ()
      this.log.info(`Queue ${this.queue.name} shutdown complete`);
    } catch (error) {
      this.log.error(`Error shutting down queue ${this.queue.name}:`, error);
    }
  }

  /**
   * Get queue statistics
   */
  async getJobCounts(): Promise<Queue.JobCounts> {
    return this.queue.getJobCounts();
  }

  /**
   * Empty the queue
   */
  async clearQueue(): Promise<void> {
    return this.queue.empty();
  }

  /**
   * Pause the queue
   */
  async pauseQueue(): Promise<void> {
    return this.queue.pause();
  }

  /**
   * Resume the queue
   */
  async resumeQueue(): Promise<void> {
    return this.queue.resume();
  }

  private async autoResumeQueue(): Promise<void> {
    try {
      const isPaused = await this.queue.isPaused();

      if (isPaused) {
        await this.queue.resume();
        this.log.info(`⚠️ Resumed previously paused queue: ${this.queue.name}`);
      }
    } catch (error) {
      this.log.warn({ error }, `Failed to auto-resume queue ${this.queue.name}: ${error.message}`);
    }
  }

  /**
   * Get a job by ID
   */
  async getJob(jobId: string | number): Promise<Queue.Job<T> | null> {
    return this.queue.getJob(jobId);
  }
  /**
   * Get the status of a job
   * @param jobId
   * @returns { exists: boolean; id: string; state: string; progress: number; data: T; result: any; completedOn: Date | undefined; failedReason: string | undefined }
   */
  async getJobStatus(jobId: string) {
    const job = await this.getJob(jobId);
    if (!job) {
      return { exists: false };
    }

    return {
      exists: true,
      id: job.id,
      state: await job.getState(),
      progress: job.progress(),
      data: job.data,
      result: job.returnvalue,
      completedOn: job.finishedOn ? new Date(job.finishedOn) : undefined,
      failedReason: job.failedReason,
    };
  }
}
