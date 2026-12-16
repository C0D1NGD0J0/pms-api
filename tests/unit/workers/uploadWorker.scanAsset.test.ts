import { Readable } from 'stream';

const mockClamScanner = { scanStream: jest.fn() };

import { fileKeyQueryPath, UploadWorker } from '@workers/upload.worker';

const makeWorker = () => {
  const calls: string[] = [];
  const s3Service = {
    getObjectStream: jest.fn().mockResolvedValue(Readable.from(['data'])),
    deleteFile: jest.fn(async () => calls.push('s3.deleteFile')),
  };
  const dao = () => ({ updateMany: jest.fn(async () => calls.push('dao.updateMany')) });
  const deps = {
    maintenanceRequestDAO: dao(),
    inspectionDAO: dao(),
    profileDAO: dao(),
    assetService: { deleteAssetsByS3Keys: jest.fn(async () => calls.push('asset.delete')) },
  };
  const worker = new UploadWorker({
    s3Service: s3Service as any,
    emitterService: {} as any,
    clamScanner: mockClamScanner as any,
    ...deps,
  });
  return { worker, s3Service, calls, ...deps };
};

const infectedJob = (resourceName: string, key: string) =>
  ({ data: { keys: [key], resourceName, resourceId: 'R1' } }) as any;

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

  it('removes the infected file from its record and asset entry before deleting it from S3', async () => {
    mockClamScanner.scanStream.mockResolvedValue({ isInfected: true, viruses: ['Eicar'] });
    const { worker, maintenanceRequestDAO, assetService, calls } = makeWorker();

    await worker.scanAsset(infectedJob('maintenance', 'maintenance/b.pdf'));

    expect(maintenanceRequestDAO.updateMany).toHaveBeenCalledWith(
      { 'media.key': 'maintenance/b.pdf' },
      { $pull: { media: { key: 'maintenance/b.pdf' } } }
    );
    expect(assetService.deleteAssetsByS3Keys).toHaveBeenCalledWith(['maintenance/b.pdf']);
    expect(calls).toEqual(['dao.updateMany', 'asset.delete', 's3.deleteFile']);
  });

  it('pulls an infected inspection file from the inspection and from every room', async () => {
    mockClamScanner.scanStream.mockResolvedValue({ isInfected: true, viruses: ['Eicar'] });
    const { worker, inspectionDAO } = makeWorker();

    await worker.scanAsset(infectedJob('inspection', 'inspection/x.jpg'));

    expect(inspectionDAO.updateMany).toHaveBeenCalledWith(
      { 'media.key': 'inspection/x.jpg' },
      { $pull: { media: { key: 'inspection/x.jpg' } } }
    );
    expect(inspectionDAO.updateMany).toHaveBeenCalledWith(
      { 'rooms.media.key': 'inspection/x.jpg' },
      { $pull: { 'rooms.$[].media': { key: 'inspection/x.jpg' } } }
    );
  });

  it('clears a single-file field such as the profile avatar', async () => {
    mockClamScanner.scanStream.mockResolvedValue({ isInfected: true, viruses: ['Eicar'] });
    const { worker, profileDAO } = makeWorker();

    await worker.scanAsset(infectedJob('profile', 'profile/avatar.png'));

    expect(profileDAO.updateMany).toHaveBeenCalledWith(
      { 'personalInfo.avatar.key': 'profile/avatar.png' },
      { $unset: { 'personalInfo.avatar': 1 } }
    );
  });

  it('still deletes the file from S3 for a resource with no reference map', async () => {
    mockClamScanner.scanStream.mockResolvedValue({ isInfected: true, viruses: ['Eicar'] });
    const { worker, s3Service } = makeWorker();

    await worker.scanAsset(infectedJob('unknown-resource', 'misc/file.bin'));

    expect(s3Service.deleteFile).toHaveBeenCalledWith('misc/file.bin');
  });

  it('leaves the file in S3 when the record cleanup fails, so the retry can finish it', async () => {
    mockClamScanner.scanStream.mockResolvedValue({ isInfected: true, viruses: ['Eicar'] });
    const { worker, s3Service, maintenanceRequestDAO } = makeWorker();
    maintenanceRequestDAO.updateMany.mockRejectedValue(new Error('db down'));

    await expect(worker.scanAsset(infectedJob('maintenance', 'maintenance/b.pdf'))).rejects.toThrow(
      'db down'
    );
    expect(s3Service.deleteFile).not.toHaveBeenCalled();
  });
});

describe('fileKeyQueryPath', () => {
  it.each([
    ['media', 'media.key'],
    ['rooms.$[].media', 'rooms.media.key'],
    ['rooms.$[].items.$[].photos', 'rooms.items.photos.key'],
  ])('turns %s into %s', (path, expected) => {
    expect(fileKeyQueryPath(path)).toBe(expected);
  });
});
