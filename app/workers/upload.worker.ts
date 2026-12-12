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
  clamScanner: ClamScannerService;
  [daoOrService: string]: any;
  s3Service: S3Service;
}

/** The query path for a file's key: every all-positional `.$[]` is dropped (rooms.$[].media → rooms.media.key). */
export const fileKeyQueryPath = (path: string): string => `${path.replace(/\.\$\[\]/g, '')}.key`;

type FileUpdater = { updateMany(filter: object, update: object): Promise<unknown> };

/**
 * Where each upload's resource keeps its file references, so an infected file can be removed
 * from its record as well as from S3. `arrays` hold lists of files, `singles` one file each.
 * Keys are unique per upload, so matching on the key alone is enough.
 */
const FILE_REFERENCES: Record<string, { dao: string; arrays?: string[]; singles?: string[] }> = {
  expense: { dao: 'expenseDAO', singles: ['receipt'] },
  facility: { dao: 'facilityLedgerDAO', singles: ['meterReading.photo'] },
  payment: { dao: 'paymentDAO', singles: ['receipt'] },
  profile: { dao: 'profileDAO', singles: ['personalInfo.avatar'] },
  'property-unit': { dao: 'propertyUnitDAO', arrays: ['media.photos'] },
  property: { dao: 'propertyDAO', arrays: ['documents', 'images'] },
  lease: { dao: 'leaseDAO', arrays: ['leaseDocuments'] },
  maintenance: { dao: 'maintenanceRequestDAO', arrays: ['media'] },
  inspection: { dao: 'inspectionDAO', arrays: ['media', 'rooms.$[].media'] },
};

export class UploadWorker {
  private readonly awsS3Service: S3Service;
  private readonly emitterService: EventEmitterService;
  private diskStorage: DiskStorage;
  private log: Logger;

  // Read on first scan, not at construction: Awilix resolves injected deps lazily, so the API
  // process (which builds this worker for its queue) never connects to ClamAV
  private readonly getClamScanner: () => ClamScannerService;
  // Same lazy reads for the DAOs that hold file references
  private readonly deps: IConstructor;

  constructor(deps: IConstructor) {
    this.log = createLogger('FileUploadWorker');
    this.awsS3Service = deps.s3Service;
    this.emitterService = deps.emitterService;
    this.getClamScanner = () => deps.clamScanner;
    this.deps = deps;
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
   * Scans each uploaded file straight from S3. An infected file is removed from its record and
   * its asset entry first, then deleted from S3 — in that order, so a retry after a failure
   * still finds the file and finishes the cleanup. If the scanner can't be reached this throws
   * and Bull retries the job.
   */
  scanAsset = async (job: Job<MediaScanJobData>): Promise<void> => {
    const { keys, resourceName, resourceId, uploadedBy } = job.data;
    const clamScanner = this.getClamScanner();

    for (const key of keys) {
      const { isInfected, viruses } = await clamScanner.scanStream(
        await this.awsS3Service.getObjectStream(key)
      );
      if (!isInfected) continue;

      await this.removeFileReferences(resourceName, key);
      await this.deps.assetService.deleteAssetsByS3Keys([key]);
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

  /** Pulls the file out of its record (or clears a single-file field) so no broken link is left. */
  private async removeFileReferences(resourceName: string, key: string): Promise<void> {
    const references = FILE_REFERENCES[resourceName];
    if (!references) {
      this.log.warn({ resourceName, key }, 'No file reference map for this resource');
      return;
    }

    const dao = this.deps[references.dao] as FileUpdater;
    for (const path of references.arrays ?? []) {
      const keyPath = fileKeyQueryPath(path);
      await dao.updateMany({ [keyPath]: key }, { $pull: { [path]: { key } } });
    }
    for (const path of references.singles ?? []) {
      await dao.updateMany({ [`${path}.key`]: key }, { $unset: { [path]: 1 } });
    }
  }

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
