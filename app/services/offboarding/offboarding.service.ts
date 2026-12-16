import dayjs from 'dayjs';
import Logger from 'bunyan';
import { t } from '@shared/languages';
import { UserDAO } from '@dao/userDAO';
import { LeaseDAO } from '@dao/leaseDAO';
import { ClientDAO } from '@dao/clientDAO';
import { VendorDAO } from '@dao/vendorDAO';
import { LeaseCache } from '@caching/index';
import { PaymentDAO } from '@dao/paymentDAO';
import { InvoiceDAO } from '@dao/invoiceDAO';
import { PropertyDAO } from '@dao/propertyDAO';
import { LeaseService } from '@services/lease';
import { PipelineStage, Types } from 'mongoose';
import { UserCache } from '@caching/user.cache';
import { AuthCache } from '@caching/auth.cache';
import { EmailQueue } from '@queues/email.queue';
import { InspectionDAO } from '@dao/inspectionDAO';
import { FinancialCalculator } from '@utils/financial';
import { PropertyUnitDAO } from '@dao/propertyUnitDAO';
import { SSEService } from '@services/sse/sse.service';
import { IUserDocument } from '@interfaces/user.interface';
import { EventEmitterService } from '@services/eventEmitter';
import { InvoiceStatus } from '@interfaces/invoice.interface';
import { ROLE_GROUPS } from '@shared/constants/roles.constants';
import { MaintenanceRequestDAO } from '@dao/maintenanceRequestDAO';
import { LeaseRenewalService } from '@services/lease/leaseRenewal.service';
import { InspectionService } from '@services/inspection/inspection.service';
import { PropertyUnitStatusEnum } from '@interfaces/propertyUnit.interface';
import { ValidationRequestError, BadRequestError } from '@shared/customErrors';
import { buildSystemRequestContext, getSystemBotUserId } from '@utils/systemBot';
import { NotificationService } from '@services/notification/notification.service';
import { LEASE_CONSTANTS, iterateInPages, createLogger, toId } from '@utils/index';
import { InspectionStatus, InspectionType } from '@interfaces/inspection.interface';
import { InspectionApprovedPayload, EventTypes } from '@interfaces/events.interface';
import { PaymentRecordStatus, PaymentRecordType } from '@interfaces/payments.interface';
import { MaintenancePaymentService } from '@services/payments/maintenancePayment.service';
import { IPromiseReturnedData, IRequestContext, MailType } from '@interfaces/utils.interface';
import {
  IMaintenanceRequestDocument,
  MaintenanceRequestStatus,
} from '@interfaces/maintenanceRequest.interface';
import {
  IRenewalRequestDecisionResult,
  IPendingRenewalRequestItem,
  IVacateRequestDecision,
  IOffboardingStatus,
  ILeaseDocument,
  LeaseStatus,
} from '@interfaces/lease.interface';

export class OffboardingService {
  private readonly log: Logger;
  private readonly userDAO: UserDAO;
  private readonly leaseDAO: LeaseDAO;
  private readonly propertyDAO: PropertyDAO;
  private readonly propertyUnitDAO: PropertyUnitDAO;
  private readonly paymentDAO: PaymentDAO;
  private readonly invoiceDAO: InvoiceDAO;
  private readonly leaseService: LeaseService;
  private readonly userCache?: UserCache;
  private readonly leaseCache?: LeaseCache;
  private readonly authCache?: AuthCache;
  private readonly inspectionDAO: InspectionDAO;
  private readonly inspectionService: InspectionService;
  private readonly leaseRenewalService: LeaseRenewalService;
  private readonly emitterService: EventEmitterService;
  private readonly maintenanceRequestDAO: MaintenanceRequestDAO;
  private readonly maintenancePaymentService: MaintenancePaymentService;
  private readonly sseService: SSEService;
  private readonly notificationService?: NotificationService;
  private readonly vendorDAO: VendorDAO;
  private readonly clientDAO: ClientDAO;
  private readonly emailQueue: EmailQueue;

  constructor({
    userDAO,
    leaseDAO,
    propertyDAO,
    propertyUnitDAO,
    paymentDAO,
    invoiceDAO,
    userCache,
    leaseCache,
    authCache,
    leaseService,
    inspectionDAO,
    inspectionService,
    leaseRenewalService,
    emitterService,
    maintenanceRequestDAO,
    maintenancePaymentService,
    sseService,
    notificationService,
    vendorDAO,
    clientDAO,
    emailQueue,
  }: {
    userDAO: UserDAO;
    leaseDAO: LeaseDAO;
    propertyDAO: PropertyDAO;
    propertyUnitDAO: PropertyUnitDAO;
    paymentDAO: PaymentDAO;
    invoiceDAO: InvoiceDAO;
    userCache?: UserCache;
    leaseCache?: LeaseCache;
    authCache?: AuthCache;
    leaseService: LeaseService;
    inspectionDAO: InspectionDAO;
    inspectionService: InspectionService;
    leaseRenewalService: LeaseRenewalService;
    emitterService: EventEmitterService;
    maintenanceRequestDAO: MaintenanceRequestDAO;
    maintenancePaymentService: MaintenancePaymentService;
    sseService: SSEService;
    notificationService?: NotificationService;
    vendorDAO: VendorDAO;
    clientDAO: ClientDAO;
    emailQueue: EmailQueue;
  }) {
    this.log = createLogger('OffboardingService');
    this.userDAO = userDAO;
    this.leaseDAO = leaseDAO;
    this.propertyDAO = propertyDAO;
    this.propertyUnitDAO = propertyUnitDAO;
    this.paymentDAO = paymentDAO;
    this.invoiceDAO = invoiceDAO;
    this.userCache = userCache;
    this.leaseCache = leaseCache;
    this.authCache = authCache;
    this.leaseService = leaseService;
    this.inspectionDAO = inspectionDAO;
    this.inspectionService = inspectionService;
    this.leaseRenewalService = leaseRenewalService;
    this.emitterService = emitterService;
    this.maintenanceRequestDAO = maintenanceRequestDAO;
    this.maintenancePaymentService = maintenancePaymentService;
    this.sseService = sseService;
    this.notificationService = notificationService;
    this.vendorDAO = vendorDAO;
    this.clientDAO = clientDAO;
    this.emailQueue = emailQueue;
  }

