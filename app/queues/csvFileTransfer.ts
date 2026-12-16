import os from 'os';
import fs from 'fs';
import path from 'path';
import { Job } from 'bull';
import { container } from '@di/setup';
import { S3_PREFIXES } from '@utils/index';
import { CsvJobData } from '@interfaces/index';
import { S3Service } from '@services/fileUpload/awsS3';
import { ClamScannerService, envVariables } from '@shared/config';

/**
 * CSV jobs are added by the API and processed by the worker, which run as separate services
 * with separate disks. The API uploads the CSV to S3 under `csv-imports/` and puts only the key
 * in the job; the worker downloads it to a temp file before the handler runs, so worker code
 * keeps reading `csvFilePath`. The worker deletes the S3 copy when the job ends, pass or fail.
 * An S3 lifecycle rule on the `csv-imports/` prefix removes anything a crashed job left behind.
 */
const getS3Service = () => container.resolve<S3Service>('s3Service');

/** API side: uploads the CSV to S3, removes the local copy and adds the S3 key to the job. */
export const attachCsvToJob = async (data: CsvJobData): Promise<CsvJobData> => {
  const buffer = await fs.promises.readFile(data.csvFilePath);
  const safeName = path.basename(data.csvFilePath).replace(/[^a-zA-Z0-9._-]/g, '_');
  const csvS3Key = `${S3_PREFIXES.CSV_IMPORTS}/${data.clientInfo?.cuid ?? 'unknown'}/${Date.now()}_${safeName}`;

  await getS3Service().uploadBuffer(buffer, csvS3Key, 'text/csv');
  await fs.promises.unlink(data.csvFilePath).catch(() => undefined);
  return { ...data, csvS3Key };
};

/** Worker side: wraps a CSV job handler so it reads a temp copy of the CSV stored in S3. */
export const withCsvFile =
  (handler: (job: Job<CsvJobData>) => Promise<any>) =>
  async (job: Job<CsvJobData>): Promise<any> => {
    const { csvS3Key } = job.data;
    if (!csvS3Key) return handler(job);

    const s3Service = getS3Service();
    const localPath = path.join(
      os.tmpdir(),
      `csv_${job.id}_${path.basename(job.data.csvFilePath)}`
    );

    try {
      // Bytes are copied as-is, so non-UTF-8 exports (e.g. Excel's Windows-1252) survive
      await fs.promises.writeFile(localPath, await s3Service.getFileBuffer(csvS3Key));
      job.data.csvFilePath = localPath;

      // The upload request no longer waits on a scan, so the worker scans before processing.
      // An unreachable scanner throws, which fails the job rather than importing unscanned rows.
      if (envVariables.CLAMAV.ENABLED) {
        const clamScanner = container.resolve<ClamScannerService>('clamScanner');
        const { isInfected } = await clamScanner.scanFile(localPath);
        if (isInfected) throw new Error('The uploaded CSV failed the virus scan');
      }
      return await handler(job);
    } finally {
      await fs.promises.unlink(localPath).catch(() => undefined);
      await s3Service.deleteFile(csvS3Key).catch(() => undefined);
    }
  };
