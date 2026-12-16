import { Job } from 'bull';
import Logger from 'bunyan';
import { PDF_RESOURCE, createLogger } from '@utils/index';
import { PdfGenerationRequestedPayload } from '@interfaces/events.interface';
import { PdfJobResult, PdfJobData } from '@interfaces/pdfGenerator.interface';

/** Which service renders each kind of PDF. Each exposes generatePdfForJob(payload). */
const PDF_HANDLERS: Record<string, string> = {
  [PDF_RESOURCE.LEASE]: 'leasePdfService',
  [PDF_RESOURCE.PAYMENT_INVOICE]: 'invoiceService',
  [PDF_RESOURCE.PAYMENT_RECEIPT]: 'invoiceService',
  [PDF_RESOURCE.INSPECTION_REPORT]: 'inspectionReportService',
};

type PdfRenderer = { generatePdfForJob(payload: PdfGenerationRequestedPayload): Promise<void> };

export class PdfWorker {
  private log: Logger;
  // Awilix injects deps lazily: a renderer is only built on first use. That avoids a cycle
  // (the renderers depend on the queue that owns this worker) and keeps them out of the API.
  private readonly deps: Record<string, PdfRenderer>;

  constructor(deps: Record<string, any>) {
    this.log = createLogger('PdfWorker');
    this.deps = deps;
  }

  /**
   * Renders the PDF and waits for it, so the queue's concurrency really limits how many
   * render at once and a failure fails the job.
   */
  generatePdf = async (job: Job<PdfJobData>): Promise<PdfJobResult> => {
    const { resource } = job.data;
    const serviceName = PDF_HANDLERS[resource.resourceName];
    if (!serviceName) {
      throw new Error(`No PDF handler for resource "${resource.resourceName}"`);
    }

    job.progress(10);
    await this.deps[serviceName].generatePdfForJob({ ...job.data, jobId: job.id });

    job.progress(100);
    this.log.info(`PDF generated for job ${job.id}`, { resourceName: resource.resourceName });
    return { success: true, resource };
  };
}