  /**
   * Set up event listeners that auto-trigger offboarding steps.
   * LEASE_TERMINATED → auto-schedule move-out inspection
   * LEASE_EXPIRED (natural) → auto-schedule move-out inspection
   */
  registerEventListeners(): void {
    this.emitterService.on(EventTypes.LEASE_TERMINATED, async (payload) => {
      this.log.info('Lease terminated — offboarding chain started', {
        leaseId: payload.leaseId,
        luid: payload.luid,
        cuid: payload.cuid,
        moveOutDate: payload.moveOutDate,
      });

      await this.autoScheduleMoveOutInspection(
        payload.cuid,
        payload.luid,
        payload.moveOutDate || payload.terminationDate
      );

      // Also close open service requests
      const terminatedLease = await this.leaseDAO.findFirst({
        luid: payload.luid,
        cuid: payload.cuid,
      });
      if (terminatedLease) {
        await this.closeOpenServiceRequests(
          payload.cuid,
          terminatedLease.tenantId.toString(),
          terminatedLease.property.id.toString(),
          terminatedLease.property.unitId?.toString()
        );
      }
    });

    this.emitterService.on(EventTypes.LEASE_EXPIRED, async (payload) => {
      if (payload.reason === 'expired') {
        // Guard: if the lease was already completed (PM did inspection early), skip
        const existingLease = await this.leaseDAO.findFirst({
          luid: payload.luid,
          cuid: payload.cuid,
        });
        if (existingLease?.status === LeaseStatus.COMPLETED) {
          this.log.info('Lease already completed — skipping offboarding', {
            luid: payload.luid,
            cuid: payload.cuid,
          });
          return;
        }

        this.log.info('Lease expired naturally — offboarding chain started', {
          leaseId: payload.leaseId,
          luid: payload.luid,
          cuid: payload.cuid,
        });

        // Check if a move-out inspection was already approved (PM completed it before expiry)
        const approvedInspection = existingLease
          ? await this.inspectionDAO.findFirst({
              leaseId: existingLease._id,
              type: InspectionType.MOVE_OUT,
              status: InspectionStatus.APPROVED,
              deletedAt: null,
            })
          : null;

        if (approvedInspection) {
          this.log.info('Move-out inspection already approved — triggering completion directly', {
            luid: payload.luid,
            iuid: approvedInspection.iuid,
          });
          // Finalize directly — re-emitting INSPECTION_APPROVED would re-run every approval
          // listener (tenant notification, metrics) for an approval that already happened.
          await this.finalizeOffboardingOnInspectionApproval({
            iuid: approvedInspection.iuid,
            cuid: payload.cuid,
            leaseId: existingLease!._id.toString(),
            tenantId: existingLease!.tenantId.toString(),
          });
        } else {
          await this.autoScheduleMoveOutInspection(payload.cuid, payload.luid, new Date());
        }

        // Also close open service requests
        const expiredLease = existingLease;
        if (expiredLease) {
          await this.closeOpenServiceRequests(
            payload.cuid,
            expiredLease.tenantId.toString(),
            expiredLease.property.id.toString(),
            expiredLease.property.unitId?.toString()
          );
        }
      }
    });

    this.emitterService.on(EventTypes.INSPECTION_APPROVED, (payload) =>
      this.finalizeOffboardingOnInspectionApproval(payload)
    );
  }

  /**
   * Completes offboarding once the lease's move-out inspection is approved: lease
   * completed, unit released, tenant deactivated. Idempotent — completed leases are skipped.
   */
  private async finalizeOffboardingOnInspectionApproval(
    payload: InspectionApprovedPayload
  ): Promise<void> {
    try {
      // Check if this is a move-out inspection tied to an expired/terminated lease
      const inspection = await this.inspectionDAO.findFirst({
        iuid: payload.iuid,
        cuid: payload.cuid,
        type: InspectionType.MOVE_OUT,
        deletedAt: null,
      });

      if (!inspection) return;

      const lease = await this.leaseDAO.findFirst({
        _id: inspection.leaseId,
        cuid: payload.cuid,
        status: { $in: [LeaseStatus.ACTIVE, LeaseStatus.EXPIRED, LeaseStatus.TERMINATED] },
        deletedAt: null,
      });

      if (!lease) return;

      // For active leases, only proceed if within the grace period window.
      // This allows the PM to finalize offboarding up to GRACE_PERIOD_DAYS (3)
      // before the end date — e.g., PM approves move-out inspection at T-2 and
      // the lease completes immediately instead of waiting for the expiry cron.
      // The scheduling guard already limits move-out inspections to within 30 days
      // of expiry, so approval at this stage is an explicit signal to complete.
      if (lease.status === LeaseStatus.ACTIVE) {
        const endDate = dayjs(lease.duration.endDate);
        const graceCutoff = endDate.subtract(LEASE_CONSTANTS.GRACE_PERIOD_DAYS, 'days');
        const isWithinGraceWindow = dayjs().isAfter(graceCutoff);
        if (!isWithinGraceWindow) return;
      }

      const tenantId = lease.tenantId.toString();
      const cuid = lease.cuid;

      this.log.info('Move-out inspection approved — finalizing offboarding', {
        tenantId,
        cuid,
        luid: lease.luid,
        iuid: payload.iuid,
      });

      // 1. Mark lease as completed
      const systemBotId = await getSystemBotUserId();
      await this.leaseDAO.updateById(lease._id.toString(), {
        status: 'completed',
        completedAt: new Date(),
        ...(systemBotId && {
          $push: {
            lastModifiedBy: {
              action: 'completed',
              userId: systemBotId,
              name: 'System - Inspection Approved',
              date: new Date(),
            },
          },
        }),
      });

      // Invalidate lease + auth caches so tenant sees updated status immediately
      await this.leaseCache?.invalidateLease(cuid, lease.luid);
      await this.leaseCache?.invalidateLeaseLists(cuid);
      await this.authCache?.invalidateCurrentUser(tenantId, cuid);

      // 2. Release property unit / mark property vacant
      if (lease.property?.unitId) {
        await this.propertyUnitDAO.updateById(lease.property.unitId.toString(), {
          status: PropertyUnitStatusEnum.AVAILABLE,
          currentTenant: null,
          currentLease: null,
        });
      } else if (lease.property?.id) {
        await this.propertyDAO.updateById(lease.property.id.toString(), {
          occupancyStatus: 'vacant',
        });
      }

      // 3. Deactivate tenant — set read-only + isFormerTenant
      const user = await this.userDAO.findFirst({
        _id: new Types.ObjectId(tenantId),
        'cuids.cuid': cuid,
      });

      if (user) {
        await this.userDAO.update(
          { _id: new Types.ObjectId(tenantId), 'cuids.cuid': cuid },
          {
            $set: {
              'cuids.$.isConnected': false,
              'cuids.$.pendingDeactivation': false,
              'cuids.$.isFormerTenant': true,
            },
          }
        );

        // Invalidate cache so tenant immediately enters read-only mode
        if (user.uid) {
          await this.userCache?.invalidateUserDetail(cuid, user.uid);
        }
      }

      // Notify tenant via SSE so the dashboard refreshes immediately
      try {
        await this.sseService.sendToUser(
          tenantId,
          cuid,
          { resource: 'lease', action: 'lease-expired', resourceUId: lease.luid },
          'resource-event'
        );
      } catch (sseErr) {
        this.log.warn({ sseErr }, '[OffboardingService] SSE notify failed (non-fatal)');
      }

      this.log.info('Offboarding finalized — lease completed, unit released, tenant deactivated', {
        tenantId,
        cuid,
        luid: lease.luid,
      });
    } catch (error) {
      this.log.error('Error finalizing offboarding on inspection approval', {
        error,
        payload,
      });
    }
  }

