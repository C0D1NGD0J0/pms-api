import os from 'os';
import fs from 'fs';
import path from 'path';

// In-memory stand-in for S3, so the API → S3 → worker round trip can be checked end to end
const s3Objects = new Map<string, Buffer>();
const mockS3Service = {
  uploadBuffer: jest.fn(async (buffer: Buffer, key: string) => {
    s3Objects.set(key, buffer);
    return { url: `https://s3/${key}`, key };
  }),
  getFileBuffer: jest.fn(async (key: string) => s3Objects.get(key)!),
  deleteFile: jest.fn(async (key: string) => s3Objects.delete(key)),
};
const mockClamScanner = { scanFile: jest.fn(async () => ({ isInfected: false, viruses: [] })) };
jest.mock('@di/setup', () => ({
  container: {
    resolve: (name: string) => (name === 'clamScanner' ? mockClamScanner : mockS3Service),
  },
}));
jest.mock('@shared/config', () => ({
  ...jest.requireActual('@shared/config'),
  envVariables: { ...jest.requireActual('@shared/config').envVariables, CLAMAV: { ENABLED: true } },
}));

import { attachCsvToJob, withCsvFile } from '@queues/csvFileTransfer';

const CSV = 'name,email\nJane,jane@example.com\n';

const writeTempCsv = (contents: string | Buffer) => {
  const localPath = path.join(os.tmpdir(), `upload_${Date.now()}_${Math.random()}.csv`);
  fs.writeFileSync(localPath, contents);
  return localPath;
};

beforeEach(() => {
  s3Objects.clear();
  jest.clearAllMocks();
});

describe('attachCsvToJob (API side)', () => {
  it('uploads the CSV under csv-imports/<cuid>/, removes the local copy and keeps only the key', async () => {
    const localPath = writeTempCsv(CSV);

    const data = await attachCsvToJob({
      csvFilePath: localPath,
      userId: 'u1',
      clientInfo: { cuid: 'C1' },
    } as any);

    expect(data.csvS3Key).toMatch(/^csv-imports\/C1\/\d+_upload_/);
    expect(s3Objects.get(data.csvS3Key!)!.toString()).toBe(CSV);
    expect(fs.existsSync(localPath)).toBe(false);
    expect(data).not.toHaveProperty('csvContentBase64');
  });
});

describe('withCsvFile (worker side)', () => {
  it('gives the handler a temp copy, then deletes the temp file and the S3 object', async () => {
    const data = await attachCsvToJob({
      csvFilePath: writeTempCsv(CSV),
      clientInfo: { cuid: 'C1' },
    } as any);
    let seenPath = '';
    let seenContents = '';
    const handler = jest.fn(async (job: any) => {
      seenPath = job.data.csvFilePath;
      seenContents = fs.readFileSync(seenPath, 'utf8');
      return 'done';
    });

    const result = await withCsvFile(handler)({ id: 42, data } as any);

    expect(result).toBe('done');
    expect(seenContents).toBe(CSV);
    expect(fs.existsSync(seenPath)).toBe(false);
    expect(s3Objects.has(data.csvS3Key!)).toBe(false);
  });

  it('cleans up the temp file and the S3 object even when the handler fails', async () => {
    const data = await attachCsvToJob({
      csvFilePath: writeTempCsv(CSV),
      clientInfo: { cuid: 'C1' },
    } as any);
    let seenPath = '';
    const handler = jest.fn(async (job: any) => {
      seenPath = job.data.csvFilePath;
      throw new Error('boom');
    });

    await expect(withCsvFile(handler)({ id: 43, data } as any)).rejects.toThrow('boom');

    expect(fs.existsSync(seenPath)).toBe(false);
    expect(s3Objects.has(data.csvS3Key!)).toBe(false);
  });

  it('keeps non-UTF-8 bytes intact (e.g. Windows-1252 exports from Excel)', async () => {
    const latin1 = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0a]); // "Café\n" in Windows-1252
    const data = await attachCsvToJob({
      csvFilePath: writeTempCsv(latin1),
      clientInfo: { cuid: 'C1' },
    } as any);
    let seenBytes: Buffer = Buffer.alloc(0);

    await withCsvFile(async (job: any) => {
      seenBytes = fs.readFileSync(job.data.csvFilePath);
    })({ id: 44, data } as any);

    expect(seenBytes).toEqual(latin1);
  });

  it('fails the job without running the handler when the CSV is infected', async () => {
    const data = await attachCsvToJob({
      csvFilePath: writeTempCsv(CSV),
      clientInfo: { cuid: 'C1' },
    } as any);
    mockClamScanner.scanFile.mockResolvedValueOnce({ isInfected: true, viruses: ['Eicar'] } as any);
    const handler = jest.fn();

    await expect(withCsvFile(handler)({ id: 46, data } as any)).rejects.toThrow('virus scan');

    expect(handler).not.toHaveBeenCalled();
    expect(s3Objects.has(data.csvS3Key!)).toBe(false);
  });

  it('runs the handler unchanged for jobs without a CSV in S3', async () => {
    const handler = jest.fn().mockResolvedValue('ok');
    const job = { id: 45, data: { csvFilePath: '/local/x.csv' } };

    await withCsvFile(handler)(job as any);

    expect(handler).toHaveBeenCalledWith(job);
    expect(mockS3Service.getFileBuffer).not.toHaveBeenCalled();
  });
});
