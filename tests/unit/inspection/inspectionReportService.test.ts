import { Types } from 'mongoose';
import { InspectionStatus } from '@interfaces/inspection.interface';
import { BadRequestError, ForbiddenError } from '@shared/customErrors';
import { InspectionReportService } from '@services/inspection/inspectionReport.service';

jest.mock('@services/inspection/inspectionReportTemplate', () => ({
  buildInspectionReportHtml: jest.fn(() => '<html></html>'),
}));

const CUID = 'C1';
const IUID = 'INS1';
const REQUESTER = new Types.ObjectId().toString();

const makeInspection = (overrides: Record<string, any> = {}) => ({
  _id: new Types.ObjectId(),
  iuid: IUID,
  cuid: CUID,
  status: InspectionStatus.SUBMITTED,
  propertyId: { name: 'Maple Court' },
  ...overrides,
});

const makeService = (
  inspection: any,
  pdfResult: any = { success: true, buffer: Buffer.from('%PDF') }
) => {
  const addToPdfQueue = jest.fn().mockResolvedValue({ id: 'job-1' });
  const mocks = {
    inspectionDAO: {
      findFirst: jest.fn().mockResolvedValue(inspection),
      updateById: jest.fn().mockResolvedValue({}),
    },
    clientDAO: { findFirst: jest.fn().mockResolvedValue({ displayName: 'Acme' }) },
    userDAO: { findFirst: jest.fn().mockResolvedValue(null) },
    sseService: { sendToUser: jest.fn().mockResolvedValue(undefined) },
    s3Service: {
      getSignedUrl: jest.fn().mockResolvedValue('https://signed'),
      uploadBuffer: jest
        .fn()
        .mockResolvedValue({ url: 'https://s3/r.pdf', key: 'inspection/r.pdf' }),
      deleteFile: jest.fn().mockResolvedValue(undefined),
    },
    queueFactory: { getQueue: jest.fn().mockReturnValue({ addToPdfQueue }) },
    pdfGeneratorService: { generatePdf: jest.fn().mockResolvedValue(pdfResult) },
    notificationService: { createNotification: jest.fn().mockResolvedValue({}) },
  };
  return { service: new InspectionReportService(mocks as any), mocks, addToPdfQueue };
};