  /**
   * Schedules the move-out inspection for a lease that has ended. It is created on behalf of
   * the property's manager (falling back to the lease creator) — the same actor
   * InspectionService.checkUpcomingLeaseExpirations uses — who becomes the inspector.
   */
  private async autoScheduleMoveOutInspection(
    cuid: string,
    luid: string,
    scheduledDate: Date
  ): Promise<void> {
    try {
      const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
      if (!lease) {
        this.log.warn({ luid, cuid }, 'Lease not found for auto-schedule move-out inspection');
        return;
      }

      // Cancelled move-outs don't count — scheduleInspection's duplicate guard ignores them too
      const existing = await this.inspectionDAO.findFirst({
        leaseId: lease._id,
        type: InspectionType.MOVE_OUT,
        status: { $ne: InspectionStatus.CANCELLED },
        cuid,
        deletedAt: null,
      });
      if (existing) {
        this.log.info({ luid }, 'Move-out inspection already exists, skipping auto-schedule');
        return;
      }

      const property = await this.propertyDAO.findFirst({ _id: lease.property.id, cuid });
      const actorId = toId(property?.managedBy) || toId(lease.createdBy);
      if (!actorId) {
        this.log.warn({ luid, cuid }, 'No property manager or lease creator to schedule move-out');
        return;
      }

      await this.inspectionService.scheduleInspection(cuid, actorId, {
        leaseId: luid,
        type: InspectionType.MOVE_OUT,
        scheduledDate,
        refundDeposit: true,
      });

      this.log.info({ luid, cuid }, 'Auto-scheduled move-out inspection via offboarding chain');
    } catch (error) {
      this.log.error({ error, luid, cuid }, 'Failed to auto-schedule move-out inspection');
    }
  }

  /**
   * Close all open (non-completed, non-cancelled) service requests tied to a
   * tenant + property when their lease expires or is terminated.
   *
   * SRs with an approved invoice or an existing maintenance charge are left open for
   * completion (billable approved work is auto-charged first so the PM doesn't lose
   * revenue). All remaining open SRs are bulk-cancelled.
   */
  private async closeOpenServiceRequests(
    cuid: string,
    tenantId: string,
    propertyId: string,
    unitId?: string
  ): Promise<void> {
    try {
      // Build filter for open SRs tied to this tenant + property
      const filter: Record<string, any> = {
        cuid,
        tenantId: new Types.ObjectId(tenantId),
        propertyId: new Types.ObjectId(propertyId),
        status: {
          $nin: [MaintenanceRequestStatus.COMPLETED, MaintenanceRequestStatus.CANCELLED],
        },
        deletedAt: null,
      };

      if (unitId) {
        filter.propertyUnitId = new Types.ObjectId(unitId);
      }

      const items: IMaintenanceRequestDocument[] = [];
      for await (const sr of iterateInPages(this.maintenanceRequestDAO, filter, {
        populate: [{ path: 'invoiceId', select: 'status amountInCents' }],
      })) {
        items.push(sr);
      }

      if (items.length === 0) {
        this.log.info('No open service requests to close', { cuid, tenantId });
        return;
      }

      this.log.info(`Closing ${items.length} open service request(s) on lease expiry`, {
        cuid,
        tenantId,
        mrCount: items.length,
      });

      // SRs with approved work (approved invoice) or money already attached (a non-cancelled
      // maintenance charge/payout) stay open for completion — cancelling them would orphan
      // paid or payable charges. Billable approved work is charged first so the PM doesn't
      // lose revenue; the charge is recorded by the system bot (chargeForMaintenance needs a
      // real user ObjectId, not 'system').
      const chargedMruids = await this.findMruidsWithMaintenanceCharges(
        cuid,
        items.map((sr: any) => sr.mruid)
      );
      const systemBotId = await getSystemBotUserId();
      const keptOpenSrIds = new Set<string>();
      for (const sr of items) {
        const invoice = sr.invoice ?? (sr as any).invoiceId;
        const hasApprovedInvoice = invoice?.status === InvoiceStatus.APPROVED;
        if (hasApprovedInvoice || chargedMruids.has(sr.mruid)) {
          keptOpenSrIds.add(sr._id.toString());
        }

        if (sr.isBillable && hasApprovedInvoice && invoice.amountInCents > 0) {
          if (!systemBotId) {
            this.log.error('System bot user missing — cannot auto-charge SR; leaving it open', {
              mruid: sr.mruid,
            });
            continue;
          }
          try {
            await this.maintenancePaymentService.chargeForMaintenance(
              cuid,
              systemBotId.toString(),
              {
                mruid: sr.mruid,
                tenantId,
                amount: invoice.amountInCents,
                description: `Auto-charge for service request ${sr.mruid} on lease expiry`,
              }
            );
            this.log.info('Auto-charged billable SR on lease expiry', {
              mruid: sr.mruid,
              amount: invoice.amountInCents,
            });
          } catch (chargeError: any) {
            this.log.warn('Could not auto-charge SR — leaving it open for the PM', {
              mruid: sr.mruid,
              error: chargeError.message,
            });
          }
        }
      }

      // Bulk cancel the open SRs that have no approved work or money attached
      const srIds = items
        .filter((sr: any) => !keptOpenSrIds.has(sr._id.toString()))
        .map((sr: any) => sr._id);
      if (srIds.length > 0) {
        await this.maintenanceRequestDAO.updateMany(
          { _id: { $in: srIds } },
          {
            $set: {
              status: MaintenanceRequestStatus.CANCELLED,
              completedAt: new Date(),
            },
          }
        );
      }

      this.log.info('Open service requests auto-cancelled on lease expiry', {
        cuid,
        tenantId,
        count: srIds.length,
        leftOpenForCompletion: keptOpenSrIds.size,
      });
    } catch (error) {
      this.log.error('Error closing open service requests on lease expiry', {
        error,
        cuid,
        tenantId,
      });
    }
  }

  private async findMruidsWithMaintenanceCharges(
    cuid: string,
    mruids: string[]
  ): Promise<Set<string>> {
    if (mruids.length === 0) return new Set();
    const chargedMruids = new Set<string>();
    const charges = iterateInPages(
      this.paymentDAO,
      {
        cuid,
        maintenanceRequestUid: { $in: mruids },
        paymentType: PaymentRecordType.MAINTENANCE,
        status: { $ne: PaymentRecordStatus.CANCELLED },
        deletedAt: null,
      },
      { projection: 'maintenanceRequestUid' }
    );
    for await (const charge of charges) {
      if (charge.maintenanceRequestUid) chargedMruids.add(charge.maintenanceRequestUid);
    }
    return chargedMruids;
  }

