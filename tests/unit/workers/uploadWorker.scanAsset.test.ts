import { Readable } from 'stream';

const mockClamScanner = { scanStream: jest.fn() };

import { UploadWorker } from '@workers/upload.worker';

const makeWorker = () => {
  const s3Service = {
    getObjectStream: jest.fn().mockResolvedValue(Readable.from(['data'])),
    deleteFile: jest.fn().mockResolvedValue({}),
  };
  const worker = new UploadWorker({
    s3Service: s3Service as any,
    emitterService: {} as any,
    clamScanner: mockClamScanner as any,
  });
  return { worker, s3Service };
};

const job = {
  data: {
    keys: ['maintenance/a.jpg', 'maintenance/b.pdf'],
    resourceName: 'maintenance',
    resourceId: 'MR1',
  },
} as any;

describe('UploadWorker.scanAsset', () => {
  beforeEach(() => mockClamScanner.scanStream.mockReset());

  it('deletes only the infected file from S3', async () => {
    mockClamScanner.scanStream
      .mockResolvedValueOnce({ isInfected: false, viruses: [] })
      .mockResolvedValueOnce({ isInfected: true, viruses: ['Eicar'] });
    const { worker, s3Service } = makeWorker();

    await worker.scanAsset(job);

    expect(s3Service.deleteFile).toHaveBeenCalledTimes(1);
    expect(s3Service.deleteFile).toHaveBeenCalledWith('maintenance/b.pdf');
  });

  it('fails the job (so Bull retries) when the scanner is unreachable', async () => {
    mockClamScanner.scanStream.mockRejectedValue(new Error('ClamAV scanner is not available'));
    const { worker, s3Service } = makeWorker();

    await expect(worker.scanAsset(job)).rejects.toThrow('ClamAV scanner is not available');
    expect(s3Service.deleteFile).not.toHaveBeenCalled();
  });
});
