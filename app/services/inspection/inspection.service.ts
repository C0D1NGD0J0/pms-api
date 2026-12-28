import dayjs from 'dayjs';
import Logger from 'bunyan';
import { Types } from 'mongoose';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { EmailQueue } from '@queues/index';
import { PaymentDAO } from '@dao/paymentDAO';
import { PropertyDAO } from '@dao/propertyDAO';
import { S3Service } from '@services/fileUpload';
import { InspectionDAO } from '@dao/inspectionDAO';
import { getSystemBotUserId } from '@utils/systemBot';
import { FinancialCalculator } from '@utils/financial';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { SSEService } from '@services/sse/sse.service';
import { EventEmitterService } from '@services/eventEmitter';
import { ICronProvider, ICronJob } from '@interfaces/cron.interface';
import { hasPlanFeature } from '@services/subscription/planFeatures';
import { PropertyUnitStatusEnum } from '@interfaces/propertyUnit.interface';
import { DEFAULT_INSPECTION_ROOMS } from '@models/inspection/inspection.model';
import { MediaUploadService } from '@services/mediaUpload/mediaUpload.service';
import { PaymentRefundedPayload, EventTypes } from '@interfaces/events.interface';
import { NotificationService } from '@services/notification/notification.service';
import { SubscriptionService } from '@services/subscription/subscription.service';
import { LEASE_CONSTANTS, iterateInPages, createLogger, toId } from '@utils/index';
import {
  IPromiseReturnedData,
  ExtractedMediaFile,
  UploadResult,
} from '@interfaces/utils.interface';
import {
  PaymentRecordStatus,
  PaymentRecordType,
  IPaymentDocument,
} from '@interfaces/payments.interface';
import {
  ValidationRequestError,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '@shared/customErrors';
import {
  NotificationPriorityEnum,
  NotificationTypeEnum,
  RecipientTypeEnum,
} from '@interfaces/notification.interface';
import {
  LeaseESignatureCompletedPayload,
  ILeaseESignatureStatusEnum,
  LeaseTerminatedPayload,
  ILeaseDocument,
  LeaseStatus,
} from '@interfaces/lease.interface';
import {
  ALLOWED_INSPECTION_TRANSITIONS,
  IListInspectionsQuery,
  IInspectionDocument,
  IDisputeInspection,
  ICreateInspection,
  IUpdateInspection,
  InspectionStatus,
  IInspectionMedia,
  IInspectionRoom,
  ConditionRating,
  InspectionType,
} from '@interfaces/inspection.interface';

interface IConstructor {
  subscriptionService: SubscriptionService;
  notificationService: NotificationService;
  mediaUploadService: MediaUploadService;
  emitterService: EventEmitterService;
  propertyUnitDAO: PropertyUnitDAO;
  inspectionDAO: InspectionDAO;
  propertyDAO: PropertyDAO;
  emailQueue: EmailQueue;
  paymentDAO: PaymentDAO;
  sseService: SSEService;
  s3Service: S3Service;
  leaseDAO: LeaseDAO;
  userDAO: UserDAO;
}

// Renewal chains are short; the cap only guards against a corrupt previousLeaseId loop
const MAX_LEASE_CHAIN_HOPS = 10;

const RENEWAL_IN_PROGRESS_STATUSES = [
  LeaseStatus.DRAFT_RENEWAL,
  LeaseStatus.READY_FOR_SIGNATURE,
  LeaseStatus.PENDING_SIGNATURE,
  LeaseStatus.ACTIVE,
];

export class InspectionService implements ICronProvider {
  private static readonly MAX_DISPUTES = 2;
  private readonly inspectionDAO: InspectionDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly userDAO: UserDAO;
  private readonly emitterService: EventEmitterService;
  private readonly notificationService: NotificationService;
  private readonly paymentDAO: PaymentDAO;
  private readonly emailQueue: EmailQueue;
  private readonly mediaUploadService: MediaUploadService;
  private readonly sseService: SSEService;
  private readonly s3Service: S3Service;
  private readonly subscriptionService: SubscriptionService;
  private readonly log: Logger;

  constructor({
    inspectionDAO,
    propertyUnitDAO,
    leaseDAO,
    propertyDAO,
    userDAO,
    emitterService,
    notificationService,
    paymentDAO,
    emailQueue,
    mediaUploadService,
    sseService,
    s3Service,
    subscriptionService,
  }: IConstructor) {
    this.subscriptionService = subscriptionService;
    this.inspectionDAO = inspectionDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.leaseDAO = leaseDAO;
    this.propertyDAO = propertyDAO;
    this.userDAO = userDAO;
    this.emitterService = emitterService;
    this.notificationService = notificationService;
    this.paymentDAO = paymentDAO;
    this.emailQueue = emailQueue;
    this.mediaUploadService = mediaUploadService;
    this.sseService = sseService;
    this.s3Service = s3Service;
    this.log = createLogger('InspectionService');
  }

  registerEventListeners(): void {
    this.emitterService.on(EventTypes.LEASE_TERMINATED, this.handleLeaseTerminated.bind(this));
    this.emitterService.on(
      EventTypes.LEASE_ESIGNATURE_COMPLETED,
      this.handleLeaseActivated.bind(this)
    );
    this.emitterService.on(EventTypes.PAYMENT_REFUNDED, this.handlePaymentRefunded.bind(this));
  }

  /**
   * Every inspection matching the filter, read in pages. Cron jobs use this instead of a single
   * capped list() so nothing past the first page is silently skipped.
   */
  private async listAllInspections(
    filter: Record<string, any>
  ): Promise<{ items: IInspectionDocument[] }> {
    const items: IInspectionDocument[] = [];
    for await (const inspection of iterateInPages<IInspectionDocument>(
      this.inspectionDAO,
      filter
    )) {
      items.push(inspection);
    }
    return { items };
  }
  getCronJobs(): ICronJob[] {
    return [
      {
        name: 'inspection:daily-reminders',
        schedule: '0 8 * * *', // 8 AM UTC — tenants see reminders first thing in the morning
        handler: this.sendInspectionReminders.bind(this),
        service: 'InspectionService',
        enabled: true,
        description: 'Send reminder notifications for inspections scheduled within 24 hours',
        timeout: 120_000,
      },
      {
        name: 'inspection:move-out-auto-schedule',
        schedule: '45 2 * * *', // 2:45 AM UTC — overnight batch, after lease expiry cron
        handler: this.checkUpcomingLeaseExpirations.bind(this),
        service: 'InspectionService',
        enabled: true,
        description: 'Auto-schedule move-out inspections or send reminders for expiring leases',
        timeout: 180_000,
      },
      {
        name: 'inspection:auto-close-unresponsive',
        schedule: '30 3 * * *', // 3:30 AM UTC — overnight batch
        handler: this.autoCloseUnresponsiveInspections.bind(this),
        service: 'InspectionService',
        enabled: true,
        description: 'Auto-approve move-out inspections with no tenant response after 7 days',
        timeout: 120_000,
      },
      {
        name: 'inspection:auto-cancel-expired-scheduled',
        schedule: '45 3 * * *', // 3:45 AM UTC — overnight batch
        handler: this.autoCancelExpiredScheduledInspections.bind(this),
        service: 'InspectionService',
        enabled: true,
        description: 'Auto-cancel scheduled inspections that are 7+ days past their scheduled date',
        timeout: 120_000,
      },
    ];
  }

  async scheduleInspection(
    cuid: string,
    userId: string,
    data: ICreateInspection
  ): IPromiseReturnedData {
    if (data.leaseId) {
      const lease = await this.leaseDAO.findFirst({ luid: data.leaseId, cuid });
      if (!lease) {
        throw new NotFoundError({ message: 'Lease not found' });
      }
      // A move-out inspection is still needed after the lease has ended — it drives the
      // deposit refund and offboarding. Every other inspection needs an active lease.
      const isMoveOut = data.type === InspectionType.MOVE_OUT;
      const hasEnded =
        lease.status === LeaseStatus.EXPIRED || lease.status === LeaseStatus.TERMINATED;
      if (lease.status !== LeaseStatus.ACTIVE && !(isMoveOut && hasEnded)) {
        throw new BadRequestError({
          message: isMoveOut
            ? 'Move-out inspections can only be created for active, expired or terminated leases'
            : 'Inspections can only be created for active leases',
        });
      }

      // Prevent duplicate inspections of the same type for the same lease
      const existing = await this.inspectionDAO.findFirst({
        leaseId: lease._id,
        type: data.type,
        status: { $nin: [InspectionStatus.CANCELLED] },
        deletedAt: null,
      });
      if (existing) {
        throw new BadRequestError({
          message: `A ${data.type.replace('_', '-')} inspection already exists for this lease`,
        });
      }

      // Validate inspection type against lease state
      if (lease.duration?.endDate) {
        const daysUntilExpiry = dayjs(lease.duration.endDate).diff(dayjs(), 'day', true);

        if (isMoveOut && hasEnded) {
          // Ended leases: allow up to MOVE_OUT_WINDOW_AFTER_END_DAYS after they ended
          const endedOn = lease.duration.terminationDate || lease.duration.endDate;
          const daysSinceEnd = dayjs().diff(dayjs(endedOn), 'day', true);
          if (daysSinceEnd > LEASE_CONSTANTS.MOVE_OUT_WINDOW_AFTER_END_DAYS) {
            throw new ValidationRequestError({
              message: `Move-out inspections must be scheduled within ${LEASE_CONSTANTS.MOVE_OUT_WINDOW_AFTER_END_DAYS} days of the lease ending`,
              errorInfo: { type: ['The move-out window for this lease has closed'] },
            });
          }
        } else if (isMoveOut) {
          const leaseGracePeriodDays = LEASE_CONSTANTS.GRACE_PERIOD_DAYS;
          if (daysUntilExpiry > 30) {
            throw new ValidationRequestError({
              message: 'Move-out inspections can only be scheduled within 30 days of lease expiry',
              errorInfo: {
                type: ['Move-out inspections require lease to be near expiry or in grace period'],
              },
            });
          }
          if (daysUntilExpiry < 0 && Math.abs(daysUntilExpiry) > leaseGracePeriodDays) {
            throw new ValidationRequestError({
              message: 'Move-out inspections cannot be scheduled after the grace period has ended',
              errorInfo: { type: ['Lease grace period has expired'] },
            });
          }
        }

        if (data.type === InspectionType.MOVE_IN) {
          if (daysUntilExpiry <= 30) {
            throw new ValidationRequestError({
              message: 'Move-in inspections cannot be scheduled for leases near expiry',
              errorInfo: {
                type: ['Move-in inspections require lease to have more than 30 days remaining'],
              },
            });
          }
        }
      }

      const property = await this.propertyDAO.findFirst({ _id: lease.property.id, cuid });
      if (!property) {
        throw new NotFoundError({ message: 'Property not found' });
      }

      const inspectorUid = await this._resolveInspectorUid(cuid, userId, data.inspectorId);

      const rooms = data.rooms && data.rooms.length > 0 ? data.rooms : DEFAULT_INSPECTION_ROOMS;

      // Move-out refund ceiling = the deposit actually held (security + pet deposit)
      const refundableDeposit =
        data.refundDeposit && data.type === InspectionType.MOVE_OUT
          ? await this.resolveRefundableDeposit(cuid, lease)
          : null;
      const refundInfo =
        refundableDeposit && refundableDeposit.amount > 0
          ? { ...refundableDeposit, isRefunded: false }
          : undefined;

      // Convert scheduling notes into the shared notes thread
      const creatorUser = await this.userDAO.findById(userId);
      const authorName = creatorUser?.fullname || creatorUser?.email || 'Unknown';
      const initialNotes = data.overallNotes?.text?.trim()
        ? [
            {
              note: data.overallNotes.text,
              html: data.overallNotes.html,
              author: authorName,
              authorId: userId,
              timestamp: new Date(),
            },
          ]
        : [];

      const inspection = await this.inspectionDAO.insert({
        cuid,
        type: data.type,
        status: InspectionStatus.SCHEDULED,
        leaseId: lease._id,
        propertyId: property._id,
        inspectorUid: inspectorUid,
        tenantId: lease.tenantId,
        scheduledDate: new Date(data.scheduledDate),
        notes: initialNotes,
        ...(refundInfo && { refundInfo }),
        rooms,
        media: [],
        createdBy: userId,
      } as any);

      this.emitterService.emit(EventTypes.INSPECTION_SCHEDULED, {
        iuid: inspection.iuid,
        cuid,
        propertyId: property._id.toString(),
        tenantId: lease.tenantId.toString(),
        type: inspection.type,
        scheduledDate: inspection.scheduledDate,
      });

      return { success: true, message: 'Inspection scheduled', data: inspection };
    } else if (data.propertyId) {
      // ── PATH B: Property-based inspection (routine only) ─────────────────────
      if (data.type !== InspectionType.ROUTINE) {
        throw new ValidationRequestError({
          message: 'Only routine inspections can be scheduled without a lease',
          errorInfo: { type: ['Move-in and move-out inspections require a lease'] },
        });
      }

      const property = await this.propertyDAO.findFirst({
        pid: data.propertyId,
        cuid,
        deletedAt: null,
      });
      if (!property) throw new NotFoundError({ message: 'Property not found' });

      // Resolve before any status change so a bad inspector can't strand the unit in maintenance
      const inspectorUid = await this._resolveInspectorUid(cuid, userId, data.inspectorId);

      let unitDoc = null;
      let previousStatus: string | undefined;

      if (data.propertyUnitId) {
        unitDoc = await this.propertyUnitDAO.findFirst({
          puid: data.propertyUnitId,
          propertyId: property._id,
          deletedAt: null,
        });
        if (!unitDoc) throw new NotFoundError({ message: 'Unit not found' });

        // Check no duplicate active routine on this unit
        const existing = await this.inspectionDAO.findFirst({
          propertyUnitId: unitDoc._id,
          type: InspectionType.ROUTINE,
          cuid,
          status: { $nin: [InspectionStatus.APPROVED, InspectionStatus.CANCELLED] },
          deletedAt: null,
        } as any);
        if (existing) {
          throw new ValidationRequestError({
            message: 'A routine inspection is already active for this unit',
          });
        }

        previousStatus = unitDoc.status;
        await this.propertyUnitDAO.updateById(unitDoc._id.toString(), {
          status: PropertyUnitStatusEnum.MAINTENANCE,
        });
      } else {
        // Check no duplicate active routine on this property
        const existing = await this.inspectionDAO.findFirst({
          propertyId: property._id,
          propertyUnitId: null,
          type: InspectionType.ROUTINE,
          cuid,
          status: { $nin: [InspectionStatus.APPROVED, InspectionStatus.CANCELLED] },
          deletedAt: null,
        } as any);
        if (existing) {
          throw new ValidationRequestError({
            message: 'A routine inspection is already active for this property',
          });
        }

        previousStatus = property.operationalStatus;
        await this.propertyDAO.updateById(property._id.toString(), {
          operationalStatus: 'maintenance',
        });
      }

      const rooms = data.rooms?.length ? data.rooms : DEFAULT_INSPECTION_ROOMS;

      // Convert scheduling notes into the shared notes thread
      const creatorUser = await this.userDAO.findById(userId);
      const authorName = creatorUser?.fullname || creatorUser?.email || 'Unknown';
      const initialNotes = data.overallNotes?.text?.trim()
        ? [
            {
              note: data.overallNotes.text,
              html: data.overallNotes.html,
              author: authorName,
              authorId: userId,
              timestamp: new Date(),
            },
          ]
        : [];

      let inspection;
      try {
        inspection = await this.inspectionDAO.insert({
          cuid,
          type: data.type,
          status: InspectionStatus.SCHEDULED,
          propertyId: property._id,
          ...(unitDoc && { propertyUnitId: unitDoc._id }),
          inspectorUid,
          scheduledDate: new Date(data.scheduledDate),
          notes: initialNotes,
          rooms,
          media: [],
          createdBy: userId,
          previousOperationalStatus: previousStatus,
        } as any);
      } catch (error) {
        // Revert status if inspection insert fails
        if (unitDoc && previousStatus) {
          await this.propertyUnitDAO.updateById(unitDoc._id.toString(), {
            status: previousStatus,
          });
        } else if (previousStatus) {
          await this.propertyDAO.updateById(property._id.toString(), {
            operationalStatus: previousStatus,
          });
        }
        throw error;
      }

      this.emitterService.emit(EventTypes.INSPECTION_SCHEDULED, {
        iuid: inspection.iuid,
        cuid,
        propertyId: property._id.toString(),
        type: inspection.type,
        scheduledDate: inspection.scheduledDate,
      });

      return { success: true, message: 'Inspection scheduled', data: inspection };
    } else {
      throw new ValidationRequestError({
        message: 'Either leaseId or propertyId is required',
      });
    }
  }

  async listInspections(
    cuid: string,
    userId: string,
    userRole: string,
    query: IListInspectionsQuery
  ): IPromiseReturnedData<any> {
    const result =
      userRole === 'tenant'
        ? await this.inspectionDAO.listForTenant(userId, cuid, query)
        : await this.inspectionDAO.listByClient(cuid, query);

    const inspectorUids = [...new Set(result.items.map((i) => i.inspectorUid).filter(Boolean))];
    const inspectorMap = new Map<string, { firstName: string; lastName: string; email: string }>();

    if (inspectorUids.length > 0) {
      const inspectors = await this.userDAO.list(
        {
          uid: inspectorUids,
          deletedAt: null,
        },
        {
          projection: 'uid email',
          populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' },
        }
      );
      for (const inspector of inspectors.items) {
        const info = inspector.profile?.personalInfo;
        const entry = {
          firstName: info?.firstName ?? '',
          lastName: info?.lastName ?? '',
          email: inspector.email,
        };
        inspectorMap.set(inspector.uid, entry);
        inspectorMap.set(inspector._id.toString(), entry);
      }
    }

    const items = result.items.map((item) => {
      const doc = item.toObject ? item.toObject() : item;
      const inspector = doc.inspectorUid ? inspectorMap.get(doc.inspectorUid) : undefined;
      const tenant = doc.tenantId;
      const property = doc.propertyId;
      const lease = doc.leaseId;

      return {
        iuid: doc.iuid,
        type: doc.type,
        status: doc.status,
        scheduledDate: doc.scheduledDate,
        propertyName: property?.name ?? null,
        unitNumber: lease?.propertyUnitInfo?.unitNumber ?? null,
        tenantName: tenant?.profile?.personalInfo
          ? `${tenant.profile.personalInfo.firstName} ${tenant.profile.personalInfo.lastName}`
          : null,
        inspectorName: inspector ? `${inspector.firstName} ${inspector.lastName}`.trim() : null,
      };
    });

    return {
      success: true,
      data: {
        items,
        pagination: result.pagination,
      },
    };
  }

  async getInspection(
    cuid: string,
    userId: string,
    userRole: string,
    iuid: string
  ): IPromiseReturnedData {
    const tenantFilter = userRole === 'tenant' ? userId : undefined;
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid, tenantFilter);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    // Secondary guard — belt and suspenders
    if (userRole === 'tenant' && toId(inspection.tenantId) !== userId) {
      throw new ForbiddenError({ message: 'Access denied' });
    }

    const doc = inspection.toObject ? inspection.toObject() : inspection;
    if (doc.inspectorUid) {
      // Try uid first, fall back to _id for legacy data
      let inspector = (await this.userDAO.findFirst(
        { uid: doc.inspectorUid, deletedAt: null },
        { populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' } }
      )) as any;
      if (!inspector) {
        inspector = (await this.userDAO.findFirst(
          { _id: doc.inspectorUid, deletedAt: null },
          { populate: { path: 'profile', select: 'personalInfo.firstName personalInfo.lastName' } }
        )) as any;
      }
      const info = inspector?.profile?.personalInfo;
      (doc as any).inspectorInfo = inspector
        ? {
            firstName: info?.firstName ?? '',
            lastName: info?.lastName ?? '',
            email: inspector.email,
          }
        : null;
    }

    // Tenants should only see the PM's final assessment (overallNotes), not the raw AI analysis
    if (userRole === 'tenant') {
      delete (doc as any).aiAnalysis;
    }

    // Sign S3 URLs for all media
    if (doc.media?.length) {
      await this.s3Service.signFileUrls(doc.media as any[]);
    }
    if (doc.reportDocument?.key) {
      await this.s3Service.signFileUrls([doc.reportDocument] as any[]);
    }
    if (doc.rooms?.length) {
      for (const room of doc.rooms) {
        if (room.media?.length) {
          await this.s3Service.signFileUrls(room.media as any[]);
        }
      }
    }

    return { success: true, data: doc };
  }

  async updateInspection(
    cuid: string,
    userId: string,
    userRole: string,
    iuid: string,
    data: IUpdateInspection,
    newFiles?: ExtractedMediaFile[]
  ): IPromiseReturnedData {
    const tenantFilter = userRole === 'tenant' ? userId : undefined;
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid, tenantFilter);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    const editableStatuses = [InspectionStatus.SCHEDULED, InspectionStatus.IN_PROGRESS];

    // Move-in inspections can be revised after rejection
    if (
      inspection.status === InspectionStatus.REJECTED &&
      inspection.type !== InspectionType.MOVE_OUT
    ) {
      editableStatuses.push(InspectionStatus.REJECTED);
    }

    if (!editableStatuses.includes(inspection.status)) {
      throw new BadRequestError({
        message: `Cannot update inspection in status: ${inspection.status}`,
      });
    }

    if (userRole === 'tenant') {
      if (toId(inspection.tenantId) !== userId) {
        throw new ForbiddenError({ message: 'Access denied' });
      }
    }

    const { mediaToRemove, rooms, ...rest } = data;
    const updates: Record<string, any> = { ...rest };

    let s3KeysToDelete: string[] = [];
    if (rooms) {
      const merged = this._mergeRoomMedia(inspection.rooms ?? [], rooms, mediaToRemove ?? []);
      updates.rooms = merged.rooms;
      s3KeysToDelete = merged.removedKeys;
    }

    if (s3KeysToDelete.length > 0) {
      this.emitterService.emit(EventTypes.DELETE_REMOTE_ASSET, s3KeysToDelete);
    }

    // Auto-advance to IN_PROGRESS on first update or when revising after rejection
    if (
      inspection.status === InspectionStatus.SCHEDULED ||
      inspection.status === InspectionStatus.REJECTED
    ) {
      updates.status = InspectionStatus.IN_PROGRESS;
      updates.rejectionReason = null;
    }

    // New files are saved in this same write, into the room their field name targets
    const uploads = await this.uploadInspectionMedia(newFiles, iuid, userId);
    const pushNewMedia = this._placeUploadedMedia(updates, uploads, userId);

    let updated: IInspectionDocument | null = null;
    try {
      updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
        $set: updates,
        ...(Object.keys(pushNewMedia).length && { $push: pushNewMedia }),
      });
    } finally {
      if (!updated) await this.removeUploadsAfterFailedWrite(uploads, iuid);
    }

    await this.notifyMediaAdded(cuid, iuid, uploads.length);
    return {
      success: true,
      message: 'Inspection updated',
      data: await this.withSignedMedia(updated!),
    };
  }

  async submitInspection(
    cuid: string,
    userId: string,
    userRole: string,
    iuid: string,
    newFiles?: ExtractedMediaFile[]
  ): IPromiseReturnedData {
    const tenantFilter = userRole === 'tenant' ? userId : undefined;
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid, tenantFilter);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    // Auto-advance scheduled → in_progress so submit is valid
    // (tenant may fill out the entire inspection without saving a draft first)
    if (inspection.status === InspectionStatus.SCHEDULED) {
      this._validateTransition(inspection.status, InspectionStatus.IN_PROGRESS);
      inspection.status = InspectionStatus.IN_PROGRESS;
      await this.inspectionDAO.updateById(inspection._id.toString(), {
        $set: { status: InspectionStatus.IN_PROGRESS },
      });
    }

    this._validateTransition(inspection.status, InspectionStatus.SUBMITTED);

    if (userRole === 'tenant') {
      if (toId(inspection.tenantId) !== userId) {
        throw new ForbiddenError({ message: 'Access denied' });
      }
    }

    const submitFields: Record<string, any> = {
      status: InspectionStatus.SUBMITTED,
      submittedAt: new Date(),
      completedDate: new Date(),
      conditionScore: this._computeConditionScore(inspection.rooms),
    };

    // Auto-compute overallCondition if not manually set
    if (!inspection.overallCondition || inspection.overallCondition === ConditionRating.NA) {
      submitFields.overallCondition = this._computeOverallCondition(inspection.rooms);
    }

    // Files sent with the submission are saved in the submitting write
    const uploads = await this.uploadInspectionMedia(newFiles, iuid, userId);
    const pushNewMedia = this._placeUploadedMedia(submitFields, uploads, userId);

    let updated: IInspectionDocument | null = null;
    try {
      updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
        $set: submitFields,
        ...(Object.keys(pushNewMedia).length && { $push: pushNewMedia }),
      });
    } finally {
      if (!updated) await this.removeUploadsAfterFailedWrite(uploads, iuid);
    }
    await this.notifyMediaAdded(cuid, iuid, uploads.length);

    this.emitterService.emit(EventTypes.INSPECTION_SUBMITTED, {
      iuid: inspection.iuid,
      cuid,
      inspectorUid: inspection.inspectorUid!,
      tenantId: toId(inspection.tenantId),
      type: inspection.type,
    });

    return {
      success: true,
      message: 'Inspection submitted',
      data: await this.withSignedMedia(updated!),
    };
  }

  async reviewInspection(
    cuid: string,
    iuid: string,
    userId: string,
    userRole: string,
    data: {
      overallCondition?: ConditionRating;
      overallNotes?: { text: string; html?: string };
      refundAmount?: number;
    }
  ): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    this._enforceNoSelfAction(inspection.inspectorUid, userId, userRole, 'review');

    this._validateTransition(inspection.status, InspectionStatus.PENDING_REVIEW);

    const updates: Record<string, any> = {
      status: InspectionStatus.PENDING_REVIEW,
    };

    if (data.overallCondition) {
      updates.overallCondition = data.overallCondition;
    }
    if (data.overallNotes) {
      updates.overallNotes = data.overallNotes;
    }
    if (
      data.refundAmount !== undefined &&
      inspection.refundInfo &&
      inspection.type === InspectionType.MOVE_OUT
    ) {
      if (data.refundAmount < 0 || data.refundAmount > inspection.refundInfo.amount) {
        throw new BadRequestError({
          message: `Refund amount must be between 0 and ${inspection.refundInfo.amount}`,
        });
      }
      updates['refundInfo.proposedRefund'] = data.refundAmount;
    }

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: updates,
    });

    this.emitterService.emit(EventTypes.INSPECTION_REVIEWED, {
      iuid: inspection.iuid,
      cuid,
      inspectorUid: inspection.inspectorUid!,
      tenantId: toId(inspection.tenantId),
      type: inspection.type,
    });

    return { success: true, message: 'Inspection review completed', data: updated! };
  }

  async approveInspection(
    cuid: string,
    iuid: string,
    userId: string,
    userRole: string,
    refundAmount?: number
  ): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    this._enforceNoSelfAction(inspection.inspectorUid, userId, userRole, 'approve');

    this._validateTransition(inspection.status, InspectionStatus.APPROVED);

    const updateFields: Record<string, any> = {
      status: InspectionStatus.APPROVED,
      approvedAt: new Date(),
    };

    // Process security deposit refund if applicable (move-out only)
    if (refundAmount !== undefined && !inspection.refundInfo) {
      throw new BadRequestError({
        message: 'This inspection does not have a security deposit to refund',
      });
    }

    // Without an explicit amount, honour the reviewed proposal (else the full deposit) —
    // the same rule acknowledgeInspection applies. isRefunded is set once the refund succeeds.
    const effectiveRefund =
      inspection.refundInfo && inspection.type === InspectionType.MOVE_OUT
        ? (refundAmount ?? this.defaultRefundAmount(inspection.refundInfo))
        : undefined;
    if (effectiveRefund !== undefined) {
      if (effectiveRefund < 0) {
        throw new BadRequestError({ message: 'Refund amount cannot be negative' });
      }
      if (effectiveRefund > inspection.refundInfo!.amount) {
        throw new BadRequestError({ message: 'Refund amount cannot exceed deposit amount' });
      }
      updateFields['refundInfo.proposedRefund'] = effectiveRefund;
    }

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: updateFields,
    });

    // Revert property/unit operational status if set during scheduling
    // Only revert if still 'maintenance' — if PM manually changed it, respect their override
    if (inspection.previousOperationalStatus) {
      if (inspection.propertyUnitId) {
        const currentUnit = await this.propertyUnitDAO.findFirst({
          _id: inspection.propertyUnitId,
        });
        if (currentUnit?.status === PropertyUnitStatusEnum.MAINTENANCE) {
          await this.propertyUnitDAO.updateById(inspection.propertyUnitId.toString(), {
            status: inspection.previousOperationalStatus,
          });
        }
      } else if (inspection.propertyId) {
        const currentProperty = await this.propertyDAO.findFirst({ _id: inspection.propertyId });
        if (currentProperty?.operationalStatus === 'maintenance') {
          await this.propertyDAO.updateById(inspection.propertyId.toString(), {
            operationalStatus: inspection.previousOperationalStatus,
          });
        }
      }
    }

    this.emitterService.emit(EventTypes.INSPECTION_APPROVED, {
      iuid: inspection.iuid,
      cuid,
      leaseId: toId(inspection.leaseId),
      tenantId: toId(inspection.tenantId),
      inspectorUid: inspection.inspectorUid,
      ...(inspection.refundInfo &&
        effectiveRefund !== undefined && {
          refundAmount: effectiveRefund,
          depositAmount: inspection.refundInfo.amount,
          currency: inspection.refundInfo.currency,
        }),
    });

    return { success: true, message: 'Inspection approved', data: updated! };
  }

  async acknowledgeInspection(cuid: string, userId: string, iuid: string): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid, userId);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    if (toId(inspection.tenantId) !== userId) {
      throw new ForbiddenError({ message: 'Access denied' });
    }

    this._validateTransition(inspection.status, InspectionStatus.APPROVED);

    const updateFields: Record<string, any> = {
      status: InspectionStatus.APPROVED,
      approvedAt: new Date(),
      tenantAcknowledgedAt: new Date(),
    };

    // Refund is initiated by the INSPECTION_APPROVED listener; isRefunded flips once it succeeds
    const effectiveRefund =
      inspection.refundInfo && inspection.type === InspectionType.MOVE_OUT
        ? this.defaultRefundAmount(inspection.refundInfo)
        : undefined;
    if (effectiveRefund !== undefined) {
      updateFields['refundInfo.proposedRefund'] = effectiveRefund;
    }

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: updateFields,
    });

    // Revert property/unit operational status
    if (inspection.previousOperationalStatus) {
      if (inspection.propertyUnitId) {
        const currentUnit = await this.propertyUnitDAO.findFirst({
          _id: inspection.propertyUnitId,
        });
        if (currentUnit?.status === PropertyUnitStatusEnum.MAINTENANCE) {
          await this.propertyUnitDAO.updateById(inspection.propertyUnitId.toString(), {
            status: inspection.previousOperationalStatus,
          });
        }
      } else if (inspection.propertyId) {
        const currentProperty = await this.propertyDAO.findFirst({ _id: inspection.propertyId });
        if (currentProperty?.operationalStatus === 'maintenance') {
          await this.propertyDAO.updateById(inspection.propertyId.toString(), {
            operationalStatus: inspection.previousOperationalStatus,
          });
        }
      }
    }

    this.emitterService.emit(EventTypes.INSPECTION_APPROVED, {
      iuid: inspection.iuid,
      cuid,
      leaseId: toId(inspection.leaseId),
      tenantId: toId(inspection.tenantId),
      inspectorUid: inspection.inspectorUid,
      ...(inspection.refundInfo &&
        effectiveRefund !== undefined && {
          refundAmount: effectiveRefund,
          depositAmount: inspection.refundInfo.amount,
          currency: inspection.refundInfo.currency,
        }),
    });

    return { success: true, message: 'Inspection acknowledged and approved', data: updated! };
  }

  async disputeInspection(
    cuid: string,
    userId: string,
    iuid: string,
    data: IDisputeInspection
  ): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid, userId);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    if (toId(inspection.tenantId) !== userId) {
      throw new ForbiddenError({ message: 'Access denied' });
    }

    if ((inspection.disputeCount ?? 0) >= InspectionService.MAX_DISPUTES) {
      throw new BadRequestError({
        message: `Maximum number of disputes (${InspectionService.MAX_DISPUTES}) reached. The property manager can now finalize the inspection.`,
      });
    }

    this._validateTransition(inspection.status, InspectionStatus.DISPUTED);

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: {
        status: InspectionStatus.DISPUTED,
        disputeNotes: data.disputeNotes,
      },
      $inc: { disputeCount: 1 },
    });

    this.emitterService.emit(EventTypes.INSPECTION_DISPUTED, {
      iuid: inspection.iuid,
      cuid,
      inspectorUid: inspection.inspectorUid!,
      tenantId: toId(inspection.tenantId),
      disputeNotes: data.disputeNotes.text,
    });

    return { success: true, message: 'Inspection disputed', data: updated! };
  }

  async rejectInspection(
    cuid: string,
    iuid: string,
    userId: string,
    userRole: string,
    reason: { text: string; html?: string }
  ): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    this._enforceNoSelfAction(inspection.inspectorUid, userId, userRole, 'reject');

    this._validateTransition(inspection.status, InspectionStatus.REJECTED);

    // Move-out: final rejection, no resubmission allowed
    // Move-in/routine: tenant can revise and resubmit
    const isFinal = inspection.type === InspectionType.MOVE_OUT;

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: {
        status: InspectionStatus.REJECTED,
        rejectionReason: reason,
      },
    });

    this.emitterService.emit(EventTypes.INSPECTION_REJECTED, {
      iuid: inspection.iuid,
      cuid,
      inspectorUid: inspection.inspectorUid!,
      tenantId: toId(inspection.tenantId),
      reason: reason.text,
      isFinal,
    });

    const message = isFinal
      ? 'Inspection rejected (final)'
      : 'Inspection rejected — can be revised and resubmitted';

    return { success: true, message, data: updated! };
  }

  async cancelInspection(cuid: string, iuid: string): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    this._validateTransition(inspection.status, InspectionStatus.CANCELLED);

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: { status: InspectionStatus.CANCELLED },
    });

    // Revert property/unit operational status if set during scheduling
    // Only revert if still 'maintenance' — if PM manually changed it, respect their override
    if (inspection.previousOperationalStatus) {
      if (inspection.propertyUnitId) {
        const currentUnit = await this.propertyUnitDAO.findFirst({
          _id: inspection.propertyUnitId,
        });
        if (currentUnit?.status === PropertyUnitStatusEnum.MAINTENANCE) {
          await this.propertyUnitDAO.updateById(inspection.propertyUnitId.toString(), {
            status: inspection.previousOperationalStatus,
          });
        }
      } else if (inspection.propertyId) {
        const currentProperty = await this.propertyDAO.findFirst({ _id: inspection.propertyId });
        if (currentProperty?.operationalStatus === 'maintenance') {
          await this.propertyDAO.updateById(inspection.propertyId.toString(), {
            operationalStatus: inspection.previousOperationalStatus,
          });
        }
      }
    }

    this.emitterService.emit(EventTypes.INSPECTION_CANCELLED, {
      iuid: inspection.iuid,
      cuid,
      tenantId: inspection.tenantId ? toId(inspection.tenantId) : undefined,
      type: inspection.type,
    });

    return { success: true, message: 'Inspection cancelled', data: updated! };
  }

  async addNote(
    cuid: string,
    userId: string,
    userRole: string,
    iuid: string,
    data: { note: string; html?: string }
  ): IPromiseReturnedData {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    if (userRole === 'tenant' && toId(inspection.tenantId) !== userId) {
      throw new ForbiddenError({ message: 'Access denied' });
    }

    const user = await this.userDAO.findById(userId);
    const authorName = user?.fullname || user?.email || 'Unknown';

    const updated = await this.inspectionDAO.updateById(inspection._id.toString(), {
      $push: {
        notes: {
          note: data.note,
          html: data.html,
          author: authorName,
          authorId: userId,
          timestamp: new Date(),
        },
      },
    });

    return { success: true, message: 'Note added', data: updated! };
  }

  async softDeleteInspection(
    cuid: string,
    iuid: string
  ): Promise<{ success: boolean; message: string }> {
    const inspection = await this.inspectionDAO.getByIuid(iuid, cuid);
    if (!inspection) {
      throw new NotFoundError({ message: 'Inspection not found' });
    }

    await this.inspectionDAO.archiveDocument(inspection._id.toString());
    return { success: true, message: 'Inspection deleted' };
  }

  // ─── Cron: Daily Reminders ───────────────────────────────────────────────────

  async sendInspectionReminders(): Promise<void> {
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    const upcoming = await this.listAllInspections({
      status: InspectionStatus.SCHEDULED,
      scheduledDate: { $gte: now, $lte: tomorrow },
      deletedAt: null,
    });

    for (const inspection of upcoming.items) {
      this.emitterService.emit(EventTypes.INSPECTION_REMINDER, {
        iuid: inspection.iuid,
        cuid: inspection.cuid,
        propertyId: inspection.propertyId.toString(),
        tenantId: toId(inspection.tenantId),
        type: inspection.type,
        scheduledDate: inspection.scheduledDate,
      });
    }

    this.log.info(`Sent ${upcoming.items.length} inspection reminders`);
  }

  // ─── Deposit & Renewal Helpers ───────────────────────────────────────────────

  /**
   * The lease's security-deposit payment record (security + pet deposit). Renewals carry the
   * deposit forward, so the previousLeaseId chain is walked back until a record is found.
   */
  async findLeaseDepositPayment(
    cuid: string,
    lease: Pick<ILeaseDocument, '_id' | 'previousLeaseId'>
  ): Promise<IPaymentDocument | null> {
    let currentLease: Pick<ILeaseDocument, '_id' | 'previousLeaseId'> | null = lease;
    for (let hop = 0; currentLease && hop < MAX_LEASE_CHAIN_HOPS; hop++) {
      const deposit = await this.paymentDAO.findFirst(
        {
          cuid,
          lease: currentLease._id,
          paymentType: PaymentRecordType.SECURITY_DEPOSIT,
          status: { $ne: PaymentRecordStatus.CANCELLED },
          deletedAt: null,
        },
        { sort: { createdAt: -1 } }
      );
      if (deposit) return deposit;
      if (!currentLease.previousLeaseId) return null;
      currentLease = await this.leaseDAO.findFirst({
        _id: currentLease.previousLeaseId,
        cuid,
        deletedAt: null,
      });
    }
    return null;
  }

  /**
   * Refund ceiling for a move-out inspection: the paid deposit (security + pet) minus anything
   * already refunded. Without a deposit record (collected outside the app) the lease's
   * configured security + pet deposit is used; an unpaid deposit has nothing to refund.
   */
  private async resolveRefundableDeposit(
    cuid: string,
    lease: ILeaseDocument
  ): Promise<{ amount: number; currency: string }> {
    const deposit = await this.findLeaseDepositPayment(cuid, lease);
    const currency = deposit?.currency || lease.fees?.currency || 'USD';

    if (!deposit) {
      const configuredDeposit =
        (lease.fees?.securityDeposit || 0) + (lease.petPolicy?.deposit || 0);
      return { amount: configuredDeposit, currency };
    }
    if (deposit.status !== PaymentRecordStatus.PAID) {
      return { amount: 0, currency };
    }
    return {
      amount: Math.max(0, deposit.baseAmount - (deposit.refund?.amount || 0)),
      currency,
    };
  }

  private defaultRefundAmount(refundInfo: { amount: number; proposedRefund?: number }): number {
    return refundInfo.proposedRefund ?? refundInfo.amount;
  }

  /**
   * True while a renewal of this lease is in progress (or expected via autoRenew / a pending
   * tenant request), so no move-out inspection should be auto-scheduled. A declined,
   * cancelled or expired renewal means the tenant is leaving.
   */
  private async isRenewalPending(lease: ILeaseDocument): Promise<boolean> {
    try {
      const latestRenewal = await this.leaseDAO.findFirst(
        { previousLeaseId: lease._id, cuid: lease.cuid, deletedAt: null },
        { sort: { createdAt: -1 } }
      );
      if (latestRenewal) {
        const signatureDeclined =
          latestRenewal.eSignature?.status === ILeaseESignatureStatusEnum.DECLINED;
        return RENEWAL_IN_PROGRESS_STATUSES.includes(latestRenewal.status) && !signatureDeclined;
      }

      if (lease.renewalRequest?.status === 'rejected') return false;
      return lease.renewalRequest?.status === 'pending' || lease.renewalOptions?.autoRenew === true;
    } catch (error) {
      this.log.error({ error, luid: lease.luid }, 'Renewal check failed — treating as no renewal');
      return false;
    }
  }

  /**
   * A stale move-out inspection with a deposit but no proposed refund is not auto-approved.
   * The PM is asked to decide; touching the inspection restarts the 7-day clock so the
   * reminder repeats weekly rather than nightly.
   */
  private async holdForRefundDecision(
    inspection: any,
    systemBotId: Awaited<ReturnType<typeof getSystemBotUserId>>
  ): Promise<void> {
    await this.inspectionDAO.updateById(inspection._id.toString(), {
      $set: { updatedAt: new Date() },
      ...(systemBotId && {
        $push: {
          notes: {
            note: 'Not auto-closed: the tenant did not respond, but no deposit refund amount has been proposed. A property manager must approve this inspection with a refund amount.',
            author: 'System',
            authorId: systemBotId,
            timestamp: new Date(),
          },
        },
      }),
    });

    try {
      const property = await this.propertyDAO.findFirst(
        { _id: inspection.propertyId },
        { select: 'managedBy' }
      );
      const inspector = inspection.inspectorUid
        ? await this.userDAO.findFirst({ uid: inspection.inspectorUid, deletedAt: null })
        : null;
      const recipient =
        toId(property?.managedBy) || toId(inspector?._id) || toId(inspection.createdBy);
      if (!recipient) return;

      await this.notificationService.createNotification(
        inspection.cuid,
        NotificationTypeEnum.INSPECTION,
        {
          cuid: inspection.cuid,
          type: NotificationTypeEnum.INSPECTION,
          title: 'Deposit Refund Decision Needed',
          message:
            'The tenant has not responded to a move-out inspection for 7 days. Approve it with the deposit refund amount to close it.',
          recipientType: RecipientTypeEnum.INDIVIDUAL,
          recipient,
          priority: NotificationPriorityEnum.HIGH,
          actionUrl: `/inspections/${inspection.cuid}/${inspection.iuid}`,
        }
      );
    } catch (error) {
      this.log.error(
        { error, iuid: inspection.iuid },
        'Failed to notify PM about pending deposit refund decision'
      );
    }
  }

  // ─── Event Handlers ──────────────────────────────────────────────────────────

  /**
   * refundInfo.isRefunded only flips once a deposit refund has actually succeeded. The
   * inspection may sit on a renewal of the lease that holds the deposit record.
   */
  private async handlePaymentRefunded(payload: PaymentRefundedPayload): Promise<void> {
    try {
      const payment = await this.paymentDAO.findFirst({
        pytuid: payload.pytuid,
        cuid: payload.cuid,
        deletedAt: null,
      });
      if (!payment?.lease || payment.paymentType !== PaymentRecordType.SECURITY_DEPOSIT) return;

      const leaseIds = [payment.lease];
      for (let hop = 0; hop < MAX_LEASE_CHAIN_HOPS; hop++) {
        const renewal = await this.leaseDAO.findFirst({
          previousLeaseId: leaseIds[leaseIds.length - 1],
          cuid: payload.cuid,
          deletedAt: null,
        });
        if (!renewal) break;
        leaseIds.push(renewal._id);
      }

      await this.inspectionDAO.updateMany(
        {
          cuid: payload.cuid,
          leaseId: { $in: leaseIds },
          type: InspectionType.MOVE_OUT,
          status: InspectionStatus.APPROVED,
          'refundInfo.isRefunded': false,
          deletedAt: null,
        } as any,
        { $set: { 'refundInfo.isRefunded': true } }
      );
    } catch (error) {
      this.log.error(
        { error, pytuid: payload.pytuid, cuid: payload.cuid },
        'Failed to mark move-out inspection deposit as refunded'
      );
    }
  }

  private async handleLeaseTerminated(payload: LeaseTerminatedPayload): Promise<void> {
    try {
      const terminalStatuses = [InspectionStatus.APPROVED, InspectionStatus.CANCELLED];

      // Move-out inspections are kept: the terminated lease still needs one for the deposit
      // refund and offboarding (OffboardingService schedules it on this same event).
      const openInspections = await this.inspectionDAO.list(
        {
          leaseId: payload.leaseId,
          cuid: payload.cuid,
          type: { $ne: InspectionType.MOVE_OUT },
          status: { $nin: terminalStatuses },
          deletedAt: null,
        } as any,
        { limit: 50 }
      );

      for (const inspection of openInspections.items) {
        await this.inspectionDAO.updateById(inspection._id.toString(), {
          $set: { status: InspectionStatus.CANCELLED },
        });

        this.emitterService.emit(EventTypes.INSPECTION_CANCELLED, {
          iuid: inspection.iuid,
          cuid: payload.cuid,
          tenantId: inspection.tenantId ? toId(inspection.tenantId) : undefined,
          type: inspection.type,
        });
      }

      if (openInspections.items.length > 0) {
        this.log.info(
          `Cancelled ${openInspections.items.length} inspection(s) for terminated lease ${payload.luid}`
        );
      }
    } catch (error) {
      this.log.error(
        { error, leaseId: payload.leaseId, cuid: payload.cuid },
        'Failed to cancel inspections for terminated lease'
      );
    }
  }

  private async handleLeaseActivated(payload: LeaseESignatureCompletedPayload): Promise<void> {
    try {
      const lease = await this.leaseDAO.findFirst({ luid: payload.luid, cuid: payload.cuid });
      if (!lease) {
        this.log.warn(
          { luid: payload.luid, cuid: payload.cuid },
          'Lease not found for auto-schedule move-in inspection'
        );
        return;
      }
      if (!lease.autoScheduleInspection?.moveIn) {
        this.log.info({ luid: payload.luid }, 'Auto-schedule move-in disabled, skipping');
        return;
      }
      if (!(await hasPlanFeature(this.subscriptionService, payload.cuid, 'inspectionService'))) {
        this.log.info(
          { luid: payload.luid },
          'Plan has no inspections, move-in not auto-scheduled'
        );
        return;
      }

      const existing = await this.inspectionDAO.findFirst({
        leaseId: lease._id,
        type: InspectionType.MOVE_IN,
        cuid: payload.cuid,
        deletedAt: null,
      });
      if (existing) {
        this.log.info(
          { luid: payload.luid },
          'Move-in inspection already exists, skipping auto-schedule'
        );
        return;
      }

      const moveInDate = lease.duration.moveInDate || lease.duration.startDate;
      const today = new Date();
      const scheduledDate = moveInDate < today ? today : moveInDate;

      await this.scheduleInspection(payload.cuid, payload.propertyManagerId, {
        type: InspectionType.MOVE_IN,
        leaseId: payload.luid,
        scheduledDate,
      });

      this.log.info(
        { luid: payload.luid, cuid: payload.cuid },
        'Auto-scheduled move-in inspection'
      );
    } catch (error) {
      this.log.error({ error, luid: payload.luid }, 'Failed to auto-schedule move-in inspection');
    }
  }

  async checkUpcomingLeaseExpirations(): Promise<void> {
    const now = dayjs();

    // 7 days out — auto-schedule move-out if opted in
    const sevenDaysOut = now.add(7, 'day');
    const sevenDayStart = sevenDaysOut.startOf('day').toDate();
    const sevenDayEnd = sevenDaysOut.endOf('day').toDate();

    const BATCH_SIZE = 100;
    let autoScheduledCount = 0;
    let autoSchedulePage = 1;
    let hasMoreAutoSchedule = true;

    while (hasMoreAutoSchedule) {
      const autoScheduleLeases = await this.leaseDAO.list(
        {
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $gte: sevenDayStart, $lte: sevenDayEnd },
          'autoScheduleInspection.moveOut': true,
          deletedAt: null,
        } as any,
        {
          limit: BATCH_SIZE,
          skip: (autoSchedulePage - 1) * BATCH_SIZE,
          populate: { path: 'property.id', select: 'managedBy' },
        }
      );

      for (const lease of autoScheduleLeases.items) {
        try {
          const existing = await this.inspectionDAO.findFirst({
            leaseId: lease._id,
            type: InspectionType.MOVE_OUT,
            cuid: lease.cuid,
            deletedAt: null,
          });
          if (existing) continue;
          if (!(await hasPlanFeature(this.subscriptionService, lease.cuid, 'inspectionService')))
            continue;

          if (await this.isRenewalPending(lease)) {
            this.log.info(
              { luid: lease.luid },
              'Renewal in progress — move-out not auto-scheduled'
            );
            continue;
          }

          const populatedProperty = lease.property?.id as any;
          const managerId = toId(populatedProperty?.managedBy) || toId(lease.createdBy);
          const inspectionDate = dayjs(lease.duration.endDate).subtract(1, 'day').toDate();
          await this.scheduleInspection(lease.cuid, managerId, {
            type: InspectionType.MOVE_OUT,
            leaseId: lease.luid,
            scheduledDate: inspectionDate,
            refundDeposit: true,
          });
          autoScheduledCount++;
          this.log.info({ luid: lease.luid }, 'Auto-scheduled move-out inspection');
        } catch (error) {
          this.log.error(
            { error, luid: lease.luid },
            'Failed to auto-schedule move-out inspection'
          );
        }
      }

      hasMoreAutoSchedule = autoScheduleLeases.items.length === BATCH_SIZE;
      autoSchedulePage++;
    }

    // 14 days out — send reminder if move-out auto-schedule is off
    const fourteenDaysOut = now.add(14, 'day');
    const fourteenDayStart = fourteenDaysOut.startOf('day').toDate();
    const fourteenDayEnd = fourteenDaysOut.endOf('day').toDate();

    let reminderCount = 0;
    let reminderPage = 1;
    let hasMoreReminders = true;

    while (hasMoreReminders) {
      const reminderLeases = await this.leaseDAO.list(
        {
          status: LeaseStatus.ACTIVE,
          'duration.endDate': { $gte: fourteenDayStart, $lte: fourteenDayEnd },
          $or: [
            { 'autoScheduleInspection.moveOut': false },
            { 'autoScheduleInspection.moveOut': { $exists: false } },
          ],
          deletedAt: null,
        } as any,
        { limit: BATCH_SIZE, skip: (reminderPage - 1) * BATCH_SIZE }
      );

      for (const lease of reminderLeases.items) {
        if (await this.isRenewalPending(lease)) continue;

        this.emitterService.emit(EventTypes.INSPECTION_REMINDER, {
          cuid: lease.cuid,
          luid: lease.luid,
          propertyId: toId(lease.property?.id),
          tenantId: toId(lease.tenantId),
          type: InspectionType.MOVE_OUT,
          scheduledDate: lease.duration.endDate,
        });
        reminderCount++;
      }

      hasMoreReminders = reminderLeases.items.length === BATCH_SIZE;
      reminderPage++;
    }

    this.log.info(
      `Move-out check: ${autoScheduledCount} auto-scheduled, ${reminderCount} reminders sent`
    );
  }

  // ─── Cron: Auto-Close Unresponsive Move-Out Inspections ──────────────────────

  private async autoCloseUnresponsiveInspections(): Promise<void> {
    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const staleInspections = await this.listAllInspections({
        type: InspectionType.MOVE_OUT,
        status: InspectionStatus.PENDING_REVIEW,
        updatedAt: { $lte: sevenDaysAgo },
        deletedAt: null,
      });

      if (staleInspections.items.length === 0) {
        this.log.info('No unresponsive move-out inspections to auto-close');
        return;
      }

      this.log.info(
        `Auto-closing ${staleInspections.items.length} unresponsive move-out inspection(s)`
      );

      let processed = 0;

      for (const inspection of staleInspections.items) {
        try {
          // notes.authorId must be a user ObjectId, so the system bot authors the note;
          // without a seeded bot the inspection still closes, just without the note.
          const systemBotId = await getSystemBotUserId();

          // Never forfeit a deposit by default: without the PM's proposed refund the
          // inspection waits for the PM to decide the amount.
          const proposedRefund = inspection.refundInfo?.proposedRefund;
          if (inspection.refundInfo && proposedRefund == null) {
            await this.holdForRefundDecision(inspection, systemBotId);
            continue;
          }

          const updateFields: Record<string, any> = {
            status: InspectionStatus.APPROVED,
            approvedAt: new Date(),
          };

          const noResponseNote = 'Auto-closed: tenant did not respond within 7 days of submission.';
          const closingNote = inspection.refundInfo
            ? `${noResponseNote} Deposit refund proposed by the property manager: ${FinancialCalculator.formatCurrency(proposedRefund, inspection.refundInfo.currency)}.`
            : noResponseNote;

          await this.inspectionDAO.updateById(inspection._id.toString(), {
            $set: updateFields,
            ...(systemBotId && {
              $push: {
                notes: {
                  note: closingNote,
                  author: 'System',
                  authorId: systemBotId,
                  timestamp: new Date(),
                },
              },
            }),
          });

          // Revert property/unit operational status if set during scheduling
          // Only revert if still 'maintenance' — if PM manually changed it, respect their override
          if (inspection.previousOperationalStatus) {
            if (inspection.propertyUnitId) {
              const currentUnit = await this.propertyUnitDAO.findFirst({
                _id: inspection.propertyUnitId,
              });
              if (currentUnit?.status === PropertyUnitStatusEnum.MAINTENANCE) {
                await this.propertyUnitDAO.updateById(inspection.propertyUnitId.toString(), {
                  status: inspection.previousOperationalStatus,
                });
              }
            } else if (inspection.propertyId) {
              const currentProperty = await this.propertyDAO.findFirst({
                _id: inspection.propertyId,
              });
              if (currentProperty?.operationalStatus === 'maintenance') {
                await this.propertyDAO.updateById(inspection.propertyId.toString(), {
                  operationalStatus: inspection.previousOperationalStatus,
                });
              }
            }
          }

          this.emitterService.emit(EventTypes.INSPECTION_APPROVED, {
            iuid: inspection.iuid,
            cuid: inspection.cuid,
            leaseId: toId(inspection.leaseId),
            tenantId: toId(inspection.tenantId),
            inspectorUid: inspection.inspectorUid,
            ...(inspection.refundInfo && {
              refundAmount: proposedRefund,
              depositAmount: inspection.refundInfo.amount,
              currency: inspection.refundInfo.currency,
            }),
          });

          processed++;
          this.log.info(
            { iuid: inspection.iuid, leaseId: toId(inspection.leaseId) },
            'Auto-closed unresponsive move-out inspection'
          );
        } catch (error: any) {
          this.log.error(
            { iuid: inspection.iuid, error: error.message },
            'Failed to auto-close inspection'
          );
        }
      }

      this.log.info(
        `Auto-close completed: ${processed}/${staleInspections.items.length} processed`
      );
    } catch (error) {
      this.log.error({ error }, 'Error in autoCloseUnresponsiveInspections cron');
    }
  }

  // ─── Cron: Auto-Cancel Expired Scheduled Inspections ─────────────────────────

  private async autoCancelExpiredScheduledInspections(): Promise<void> {
    try {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const expiredInspections = await this.listAllInspections({
        status: InspectionStatus.SCHEDULED,
        scheduledDate: { $lte: sevenDaysAgo },
        deletedAt: null,
      });

      if (expiredInspections.items.length === 0) {
        this.log.info('No expired scheduled inspections to auto-cancel');
        return;
      }

      this.log.info(
        `Auto-cancelling ${expiredInspections.items.length} expired scheduled inspection(s)`
      );

      let processed = 0;

      for (const inspection of expiredInspections.items) {
        try {
          await this.inspectionDAO.updateById(inspection._id.toString(), {
            $set: {
              status: InspectionStatus.CANCELLED,
            },
            ...(inspection.previousOperationalStatus && {
              $unset: { previousOperationalStatus: 1 },
            }),
            $push: {
              notes: {
                note: 'Auto-cancelled: inspection was not started within 7 days of the scheduled date.',
                author: 'System',
                authorId: inspection.createdBy,
                timestamp: new Date(),
              },
            },
          });

          // Revert property/unit status if it was set to maintenance
          if (inspection.previousOperationalStatus) {
            if (inspection.propertyUnitId) {
              const currentUnit = await this.propertyUnitDAO.findById(
                toId(inspection.propertyUnitId)
              );
              if (currentUnit?.status === PropertyUnitStatusEnum.MAINTENANCE) {
                await this.propertyUnitDAO.updateById(toId(inspection.propertyUnitId), {
                  status: inspection.previousOperationalStatus,
                });
              }
            } else if (inspection.propertyId) {
              await this.propertyDAO.updateById(toId(inspection.propertyId), {
                operationalStatus: inspection.previousOperationalStatus,
              });
            }
          }

          this.emitterService.emit(EventTypes.INSPECTION_CANCELLED, {
            iuid: inspection.iuid,
            cuid: inspection.cuid,
            tenantId: inspection.tenantId ? toId(inspection.tenantId) : undefined,
            type: inspection.type,
          });

          processed++;
          this.log.info(
            { iuid: inspection.iuid, cuid: inspection.cuid },
            'Auto-cancelled expired scheduled inspection'
          );
        } catch (error: any) {
          this.log.error(
            { iuid: inspection.iuid, error: error.message },
            'Failed to auto-cancel expired inspection'
          );
        }
      }

      this.log.info(
        `Auto-cancel completed: ${processed}/${expiredInspections.items.length} processed`
      );
    } catch (error) {
      this.log.error({ error }, 'Error in autoCancelExpiredScheduledInspections cron');
    }
  }

  // ─── Report document persistence (called by upload worker after S3 upload) ────

  /** Saves the generated report PDF; returns what the worker needs to notify the client. */
  // ─── Uploaded media (saved during the request that sent it) ──────────────────

  private uploadInspectionMedia(
    files: ExtractedMediaFile[] | undefined,
    iuid: string,
    actorId: string
  ): Promise<UploadResult[]> {
    if (!files?.length) return Promise.resolve([]);
    return this.mediaUploadService.uploadRequestFiles(
      { scannedFiles: files },
      { resourceName: 'inspection', resourceId: iuid, fieldName: 'media', actorId }
    );
  }

  /** The write that would have referenced these files failed, so nothing points at them. */
  private async removeUploadsAfterFailedWrite(uploads: UploadResult[], iuid: string) {
    if (!uploads.length) return;
    try {
      await this.mediaUploadService.removeUploadedFiles(uploads);
    } catch (error) {
      this.log.error({ error, iuid }, 'Failed to remove files uploaded for a failed write');
    }
  }

  /** Lets everyone viewing the inspection in this client refetch it with the new media. */
  private async notifyMediaAdded(cuid: string, iuid: string, count: number): Promise<void> {
    if (!count) return;
    try {
      await this.sseService.broadcastToClient(
        cuid,
        { resource: 'inspection', action: 'media-updated', resourceUId: iuid, count },
        'resource-event'
      );
    } catch (error) {
      this.log.warn({ error, iuid }, 'SSE media-updated notify failed (non-fatal)');
    }
  }

  /**
   * Adds uploaded files to the update being written. A file whose field names a room
   * (rooms[N][media][i][file]) joins that room; any other file joins the top-level media.
   * When the update replaces `rooms`, room files are appended to the replacement list —
   * Mongo rejects a $push into rooms.N.media alongside a $set of rooms. Returns the $push
   * for everything not merged into the $set.
   */
  private _placeUploadedMedia(
    updates: Record<string, any>,
    uploads: UploadResult[],
    actorId: string
  ): Record<string, { $each: IInspectionMedia[] }> {
    const push: Record<string, { $each: IInspectionMedia[] }> = {};
    const append = (path: string, item: IInspectionMedia) => {
      push[path] = push[path] ?? { $each: [] };
      push[path].$each.push(item);
    };

    for (const upload of uploads) {
      const item = {
        url: upload.url,
        key: upload.key,
        filename: upload.filename,
        uploadedBy: new Types.ObjectId(actorId),
        uploadedAt: new Date(),
        status: 'active',
      } as IInspectionMedia;
      const roomMatch = upload.fieldName?.match(/^rooms\[(\d+)\]\[media\]/);
      const roomIndex = roomMatch ? parseInt(roomMatch[1], 10) : undefined;

      if (roomIndex === undefined) {
        append('media', item);
      } else if (!Array.isArray(updates.rooms)) {
        append(`rooms.${roomIndex}.media`, item);
      } else if (updates.rooms[roomIndex]) {
        const room = updates.rooms[roomIndex];
        room.media = [...(room.media ?? []), item];
      } else {
        // The replacement rooms list has no such room; keep the file on the inspection
        append('media', item);
      }
    }

    return push;
  }

  /** Signs media URLs on a written inspection like a read does, so new files show at once. */
  private async withSignedMedia(inspection: IInspectionDocument) {
    const doc: any = inspection?.toObject ? inspection.toObject() : inspection;
    if (!doc) return doc;
    if (doc.media?.length) await this.s3Service.signFileUrls(doc.media);
    for (const room of doc.rooms ?? []) {
      if (room.media?.length) await this.s3Service.signFileUrls(room.media);
    }
    return doc;
  }

  // ─── Private ─────────────────────────────────────────────────────────────────

  private static readonly SELF_ACTION_EXEMPT_ROLES = new Set(['super-admin', 'admin']);

  /**
   * Resolves the inspector to a real user uid. A client-supplied inspector must be a uid of a
   * user connected to this client; otherwise the scheduling actor (a User _id) becomes the
   * inspector. Never falls back to writing an _id into inspectorUid.
   */
  private async _resolveInspectorUid(
    cuid: string,
    actorUserId: string,
    requestedInspectorUid?: string
  ): Promise<string> {
    if (requestedInspectorUid) {
      const inspector = await this.userDAO.findFirst(
        {
          uid: requestedInspectorUid,
          cuids: { $elemMatch: { cuid, isConnected: true } },
          deletedAt: null,
        },
        { projection: 'uid' }
      );
      if (!inspector?.uid) {
        throw new BadRequestError({ message: 'Inspector not found' });
      }
      return inspector.uid;
    }

    const actor = Types.ObjectId.isValid(actorUserId)
      ? await this.userDAO.findFirst({ _id: actorUserId, deletedAt: null }, { projection: 'uid' })
      : null;
    if (!actor?.uid) {
      throw new BadRequestError({ message: 'Inspector not found' });
    }
    return actor.uid;
  }

  /** Both ids are user uids (controllers pass currentuser.uid). */
  private _enforceNoSelfAction(
    inspectorUid: string | undefined,
    actorUid: string,
    userRole: string,
    action: string
  ): void {
    if (InspectionService.SELF_ACTION_EXEMPT_ROLES.has(userRole)) return;
    if (inspectorUid && inspectorUid === actorUid) {
      throw new ForbiddenError({
        message: `Inspector cannot ${action} their own inspection`,
      });
    }
  }

  private _validateTransition(current: InspectionStatus, next: InspectionStatus): void {
    const allowed = ALLOWED_INSPECTION_TRANSITIONS[current];
    if (!allowed || !allowed.includes(next)) {
      throw new BadRequestError({ message: `Cannot transition from ${current} to ${next}` });
    }
  }

  /**
   * Builds the rooms to persist on update without trusting client-sent media: every media entry
   * comes from the stored inspection, matched by S3 key, so a client can neither inject keys
   * (which would later be signed or deleted) nor persist expiring signed URLs.
   *
   * mediaToRemove indices are recorded by the UI as it splices its local copy, so they are
   * replayed in order against the stored lists. New uploads are appended at the end, so earlier
   * indices stay valid. Stored media the payload omits (e.g. uploaded after the page loaded)
   * stays in its room; only explicitly removed media is dropped and its S3 key returned.
   */
  private _mergeRoomMedia(
    storedRooms: IInspectionRoom[],
    submittedRooms: Partial<IInspectionRoom>[],
    mediaToRemove: { roomIndex: number; mediaIndex: number }[]
  ): { rooms: Partial<IInspectionRoom>[]; removedKeys: string[] } {
    const toPlain = (m: any): IInspectionMedia =>
      typeof m?.toObject === 'function' ? m.toObject() : m;
    const remainingByRoom = storedRooms.map((room) => (room.media ?? []).map(toPlain));

    const removedKeys: string[] = [];
    for (const { roomIndex, mediaIndex } of mediaToRemove) {
      const roomMedia = remainingByRoom[roomIndex];
      if (!roomMedia?.[mediaIndex]) continue;
      const [removed] = roomMedia.splice(mediaIndex, 1);
      if (removed.key) removedKeys.push(removed.key);
    }

    const storedByKey = new Map<string, IInspectionMedia>();
    for (const item of remainingByRoom.flat()) {
      if (item.key) storedByKey.set(item.key, item);
    }

    const claimedKeys = new Set<string>();
    const roomsWithClaimedMedia = submittedRooms.map((room) => {
      const claimed: IInspectionMedia[] = [];
      for (const { key } of room.media ?? []) {
        const storedItem = key ? storedByKey.get(key) : undefined;
        if (!storedItem || claimedKeys.has(key!)) continue;
        claimedKeys.add(key!);
        claimed.push(storedItem);
      }
      return { room, claimed };
    });

    const rooms = roomsWithClaimedMedia.map(({ room, claimed }, index) => {
      const unclaimedStored = (remainingByRoom[index] ?? []).filter(
        (item) => !item.key || !claimedKeys.has(item.key)
      );
      return { ...room, media: [...claimed, ...unclaimedStored] };
    });

    return { rooms, removedKeys };
  }

  private _averageConditionScore(rooms: IInspectionRoom[]): number | null {
    const scoreMap: Record<string, number> = {
      excellent: 4,
      good: 3,
      fair: 2,
      poor: 1,
    };
    let total = 0;
    let count = 0;

    for (const room of rooms) {
      for (const item of room.items) {
        const score = scoreMap[item.condition];
        if (score !== undefined) {
          total += score;
          count++;
        }
      }
    }

    return count === 0 ? null : total / count;
  }

  private _computeOverallCondition(rooms: IInspectionRoom[]): ConditionRating {
    const avg = this._averageConditionScore(rooms);
    if (avg === null) return ConditionRating.NA;

    // Find lowest item score across all rooms — cap overall one tier above worst
    const scoreMap: Record<string, number> = { excellent: 4, good: 3, fair: 2, poor: 1 };
    let minScore = 4;
    for (const room of rooms) {
      for (const item of room.items) {
        const s = scoreMap[item.condition];
        if (s !== undefined && s < minScore) minScore = s;
      }
    }
    // Cap overall rating one tier above the worst item — a single "poor" item
    // prevents a "good" overall rating regardless of how high the average is.
    const effectiveAvg = Math.min(avg, minScore + 1);

    if (effectiveAvg >= 3.5) return ConditionRating.EXCELLENT;
    if (effectiveAvg >= 2.5) return ConditionRating.GOOD;
    if (effectiveAvg >= 1.5) return ConditionRating.FAIR;
    return ConditionRating.POOR;
  }

  private _computeConditionScore(rooms: IInspectionRoom[]): number {
    const avg = this._averageConditionScore(rooms);
    if (avg === null) return 0;
    return Math.round((avg / 4) * 100);
  }
}
