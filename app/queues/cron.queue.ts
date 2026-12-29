import { Job } from 'bull';
import { container } from '@di/setup';
import { envVariables } from '@shared/config';
import { MailType } from '@interfaces/utils.interface';
import { PLATFORM_ALERT_EMAIL, QUEUE_NAMES } from '@utils/constants';

import type { EmailQueue } from './email.queue';
import { shouldReportToSentry, BaseQueue } from './base.queue';

export class CronQueue extends BaseQueue {
  constructor() {
    super({ queueName: QUEUE_NAMES.CRON_QUEUE });

    // process all cron jobs with a single worker
    // lazy load: gets cronWorker only when processing starts
    this.processQueueJobs('*', 1, async (job) => {
      const cronWorker = container.resolve('cronWorker');
      return cronWorker.executeCronJob(job);
    });
  }

  /**
   * Emails our inbox when a cron job fails for good, at most once per job per throttle window
   * (a day by default) so a broken hourly job doesn't send an email every hour.
   */
  protected async onJobFailedPermanently(job: Job, error: Error): Promise<void> {
    const jobName: string = job.data?.jobName || job.name;
    if (!shouldReportToSentry(`cron-alert|${jobName}`)) return;

    const emailQueue = container.resolve<EmailQueue>(QUEUE_NAMES.EMAIL_QUEUE);
    await emailQueue.addToEmailQueue(MailType.CRON_JOB_FAILED, {
      to: PLATFORM_ALERT_EMAIL,
      subject: `[Cron failed] ${jobName}`,
      emailType: MailType.CRON_JOB_FAILED,
      data: {
        jobName,
        errorMessage: error.message,
        attemptsMade: job.attemptsMade,
        failedAt: new Date().toISOString(),
        environment: envVariables.SERVER.ENV,
      },
    });
  }

  /**
   * Get repeatable jobs
   * for getting next execution times
   */
  async getRepeatableJobs() {
    return this.queue.getRepeatableJobs();
  }

  /**
   * Remove every repeatable schedule whose full key isn't one we expect: jobs that were
   * deleted or disabled, and jobs whose cron or timezone changed (the old schedule would
   * otherwise keep firing next to the new one). Safe to call on every restart.
   *
   * Keys are compared whole and parsed from the right. Bull's own parsing splits on ':', which
   * breaks for our jobId ('cron:<name>') and for names like 'dsar:enforce-data-retention' —
   * it would report the wrong name, cron and timezone for those.
   */
  async removeStaleRepeatJobs(expectedKeys: Set<string>): Promise<void> {
    try {
      const repeatableJobs = await this.queue.getRepeatableJobs();
      // Runs right after every job was scheduled, so some expected keys must be present. If none
      // are, Bull's key format has changed (e.g. after an upgrade) and every schedule would look
      // stale — remove nothing rather than wipe all cron jobs.
      const anyExpectedKeyFound = repeatableJobs.some((job) => expectedKeys.has(job.key));
      if (expectedKeys.size > 0 && !anyExpectedKeyFound) {
        this.log.error(
          { expectedSample: [...expectedKeys][0], foundSample: repeatableJobs[0]?.key },
          'CronQueue: no repeat key matches the expected format — skipped stale job cleanup'
        );
        return;
      }

      for (const job of repeatableJobs) {
        if (expectedKeys.has(job.key)) continue;

        this.log.info({ jobKey: job.key }, 'CronQueue: removing stale repeat job');
        const parts = job.key.split(':');
        const cron = parts.pop();
        const tz = parts.pop() || undefined;
        const endDate = parts.pop() || undefined;
        // What's left is "<name>:cron:<name>" for jobs scheduled by CronService
        const ours = parts.join(':').match(/^(.+):cron:\1$/);

        if (ours && cron) {
          // removeRepeatable also deletes the already-queued next run
          await this.queue.removeRepeatable(ours[1], {
            cron,
            tz,
            endDate: endDate ? Number(endDate) : undefined,
            jobId: `cron:${ours[1]}`,
          });
        } else {
          await this.queue.removeRepeatableByKey(job.key);
        }
      }
    } catch (error) {
      this.log.error({ error }, 'CronQueue: failed to remove stale repeat jobs');
    }
  }
}