describe('InspectionReportService.generateReport (API side)', () => {
  it('returns a signed link for a stored report without queueing', async () => {
    const { service, mocks, addToPdfQueue } = makeService(
      makeInspection({
        reportDocument: { status: 'active', key: 'inspection/r.pdf', filename: 'r.pdf', size: 10 },
      })
    );

    const result = await service.generateReport(CUID, IUID, true, false, 'manager', REQUESTER);

    expect(result.data).toEqual(
      expect.objectContaining({ status: 'ready', url: 'https://signed', filename: 'r.pdf' })
    );
    expect(mocks.pdfGeneratorService.generatePdf).not.toHaveBeenCalled();
    expect(addToPdfQueue).not.toHaveBeenCalled();
  });

  it('queues rendering for the worker instead of rendering in the request', async () => {
    const { service, mocks, addToPdfQueue } = makeService(makeInspection());

    const result = await service.generateReport(CUID, IUID, false, false, 'manager', REQUESTER);

    expect(result.data?.status).toBe('pending');
    expect(mocks.pdfGeneratorService.generatePdf).not.toHaveBeenCalled();
    expect(addToPdfQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        cuid: CUID,
        reportOptions: { includePhotos: false, forceRegenerate: false },
        resource: expect.objectContaining({
          resourceName: 'inspection-report',
          resourceId: IUID,
          actorId: REQUESTER,
        }),
      })
    );
  });

  it('keeps the stored key while pending, so the worker can delete the old PDF', async () => {
    const { service, mocks } = makeService(
      makeInspection({
        reportDocument: { status: 'active', key: 'inspection/old.pdf', filename: 'r.pdf' },
      })
    );

    await service.generateReport(CUID, IUID, true, true, 'manager', REQUESTER);

    const [, update] = mocks.inspectionDAO.updateById.mock.calls[0];
    expect(update.$set).toEqual(
      expect.objectContaining({ 'reportDocument.status': 'pending', 'reportDocument.url': '' })
    );
    expect(update.$set).not.toHaveProperty('reportDocument.key');
    expect(update.$set).not.toHaveProperty('reportDocument');
    expect(update.$unset).toEqual({ 'reportDocument.error': 1 });
  });

  it('only lets managers generate', async () => {
    const { service } = makeService(makeInspection());
    await expect(
      service.generateReport(CUID, IUID, true, false, 'staff', REQUESTER, 'maintenance')
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('rejects inspections that are not submitted yet', async () => {
    const { service } = makeService(makeInspection({ status: InspectionStatus.SCHEDULED }));
    await expect(
      service.generateReport(CUID, IUID, true, false, 'manager', REQUESTER)
    ).rejects.toBeInstanceOf(BadRequestError);
  });
});

describe('InspectionReportService.generatePdfForJob (worker side)', () => {
  const job = {
    jobId: 'job-1',
    cuid: CUID,
    reportOptions: { includePhotos: true, forceRegenerate: false },
    resource: { resourceName: 'inspection-report', resourceId: IUID, actorId: REQUESTER },
  } as any;

  it('stores the report and tells only the requester', async () => {
    const inspection = makeInspection({ reportDocument: { filename: 'r.pdf', status: 'pending' } });
    const { service, mocks } = makeService(inspection);

    await service.generatePdfForJob(job);

    expect(mocks.s3Service.deleteFile).not.toHaveBeenCalled();
    expect(mocks.inspectionDAO.updateById).toHaveBeenCalledWith(inspection._id.toString(), {
      $set: expect.objectContaining({
        'reportDocument.status': 'active',
        'reportDocument.key': 'inspection/r.pdf',
      }),
    });
    expect(mocks.sseService.sendToUser).toHaveBeenCalledWith(
      REQUESTER,
      CUID,
      { resource: 'inspection', action: 'report-ready', resourceUId: IUID },
      'resource-event'
    );
    expect(mocks.notificationService.createNotification).toHaveBeenCalledWith(
      CUID,
      expect.anything(),
      expect.objectContaining({ recipient: REQUESTER })
    );
  });

  it('deletes the replaced PDF from S3 after a regeneration', async () => {
    const inspection = makeInspection({
      reportDocument: { filename: 'r.pdf', status: 'active', key: 'inspection/old.pdf' },
    });
    const { service, mocks } = makeService(inspection);

    await service.generatePdfForJob(job);

    expect(mocks.s3Service.deleteFile).toHaveBeenCalledWith('inspection/old.pdf');
  });

  it('still reports success when the old PDF cannot be deleted', async () => {
    const inspection = makeInspection({
      reportDocument: { filename: 'r.pdf', status: 'active', key: 'inspection/old.pdf' },
    });
    const { service, mocks } = makeService(inspection);
    mocks.s3Service.deleteFile.mockRejectedValue(new Error('s3 down'));

    await expect(service.generatePdfForJob(job)).resolves.toBeUndefined();
    expect(mocks.sseService.sendToUser).toHaveBeenCalledWith(
      REQUESTER,
      CUID,
      expect.objectContaining({ action: 'report-ready' }),
      'resource-event'
    );
  });

  it('marks the report failed, tells the requester, and fails the job', async () => {
    const inspection = makeInspection();
    const { service, mocks } = makeService(inspection, { success: false, error: 'boom' });

    await expect(service.generatePdfForJob(job)).rejects.toThrow('boom');

    expect(mocks.inspectionDAO.updateById).toHaveBeenCalledWith(inspection._id.toString(), {
      $set: expect.objectContaining({ 'reportDocument.status': 'failed' }),
    });
    expect(mocks.sseService.sendToUser).toHaveBeenCalledWith(
      REQUESTER,
      CUID,
      { resource: 'inspection', action: 'report-failed', resourceUId: IUID },
      'resource-event'
    );
  });
});
