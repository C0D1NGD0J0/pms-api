import { Job } from 'bull';
import Logger from 'bunyan';
import * as Sentry from '@sentry/node';
import { createLogger } from '@utils/index';
import { RedisService } from '@database/redis-setup';
import { CRON_HEARTBEAT_KEY } from '@utils/constants';
import { CronService } from '@services/cron/cron.service';

interface IConstructor {
  redisService: RedisService;
  cronService: CronService;
}

interface CronJobData {
  jobName: string;
  service: string;
}

export class CronWorker {
  private log: Logger;
  private cronService: CronService;
  private redisService: RedisService;

  // In-process guard: prevents the same job from running concurrently if the cron
  // interval is shorter than the job's execution time. Bull's lock mechanism covers
  // concurrent execution across multiple worker processes; this covers the same process.
  // Phase 2: replace with a Redis SETNX-based distributed lock for multi-process safety.
  private activeJobs: Set<string> = new Set();

  constructor({ cronService, redisService }: IConstructor) {
    this.log = createLogger('CronWorker');
    this.cronService = cronService;
    this.redisService = redisService;
  }

  /**
   * Execute a cron job
   * NOTE: This runs in WORKER process only
   */
  executeCronJob = async (job: Job<CronJobData>) => {
    const { jobName, service } = job.data;

    if (this.activeJobs.has(jobName)) {
      this.log.warn(
        { jobName, service },
        'CronWorker: job already running — skipping overlapping execution'
      );
      return { success: true, skipped: true, reason: 'already_running' };
    }

    this.activeJobs.add(jobName);
    const startTime = Date.now();

    const handler = this.cronService.getJobHandler(jobName);
    if (!handler) {
      this.activeJobs.delete(jobName);
      this.log.warn(
        { jobName, service },
        'CronWorker: no handler registered yet — skipping (will retry on next schedule)'
      );
      return { success: false, skipped: true, reason: 'handler_not_ready' };
    }

    try {
      await this.runHandler(jobName, handler);
      await this.recordHeartbeat();
      const duration = Date.now() - startTime;
      this.log.info(
        `✓ Cron job completed: ${jobName} - Duration: (${duration}ms) - Service: ${service}`
      );
      return { success: true, duration };
    } catch (error: any) {
      const duration = Date.now() - startTime;
      this.log.error(`✗ Cron job failed: ${jobName} (${duration}ms)`, {
        error: error.message,
        stack: error.stack,
      });
      throw error;
    } finally {
      this.activeJobs.delete(jobName);
    }
  };

  /** Lets /healthcheck/worker tell that cron is still running. Never fails the job itself. */
  private async recordHeartbeat(): Promise<void> {
    try {
      await this.redisService.client.SET(CRON_HEARTBEAT_KEY, String(Date.now()));
    } catch (error: any) {
      this.log.warn({ error: error.message }, 'CronWorker: could not record heartbeat');
    }
  }

  /** Monitored jobs send Sentry check-ins, so a missed or stuck run raises an alert. */
  private runHandler(jobName: string, handler: () => Promise<void>): Promise<void> {
    const cronJob = this.cronService.getCronJob(jobName);
    if (!cronJob?.sentryMonitor) return handler();

    return Sentry.withMonitor(jobName, handler, {
      schedule: { type: 'crontab', value: cronJob.schedule },
      timezone: cronJob.timezone || 'UTC',
      checkinMargin: 30, // minutes late before a run counts as missed
      maxRuntime: Math.ceil((cronJob.timeout || 300000) / 60000), // minutes
    });
  }
}