  /**
   * Tenant submits a vacate request on their active lease.
   */
  async submitVacateRequest(
    cuid: string,
    luid: string,
    data: { requestedMoveOutDate: Date; reason: string },
    ctx: IRequestContext
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentUser = ctx.currentuser!;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    // Only the tenant on the lease can submit a vacate request
    const tenantRef = (lease.tenantId as any)?._id ?? lease.tenantId;
    if (tenantRef.toString() !== currentUser.sub) {
      throw new ValidationRequestError({
        message: t('common.errors.insufficientPermissions'),
        errorInfo: { authorization: [t('common.errors.insufficientPermissions')] },
      });
    }

    if (lease.vacateRequest?.status === 'pending') {
      throw new ValidationRequestError({
        message: t('common.errors.alreadyInState', {
          resource: 'Vacate request',
          state: 'pending',
        }),
        errorInfo: {
          vacateRequest: [
            t('common.errors.alreadyInState', { resource: 'Vacate request', state: 'pending' }),
          ],
        },
      });
    }

    if (lease.renewalRequest?.status === 'pending') {
      throw new ValidationRequestError({
        message: 'Cannot submit a vacate request while a renewal request is pending',
        errorInfo: {
          renewalRequest: ['Cannot submit a vacate request while a renewal request is pending'],
        },
      });
    }

    const requestedDate = new Date(data.requestedMoveOutDate);
    const noticeDays = lease.renewalOptions?.noticePeriodDays ?? 30;
    const minDate = new Date();
    minDate.setDate(minDate.getDate() + noticeDays);

    if (requestedDate < minDate) {
      throw new ValidationRequestError({
        message: t('common.errors.validationFailed'),
        errorInfo: {
          requestedMoveOutDate: [`Move-out date must be at least ${noticeDays} days from today`],
        },
      });
    }

    const updatedLease = await this.leaseDAO.submitVacateRequest(cuid, lease._id.toString(), {
      requestedMoveOutDate: requestedDate,
      reason: data.reason,
    });

    if (!updatedLease) {
      // findOneAndUpdate returned null — lease state changed between read and write (race condition)
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'submit vacate request' }),
      });
    }

    this.emitterService.emit(EventTypes.VACATE_REQUEST_SUBMITTED, {
      leaseId: lease._id.toString(),
      luid: lease.luid,
      cuid,
      tenantId: currentUser.sub,
      requestedMoveOutDate: requestedDate,
      reason: data.reason,
    });

    this.log.info('Vacate request submitted', { luid, cuid, tenantId: currentUser.sub });

    return {
      success: true,
      data: updatedLease,
      message: t('common.success.created', { resource: 'Vacate request' }),
    };
  }

  /**
   * PM approves or rejects a vacate request.
   * If approved, triggers lease termination (which cascades the offboarding chain).
   * Uses a MongoDB transaction to ensure the decision + termination are atomic.
   */
  async decideVacateRequest(
    cuid: string,
    luid: string,
    decision: IVacateRequestDecision,
    ctx: IRequestContext
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentUser = ctx.currentuser!;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    if (lease.vacateRequest?.status !== 'pending') {
      throw new ValidationRequestError({
        message: t('common.errors.notFound', { resource: 'Pending vacate request' }),
        errorInfo: {
          vacateRequest: [t('common.errors.notFound', { resource: 'Pending vacate request' })],
        },
      });
    }

    const session = await this.leaseDAO.startSession();
    const updatedLease = await this.leaseDAO.withTransaction(session, async () => {
      const decidedLease = await this.leaseDAO.decideVacateRequest(cuid, lease._id.toString(), {
        approved: decision.approved,
        decidedBy: currentUser.sub,
        adjustedMoveOutDate: decision.adjustedMoveOutDate
          ? new Date(decision.adjustedMoveOutDate)
          : undefined,
        rejectionReason: decision.rejectionReason,
      });

      if (!decidedLease) {
        // findOneAndUpdate returned null — another PM already decided this request (race condition)
        throw new BadRequestError({
          message: t('common.errors.operationFailed', { action: 'decide vacate request' }),
        });
      }

      return decidedLease;
    });

    // Lease termination runs AFTER the transaction commits — terminateLease does its own
    // DAO writes, payment cancellation, cache invalidation, and event emission which
    // should not be rolled back if the vacate decision was already committed.
    if (decision.approved) {
      const moveOutDate = decision.adjustedMoveOutDate
        ? new Date(decision.adjustedMoveOutDate)
        : lease.vacateRequest!.requestedMoveOutDate;

      await this.leaseService.terminateLease(
        cuid,
        luid,
        {
          terminationDate: new Date(),
          terminationReason: `Tenant vacate request: ${lease.vacateRequest!.reason}`,
          moveOutDate,
        },
        ctx
      );
    }

    // Emit events after transaction commits successfully
    if (decision.approved) {
      this.emitterService.emit(EventTypes.VACATE_REQUEST_APPROVED, {
        leaseId: lease._id.toString(),
        luid: lease.luid,
        cuid,
        tenantId: lease.tenantId.toString(),
        decidedBy: currentUser.sub,
        approved: true,
        adjustedMoveOutDate: decision.adjustedMoveOutDate
          ? new Date(decision.adjustedMoveOutDate)
          : undefined,
      });

      this.log.info('Vacate request approved — lease termination triggered', {
        luid,
        cuid,
      });
    } else {
      this.emitterService.emit(EventTypes.VACATE_REQUEST_REJECTED, {
        leaseId: lease._id.toString(),
        luid: lease.luid,
        cuid,
        tenantId: lease.tenantId.toString(),
        decidedBy: currentUser.sub,
        approved: false,
        rejectionReason: decision.rejectionReason,
      });

      this.log.info('Vacate request rejected', {
        luid,
        cuid,
        reason: decision.rejectionReason,
      });
    }

    return {
      success: true,
      data: updatedLease,
      message: decision.approved
        ? t('common.success.approved', { resource: 'Vacate request' })
        : t('common.success.rejected', { resource: 'Vacate request' }),
    };
  }

  /**
   * Get pending vacate requests for a PM's dashboard.
   */
  async getPendingVacateRequests(cuid: string): IPromiseReturnedData<ILeaseDocument[]> {
    const leases = await this.leaseDAO.getPendingVacateRequests(cuid);

    return {
      success: true,
      data: leases,
      message: t('common.success.retrieved', { resource: 'Vacate requests' }),
    };
  }

  /**
   * Get active offboardings (terminated leases with incomplete offboarding steps).
   */
  async getActiveOffboardings(
    cuid: string,
    page = 1,
    limit = 20
  ): IPromiseReturnedData<{ items: ILeaseDocument[]; total: number }> {
    const result = await this.leaseDAO.getActiveOffboardings(cuid, page, limit);

    return {
      success: true,
      data: result,
      message: t('common.success.retrieved', { resource: 'Offboardings' }),
    };
  }

  /**
   * Derive offboarding status from existing data — no separate collection.
   * Assembles the current state of the offboarding chain by querying lease + inspection data.
   */
  async getOffboardingStatus(cuid: string, luid: string): IPromiseReturnedData<IOffboardingStatus> {
    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    const inspection = await this.inspectionDAO.findFirst({
      cuid,
      leaseId: lease._id,
      type: InspectionType.MOVE_OUT,
      deletedAt: null,
    });

    // The deposit record (security + pet, possibly on an earlier lease in the renewal chain)
    // is the source of truth; 'refunded' only once the refund actually went through.
    const depositPayment = await this.inspectionService.findLeaseDepositPayment(cuid, lease);
    const depositAmount =
      depositPayment?.baseAmount ??
      (lease.fees.securityDeposit || 0) + (lease.petPolicy?.deposit || 0);

    let depositRefundStatus: IOffboardingStatus['depositRefundStatus'] = 'not_applicable';
    if (depositAmount > 0) {
      const isRefunded =
        depositPayment?.status === PaymentRecordStatus.REFUNDED ||
        inspection?.refundInfo?.isRefunded === true;
      depositRefundStatus = isRefunded ? 'refunded' : 'pending';
    }

    // Check if any open payments remain — paymentsCancelled is only true when no pending/overdue/processing charges exist
    const openPaymentCount = await this.paymentDAO.countDocuments({
      lease: lease._id,
      status: {
        $in: [
          PaymentRecordStatus.PENDING,
          PaymentRecordStatus.OVERDUE,
          PaymentRecordStatus.PROCESSING,
        ],
      },
      deletedAt: null,
    });

    const status: IOffboardingStatus = {
      leaseTerminated: lease.status === 'terminated',
      terminationDate: lease.duration.terminationDate,
      paymentsCancelled: lease.status === 'terminated' && openPaymentCount === 0,
      inspectionStatus: inspection?.status || null,
      inspectionScheduledDate: inspection?.scheduledDate,
      depositRefundStatus,
      depositAmount,
    };

    return {
      success: true,
      data: status,
      message: t('common.success.retrieved', { resource: 'Offboarding status' }),
    };
  }

  /**
   * Tenant submits a renewal request on their active lease.
   * Mirrors submitVacateRequest but for lease renewal.
   */
  async submitRenewalRequest(
    cuid: string,
    luid: string,
    data: { requestedTermMonths: number; message?: string },
    ctx: IRequestContext
  ): IPromiseReturnedData<ILeaseDocument> {
    const currentUser = ctx.currentuser!;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    // Only the tenant on the lease can submit a renewal request
    const tenantRef = (lease.tenantId as any)?._id ?? lease.tenantId;
    if (tenantRef.toString() !== currentUser.sub) {
      throw new ValidationRequestError({
        message: t('common.errors.insufficientPermissions'),
        errorInfo: { authorization: [t('common.errors.insufficientPermissions')] },
      });
    }

    if (lease.status !== LeaseStatus.ACTIVE) {
      throw new ValidationRequestError({
        message: t('common.errors.alreadyInState', {
          resource: 'Lease',
          state: lease.status,
        }),
        errorInfo: {
          status: ['Only active leases are eligible for renewal requests'],
        },
      });
    }

    // Verify no pending vacate request exists
    if (lease.vacateRequest?.status === 'pending') {
      throw new ValidationRequestError({
        message: 'Cannot request renewal while a vacate request is pending',
        errorInfo: {
          vacateRequest: ['Cannot request renewal while a vacate request is pending'],
        },
      });
    }

    // Verify no pending renewal request already exists
    if (lease.renewalRequest?.status === 'pending') {
      throw new ValidationRequestError({
        message: t('common.errors.alreadyInState', {
          resource: 'Renewal request',
          state: 'pending',
        }),
        errorInfo: {
          renewalRequest: [
            t('common.errors.alreadyInState', { resource: 'Renewal request', state: 'pending' }),
          ],
        },
      });
    }

    // Verify lease is within 30-day expiry window or in grace period
    const now = dayjs();
    const endDate = dayjs(lease.duration.endDate);
    const daysUntilExpiry = endDate.diff(now, 'day');

    if (daysUntilExpiry > 30) {
      throw new ValidationRequestError({
        message: t('common.errors.validationFailed'),
        errorInfo: {
          renewalRequest: ['Renewal requests can only be submitted within 30 days of lease expiry'],
        },
      });
    }

    // Overlap guard: check proposed renewal dates against existing leases
    const renewalTermMonths = data.requestedTermMonths || 12;
    const proposedStartDate = endDate.add(1, 'day').toDate();
    const proposedEndDate = dayjs(proposedStartDate).add(renewalTermMonths, 'month').toDate();

    const propertyId = lease.property.id.toString();
    const unitId = lease.property.unitId?.toString();

    const overlaps = await this.leaseDAO.checkOverlappingLeases(
      cuid,
      propertyId,
      unitId,
      proposedStartDate,
      proposedEndDate,
      lease._id.toString()
    );

    if (overlaps.length > 0) {
      throw new BadRequestError({
        message: 'A new lease is already scheduled for this property.',
      });
    }

    const updatedLease = await this.leaseDAO.submitRenewalRequest(cuid, lease._id.toString(), {
      requestedTermMonths: data.requestedTermMonths,
      message: data.message,
    });

    if (!updatedLease) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'submit renewal request' }),
      });
    }

    this.emitterService.emit(EventTypes.LEASE_RENEWAL_REQUESTED, {
      leaseId: lease._id.toString(),
      luid: lease.luid,
      cuid,
      tenantId: currentUser.sub,
      requestedBy: currentUser.sub,
      propertyId,
      propertyUnitId: unitId,
      renewalTermMonths: data.requestedTermMonths,
    });

    await this.invalidateLeaseCaches(cuid, lease.luid);
    await this.publishRenewalRequestEvent(cuid, lease.luid, 'renewal-requested');
    await this.notificationService?.notifyLeaseLifecycleEvent({
      eventType: 'renewal_requested',
      lease: this.buildLifecycleLease(lease),
      recipients: {
        propertyManager: lease.property?.managedBy?.toString(),
        createdBy: lease.createdBy?.toString(),
      },
      metadata: {
        luid: lease.luid,
        requestedTermMonths: data.requestedTermMonths,
        actionRequired: true,
      },
    });

    this.log.info('Renewal request submitted', { luid, cuid, tenantId: currentUser.sub });

    return {
      success: true,
      data: updatedLease,
      message: t('common.success.created', { resource: 'Renewal request' }),
    };
  }

  /**
   * PM approves or rejects a renewal request.
   * Approval claims the request first (so two managers cannot both create drafts), then creates
   * the draft renewal — or reuses one that already exists. If draft creation fails the request
   * goes back to 'pending' so it is never stranded as approved without a renewal.
   */
  async decideRenewalRequest(
    cuid: string,
    luid: string,
    decision: { approved: boolean; rejectionReason?: string },
    ctx: IRequestContext
  ): IPromiseReturnedData<IRenewalRequestDecisionResult> {
    const currentUser = ctx.currentuser!;

    const lease = await this.leaseDAO.findFirst({ luid, cuid, deletedAt: null });
    if (!lease) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Lease' }) });
    }

    if (lease.renewalRequest?.status !== 'pending') {
      throw new ValidationRequestError({
        message: t('common.errors.notFound', { resource: 'Pending renewal request' }),
        errorInfo: {
          renewalRequest: [t('common.errors.notFound', { resource: 'Pending renewal request' })],
        },
      });
    }

    const leaseId = lease._id.toString();
    const endDate = dayjs(lease.duration.endDate);
    const renewalTermMonths = lease.renewalRequest.requestedTermMonths || 12;
    const proposedStartDate = endDate.add(1, 'day').toDate();
    const proposedEndDate = dayjs(proposedStartDate).add(renewalTermMonths, 'month').toDate();

    // A renewal the PM already drafted satisfies the request — approve against it
    const existingRenewal = decision.approved
      ? await this.leaseDAO.findOpenRenewalForLease(cuid, leaseId)
      : null;

    if (decision.approved && !existingRenewal) {
      // Re-check overlap guard before approval (a new lease may have been created since submission)
      const overlaps = await this.leaseDAO.checkOverlappingLeases(
        cuid,
        lease.property.id.toString(),
        lease.property.unitId?.toString(),
        proposedStartDate,
        proposedEndDate,
        leaseId
      );

      if (overlaps.length > 0) {
        throw new BadRequestError({
          message: 'A new lease is already scheduled for this property.',
        });
      }
    }

    // Conditional on status 'pending', so a concurrent decision by another PM returns null
    const updatedLease = await this.leaseDAO.decideRenewalRequest(cuid, leaseId, {
      approved: decision.approved,
      decidedBy: currentUser.sub,
      rejectionReason: decision.rejectionReason,
    });

    if (!updatedLease) {
      throw new BadRequestError({
        message: t('common.errors.operationFailed', { action: 'decide renewal request' }),
      });
    }

    let renewalLuid: string | null = existingRenewal?.luid ?? null;

    if (decision.approved && !existingRenewal) {
      try {
        const draftResult = await this.leaseRenewalService.createDraftLeaseRenewal(
          cuid,
          luid,
          {
            duration: {
              startDate: proposedStartDate,
              endDate: proposedEndDate,
              moveInDate: proposedStartDate,
            },
          } as any,
          ctx
        );
        renewalLuid = draftResult.data?.luid ?? null;
      } catch (error) {
        const reverted = await this.leaseDAO.revertRenewalRequestDecision(cuid, leaseId);
        if (!reverted) {
          this.log.error('Failed to revert renewal request after draft creation failed', {
            luid,
            cuid,
          });
        }
        // unique_renewal_per_lease: a renewal that isn't open (e.g. cancelled) still holds the slot
        if ((error as { code?: number })?.code === 11000) {
          throw new BadRequestError({ message: t('lease.errors.renewalAlreadyExists') });
        }
        throw error;
      }
    }

    const tenantId = toId(lease.tenantId);

    this.emitterService.emit(
      decision.approved
        ? EventTypes.LEASE_RENEWAL_REQUEST_APPROVED
        : EventTypes.LEASE_RENEWAL_REQUEST_REJECTED,
      {
        leaseId,
        luid: lease.luid,
        cuid,
        tenantId,
        decidedBy: currentUser.sub,
        approved: decision.approved,
        rejectionReason: decision.approved ? undefined : decision.rejectionReason,
        renewalLuid: renewalLuid ?? undefined,
      }
    );

    await this.invalidateLeaseCaches(cuid, lease.luid);
    await this.publishRenewalRequestEvent(cuid, lease.luid, 'renewal-decided', tenantId);
    await this.notificationService?.notifyLeaseLifecycleEvent({
      eventType: decision.approved ? 'renewal_approved' : 'renewal_rejected',
      lease: this.buildLifecycleLease(lease),
      recipients: { tenant: true },
      metadata: {
        luid: lease.luid,
        renewalLuid: renewalLuid ?? undefined,
        rejectionReason: decision.approved ? undefined : decision.rejectionReason,
      },
    });

    if (decision.approved) {
      this.log.info('Renewal request approved', {
        luid,
        cuid,
        renewalLuid,
        reusedExistingRenewal: !!existingRenewal,
      });
    } else {
      this.log.info('Renewal request rejected', {
        luid,
        cuid,
        reason: decision.rejectionReason,
      });
    }

    return {
      success: true,
      data: { lease: updatedLease, renewalLuid },
      message: decision.approved
        ? t('common.success.approved', { resource: 'Renewal request' })
        : t('common.success.rejected', { resource: 'Renewal request' }),
    };
  }

  /**
   * Get pending renewal requests for a PM's dashboard, soonest lease end first.
   */
  async getPendingRenewalRequests(
    cuid: string
  ): IPromiseReturnedData<IPendingRenewalRequestItem[]> {
    const leases = await this.leaseDAO.getPendingRenewalRequests(cuid);

    const items: IPendingRenewalRequestItem[] = leases.map((lease) => {
      const tenant = lease.tenantId as any;
      const personalInfo = tenant?.profile?.personalInfo;
      const property = lease.property?.id as any;
      const unit = lease.property?.unitId as any;
      const fullName = [personalInfo?.firstName, personalInfo?.lastName].filter(Boolean).join(' ');

      return {
        luid: lease.luid,
        leaseNumber: lease.leaseNumber,
        tenant: {
          uid: tenant?.uid,
          email: tenant?.email,
          fullName: fullName || tenant?.email || '',
        },
        property: {
          pid: property?.pid,
          name: property?.name,
          address: property?.address?.fullAddress ?? this.getLeaseAddress(lease),
          unitNumber: unit?.unitNumber ?? lease.property?.unitNumber,
          puid: unit?.puid,
        },
        requestedTermMonths: lease.renewalRequest?.requestedTermMonths,
        message: lease.renewalRequest?.message,
        submittedAt: lease.renewalRequest!.submittedAt,
        holdUntil: lease.renewalRequest?.holdUntil,
        currentEndDate: lease.duration.endDate,
      };
    });

    return {
      success: true,
      data: items,
      message: t('common.success.retrieved', { resource: 'Renewal requests' }),
    };
  }

  private getLeaseAddress(lease: ILeaseDocument): string {
    const address = lease.property?.address;
    return (typeof address === 'string' ? address : address?.fullAddress) || 'Property';
  }

  private buildLifecycleLease(lease: ILeaseDocument) {
    return {
      luid: lease.luid,
      leaseNumber: lease.leaseNumber,
      cuid: lease.cuid,
      tenantId: toId(lease.tenantId),
      propertyAddress: this.getLeaseAddress(lease),
      endDate: lease.duration.endDate,
    };
  }

  private async invalidateLeaseCaches(cuid: string, luid: string): Promise<void> {
    try {
      await this.leaseCache?.invalidateLease(cuid, luid);
      await this.leaseCache?.invalidateLeaseLists(cuid);
    } catch (error) {
      this.log.warn({ error, luid }, '[OffboardingService] Lease cache invalidation failed');
    }
  }

  /** Managers refetch their renewal queue; the tenant (on decision) refetches their lease */
  private async publishRenewalRequestEvent(
    cuid: string,
    luid: string,
    action: 'renewal-requested' | 'renewal-decided',
    tenantUserId?: string
  ): Promise<void> {
    const event = { resource: 'lease' as const, action, resourceUId: luid };
    try {
      await this.sseService.broadcastToClient(cuid, event, 'resource-event', undefined, [
        ...ROLE_GROUPS.MANAGEMENT_ROLES,
      ]);
      if (tenantUserId) {
        await this.sseService.sendToUser(tenantUserId, cuid, event, 'resource-event');
      }
    } catch (sseErr) {
      this.log.warn({ sseErr }, '[OffboardingService] SSE notify failed (non-fatal)');
    }
  }

  /**
   * PM-initiated account closure. Terminates all active leases (triggering the existing
   * offboarding chain per lease), disconnects staff and vendors, suspends the client,
   * and sends closure notification emails.
   */
  async initiateAccountClosure(
    cuid: string,
    ctx: IRequestContext,
    reason?: string
  ): IPromiseReturnedData<{ message: string }> {
    const currentUser = ctx.currentuser!;

    if (currentUser.client.role !== 'super-admin') {
      throw new BadRequestError({ message: 'Only the account owner can close the account' });
    }

    // Idempotency: skip if already closed
    const client = await this.clientDAO.findFirst(
      { cuid },
      { select: '+suspension.isActive +suspension.reason +suspension.at +suspension.by' }
    );
    if (!client) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }
    // The owner's linked account runs on this account's plan, so it has to be closed first
    if (await this.clientDAO.hasLinkedAccount(client)) {
      throw new BadRequestError({ message: t('auth.errors.linkedAccount.closeLinkedFirst') });
    }
    if (client.suspension?.isActive && client.suspension.closedAt) {
      return {
        success: true,
        data: { message: 'Account is already closed' },
        message: 'Account is already closed',
      };
    }

    const companyName =
      client.companyProfile?.tradingName ||
      client.companyProfile?.legalEntityName ||
      client.displayName ||
      'Your Company';

    this.log.info({ cuid, initiatedBy: currentUser.sub }, 'Account closure initiated');

    const systemCtx = await buildSystemRequestContext(cuid);
    if (!systemCtx) {
      throw new BadRequestError({
        message: 'System bot not found — cannot process account closure',
      });
    }

    // --- 1. Bulk terminate all active leases ---
    // Every step pages through all matches — list() alone stops at its default page size
    const activeLeases = iterateInPages(
      this.leaseDAO,
      { cuid, status: LeaseStatus.ACTIVE, deletedAt: null },
      { projection: 'luid' }
    );

    const leaseResults = { succeeded: 0, failed: 0 };
    for await (const lease of activeLeases) {
      try {
        await this.leaseService.terminateLease(
          cuid,
          lease.luid,
          {
            terminationDate: new Date(),
            terminationReason: reason || 'Account closure',
            moveOutDate: new Date(),
          },
          systemCtx
        );
        leaseResults.succeeded++;
      } catch (err: any) {
        this.log.warn(
          { luid: lease.luid, error: err.message },
          'Lease termination failed during account closure'
        );
        leaseResults.failed++;
      }
    }
    this.log.info({ cuid, ...leaseResults }, 'Account closure — lease termination batch complete');

    // --- 2. Disconnect all staff/admin users ---
    const staffUsers: IUserDocument[] = [];
    for await (const user of iterateInPages(
      this.userDAO,
      {
        cuids: {
          $elemMatch: { cuid, isConnected: true, roles: { $in: ROLE_GROUPS.EMPLOYEE_ROLES } },
        },
        deletedAt: null,
      },
      { projection: '_id uid email' }
    )) {
      staffUsers.push(user);
    }

    let staffDisconnected = 0;
    for (const user of staffUsers) {
      try {
        if (user._id.toString() === currentUser.sub) continue;

        await this.userDAO.update(
          { _id: user._id, 'cuids.cuid': cuid },
          { $set: { 'cuids.$.isConnected': false } }
        );
        staffDisconnected++;

        if (user.uid) {
          await this.userCache?.invalidateUserDetail(cuid, user.uid);
        }
        await this.authCache?.invalidateCurrentUser(user._id.toString(), cuid);
      } catch (err: any) {
        this.log.warn(
          { userId: user._id, error: err.message },
          'Staff disconnection failed during closure'
        );
      }
    }

    // --- 3. Disconnect all vendors ---
    const vendors = await this.vendorDAO.getAllClientVendors(cuid, {
      projection:
        'connectedClients.cuid connectedClients.primaryAccountHolderUserId contactPerson.email',
    });
    const vendorsDisconnected = vendors.length;
    try {
      await this.vendorDAO.disconnectAllFromClient(cuid);
    } catch (err: any) {
      this.log.warn({ cuid, error: err.message }, 'Vendor disconnection failed during closure');
    }

    // --- 4. Suspend the client ---
    await this.clientDAO.update(
      { cuid },
      {
        $set: {
          'suspension.isActive': true,
          'suspension.closedAt': new Date(),
          'suspension.reason': reason ? `Account closed: ${reason}` : 'Account closed',
          'suspension.at': new Date(),
          'suspension.by': new Types.ObjectId(currentUser.sub),
        },
      }
    );

    // --- 5. Send closure emails ---
    for (const user of staffUsers) {
      if (user.email && user._id.toString() !== currentUser.sub) {
        this.emailQueue.addToEmailQueue('companyClosure-staff', {
          to: user.email,
          requestId: ctx.requestId,
          emailType: MailType.COMPANY_CLOSURE_STAFF,
          subject: `${companyName} — Account Closure Notice`,
          data: { companyName, effectiveDate: new Date().toLocaleDateString() },
        });
      }
    }

    // Vendors carry no login email of their own — it lives on the primary account holder's user
    const accountHolderIds = vendors
      .map((vendor) => vendor.connectedClients?.find((c) => c.cuid === cuid))
      .map((connection) => connection?.primaryAccountHolderUserId)
      .filter((id): id is Types.ObjectId => !!id);
    const accountHolderEmails = new Map<string, string>();
    if (accountHolderIds.length > 0) {
      const { items: holders } = await this.userDAO.list(
        { _id: { $in: accountHolderIds } },
        { projection: '_id email', limit: accountHolderIds.length }
      );
      for (const holder of holders) {
        if (holder.email) accountHolderEmails.set(holder._id.toString(), holder.email);
      }
    }

    for (const vendor of vendors) {
      const connectedClient = vendor.connectedClients?.find((c) => c.cuid === cuid);
      const holderId = connectedClient?.primaryAccountHolderUserId?.toString();
      const vendorEmail =
        (holderId && accountHolderEmails.get(holderId)) || vendor.contactPerson?.email;
      if (vendorEmail) {
        this.emailQueue.addToEmailQueue('companyClosure-vendor', {
          to: vendorEmail,
          requestId: ctx.requestId,
          emailType: MailType.COMPANY_CLOSURE_VENDOR,
          subject: `${companyName} — Service Disconnection Notice`,
          data: { companyName, effectiveDate: new Date().toLocaleDateString() },
        });
      }
    }

    // --- 6. Send tenant closure emails ---
    let tenantsNotified = 0;
    for await (const tenant of iterateInPages(
      this.userDAO,
      {
        cuids: { $elemMatch: { cuid, roles: { $in: ['tenant'] }, isConnected: true } },
        deletedAt: null,
      },
      { projection: '_id email' }
    )) {
      tenantsNotified++;
      if (tenant.email) {
        this.emailQueue.addToEmailQueue('companyClosure-tenant', {
          to: tenant.email,
          requestId: ctx.requestId,
          emailType: MailType.COMPANY_CLOSURE_TENANT,
          subject: `${companyName} — Account Closure Notice`,
          data: { companyName, effectiveDate: new Date().toLocaleDateString() },
        });
      }
    }

    // --- 7. Send owner confirmation email ---
    this.emailQueue.addToEmailQueue('companyClosure-owner', {
      to: currentUser.email,
      requestId: ctx.requestId,
      emailType: MailType.COMPANY_CLOSURE_OWNER,
      subject: `${companyName} — Account Closure Confirmation`,
      data: {
        companyName,
        effectiveDate: new Date().toLocaleDateString(),
        leasesTerminated: leaseResults.succeeded,
        staffDisconnected,
        vendorsDisconnected,
      },
    });

    // --- 8. Emit closure event for audit ---
    this.emitterService.emit(EventTypes.ACCOUNT_CLOSURE_INITIATED, {
      cuid,
      initiatedBy: currentUser.sub,
      reason,
    });

    this.log.info({ cuid }, 'Account closure completed');

    return {
      success: true,
      data: {
        message: `Account closed. ${leaseResults.succeeded} leases terminated, ${staffDisconnected} staff disconnected, ${vendorsDisconnected} vendors disconnected, ${tenantsNotified} tenants notified.`,
      },
      message: 'Account has been closed successfully',
    };
  }

  /**
   * Pre-flight check before account closure — returns financial warnings.
   * The frontend should call this before showing the closure confirmation modal.
   * Closure is never blocked: every finding is advisory, so `canProceed` is always true.
   * It is kept in the response so a future blocker can flip it without changing the contract.
   */
  async closurePreflightCheck(cuid: string): IPromiseReturnedData<{
    canProceed: boolean;
    warnings: Array<{ type: string; message: string; count: number; totalCents: number }>;
  }> {
    const warnings: Array<{ type: string; message: string; count: number; totalCents: number }> =
      [];

    // Count and total in the database so every record is included, not just one list page
    const [outstandingPayments, unpaidInvoices, heldDeposits] = await Promise.all([
      // 1. Outstanding rent / payment balances (vendor expense records excluded, as in findByCuid)
      this.countAndSum(
        this.paymentDAO,
        {
          cuid,
          deletedAt: null,
          vendorId: { $exists: false },
          status: {
            $in: [
              PaymentRecordStatus.PENDING,
              PaymentRecordStatus.OVERDUE,
              PaymentRecordStatus.PROCESSING,
            ],
          },
        },
        '$baseAmount'
      ),
      // 2. Approved vendor invoices that have not been paid out
      this.countAndSum(
        this.invoiceDAO,
        {
          cuid,
          status: InvoiceStatus.APPROVED,
          vendorPayoutStatus: { $ne: 'paid' },
          isDeleted: { $ne: true },
        },
        '$amountInCents'
      ),
      // 3. Security deposits held on active leases
      this.countAndSum(
        this.leaseDAO,
        { cuid, status: LeaseStatus.ACTIVE, 'fees.securityDeposit': { $gt: 0 }, deletedAt: null },
        '$fees.securityDeposit'
      ),
    ]);

    if (outstandingPayments.count > 0) {
      warnings.push({
        type: 'outstanding_payments',
        message: `${outstandingPayments.count} outstanding payment(s) totaling ${FinancialCalculator.centsToDisplay(outstandingPayments.totalCents)}. These will be cancelled.`,
        ...outstandingPayments,
      });
    }

    if (unpaidInvoices.count > 0) {
      warnings.push({
        type: 'unpaid_vendor_invoices',
        message: `${unpaidInvoices.count} approved vendor invoice(s) totaling ${FinancialCalculator.centsToDisplay(unpaidInvoices.totalCents)} have not been paid out. Vendors will be disconnected without payment.`,
        ...unpaidInvoices,
      });
    }

    if (heldDeposits.count > 0) {
      warnings.push({
        type: 'security_deposits',
        message: `${heldDeposits.count} active lease(s) hold security deposits totaling ${FinancialCalculator.centsToDisplay(heldDeposits.totalCents)}. Deposits will need to be refunded after move-out inspections.`,
        ...heldDeposits,
      });
    }

    // 4. Active leases that will be terminated
    const activeLeaseCount = await this.leaseDAO.countDocuments({
      cuid,
      status: LeaseStatus.ACTIVE,
      deletedAt: null,
    });

    if (activeLeaseCount > 0) {
      warnings.push({
        type: 'active_leases',
        message: `${activeLeaseCount} active lease(s) will be immediately terminated. Move-out inspections will be auto-scheduled.`,
        count: activeLeaseCount,
        totalCents: 0,
      });
    }

    return {
      success: true,
      data: {
        canProceed: true,
        warnings,
      },
      message: 'Pre-flight check complete',
    };
  }

  private async countAndSum(
    dao: { aggregate(pipeline: PipelineStage[]): Promise<unknown[]> },
    match: Record<string, unknown>,
    amountField: string
  ): Promise<{ count: number; totalCents: number }> {
    const [totals] = (await dao.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          totalCents: { $sum: { $ifNull: [amountField, 0] } },
        },
      },
    ])) as Array<{ count: number; totalCents: number }>;
    return { count: totals?.count ?? 0, totalCents: totals?.totalCents ?? 0 };
  }

  /**
   * Returns the current state of an account closure for display on the frontend.
   */
  async getAccountClosureStatus(cuid: string): IPromiseReturnedData<{
    isClosed: boolean;
    closedAt: Date | null;
    closureReason: string | null;
    leases: { total: number; terminated: number; completed: number; active: number };
    staff: { total: number; disconnected: number };
    vendors: { total: number; disconnected: number };
  }> {
    const client = await this.clientDAO.findFirst(
      { cuid },
      { select: '+suspension.isActive +suspension.reason +suspension.at' }
    );
    if (!client) {
      throw new BadRequestError({ message: t('common.errors.notFound', { resource: 'Client' }) });
    }

    const isClosed = !!(client.suspension?.isActive && client.suspension.closedAt);

    const [activeLeases, terminatedLeases, completedLeases] = await Promise.all([
      this.leaseDAO.countDocuments({ cuid, status: LeaseStatus.ACTIVE, deletedAt: null }),
      this.leaseDAO.countDocuments({ cuid, status: LeaseStatus.TERMINATED, deletedAt: null }),
      this.leaseDAO.countDocuments({ cuid, status: LeaseStatus.COMPLETED, deletedAt: null }),
    ]);
    const totalLeases = activeLeases + terminatedLeases + completedLeases;

    const totalStaff = await this.userDAO.countDocuments({
      'cuids.cuid': cuid,
      'cuids.roles': { $in: ROLE_GROUPS.EMPLOYEE_ROLES },
      deletedAt: null,
    });
    const connectedStaff = await this.userDAO.countDocuments({
      cuids: {
        $elemMatch: { cuid, isConnected: true, roles: { $in: ROLE_GROUPS.EMPLOYEE_ROLES } },
      },
      deletedAt: null,
    });

    const totalVendors = await this.vendorDAO.countDocuments({
      'connectedClients.cuid': cuid,
      deletedAt: null,
    });
    const connectedVendors = await this.vendorDAO.countDocuments({
      connectedClients: { $elemMatch: { cuid, isConnected: true } },
      deletedAt: null,
    });

    return {
      success: true,
      data: {
        isClosed,
        closedAt: isClosed ? client.suspension!.closedAt || null : null,
        closureReason: isClosed ? client.suspension!.reason || null : null,
        leases: {
          total: totalLeases,
          terminated: terminatedLeases,
          completed: completedLeases,
          active: activeLeases,
        },
        staff: {
          total: totalStaff,
          disconnected: totalStaff - connectedStaff,
        },
        vendors: {
          total: totalVendors,
          disconnected: totalVendors - connectedVendors,
        },
      },
      message: t('common.success.retrieved', { resource: 'Account closure status' }),
    };
  }
}
