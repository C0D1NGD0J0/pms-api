import Logger from 'bunyan';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { PdfQueue } from '@queues/index';
import { ClientDAO } from '@dao/clientDAO';
import { QueueFactory } from '@services/queue';
import { InspectionDAO } from '@dao/inspectionDAO';
import { S3Service } from '@services/fileUpload/awsS3';
import { SSEService } from '@services/sse/sse.service';
import { IPromiseReturnedData } from '@interfaces/utils.interface';
import { InspectionStatus } from '@interfaces/inspection.interface';
import { RoleHelpers, IUserRole } from '@shared/constants/roles.constants';
import { PdfGenerationRequestedPayload } from '@interfaces/events.interface';
import { NotificationService } from '@services/notification/notification.service';
import { PdfGeneratorService } from '@services/pdfGenerator/pdfGenerator.service';
import { BadRequestError, ForbiddenError, NotFoundError } from '@shared/customErrors';
import {
  DOCUMENT_EVENT_ACTIONS,
  PDF_RESOURCE,
  createLogger,
  S3_PREFIXES,
  toId,
} from '@utils/index';
import {
  NotificationPriorityEnum,
  NotificationTypeEnum,
  RecipientTypeEnum,
} from '@interfaces/notification.interface';

import { buildInspectionReportHtml, InspectionReportData } from './inspectionReportTemplate';

interface IConstructor {
  notificationService: NotificationService;
  pdfGeneratorService: PdfGeneratorService;
  inspectionDAO: InspectionDAO;
  queueFactory: QueueFactory;
  sseService: SSEService;
  s3Service: S3Service;
  clientDAO: ClientDAO;
  userDAO: UserDAO;
}

const REPORT_POPULATE = [
  { path: 'propertyId', select: 'name pid address' },
  {
    path: 'leaseId',
    select: 'property.unitId fees',
    populate: { path: 'propertyUnitInfo', select: 'unitNumber' },
  },
  {
    path: 'tenantId',
    select: 'uid email',
    populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' },
  },
];

export class InspectionReportService {
  private readonly log: Logger;
  private readonly inspectionDAO: InspectionDAO;
  private readonly clientDAO: ClientDAO;
  private readonly userDAO: UserDAO;
  private readonly sseService: SSEService;
  private readonly s3Service: S3Service;
  private readonly queueFactory: QueueFactory;
  private readonly pdfGeneratorService: PdfGeneratorService;
  private readonly notificationService: NotificationService;

  constructor({
    inspectionDAO,
    clientDAO,
    userDAO,
    sseService,
    s3Service,
    queueFactory,
    pdfGeneratorService,
    notificationService,
  }: IConstructor) {
    this.inspectionDAO = inspectionDAO;
    this.clientDAO = clientDAO;
    this.userDAO = userDAO;
    this.sseService = sseService;
    this.s3Service = s3Service;
    this.queueFactory = queueFactory;
    this.pdfGeneratorService = pdfGeneratorService;
    this.notificationService = notificationService;
    this.log = createLogger('InspectionReportService');
  }

