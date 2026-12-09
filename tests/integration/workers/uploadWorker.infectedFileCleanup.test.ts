import { Types } from 'mongoose';
import { InspectionDAO } from '@dao/inspectionDAO';
import { clearTestDatabase } from '@tests/helpers';
import { UploadWorker } from '@workers/upload.worker';
import { Inspection as InspectionModel } from '@models/index';

/**
 * Runs the infected-file cleanup against real MongoDB: the room-level `rooms.$[].media` pull
 * has to survive Mongoose's query casting, which mocked DAOs can't show.
 */
describe('UploadWorker infected-file cleanup (real MongoDB)', () => {
  const INFECTED = 'inspection/infected.jpg';
  const CLEAN = 'inspection/clean.jpg';
  const media = (key: string) => ({ url: `https://s3/${key}`, key, filename: key });

  afterEach(async () => {
    await clearTestDatabase();
  });

  it('pulls the infected file from the inspection and its rooms, keeping clean files', async () => {
    const { insertedId } = await InspectionModel.collection.insertOne({
      iuid: 'INS1',
      cuid: 'C1',
      media: [media(INFECTED), media(CLEAN)],
      rooms: [
        { name: 'Kitchen', media: [media(INFECTED), media(CLEAN)] },
        { name: 'Bath', media: [media(CLEAN)] },
      ],
    });
    const worker = new UploadWorker({
      s3Service: { getObjectStream: jest.fn(), deleteFile: jest.fn() } as any,
      emitterService: {} as any,
      clamScanner: { scanStream: jest.fn().mockResolvedValue({ isInfected: true }) } as any,
      inspectionDAO: new InspectionDAO({ inspectionModel: InspectionModel } as any),
      assetService: { deleteAssetsByS3Keys: jest.fn() },
    });

    await worker.scanAsset({
      data: { keys: [INFECTED], resourceName: 'inspection', resourceId: 'INS1' },
    } as any);

    const saved: any = await InspectionModel.collection.findOne({
      _id: new Types.ObjectId(insertedId),
    });
    expect(saved.media.map((m: any) => m.key)).toEqual([CLEAN]);
    expect(saved.rooms.map((room: any) => room.media.map((m: any) => m.key))).toEqual([
      [CLEAN],
      [CLEAN],
    ]);
  });
});
