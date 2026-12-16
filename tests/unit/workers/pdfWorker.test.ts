// Stands in for the Awilix cradle: records which service the worker reads
const mockResolve = jest.fn();
const deps = new Proxy({}, { get: (_target, name: string) => mockResolve(name) });

import { PdfWorker } from '@workers/pdfGenerator.worker';

const makeJob = (resourceName: string) => ({
  id: 'job-1',
  data: { cuid: 'C1', resource: { resourceName, resourceId: 'R1' } },
  progress: jest.fn(),
});

describe('PdfWorker', () => {
  beforeEach(() => mockResolve.mockReset());

  it.each([
    ['lease', 'leasePdfService'],
    ['payment-invoice', 'invoiceService'],
    ['payment-receipt', 'invoiceService'],
    ['inspection-report', 'inspectionReportService'],
  ])('sends %s PDFs to %s and waits for them', async (resourceName, serviceName) => {
    let finished = false;
    const generatePdfForJob = jest.fn(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      finished = true;
    });
    mockResolve.mockReturnValue({ generatePdfForJob });

    const result = await new PdfWorker(deps).generatePdf(makeJob(resourceName) as any);

    expect(mockResolve).toHaveBeenCalledWith(serviceName);
    expect(generatePdfForJob).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', cuid: 'C1' })
    );
    // The job only completes once the PDF is actually done
    expect(finished).toBe(true);
    expect(result.success).toBe(true);
  });

  it('fails the job when rendering fails', async () => {
    mockResolve.mockReturnValue({
      generatePdfForJob: jest.fn().mockRejectedValue(new Error('Chromium crashed')),
    });

    await expect(new PdfWorker(deps).generatePdf(makeJob('lease') as any)).rejects.toThrow(
      'Chromium crashed'
    );
  });

  it('fails the job for an unknown resource', async () => {
    await expect(new PdfWorker(deps).generatePdf(makeJob('mystery') as any)).rejects.toThrow(
      'No PDF handler'
    );
  });
});
