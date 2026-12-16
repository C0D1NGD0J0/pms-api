import { EventTypes } from '@interfaces/index';
import { scanFileNow, scanFile } from '@shared/middlewares/middleware';
import { ServiceUnavailableError, InvalidRequestError } from '@shared/customErrors';

const file = {
  fieldname: 'invoice',
  filename: 'f1.pdf',
  path: '/tmp/f1.pdf',
  originalname: 'f1.pdf',
  mimetype: 'application/pdf',
  size: 10,
};

const makeReq = (clamScanner: any) => {
  const emitterService = { emit: jest.fn() };
  return {
    req: {
      files: { invoice: [file] },
      context: { currentuser: { sub: 'user-1' } },
      container: {
        cradle: { emitterService },
        resolve: jest.fn(() => clamScanner),
      },
    } as any,
    emitterService,
  };
};

describe('scanFileNow', () => {
  it('refuses the upload with a 503 when scanning is on but the scanner is unreachable', async () => {
    const { req, emitterService } = makeReq({ ensureReady: jest.fn().mockResolvedValue(false) });
    const next = jest.fn();

    await scanFileNow(req, {} as any, next);

    expect(next.mock.calls[0][0]).toBeInstanceOf(ServiceUnavailableError);
    expect(emitterService.emit).toHaveBeenCalledWith(EventTypes.DELETE_LOCAL_ASSET, ['f1.pdf']);
    expect(req.scannedFiles).toBeUndefined();
  });

  it('rejects infected files', async () => {
    const { req } = makeReq({
      ensureReady: jest.fn().mockResolvedValue(true),
      scanFile: jest.fn().mockResolvedValue({ isInfected: true, viruses: ['Eicar'] }),
    });
    const next = jest.fn();

    await scanFileNow(req, {} as any, next);

    expect(next.mock.calls[0][0]).toBeInstanceOf(InvalidRequestError);
  });

  it('passes clean files on', async () => {
    const { req } = makeReq({
      ensureReady: jest.fn().mockResolvedValue(true),
      scanFile: jest.fn().mockResolvedValue({ isInfected: false, viruses: [] }),
    });
    const next = jest.fn();

    await scanFileNow(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.scannedFiles).toHaveLength(1);
  });
});

describe('scanFile', () => {
  it('collects the files without scanning (the worker scans them in S3)', async () => {
    const clamScanner = { ensureReady: jest.fn(), scanFile: jest.fn() };
    const { req } = makeReq(clamScanner);
    const next = jest.fn();

    await scanFile(req, {} as any, next);

    expect(next).toHaveBeenCalledWith();
    expect(req.scannedFiles).toHaveLength(1);
    expect(clamScanner.scanFile).not.toHaveBeenCalled();
  });
});
