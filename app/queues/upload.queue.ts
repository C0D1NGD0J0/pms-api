import { UploadWorker } from '@workers/index';
import { UploadJobData } from '@interfaces/index';
import { QUEUE_NAMES, JOB_NAME } from '@utils/index';

import { BaseQueue } from './base.queue';

export interface MediaScanJobData {
  resourceName: string;
  uploadedBy?: string;
  resourceId: string;
  keys: string[];
}

export class UploadQueue extends BaseQueue {
  constructor({ uploadWorker }: { uploadWorker: UploadWorker }) {
    super({ queueName: QUEUE_NAMES.MEDIA_QUEUE });
    // Single catch-all processor dispatches by job name.
    // Using two separate named processors on one queue caused Bull's shared
    // blocking client to stall jobs without ever invoking the callback.
    this.processAllQueueJobs(2, async (job) => {
      if (job.name === JOB_NAME.MEDIA_UPLOAD_JOB) {
        return uploadWorker.uploadAsset(job);
      }
      if (job.name === JOB_NAME.MEDIA_REMOVAL_JOB) {
        return uploadWorker.deleteAsset(job);
      }
      if (job.name === JOB_NAME.MEDIA_SCAN_JOB) {
        return uploadWorker.scanAsset(job);
      }
      this.log.warn(`[mediaQueue] Unknown job name: ${job.name}`);
    });
  }

  addToUploadQueue(qname: string, data: UploadJobData): void {
    this.addJobToQueue(qname, data, {
      timeout: 120000,
      attempts: 2,
      backoff: { type: 'fixed', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    });
  }

  addToRemovalQueue(qname: string, data: any): void {
    this.addJobToQueue(qname, data, {
      timeout: 60000,
      attempts: 2,
      backoff: { type: 'fixed', delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    });
  }

  /**
   * Virus-scans uploaded files in S3. If the scanner is down the job retries 5 more times with
   * backoff (1, 2, 4, 8, 16 min — about 31 min in all), then lands in the DLQ with the other
   * permanent failures, so a file is never treated as clean without a scan.
   */
  addToScanQueue(data: MediaScanJobData) {
    return this.addJobToQueue(JOB_NAME.MEDIA_SCAN_JOB, data, {
      timeout: 5 * 60 * 1000,
      attempts: 6,
      backoff: { type: 'exponential', delay: 60 * 1000 },
    });
  }
}
