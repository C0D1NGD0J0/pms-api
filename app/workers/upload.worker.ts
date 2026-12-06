import { Job } from 'bull';
import Logger from 'bunyan';
import * as Sentry from '@sentry/node';
import { createLogger } from '@utils/index';
import { ClamScannerService } from '@shared/config';
import { EventEmitterService } from '@services/index';
import type { MediaScanJobData } from '@queues/upload.queue';
import { DiskStorage, S3Service } from '@services/fileUpload';
import { UploadJobData, EventTypes } from '@interfaces/index';

interface IConstructor {
  emitterService: EventEmitterService;
  clamScanner?: ClamScannerService;
  s3Service: S3Service;
}

export class UploadWorker {
  private readonly awsS3Service: S3Service;
  private readonly emitterService: EventEmitterService;
  private diskStorage: DiskStorage;
  private log: Logger;

  // Read on first scan, not at construction: Awilix resolves injected deps lazily, so the API
  // process (which builds this worker for its queue) never connects to ClamAV
  private readonly getClamScanner: () => ClamScannerService;

  constructor(deps: IConstructor) {
    this.log = createLogger('FileUploadWorker');
    this.awsS3Service = deps.s3Service;
    this.emitterService = deps.emitterService;
    this.getClamScanner = () => deps.clamScanner!;
  }

  uploadAsset = async (job: Job): Promise<void> => {
    const { results: result, resource } = job.data as UploadJobData;
    if (!result || result.length === 0) {
      this.log.error('No upload results to persist');
      return Promise.reject(new Error('No upload results to persist'));
    }

    if (!resource.resourceName || !resource.resourceId) {
      this.log.error('resource details are missing');
      return Promise.reject(new Error('Invalid resource details'));
    }

    try {
      // Only generated files (lease and invoice PDFs) are queued here: they
      // are already in S3, and this job saves the result and tells the client. User uploads
      // are saved during their own request (MediaUploadService.uploadRequestFiles).
      job.progress(20);
      this.log.info(`Persisting ${result.length} generated file(s)`, {
        resourceName: resource.resourceName,
        resourceId: resource.resourceId,
      });

      // Lease and invoice PDFs are saved by their UPLOAD_COMPLETED listeners (LeasePdfService,
      // InvoiceService), which then refresh caches and broadcast to the client.
      this.emitterService.emit(EventTypes.UPLOAD_COMPLETED, {
        results: result,
        actorId: resource.actorId,
        resourceType: resource.resourceType || 'document',
        resourceName: resource.resourceName,
        resourceId: resource.resourceId,
        fieldName: resource.fieldName,
      });

      job.progress(100);
      this.log.info('Generated file persisted successfully');
    } catch (error: any) {
      this.log.error(
        {
          resourceName: resource.resourceName,
          resourceId: resource.resourceId,
          error: error.stack,
        },
        `Error uploading documents: ${error.message}`
      );

      this.emitterService.emit(EventTypes.UPLOAD_FAILED, {
        error: {
          message: error.message,
          code: error.code,
          stack: error.stack,
        },
        resourceType: resource.resourceType || 'document',
        resourceName: resource.resourceName,
        resourceId: resource.resourceId,
      });

      return Promise.reject(new Error(error.message));
    }
  };

  /**
   * Scans each uploaded file straight from S3. An infected file is deleted at once, so its link
   * stops working. If the scanner can't be reached this throws and Bull retries the job.
   */
  scanAsset = async (job: Job<MediaScanJobData>): Promise<void> => {
    const { keys, resourceName, resourceId, uploadedBy } = job.data;
    const clamScanner = this.getClamScanner();

    for (const key of keys) {
      const { isInfected, viruses } = await clamScanner.scanStream(
        await this.awsS3Service.getObjectStream(key)
      );
      if (!isInfected) continue;

      await this.awsS3Service.deleteFile(key);
      this.log.error(
        { key, viruses, resourceName, resourceId, uploadedBy },
        'Infected upload deleted from S3'
      );
      Sentry.captureMessage('Infected upload deleted from S3', {
        level: 'warning',
        extra: { key, viruses, resourceName, resourceId, uploadedBy },
      });
    }
  };

  deleteAsset = async (job: Job): Promise<void> => {
    const { data: s3Keys } = job.data as { data?: string[] };

    if (!s3Keys?.length) {
      this.log.error('No remote data-asset to delete.');
      return Promise.reject(new Error('No remote data-asset to delete.'));
    }

    this.log.info({ count: s3Keys.length }, 'Deleting remote assets');
    const deleted = await this.awsS3Service.deleteFiles(s3Keys);
    if (!deleted) {
      this.log.error({ s3Keys }, 'Remote asset deletion failed');
      return Promise.reject(new Error('Remote asset deletion failed'));
    }

    this.log.info({ count: s3Keys.length }, 'Remote assets deleted successfully');
  };
}