  /**
   * API side: checks access, returns the stored report when there is one, otherwise queues it.
   * Rendering happens in the worker (generatePdfForJob) so Chromium never runs in the API.
   */
  async generateReport(
    cuid: string,
    iuid: string,
    includePhotos: boolean,
    forceRegenerate: boolean,
    userRole: string,
    userId: string,
    userDepartment?: string
  ): Promise<
    IPromiseReturnedData<{
      status: 'ready' | 'pending';
      url: string;
      filename: string;
      fileSize?: number;
    }>
  > {
    const inspection = await this.inspectionDAO.findFirst({ iuid, cuid, deletedAt: null });

    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    if (userRole === 'tenant' && toId(inspection.tenantId) !== userId) {
      throw new ForbiddenError({ message: 'Access denied' });
    }

    if (
      ![InspectionStatus.SUBMITTED, InspectionStatus.APPROVED, InspectionStatus.DISPUTED].includes(
        inspection.status
      )
    ) {
      throw new BadRequestError({
        message: 'Report can only be generated for submitted, approved, or disputed inspections',
      });
    }

    // Return the stored report if available (unless forced regeneration)
    const report = inspection.reportDocument;
    const hasCachedReport = report?.status === 'active' && !!report.key;

    if (hasCachedReport && !forceRegenerate) {
      return {
        success: true,
        data: {
          status: 'ready',
          // The bucket is private: hand out a short-lived signed link
          url: await this.s3Service.getSignedUrl(report!.key!, { filename: report!.filename }),
          filename: report!.filename,
          fileSize: report!.size,
        },
      };
    }

    // Only managers/admins and management-dept staff can trigger (re)generation
    if (!canGenerateReports(userRole, userDepartment)) {
      throw new ForbiddenError({
        message: hasCachedReport
          ? 'Only managers can regenerate inspection reports.'
          : 'Report has not been generated yet. Only managers can generate inspection reports.',
      });
    }

    const filename = forceRegenerate
      ? `inspection_report_${iuid}_${Date.now()}.pdf`
      : `inspection_report_${iuid}.pdf`;

    // The old key is kept so the worker can delete that PDF once the new one is saved. The UI
    // only offers a download while status is 'active', so a pending report never serves it.
    await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: {
        'reportDocument.url': '',
        'reportDocument.filename': filename,
        'reportDocument.status': 'pending',
        'reportDocument.generatedAt': new Date(),
      },
      $unset: { 'reportDocument.error': 1 },
    });

    try {
      const pdfQueue = this.queueFactory.getQueue('pdfGeneratorQueue') as PdfQueue;
      await pdfQueue.addToPdfQueue({
        resource: {
          resourceId: iuid,
          resourceName: PDF_RESOURCE.INSPECTION_REPORT,
          // The requester is told when it's ready
          actorId: userId,
          resourceType: 'document',
          fieldName: 'reportDocument',
        },
        reportOptions: { includePhotos, forceRegenerate },
        cuid,
      });
    } catch (error) {
      await this.markReportFailed(inspection._id.toString(), error);
      throw error;
    }

    return {
      success: true,
      message: 'Report generation started. The PDF will be available shortly.',
      data: { status: 'pending', url: '', filename },
    };
  }

  /**
   * Worker side (called by PdfWorker): renders the report, stores it, then tells only the person
   * who asked for it. Throws on failure so the job is marked failed.
   */
  generatePdfForJob = async (payload: PdfGenerationRequestedPayload): Promise<void> => {
    const { cuid, resource, reportOptions } = payload;
    const iuid = resource.resourceId;
    const requesterId = resource.actorId;

    const inspection = await this.inspectionDAO.findFirst(
      { iuid, cuid, deletedAt: null },
      { populate: REPORT_POPULATE }
    );
    if (!inspection) return;

    const filename = inspection.reportDocument?.filename || `inspection_report_${iuid}.pdf`;
    const propertyName =
      (inspection.propertyId as { name?: string; pid?: string } | undefined)?.name || 'Property';

    try {
      const html = await this.buildReportHtml(inspection, cuid, !!reportOptions?.includePhotos);
      const pdfResult = await this.pdfGeneratorService.generatePdf(html, {
        format: 'Letter',
        printBackground: true,
      });
      if (!pdfResult.success || !pdfResult.buffer) {
        throw new Error(pdfResult.error || 'PDF generation failed');
      }

      const { url, key } = await this.s3Service.uploadBuffer(
        pdfResult.buffer,
        `${S3_PREFIXES.INSPECTION_REPORT}/${filename.replace(/\.pdf$/, '')}|||${inspection._id}|||_${Date.now()}.pdf`,
        'application/pdf',
        inspection._id.toString()
      );
      await this.inspectionDAO.updateById(inspection._id.toString(), {
        $set: {
          'reportDocument.url': url,
          'reportDocument.key': key,
          'reportDocument.size': pdfResult.metadata?.fileSize,
          'reportDocument.status': 'active',
          'reportDocument.generatedAt': new Date(),
        },
      });
      await this.deletePreviousReport(inspection.reportDocument?.key, key, iuid);

      await this.notifyRequester(requesterId, cuid, iuid, propertyName, 'ready');
    } catch (error) {
      this.log.error({ error, iuid }, 'Inspection report generation failed');
      await this.markReportFailed(inspection._id.toString(), error);
      await this.notifyRequester(requesterId, cuid, iuid, propertyName, 'failed');
      throw error;
    }
  };

  private async buildReportHtml(
    inspection: any,
    cuid: string,
    includePhotos: boolean
  ): Promise<string> {
    const client = await this.clientDAO.findFirst({ cuid, deletedAt: null });
    if (!client) {
      throw new NotFoundError({ message: 'Client not found' });
    }

    // inspectorUid is a string UID — resolve via manual lookup
    let inspectorName = 'Inspector';
    if (inspection.inspectorUid) {
      const inspectorUser = (await this.userDAO.findFirst(
        { uid: inspection.inspectorUid, deletedAt: null },
        { populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' } }
      )) as any;
      if (inspectorUser) {
        const info = inspectorUser.profile?.personalInfo;
        if (info?.firstName) inspectorName = `${info.firstName} ${info.lastName ?? ''}`.trim();
      }
    }

    const tenant = inspection.tenantId as any;
    const tenantInfo = tenant?.profile?.personalInfo;
    const tenantName = tenantInfo?.firstName
      ? `${tenantInfo.firstName} ${tenantInfo.lastName ?? ''}`.trim()
      : 'Tenant';

    const property = inspection.propertyId as { name?: string; pid?: string } | undefined;
    const lease = inspection.leaseId as { propertyUnitId?: { unitNumber?: string } } | undefined;
    const unit = lease?.propertyUnitId;
    const propertyName = property?.name || property?.pid || 'Property';
    const unitNumber = unit?.unitNumber || 'N/A';

    const companyProfile = client.companyProfile;
    const companyName =
      companyProfile?.tradingName ||
      companyProfile?.legalEntityName ||
      client.displayName ||
      'Property Management';

    const reportData: InspectionReportData = {
      inspection,
      propertyName,
      unitNumber,
      inspectorName,
      tenantName,
      company: {
        name: companyName,
        email: companyProfile?.companyEmail,
        phone: companyProfile?.companyPhone,
        website: companyProfile?.website,
        logo: companyProfile?.logo,
      },
      includePhotos,
    };

    return buildInspectionReportHtml(reportData);
  }

  /** Each render gets a new S3 key, so the replaced PDF is removed once the new one is saved. */
  private async deletePreviousReport(
    previousKey: string | undefined,
    newKey: string | undefined,
    iuid: string
  ): Promise<void> {
    if (!previousKey || previousKey === newKey) return;
    try {
      await this.s3Service.deleteFile(previousKey);
    } catch (error) {
      this.log.warn(
        { error, iuid, previousKey },
        'Could not delete the previous inspection report'
      );
    }
  }

  private async markReportFailed(inspectionId: string, error: unknown): Promise<void> {
    await this.inspectionDAO
      .updateById(inspectionId, {
        $set: {
          'reportDocument.status': 'failed',
          'reportDocument.error': error instanceof Error ? error.message : 'Report failed',
        },
      })
      .catch((dbErr) => this.log.error({ dbErr }, 'Failed to mark report as failed'));
  }

  /**
   * Only the person who asked: a refetch signal for their open page, plus an in-app notification
   * in case they left it (a report with photos can take a while).
   */
  private async notifyRequester(
    requesterId: string | undefined,
    cuid: string,
    iuid: string,
    propertyName: string,
    outcome: 'ready' | 'failed'
  ): Promise<void> {
    if (!requesterId || requesterId === 'system') return;

    try {
      await this.sseService.sendToUser(
        requesterId,
        cuid,
        {
          resource: 'inspection',
          action:
            outcome === 'ready'
              ? DOCUMENT_EVENT_ACTIONS.REPORT_READY
              : DOCUMENT_EVENT_ACTIONS.REPORT_FAILED,
          resourceUId: iuid,
        },
        'resource-event'
      );
    } catch (err) {
      this.log.warn({ err, iuid }, 'Inspection report SSE notify failed (non-fatal)');
    }

    const key = outcome === 'ready' ? 'reportReady' : 'reportFailed';
    try {
      await this.notificationService.createNotification(cuid, NotificationTypeEnum.INSPECTION, {
        cuid,
        type: NotificationTypeEnum.INSPECTION,
        title: t(`notifications.inspection.${key}.title`),
        message: t(`notifications.inspection.${key}.message`, { propertyName }),
        recipientType: RecipientTypeEnum.INDIVIDUAL,
        recipient: requesterId,
        priority:
          outcome === 'ready' ? NotificationPriorityEnum.LOW : NotificationPriorityEnum.MEDIUM,
        actionUrl: `/inspections/${cuid}/${iuid}`,
      });
    } catch (err) {
      this.log.warn({ err, iuid }, 'Inspection report notification failed (non-fatal)');
    }
  }
}

/** Checks if a role can generate inspection reports (management roles + root-admin) */
function canGenerateReports(role: string, department?: string): boolean {
  const normalized = role.toLowerCase();
  return (
    RoleHelpers.isManagementRole(normalized) ||
    normalized === IUserRole.ROOT_ADMIN ||
    (normalized === 'staff' && department === 'management')
  );
}
